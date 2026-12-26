// Session scratch files. Claude Code keeps each conversation's scratchpad under a temp folder, by
// default in /tmp: often a RAM disk (25 sessions had parked 13 GB there, most of it in swap), and
// cleared by the system on a reboot or after ten idle days. Polymux points sessions at a folder on
// disk that nothing clears; the Storage window lists it, and only what's ticked there is deleted.
// What sessions already have in /tmp is moved there while they run (moveScratch, below).
import { mkdirSync, statfsSync, lstatSync, renameSync, symlinkSync, rmSync } from 'node:fs';
import { readdir, lstat, rm, readlink, readFile, mkdir, rename, unlink } from 'node:fs/promises';
import { writeAtomic } from './atomic.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import './config.js'; // loads .env before the env read below

export const SCRATCH_ROOT = process.env.CLAUDE_CODE_TMPDIR || join(homedir(), '.local', 'state', 'polymux', 'scratch');
const LAYOUT = join(`claude-${process.getuid?.() ?? 0}`, 's'); // Claude Code's own, below either root
const PADS = join(SCRATCH_ROOT, LAYOUT);
const TMP_PADS = join('/tmp', LAYOUT);
const TMPFS = 0x01021994;
const fsTypeOf = (dir) => statfsSync(dir).type;
const stat = (p) => { try { return lstatSync(p, { bigint: true }); } catch { return null; } };

// Env for a session's launch line. TMPDIR is for the throwaway files of what sessions run (and of
// the other CLIs): off the RAM disk, but still the system's to clear (/var/tmp, after 30 days).
// `own`: the session's name, for a CLI that has no scratchpad of its own (ownTmp).
// A conversation resumed while its scratch is still in /tmp stays there until moveScratch gets to it.
export function scratchEnv(resume, { env = process.env, fsType = fsTypeOf, from = TMP_PADS, own } = {}) {
  let out = '';
  if (!env.CLAUDE_CODE_TMPDIR) {
    mkdirSync(SCRATCH_ROOT, { recursive: true, mode: 0o700 });
    const root = resume && stat(join(from, scratchName(resume)))?.isDirectory() ? '/tmp' : SCRATCH_ROOT;
    out += `CLAUDE_CODE_TMPDIR='${root.replace(/'/g, "'\\''")}' `;
  }
  if (tmpToDisk(env, fsType)) out += `TMPDIR=${(own && ownTmp(own)) || '/var/tmp'} `;
  return out;
}

// A temp folder for one session, made if it isn't there: Codex and agy keep no scratchpad, so this is
// how a session's files are told apart. Short on purpose: Chromium puts a socket in TMPDIR and won't
// start when its path passes 107 characters.
export function ownTmp(name) {
  const mine = (d) => { mkdirSync(d, { recursive: true, mode: 0o700 }); const s = lstatSync(d); return s.isDirectory() && s.uid === process.getuid(); };
  const root = `/var/tmp/polymux-${process.getuid()}`, dir = join(root, name);
  try { return mine(root) && mine(dir) ? dir : null; } catch { return null; } // anyone can write to /var/tmp
}

// Where a session's own scratch files can be: Claude's scratchpad, by conversation; the others' folder.
export const scratchDirs = (s) => (OWN_TMP.has(s.kind)
  ? [`/var/tmp/polymux-${process.getuid?.() ?? 0}/${s.name}`]
  : [s.swap?.main, s.liveSessionId, s.lastLive, s.resumedFrom].filter(Boolean)
    .flatMap((id) => [PADS, TMP_PADS].map((r) => join(r, scratchName(id), 'scratchpad'))));

// Whether sessions get /var/tmp as their temp folder: /tmp is in memory here and that one isn't.
export function tmpToDisk(env = process.env, fsType = fsTypeOf) {
  try { return !env.TMPDIR && fsType('/tmp') === TMPFS && fsType('/var/tmp') !== TMPFS; } catch { return false; } // no such folder here
}

// The folder name Claude Code gives a conversation's scratch: 12 digits from a hash of its id.
export const scratchName = (sessionId) =>
  (BigInt('0x' + createHash('sha256').update(sessionId).digest('hex').slice(0, 16)) % 10n ** 12n).toString().padStart(12, '0');

async function measure(dir) {
  let bytes = 0, mtime = 0;
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => [])) {
    if (e.isDirectory()) continue;
    const s = await lstat(join(e.parentPath, e.name)).catch(() => null);
    if (s) { bytes += s.size; mtime = Math.max(mtime, s.mtimeMs); }
  }
  return { sizeKb: Math.ceil(bytes / 1024), mtime };
}

