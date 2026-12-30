// Claude Code provider. Owns everything CLI-specific about a `claude` session:
// how it launches/resumes/forks, its permission-mode flag, and the Polymux MCP +
// shared-browser auto-wire (which uses Claude's --mcp-config / --append-system-prompt).
import { mkdir } from 'node:fs/promises';
import { writeAtomic } from '../atomic.js';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { config } from '../config.js';
import { enabled as turnTelemetry, hookCurl } from '../turn-telemetry.js';

// Written once Friday has linked itself (mcp.js).
const FRIDAY_LINK = join(homedir(), '.claude', 'cc-deck', 'friday-link.json');
const RESUME_ID_RE = /^[0-9a-fA-F-]{36}$/;
const TURN_HOOKS_PATH = join(homedir(), '.claude', 'cc-deck', 'turn-hooks.json');
const SESSION_MCP_PATH = join(homedir(), '.claude', 'cc-deck', 'session-mcp.json');
const BROWSER_MCP_PATH = join(homedir(), '.claude', 'cc-deck', 'browser-mcp.json');
// Friday's Connect Claude: a 1-year token, synced here (server.js CRED_FILES). It never refreshes,
// so sessions here and Friday share it without logging each other out.
const TOKEN_PATH = join(process.env.HOME || homedir(), '.claude', '.oauth-token');
// Pin the shared-browser MCP (was `@latest`): `npx …@latest` re-resolves over the
// network on every session boot and can blow the 30s MCP connect timeout. A pinned
// version resolves from disk instantly when pre-installed (the Docker image and the
// owner box `npm i -g` it) and still auto-installs via npx on a bare self-host — so
// it's fast where we control the env and never breaks where we don't. Bump to update.
const CHROME_MCP = 'chrome-devtools-mcp@1.9.0';
// Where `npm i -g` puts it: next to node. Run from there it answers in 1.4 s instead of 5.6 s
// through npx, and leaves no npm process resident per session. A bare self-host has no such
// file and keeps npx. On 2026-12-11 a boot restored 19 sessions at once and 17 of them lost
// the browser for good: npx missed Claude Code's 30 s connect limit, which is never retried.
const CHROME_BIN = join(dirname(process.execPath), 'chrome-devtools-mcp');
export const chromeRun = () => (existsSync(CHROME_BIN) ? [process.execPath, CHROME_BIN] : ['npx', CHROME_MCP]);
export const SESSION_NUDGE = "You are one of several Polymux sessions the user runs in parallel. Before substantial work you may use the Polymux tools (search_sessions, get_session_context) to check whether related work already lives in another session; if a request clearly belongs to a different session, prefer leaving a handoff note (save_session_summary) over duplicating it here. Coordinate ASYNCHRONOUSLY: when your work affects ANOTHER session, leave ONE batched save_session_summary note on THAT session at the end of the task rather than exchanging live back-and-forth messages with other sessions — never note your own session (your transcript already has it; a self-note is just a redundant copy) — live cross-session chatter makes each side re-read its entire context on every message and burns tokens fast, so reserve it for something genuinely urgent. You cannot start or drive other sessions yourself. When the user asks about notes or updates sent to this session, call pending_notes with no session_id: it returns them and marks them read.";
export const BROWSER_NUDGE = "You can drive a shared, already-logged-in Chrome via the chrome-* tools — it is SHARED with other Polymux sessions and with Friday, so coordinate through Polymux's broker: call browser_tabs to see what is open and who has each tab; do your work in your OWN tab (chrome new_page, navigate it, then browser_claim it with a short note); NEVER navigate, click, or close a tab you did not open (those hold other agents' logged-in work); when finished, close your tab (chrome close_page) and browser_release it.";

function badId() { const e = new Error('Invalid resume session id'); e.statusCode = 400; return e; }

