import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { existsSync, readFileSync, openSync, readSync, fstatSync, closeSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { swr } from './swr.js';
import { getProvider, runsClaude } from './providers/index.js';
import { capturePane, liveMenu } from './tmux.js'; // tmux.js reaches this file through slots.js; both only call each other at run time

const exec = promisify(execFile);

// Direct child PIDs of a process (the pane shell's child is the claude process).
function childPids(pid) {
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
}
// Does a session run an older CLI than the one installed now? Its program file was replaced since
// it started (agy and npm's Codex update in place, so the old one reads "(deleted)"), or its command
// now leads to another file (Claude keeps each version in its own file and moves the link). Codex
// is `node codex.js`, which starts the real program, so for a node CLI look one level down.
// ponytail: Linux only (/proc); elsewhere it never shows.
export function cliOutdated(panePid) {
  const exe = (p) => { try { return readlinkSync(`/proc/${p}/exe`); } catch { return ''; } };
  const kid = childPids(panePid)[0];
  const top = kid ? exe(kid) : '';
  if (!top) return false;
  if ((/\/node$/.test(top) ? childPids(kid) : [kid]).some((p) => exe(p).endsWith(' (deleted)'))) return true;
  try {
    const arg0 = readFileSync(`/proc/${kid}/cmdline`, 'utf8').split('\0')[0];
    const path = readFileSync(`/proc/${kid}/environ`, 'utf8').split('\0').find((v) => v.startsWith('PATH='))?.slice(5) || '';
    const found = arg0.startsWith('/') ? arg0 : path.split(':').filter(Boolean).map((d) => join(d, arg0)).find((f) => existsSync(f));
    return !!found && realpathSync(found) !== top;
  } catch { return false; }
}

// A PARKED interactive session (its conversation handed to a background job) is left
// out of `claude agents`; its registry file names the job it parked into (parkedJobId)
// and keeps sessionId = the full-context main conversation the pane came from.
function registry(pid) {
  try {
    return JSON.parse(readFileSync(join(homedir(), '.claude', 'sessions', `${pid}.json`), 'utf8'));
  } catch {
    return null;
  }
}
// Pane title minus Claude's leading status glyph ("✳ Friday (ctx)" → "Friday (ctx)").
export function shownName(title) {
  return (title || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
}
// The CLI reports "busy" while a background subagent/workflow runs, even after the turn that
// started it ended (and posted, say, a status update). The transcript knows: its last turn
// entry is system/turn_duration once the turn is over. Other system notes and non-turn lines
// (attachments, queue ops) are skipped; a user/assistant line means the turn is still live.
// So is a local command (/model, /rename): its user lines start no turn, and the CLI's own
// <synthetic> reply. A turn the user interrupted writes no turn_duration but is over. null = no
// turn in sight.
const localLine = (d) => d.type === 'user' && (d.isMeta || /^\s*<(command-name|local-command-)/.test(typeof d.message?.content === 'string' ? d.message.content : ''));
export function turnEnded(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let d;
    try { d = JSON.parse(lines[i]); } catch { continue; }
    const c = d.message?.content;
    if (localLine(d)) continue;
    if (d.type === 'assistant' && d.message?.model === '<synthetic>') continue;
    if (d.type === 'user' && Array.isArray(c) && c.some((x) => x?.text?.startsWith('[Request interrupted by user'))) return true;
    if (d.type === 'user' || d.type === 'assistant') return false;
    if (d.type === 'system' && d.subtype === 'turn_duration') return true;
  }
  return null;
}
// Did the last turn fail on the account? 'limit' (out of usage or credit), 'login', or null.
// The CLI writes the API error as a <synthetic> assistant line; the next real prompt clears it.
// "Server is temporarily limiting requests (not your usage limit)" is a 429 too, and is not this.
export function outOfUsage(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let d;
    try { d = JSON.parse(lines[i]); } catch { continue; }
    if (localLine(d)) continue;
    if (d.type === 'assistant' && d.isApiErrorMessage) {
      const text = [].concat(d.message?.content || []).map((x) => x?.text || '').join(' ');
      if (d.error === 'authentication_failed') return 'login';
      return d.apiErrorStatus === 402 || d.error === 'billing_error' || (d.error === 'rate_limit' && /hit your .*limit/i.test(text)) ? 'limit' : null;
    }
    if (d.type === 'assistant' && d.message?.model === '<synthetic>') continue;
    if (d.type === 'user' || d.type === 'assistant') return null;
  }
  return null;
}
const claudeFile = (a) => join(homedir(), '.claude', 'projects', a.cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${a.sessionId}.jsonl`);
// ponytail: reads the last 32KB per busy session per poll; cache on mtime if that ever shows up.
function busyInBackground(a) {
  if (a?.status !== 'busy' || !a.cwd || !a.sessionId) return false;
  const t = tail(claudeFile(a));
  if (!t || turnEnded(t.lines) !== true) return false;
  // getAgents is up to 10s old: a "busy" read before (or just as) the turn ended is that turn,
  // not background work. Trust it only when the snapshot postdates the end (+3s for the CLI).
  let end = NaN;
  try { end = Date.parse(JSON.parse(t.lines.findLast((l) => l.includes('"subtype":"turn_duration"'))).timestamp); } catch { /* unknown → trust it */ }
  return !(end > (a.seenAt ?? Infinity) - 3000);
}
// A file's last 32KB as lines; `whole` when that is all of it.
export function tail(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size, len = Math.min(size, 32 * 1024), buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return { lines: buf.toString('utf8').split('\n'), whole: len === size };
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}
const descendants = (pid) => childPids(pid).flatMap((c) => [c, ...descendants(c)]);
const HAS_PROC = existsSync('/proc/self/task');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// Codex/agy aren't in `claude agents`; their own transcript stands in. The provider spots it among
// the files the pane's processes hold open (exact even with several sessions in one dir); newest
// wins if they hold more than one. Its end says busy or idle, and its id is what resume takes.
export function cliTranscript(s) {
  const p = getProvider(s.kind);
  let best = null;
  for (const pid of p.transcriptOf && s.panePid ? descendants(s.panePid) : []) {
    let fds;
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
    for (const fd of fds) {
      let hit;
      try { hit = p.transcriptOf(readlinkSync(`/proc/${pid}/fd/${fd}`)); if (hit) hit.mtime = statSync(hit.file).mtimeMs; } catch { continue; }
      if (hit && (!best || hit.mtime > best.mtime)) best = hit;
    }
  }
  return best;
}
// waitingFor stays null here: neither log records an approval request, so screenWaits reads it
// off the pane.
function assignCli(s) {
  const t = cliTranscript(s);
  const tl = t && tail(t.file);
  const ended = tl ? getProvider(s.kind).turnEnded(tl.lines) : null;
  // No turn marker in the last 32KB: a long turn's output, unless that is the whole file (no turn yet).
  const busy = ended === null ? !!tl && !tl.whole : !ended;
  const out = tl && !busy ? getProvider(s.kind).outOfUsage?.(tl.lines) : null;
  Object.assign(s, { liveSessionId: t?.id || null, claudeStatus: t ? (busy ? 'busy' : 'idle') : null, waitingFor: null, background: false, transcript: t?.file || null, outOfUsage: out || null });
}
// The deck status Friday sees (list_sessions, reach-emit).
// waiting_input is the one rule for "needs you" (ux-audit-3 S10). matchAgents clears waitingFor on a
// session it doesn't hold for, so the workspace badge, the phone's count and the push, which each
// read one or the other, can't disagree. A prompt wins over busy, as the tile has always shown it.
export function deckStatus(s) {
  const claudeAlive = s.paneCommand === 'claude' || !!s.liveSessionId;
  return !claudeAlive ? 'done'
    : s.waitingFor && !s.exited && !s.outOfUsage ? 'waiting_input'
    : s.claudeStatus === 'busy' && !s.background ? 'running'
    : 'idle';
}

// claude lives alongside node (nvm bin); ensure it's found under a minimal PATH.
const PATH = `${dirname(process.execPath)}:${process.env.PATH || ''}`;

// Live interactive Claude sessions with their status, via `claude agents --json`.
// Each: { pid, cwd, kind, startedAt, sessionId, status, waitingFor? }.
// The exec takes ~0.7s, longer than the dashboard/terminal polls are apart, so it
// runs behind swr: polls get the last result instantly (≤10s old), one exec at a time.
export const getAgents = swr(async () => {
  const seenAt = Date.now();
  try {
    const { stdout } = await exec('claude', ['agents', '--json'], {
      timeout: 12_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, PATH },
    });
    const parsed = JSON.parse(stdout);
    if (Array.isArray(parsed)) return parsed.map((a) => ({ ...a, seenAt })); // background jobs kept: a parked pane maps to its job
  } catch { /* claude unavailable / older version — degrade gracefully */ }
  return [];
}, 2500, 10_000);

// matchAgents with a fresh `claude agents`, only when a Claude session can use it: the exec
// costs ~0.8 CPU-s, which on a run every 15s was a tenant VM's whole idle floor.
export async function attachAgents(sessions) {
  return screenWaits(matchAgents(sessions, sessions.some((s) => runsClaude(s.kind)) ? await getAgents() : []));
}

// Codex and agy never log an approval request or a question (event types counted over 19 + 40 real
// logs, 2026-12-23), so their "needs you" is the pane showing its own menu mid-turn. Only mid-turn:
// an idle session's menu is one the user opened (/model). waitingFor is a fixed label, never screen
// text, because it goes out in the phone push. One capture-pane per busy Codex/agy session.
export async function screenWaits(sessions) {
  await Promise.all(sessions.filter((s) => !runsClaude(s.kind) && s.claudeStatus === 'busy').map(async (s) => {
    const opts = liveMenu(await capturePane(s.name, 0).catch(() => ''));
    if (opts.length) s.waitingFor = /^yes\b/i.test(opts[0].label) ? 'permission prompt' : 'question';
    if (deckStatus(s) !== 'waiting_input') s.waitingFor = null; // exited, out of usage: same rule as matchAgents
  }));
  return sessions;
}

// Attach each Polymux session's live Claude status by matching it to an agent.
// Two passes so a directory-shared guess never overrides a confident match:
//   1. by claude PID (the pane's child), the resumed id, or the job a parked pane
//      handed off to — unambiguous.
//   2. a claude further down the pane's process tree (a wrapper started it). Where processes
//      can't be read (no /proc: macOS): cwd, but ONLY when exactly one unused live agent is
//      in that directory.
// Where they can, an agent that isn't under the pane is never its own: `claude agents` is up to
// 10s old, so a session recreated in the same folder took over the killed one's conversation,
// and its old reply and notes with it (task-732).
// Guessing among several sessions that share a cwd mislabels them — e.g. a big/idle
// session that `claude agents` doesn't report would otherwise steal a sibling's
// agent (and its title). When we can't match confidently, we leave the session
// unmatched and its Polymux label (@ccdeck_title) stands.
export function matchAgents(sessions, all) {
  const agents = all.filter((a) => a.kind === 'interactive' || !a.kind);
  const jobsById = new Map(all.filter((a) => a.kind === 'background' && a.id).map((a) => [a.id, a]));
  const used = new Set();
  const take = (pred) => { const a = agents.find((x) => !used.has(x) && pred(x)); if (a) used.add(a); return a; };
  // `background`: busy only with delegated work (see busyInBackground). claudeStatus stays
  // "busy" so slots never close it.
  const assign = (s, a) => {
    s.liveSessionId = a?.sessionId || null; s.claudeStatus = a?.status || null; s.waitingFor = a?.waitingFor || null; s.background = busyInBackground(a);
    s.outOfUsage = a?.status === 'idle' && a.cwd && a.sessionId ? outOfUsage(tail(claudeFile(a))?.lines || []) : null;
  };
  const pending = [];
  for (const s of sessions) {
    if (!runsClaude(s.kind)) { assignCli(s); continue; } // never borrows a Claude agent by cwd
    const kids = s.panePid ? childPids(s.panePid) : [];
    let a = take((x) => kids.includes(x.pid)) || (s.resumedFrom && take((x) => x.sessionId === s.resumedFrom));
    const reg = !a && kids.map(registry).find((r) => r?.parkedJobId);
    // parkedJobId is set once at park time; the pane can later attach to another job,
    // so prefer the job its title names (names are unique across live jobs).
    if (reg) {
      const shown = shownName(s.paneTitle);
      a = [...jobsById.values()].find((j) => j.name && j.name === shown) || jobsById.get(reg.parkedJobId);
      // The pane is showing a background job (summary-seeded context), not the main
      // conversation → the UI offers "back to main" (POST /api/sessions/:name/main).
      if (reg.sessionId && reg.sessionId !== a?.sessionId) {
        s.parked = { main: reg.sessionId, job: a?.id || reg.parkedJobId, jobName: a?.name || null };
      }
    }
    if (a) assign(s, a); else pending.push(s);
  }
  for (const s of pending) {
    const under = HAS_PROC && s.panePid ? descendants(s.panePid) : null;
    const cands = agents.filter((x) => !used.has(x) && (under ? under.includes(x.pid) : x.cwd === s.dir && alive(x.pid)));
    if (cands.length === 1) { used.add(cands[0]); assign(s, cands[0]); }
    else assign(s, null); // ambiguous or none → don't guess; keep the Polymux label
  }
  for (const s of sessions) if (s.waitingFor && deckStatus(s) !== 'waiting_input') s.waitingFor = null;
  return sessions;
}