// Every scratch folder with files in it, biggest first.
export async function listScratch() {
  const out = [];
  for (const name of await readdir(PADS).catch(() => [])) {
    if (!/^\d{12}$/.test(name)) continue;
    const m = await measure(join(PADS, name));
    if (m.mtime) out.push({ name, ...m });
  }
  return out.sort((a, b) => b.sizeKb - a.sizeKb);
}

export async function deleteScratch(names, protectedIds, result, from = TMP_PADS) {
  const inUse = new Set([...protectedIds].map(scratchName));
  for (const name of names) {
    if (!/^\d{12}$/.test(name)) { result.errors.push(`${name}: invalid name`); continue; }
    if (inUse.has(name)) { result.errors.push(`${name}: session is running`); continue; }
    try {
      const { sizeKb } = await measure(join(PADS, name));
      await rm(join(PADS, name), { recursive: true });
      if (stat(join(from, name))?.isSymbolicLink()) await unlink(join(from, name)); // a dangling one would break a resume
      result.deleted += 1; result.freedKb += sizeKb;
    } catch (e) { result.errors.push(`${name}: ${e.code || e.message}`); }
  }
}

// ---- moving scratch off the RAM disk, under running sessions ----
// Copy a folder to disk while its session works, then, in a moment when the session is idle and no
// process is in the folder, put a link to the copy in its place: every old path keeps working. The
// RAM copy goes only once each of its files is on disk.
const MIN_FREE = 10 * 2 ** 30; // leave the disk this much

// Everything under dir: relative path -> lstat.
async function walk(dir) {
  const out = new Map();
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    const p = join(e.parentPath, e.name), s = await lstat(p, { bigint: true }).catch(() => null);
    if (s && !s.isSocket()) out.set(p.slice(dir.length + 1), s);
  }
  return out;
}
const same = (a, b) => !!b && (a.isDirectory() ? b.isDirectory() : (a.mode === b.mode && a.size === b.size && a.mtimeNs === b.mtimeNs));
// GNU cp, for links, modes and sparse files; idle priority, so it waits for everyone else's disk use.
const cp = (...args) => new Promise((res) => execFile('nice', ['-n', '19', 'ionice', '-c', '3', 'cp', '-a', ...args], (err) => res(!err)));

// Make `copy` an exact copy of `src`; true when it is one. A file cut short by a restart differs,
// so it is copied again.
async function mirror(src, copy) {
  await mkdir(copy, { recursive: true, mode: 0o700 });
  const a = await walk(src);
  for (const [p, s] of await walk(copy)) if (!same(s, a.get(p))) await rm(join(copy, p), { recursive: true, force: true });
  await cp('-u', `${src}/.`, copy); // its exit code says less than the comparison
  const [now, b] = [await walk(src), await walk(copy)];
  return [...now].every(([p, s]) => same(s, b.get(p)));
}

// The scratch folders (names) some process works in: its cwd or program is there, a file open, or a
// socket bound. Only this user's processes can be read, and only they can be in there.
async function foldersInUse(from) {
  const used = new Set();
  const see = (t) => { if (t?.startsWith(`${from}/`)) used.add(t.slice(from.length + 1).split('/')[0]); };
  for (const pid of (await readdir('/proc')).filter((p) => /^\d+$/.test(p))) {
    const fds = await readdir(`/proc/${pid}/fd`).catch(() => null);
    if (!fds) continue;
    for (const l of ['cwd', 'exe', ...fds.map((f) => `fd/${f}`)]) see(await readlink(`/proc/${pid}/${l}`).catch(() => ''));
  }
  for (const l of (await readFile('/proc/net/unix', 'utf8').catch(() => '')).split('\n')) see(l.split(' ').at(-1));
  return used;
}

// The RAM copy left by a move: save what was still written to it (or what a second folder of the
// same name had), then free it.
async function settle(name, from, to) {
  const old = join(from, `.${name}.old`), dest = join(to, name);
  if (!stat(join(from, name))) symlinkSync(dest, join(from, name)); // stopped between the two renames
  for (const [p, s] of await walk(old)) {
    const d = stat(join(dest, p));
    if (d && (s.isDirectory() || same(s, d) || d.mtimeNs > s.mtimeNs)) continue;
    if (s.isDirectory()) { await mkdir(join(dest, p), { recursive: true }); continue; }
    const tmp = join(dest, `${p}.polymux-move`);
    await mkdir(dirname(tmp), { recursive: true });
    if (!await cp('-T', join(old, p), tmp)) throw new Error(`could not copy ${p}`);
    await rename(tmp, join(dest, p));
  }
  if ((await foldersInUse(from)).has(`.${name}.old`)) return; // next time
  await rm(old, { recursive: true });
}

