// Codex CLI provider. Codex differs from Claude in the launch surface: resume/fork
// are SUBCOMMANDS (`codex resume <id>` / `codex fork <id>`, not flags), and its
// "permission mode" is the approval policy (`-a`). The Polymux handoff MCP is
// wired per-launch via Codex's `-c mcp_servers.*` config overrides (scoped to
// this session, so the user's global ~/.codex/config.toml isn't touched); the
// read-only bearer is passed through the POLYMUX_RO env var (Codex only supports
// an env-var bearer for HTTP MCP), which createSession exports on the launch line.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { config } from '../config.js';
import { tmpToDisk } from '../scratch.js';
import { enabled as turnTelemetry, hookCurl } from '../turn-telemetry.js';
import { chromeRun, SESSION_NUDGE, BROWSER_NUDGE } from './claude.js';

const UUID_RE = /^[0-9a-fA-F-]{36}$/;
const rec = (l) => { try { return JSON.parse(l); } catch { return null; } };
const sq = (s) => `'${s.replace(/'/g, "'\\''")}'`; // one shell argument
// Codex 0.180 runs every session inside one shared background server, which then holds all the
// conversation files open: a session's own process no longer shows which conversation it is,
// and its status, Restart and resume all read that (agents.js). --no-daemon keeps each session's
// server in its own process, as before. Asked of the installed codex: an older one rejects it.
function noDaemon() {
  const bin = config.codexCommand.split(/\s+/);
  return /--no-daemon\b/.test(spawnSync(bin[0], [...bin.slice(1), '--help'], { encoding: 'utf8', timeout: 5000 }).stdout || '');
}
function badId() { const e = new Error('Invalid resume session id'); e.statusCode = 400; return e; }

// The model Codex itself names to replace the pinned one it is retiring (models_cache.json's
// "upgrade"), or null. A retiring pin opens Codex on a full-screen "Try new model / Use existing
// model" notice that no one answers in a handoff (2026-12-24); launching on the successor skips it.
// ponytail: reads Codex's own files; if their shape changes this is null, the notice is back, and
// the boot waits for the user to answer it.
export function codexSuccessor(home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  try {
    const pin = /^model\s*=\s*"([^"]+)"/m.exec(readFileSync(join(home, 'config.toml'), 'utf8'))?.[1];
    const m = pin && JSON.parse(readFileSync(join(home, 'models_cache.json'), 'utf8')).models?.find((x) => x.slug === pin);
    return m?.upgrade?.model || null;
  } catch { return null; }
}