export const claude = {
  kind: 'claude',
  label: 'Claude',
  command: () => config.launchCommand,
  resumeIdRe: RESUME_ID_RE,
  supportsRename: true, // `/rename` is a Claude slash command (Codex/agy don't have it)
  // The "trust this folder?" gate Claude shows for an unfamiliar directory. `re`
  // detects it; `yes` matches the "Yes, I trust" menu line (its position/numbering
  // varies by version — often "No" is even the default — so we navigate to it).
  trust: { re: /do you trust|created or one you trust|trust (this|the) (folder|files|project|directory)|yes, i trust this folder/i, yes: /\byes\b/i },

  // The shell reads the token at launch, so it never shows in the pane or the shell history.
  launchEnv() {
    return existsSync(TOKEN_PATH) ? `CLAUDE_CODE_OAUTH_TOKEN="$(cat '${TOKEN_PATH}')" ` : '';
  },

  // Post-command launch args: resume/fork by id + the configured permission mode.
  launchArgs({ resume, fork }) {
    let args = '';
    if (resume) {
      if (!RESUME_ID_RE.test(resume)) throw badId();
      args = ` --resume ${resume}`;
      if (fork) args += ' --fork-session'; // branch into a new id, leave the original untouched
    }
    if (/^(acceptEdits|auto|plan|bypassPermissions|manual|default)$/.test(config.permissionMode)) {
      args += ` --permission-mode ${config.permissionMode}`;
    }
    return args;
  },

  // Auto-wire the read-only Polymux MCP (handoff-aware) and — when enabled — the
  // shared logged-in browser, under ONE combined --append-system-prompt. Writes the
  // mcp-config files and returns the flag string (empty when nothing is enabled).
  async wireFlags({ browser } = {}) {
    let flags = '';
    const nudges = [];
    const ensureDir = () => mkdir(join(homedir(), '.claude', 'cc-deck'), { recursive: true });
    if (config.sessionMcp && config.mcpTokenReadonly) {
      // One file for every session: Claude Code fills ${POLYMUX_SESSION:-} from the session's own env
      // (set on its launch line), so a note it saves says which session wrote it.
      const cfg = { mcpServers: { 'polymux': { type: 'http', url: `http://127.0.0.1:${config.port}/mcp`, headers: { Authorization: `Bearer ${config.mcpTokenReadonly}`, 'X-Polymux-Session': '${POLYMUX_SESSION:-}' } } } };
      try { await ensureDir(); await writeAtomic(SESSION_MCP_PATH, JSON.stringify(cfg)); flags += ` --mcp-config ${SESSION_MCP_PATH}`; nudges.push(SESSION_NUDGE); } catch { /* skip Polymux MCP */ }
    }
    if (config.sessionBrowser || browser) {
      const run = chromeRun();
      const cfg = { mcpServers: { chrome: { command: run[0], args: [...run.slice(1), '--browser-url', config.browserCdp] } } };
      try { await ensureDir(); await writeAtomic(BROWSER_MCP_PATH, JSON.stringify(cfg)); flags += ` --mcp-config ${BROWSER_MCP_PATH}`; if (config.sessionMcp) nudges.push(BROWSER_NUDGE); } catch { /* skip browser */ }
    }
    {
      // Turn start → /api/turn-hook, which may answer with a line for the message (a request to clean
      // up scratch, scratch.js). With telemetry on, start and end also give per-turn RAM/CPU.
      // `|| true` = never block a turn.
      // Per kind: Publik reuses this method (this = publik) and reports its turns as 'publik'.
      const hook = (out) => [{ hooks: [{ type: 'command', command: hookCurl(this.kind, '', out) }] }];
      const hooks = { UserPromptSubmit: hook(true), ...(turnTelemetry() && { Stop: hook(false) }) };
      const file = this.kind === 'claude' ? TURN_HOOKS_PATH : TURN_HOOKS_PATH.replace('turn-hooks', `turn-hooks-${this.kind}`);
      // Friday is asked through Polymux's own tools only: they say which session is asking, so the
      // answer stays out of the chat. The person's claude.ai Friday connector does the same job
      // without that, so sessions don't see it. Not linked, or no Polymux tools: it stays.
      const oneFriday = flags.includes(SESSION_MCP_PATH) && existsSync(FRIDAY_LINK);
      const settings = { hooks, ...(oneFriday && { permissions: { deny: ['mcp__claude_ai_Friday*'] } }) };
      try { await ensureDir(); await writeAtomic(file, JSON.stringify(settings)); flags += ` --settings ${file}`; } catch { /* skip the hooks */ }
    }
    if (nudges.length) {
      const nudge = nudges.join(' ').replace(/'/g, "'\\''"); // shell-safe single quotes
      flags += ` --append-system-prompt '${nudge}'`;
    }
    return flags;
  },
};