// One pass. `ready(name)`: may this folder be swapped right now? Returns what was moved.
export async function moveScratch(ready, { from = TMP_PADS, to = PADS, minFree = MIN_FREE } = {}) {
  const moved = [];
  await mkdir(to, { recursive: true, mode: 0o700 });
  for (const entry of await readdir(from).catch(() => [])) {
    try {
      const left = /^\.(\d{12})\.old$/.exec(entry)?.[1];
      if (left) { await settle(left, from, to); continue; }
      const src = join(from, entry), copy = join(to, `.${entry}.copy`), dest = join(to, entry);
      if (!/^\d{12}$/.test(entry) || !stat(src)?.isDirectory() || stat(join(from, `.${entry}.old`))) continue;
      const { sizeKb, mtime } = await measure(src);
      if (!mtime) continue; // nothing in it
      const free = statfsSync(to);
      if (free.bavail * free.bsize - sizeKb * 1024 < minFree) continue;
      // A busy session's folder is copied once, ahead of time, so its idle moment needs only the changes.
      if (!await ready(entry) && stat(copy)) continue;
      const known = stat(dest); // a second folder for this conversation: settle() merges the two
      if (!known && !await mirror(src, copy)) continue;
      if ((await foldersInUse(from)).has(entry) || !await ready(entry)) continue; // the scan takes a second: ask last
      // From here to the last rename nothing else runs in this process: microseconds.
      if (!known) renameSync(copy, dest);
      const link = join(from, `.${entry}.link`);
      rmSync(link, { force: true });
      symlinkSync(dest, link);
      renameSync(src, join(from, `.${entry}.old`));
      renameSync(link, src);
      moved.push({ name: entry, sizeKb });
      await settle(entry, from, to);
    } catch (e) { console.warn(`[polymux] scratch ${entry}: ${e.message}`); }
  }
  return moved;
}

// Put back the /tmp link of an open conversation: a reboot or the system's cleanup takes it, and the
// conversation still names files by that path.
export function relink(sessionId, { from = TMP_PADS, to = PADS } = {}) {
  const name = scratchName(sessionId);
  if (!stat(join(to, name)) || stat(join(from, name)) || stat(join(from, `.${name}.old`))) return;
  mkdirSync(from, { recursive: true, mode: 0o700 });
  symlinkSync(join(to, name), join(from, name));
}

async function openElsewhere(name) {
  const dir = join(homedir(), '.claude', 'sessions'); // Claude Code's registry of running ones, <pid>.json
  for (const f of await readdir(dir).catch(() => [])) {
    if (!stat(`/proc/${parseInt(f, 10)}`)) continue;
    const id = await readFile(join(dir, f), 'utf8').then((t) => JSON.parse(t).sessionId, () => null);
    if (id && scratchName(id) === name) return true;
  }
  return false;
}

// `sessions()`: the open sessions. `idle(s)`: is it between turns, asked right before a swap?
export function startScratchMover(sessions, idle) {
  try { if (process.env.CLAUDE_CODE_TMPDIR || fsTypeOf('/tmp') !== TMPFS) return; } catch { return; }
  mkdirSync(PADS, { recursive: true, mode: 0o700 });
  if (fsTypeOf(PADS) === TMPFS) return;
  const ready = async (name) => {
    const s = (await sessions()).find((x) => [x.liveSessionId, x.lastLive, x.resumedFrom].some((id) => id && scratchName(id) === name));
    // Through a link, Claude Code asks before it reads or writes scratch, except in these two modes.
    if (s) return s.exited || (/^(auto|bypassPermissions)$/.test(s.mode) && await idle(s));
    if (await openElsewhere(name)) return false; // a Claude Code outside Polymux: its mode isn't known
    return Date.now() - (await measure(join(TMP_PADS, name))).mtime > 3_600_000;
  };
  let running = false;
  const pass = async () => {
    if (running) return;
    running = true;
    try {
      for (const id of (await sessions()).map((s) => s.liveSessionId)) if (id) try { relink(id); } catch { /* next pass */ }
      for (const m of await moveScratch(ready)) console.log(`[polymux] moved scratch ${m.name} (${Math.round(m.sizeKb / 1024)} MB) from the RAM disk to disk`);
    } catch (e) { console.warn(`[polymux] scratch: ${e.message}`); } finally { running = false; }
  };
  setInterval(pass, 120_000).unref();
}