export const codex = {
  kind: 'codex',
  label: 'Codex',
  command: () => config.codexCommand,
  resumeIdRe: UUID_RE,
  // Codex's "Do you trust the contents of this directory?" gate; `yes` matches its
  // "Yes, continue" menu line (navigated to, so ordering changes don't break it).
  trust: { re: /do you trust|trust the contents of this directory/i, yes: /\byes\b/i },

  launchArgs({ resume, fork }) {
    let args = '';
    if (resume) {
      if (!UUID_RE.test(resume)) throw badId();
      args = fork ? ` fork ${resume}` : ` resume ${resume}`; // codex subcommands
    }
    if (config.codexApproval) args += ` -a ${config.codexApproval}`; // approval policy = its permission mode
    const next = codexSuccessor();
    if (next) args += ` -m ${sq(next)}`;
    if (noDaemon()) args += ' --no-daemon';
    return args;
  },

  // Live status + conversation (agents.js): the rollout the running codex holds open,
  // ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl; the uuid is what `codex resume` takes.
  transcriptOf(path) {
    const m = /\/sessions\/.+\/rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(path);
    return m && { id: m[1], file: path };
  },
  // true once the last turn completed or was interrupted, false mid-turn, null if none in view.
  turnEnded(lines) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const d = rec(lines[i]);
      if (d?.type !== 'event_msg') continue;
      if (d.payload?.type === 'task_started') return false;
      if (d.payload?.type === 'task_complete' || d.payload?.type === 'turn_aborted') return true;
    }
    return null;
  },
  // 'limit' when the last turn stopped on the account's usage limit (see agents.js outOfUsage).
  // ponytail: shape and wording from codex's error event, not yet seen in a real rollout; check one.
  outOfUsage(lines) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const d = rec(lines[i]), p = d?.type === 'event_msg' && d.payload;
      if (p?.type === 'task_started') return null;
      if (p?.type === 'error') return /usage limit|quota|credits/i.test(p.message || '') ? 'limit' : null;
    }
    return null;
  },
  // What was said, minus the context codex injects as user messages (<environment_context>, AGENTS.md).
  messages(lines) {
    return lines.map(rec).filter((d) => d?.type === 'response_item' && d.payload?.type === 'message' && /^(user|assistant)$/.test(d.payload.role))
      .map((d) => ({ role: d.payload.role, text: (d.payload.content || []).map((c) => c.text || '').join('').trim() }))
      .filter((m) => m.text && !(m.role === 'user' && /^(<[a-z_]+>|# AGENTS\.md)/.test(m.text)));
  },

  // Wire the read-only Polymux MCP as a streamable-HTTP server via `-c` config
  // overrides (scoped to this launch). Bearer comes from POLYMUX_RO in the env.
  // Same handoff-aware toolset the Claude sessions get: search / get_context /
  // list_sessions / save_session_summary (leave a note) / browser_*. With the shared browser on,
  // also the same Chrome connector and the same two instruction texts as a Claude session.
  async wireFlags({ browser } = {}) {
    let flags = '';
    const nudges = [];
    const mcp = config.sessionMcp && config.mcpTokenReadonly;
    if (mcp) {
      nudges.push(SESSION_NUDGE);
      const url = `http://127.0.0.1:${config.port}/mcp`;
      flags += ` -c 'mcp_servers.polymux.url="${url}"' -c 'mcp_servers.polymux.bearer_token_env_var="POLYMUX_RO"' -c 'mcp_servers.polymux.env_http_headers={"X-Polymux-Session"="POLYMUX_SESSION"}'`;
    }
    if (config.sessionBrowser || browser) {
      // A JSON string array is valid TOML. 30 s to start, Claude Code's limit: npx on a bare box is slow.
      const [cmd, ...args] = chromeRun();
      flags += ` -c ${sq(`mcp_servers.chrome.command=${JSON.stringify(cmd)}`)} -c ${sq(`mcp_servers.chrome.args=${JSON.stringify([...args, '--browser-url', config.browserCdp])}`)} -c 'mcp_servers.chrome.startup_timeout_sec=30'`;
      if (mcp) nudges.push(BROWSER_NUDGE); // the nudge is about Polymux's tab broker
    }
    // Codex gets TMPDIR but writes /tmp by name all the same (seen on 0.180). Only alongside the others,
    // so that a deck without them still leaves the user's own instructions alone.
    if (nudges.length && tmpToDisk()) nudges.push('Put temporary files in $TMPDIR, never in /tmp: on this machine /tmp is held in memory.');
    // ponytail: this replaces a developer_instructions set in the user's own config.toml (none
    // today); read theirs and append if someone sets one.
    if (nudges.length) flags += ` -c ${sq(`developer_instructions=${JSON.stringify(nudges.join(' '))}`)}`;
    // Only once trusted: an untrusted hook stops the TUI on a "Hooks need review" modal.
    if (await (hooksTrusted ??= trustCodexHooks().catch(() => false))) flags += hookOverrides().map((o) => ` -c '${o}'`).join('');
    return flags;
  },
};

// Turn hooks, as `-c` overrides like the MCP: the start may be answered with a line for the message (a
// request to clean up, scratch.js); with telemetry on, start and end also give per-turn RAM/CPU.
// hookCurl is quote-free, so it nests in the single-quoted flag.
let hooksTrusted = null; // Promise<boolean>, once per process
const hookCommands = () => ({ UserPromptSubmit: hookCurl('codex', '', true), ...(turnTelemetry() && { Stop: hookCurl('codex') }) });
const hookOverrides = () => Object.entries(hookCommands()).map(([ev, cmd]) => `hooks.${ev}=[{hooks=[{type="command",command="${cmd}"}]}]`);

// Codex only runs a hook whose exact definition is trusted: a hash persisted in the user's
// config.toml, keyed per source (`-c` overrides included). Trust OURS the way its TUI does —
// ask an app-server for their key+hash, write hooks.state — and nothing else. Not
// --dangerously-bypass-hook-trust: that would also run any cloned repo's .codex hooks.
// Resolves true once they are trusted; false (→ no hooks) on any failure.
async function trustCodexHooks() {
  const bin = config.codexCommand.split(/\s+/);
  const p = spawn(bin[0], [...bin.slice(1), ...hookOverrides().flatMap((o) => ['-c', o]), 'app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const pending = new Map();
  let n = 0, buf = '', gone = false;
  const settle = () => { gone = true; for (const r of pending.values()) r({}); pending.clear(); };
  p.on('error', settle); p.on('close', settle); p.stdin.on('error', () => {});
  p.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
      try { const m = JSON.parse(buf.slice(0, i)); pending.get(m.id)?.(m); pending.delete(m.id); } catch { /* not ours */ }
    }
  });
  const rpc = (method, params) => new Promise((res) => { if (gone) return res({}); pending.set(++n, res); p.stdin.write(JSON.stringify({ id: n, method, params }) + '\n'); });
  const kill = setTimeout(() => p.kill(), 10_000);
  try {
    await rpc('initialize', { clientInfo: { name: 'polymux', version: '1' } });
    p.stdin.write('{"method":"initialized"}\n');
    const ours = Object.values(hookCommands());
    const hooks = (await rpc('hooks/list', {})).result?.data?.flatMap((d) => d.hooks) ?? [];
    const mine = hooks.filter((h) => h.source === 'sessionFlags' && ours.includes(h.command));
    const state = Object.fromEntries(mine.filter((h) => h.trustStatus !== 'trusted').map((h) => [h.key, { trusted_hash: h.currentHash }]));
    if (mine.length !== ours.length) return false;
    if (!Object.keys(state).length) return true;
    const w = await rpc('config/batchWrite', { edits: [{ keyPath: 'hooks.state', value: state, mergeStrategy: 'upsert' }] });
    return w.result?.status === 'ok';
  } finally { clearTimeout(kill); p.kill(); }
}
