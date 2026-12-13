// Session snapshot + restore. Polymux's tmux sessions live in RAM, so a host
// reboot loses them (only the Claude transcripts survive on disk). This captures
// each active session's directory/title + the Claude session id to resume, so on
// the next startup we can relaunch them with `claude --resume <id>`.
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { listSessions, createSession, rememberLive } from './tmux.js';
import { attachAgents, tail, turnEnded } from './agents.js';
import { markProactive } from './origin.js';
import { config } from './config.js';
import { runsClaude } from './providers/index.js';
import { projectDir } from './platform.js';

const DIR = join(homedir(), '.claude', 'cc-deck');
const FILE = process.env.POLYMUX_RESTORE_FILE || join(DIR, 'restore.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CUT_OFF = 'A host restart cut off your last turn mid-task. Pick up where you left off; if it was already finished, say so in one line.';

// Was this session mid-turn when the host went down? Its transcript survives the reboot and
// ends on a turn_duration line once a turn is over (the live status is gone by shutdown).
// ponytail: Claude only; codex/agy keep their transcripts elsewhere and come back idle.
export function cutOff(e) {
  if (!e.resume || !runsClaude(e.kind)) return false;
  const t = tail(join(homedir(), '.claude', 'projects', projectDir(e.dir), `${e.resume}.jsonl`));
  return !!t && turnEnded(t.lines) === false;
}

// Write a snapshot of the currently-active sessions (atomic). Returns the count.
// skipIfEmpty: don't clobber a good snapshot with an empty one — used on shutdown,
// where a reboot teardown race can make listSessions() return 0 mid-kill. In that
// case we keep the last periodic snapshot instead of wiping it (the real bug that
// lost sessions across `sudo reboot`).
export async function captureSnapshot({ skipIfEmpty = false } = {}) {
  const sessions = await listSessions();
  try { await attachAgents(sessions); await rememberLive(sessions); } catch { /* resume ids best-effort */ }
  // Now that liveSessionIds are known, record proactive ones so search/history can
  // hide them (their sessionId is only knowable once the CLI has booted).
  await markProactive(
    sessions.filter((s) => s.origin === 'proactive').flatMap((s) => [s.liveSessionId, s.resumedFrom]),
  ).catch(() => {});
  const entries = sessions
    .filter((s) => s.dir)
    // A stand-in (swap.js) restores as its original; still spent, it moves again.
    // ponytail: the stand-in's own conversation isn't restored.
    .map((s) => ({ dir: s.dir, title: s.title, resume: s.swap?.main || s.parked?.main || s.liveSessionId || s.lastLive || s.resumedFrom || null, kind: s.swap?.from || s.kind || undefined, origin: s.origin !== 'user' ? s.origin : undefined }));
  if (!entries.length && skipIfEmpty) return -1; // keep last-good snapshot
  await mkdir(DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  await writeFile(tmp, JSON.stringify({ at: Date.now(), version: 1, sessions: entries }, null, 2));
  await rename(tmp, FILE);
  return entries.length;
}

export async function loadSnapshot() {
  try { return JSON.parse(await readFile(FILE, 'utf8')); } catch { return null; }
}

// Restore from the snapshot ONLY on a fresh boot (no managed sessions running) —
// so a normal `systemctl restart` (where KillMode=process keeps tmux alive) never
// duplicates sessions. Returns { restored, total } or a skip reason.
export async function restoreIfBoot() {
  if (process.env.POLYMUX_RESTORE === 'off') return { skipped: true, reason: 'disabled (POLYMUX_RESTORE=off)' };
  const running = await listSessions();
  if (running.length) return { skipped: true, reason: `${running.length} session(s) already running` };
  const snap = await loadSnapshot();
  if (!snap || !Array.isArray(snap.sessions) || !snap.sessions.length) return { skipped: true, reason: 'no snapshot' };

  let restored = 0;
  // At a session cap only the most recently active come back (the snapshot is newest
  // first); the rest stay in History.
  for (const e of snap.sessions.slice(0, config.maxSessions || undefined)) {
    // One that was mid-turn is told to carry on; otherwise it came back idle and the work
    // (and any Friday bot waiting on it) just stopped.
    const seed = cutOff(e) ? CUT_OFF : undefined;
    try {
      await createSession({ dir: e.dir, title: e.title, resume: e.resume || undefined, kind: e.kind, origin: e.origin, seed });
      restored += 1;
    } catch {
      // Resume id invalid / transcript gone → fall back to a fresh session in the dir.
      if (e.resume) { try { await createSession({ dir: e.dir, title: e.title, kind: e.kind, origin: e.origin }); restored += 1; } catch { /* dir gone */ } }
    }
    await sleep(800); // stagger claude launches
  }
  return { restored, total: snap.sessions.length };
}