// ---- asking sessions to clean up ----
// The request goes in with the user's next message (server.js, /api/turn-hook), never as a turn of
// its own: that would make an idle session read its whole conversation again, some ten times the
// cost of the one step this adds to a turn that runs anyway. Asked again only after a day, and only
// when the folder has grown as much again. Nothing is asked when the plan is nearly used up.
const ASK_KB = 500 * 1024, ASK_EVERY = 24 * 3_600_000, PLAN_TIGHT = 0.8;
const ASKED = join(SCRATCH_ROOT, 'asked.json');
const gb = (kb) => (kb < 1024 * 1024 ? `${Math.round(kb / 1024)} MB` : `${(kb / 1024 / 1024).toFixed(1)} GB`);
export const OWN_TMP = new Set(['codex', 'agy']); // the CLIs without a scratchpad
const requests = new Map(); // conversation id -> { text, sizeKb }
let asked = null; // conversation id -> { at, sizeKb }

// The request for one folder, or null when there is nothing worth asking.
export async function cleanupRequest(pad, last, now = Date.now(), what = 'your scratchpad') {
  const items = [];
  for (const e of await readdir(pad, { withFileTypes: true }).catch(() => [])) {
    const p = join(pad, e.name);
    const sizeKb = e.isDirectory() ? (await measure(p)).sizeKb : Math.ceil(Number(stat(p)?.size ?? 0) / 1024);
    items.push({ name: e.name + (e.isDirectory() ? '/' : ''), sizeKb });
  }
  const sizeKb = items.reduce((n, i) => n + i.sizeKb, 0);
  if (last) last.sizeKb = Math.min(last.sizeKb, sizeKb); // it cleaned up: count growth from there
  if (sizeKb < (last?.sizeKb ?? 0) + ASK_KB || now - (last?.at ?? 0) < ASK_EVERY) return null;
  const big = items.sort((a, b) => b.sizeKb - a.sizeKb).slice(0, 5).map((i) => `${JSON.stringify(i.name)} ${gb(i.sizeKb)}`).join(', ');
  return { sizeKb, text: `Automatic note from Polymux, not from the user: ${what} holds ${gb(sizeKb)} (biggest: ${big}). Do the user's request first, as if this note weren't here. Once it's done, if you know of files there that you made and can make again (frames, renders, caches, copies, build output), delete them in one command. Keep results, anything the user may want, anything still in use, and anything you aren't sure about. Don't go looking through files to decide; if nothing is clearly disposable, leave it all. Mention it in one short line at most.` };
}

// What to add to this conversation's message, once.
export function takeCleanupRequest(sessionId) {
  const r = requests.get(sessionId);
  if (!r) return null;
  requests.delete(sessionId);
  asked[sessionId] = { at: Date.now(), sizeKb: r.sizeKb };
  writeAtomic(ASKED, JSON.stringify(asked)).catch(() => {}); // lost: it's asked once more
  return r.text;
}

// `plan(kind)`: that CLI's plan windows, [{ used: 0-1 }], or null when unknown or it has none. Sizes are
// taken ahead of time, so a message never waits for them.
export function startCleanupRequests(sessions, plan) {
  const pass = async () => {
    asked ??= await readFile(ASKED, 'utf8').then(JSON.parse).catch(() => ({}));
    const next = new Map();
    for (const s of await sessions()) {
      const id = s.liveSessionId, kind = s.kind || 'claude';
      if (!id) continue;
      let r;
      if (OWN_TMP.has(kind)) {
        const dir = tmpToDisk() && ownTmp(s.name); // also puts it back, should the system have cleared it away
        r = dir && await cleanupRequest(dir, asked[id], Date.now(), `this session's temporary folder ${dir}`);
      } else {
        const name = scratchName(id), dir = stat(join(PADS, name)) ? PADS : TMP_PADS;
        r = await cleanupRequest(join(dir, name, 'scratchpad'), asked[id]);
      }
      if (r && !(await plan(kind).catch(() => null))?.some((w) => w.used >= PLAN_TIGHT)) next.set(id, r);
    }
    requests.clear();
    for (const [id, r] of next) requests.set(id, r);
  };
  const run = () => pass().catch((e) => console.warn(`[polymux] scratch requests: ${e.message}`));
  setTimeout(run, 30_000).unref(); // after a restart's own rush
  setInterval(run, 600_000).unref();
}
