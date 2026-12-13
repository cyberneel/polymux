// "External notes": summaries pushed back into a Polymux session from an outside
// chat (via the MCP save_session_summary tool). They surface when the user next
// opens/resumes that session, so the session becomes aware of what happened
// elsewhere. Provider-agnostic: keyed by the session's CLI id — a Claude/Codex
// transcript UUID or an agy conversation id (any provider can leave/receive one).
// A pending note is `<sessionId>~<ts>.md`; once delivered it's renamed to
// `.md.done` (the file stays so the CLI can Read it, but it won't be injected
// again). The `~` delimiter is outside every id charset, so ids that contain
// `-`/`.`/`:`/`_` (agy) still parse unambiguously.
import { mkdir, writeFile, readdir, rename, readFile, stat, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { listSessions } from './tmux.js';

const NOTES_DIR = join(homedir(), '.claude', 'cc-deck', 'notes');
// A session's CLI conversation id — a UUID for every provider we support (Claude,
// Codex, agy all use UUIDs). FULL UUID only: the old `{8,128}` shape accepted a
// caller's TRUNCATED id (e.g. a UUID's first 8 chars) and wrote a note that never
// matched any full-id session — a silent orphan the user never saw. Rejecting
// non-UUIDs makes such a mistake fail loudly instead.
const SESSION_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// The per-note token (base-36 timestamp) — the `<ts>` in `<sessionId>~<ts>.md`.
// Restricted so a note id from the client can't escape NOTES_DIR.
const NOTE_TOKEN_RE = /^[A-Za-z0-9]{1,32}$/;

// `from`: the Polymux session (tmux name) that wrote the note. It sits on line 2, above anything
// the author wrote, and is only ever read from there, so a summary can't claim another author.
const FROM_RE = /^<!-- polymux-from: ([\w.-]{1,64}) -->$/;
const noteBody = (summary, source, from) =>
  `# External update from ${source.replace(/[\r\n]+/g, ' ')}\n${from ? `<!-- polymux-from: ${from} -->\n` : ''}\n_Saved via Polymux MCP. This summarizes work that happened outside this session._\n\n${summary}\n`;

// A buggy caller sometimes passes a TRUNCATED id (a UUID's first segment, e.g.
// "0417a662"). Rather than orphan it (invisible) or hard-reject it (lost), expand
// it to the full id when it's a prefix of exactly one running session's lineage
// (its live id / @ccdeck_resume). Ambiguous or no match → null (caller errors).
async function expandSessionId(id) {
  if (!id) return null;
  let sessions;
  try { sessions = await listSessions(); } catch { return null; }
  const full = new Set();
  for (const s of sessions) { if (s.resumedFrom) full.add(s.resumedFrom); if (s.liveSessionId) full.add(s.liveSessionId); }
  const hits = [...full].filter((f) => f === id || f.startsWith(id));
  return hits.length === 1 ? hits[0] : null;
}

export async function addNote(sessionId, summary, source = 'an outside Claude chat', from = '') {
  let id = sessionId;
  if (!SESSION_ID_RE.test(id)) {
    id = await expandSessionId(String(sessionId || '')); // recover a truncated id if unambiguous
    if (!id) { const e = new Error('invalid or ambiguous session id — pass the full session UUID or an exact title'); e.statusCode = 400; throw e; }
  }
  await mkdir(NOTES_DIR, { recursive: true });
  const file = join(NOTES_DIR, `${id}~${Date.now().toString(36)}.md`);
  await writeFile(file, noteBody(summary, source, from));
  return file;
}

// Path to one pending note, with both parts validated so a crafted id can't
// traverse out of NOTES_DIR. Throws 400 on a bad id.
function pendingNoteFile(sessionId, id) {
  if (!SESSION_ID_RE.test(sessionId) || !NOTE_TOKEN_RE.test(id)) {
    const e = new Error('invalid note id'); e.statusCode = 400; throw e;
  }
  return join(NOTES_DIR, `${sessionId}~${id}.md`);
}

// Delete a single pending note (user chose to drop it before it's delivered).
export async function deleteNote(sessionId, id) {
  try { await unlink(pendingNoteFile(sessionId, id)); }
  catch (e) { if (e.code !== 'ENOENT') throw e; } // already gone → idempotent
}

// Rewrite a single pending note's contents verbatim (user tweaked it before
// delivery). Written as-is — the note file is what the session reads on delivery,
// so WYSIWYG here, no re-wrapping.
export async function editNote(sessionId, id, content) {
  const file = pendingNoteFile(sessionId, id);
  await stat(file); // 404 if it was already delivered/deleted
  await writeFile(file, content.endsWith('\n') ? content : content + '\n');
}

async function listFiles() {
  try { return await readdir(NOTES_DIR); } catch { return []; }
}

// Pending (not-yet-delivered) note files for a session.
export async function listPending(sessionId) {
  if (!SESSION_ID_RE.test(sessionId)) return [];
  const names = await listFiles();
  return names.filter((n) => n.startsWith(`${sessionId}~`) && n.endsWith('.md')).map((n) => join(NOTES_DIR, n));
}

const MAX_DATE_MS = 8.64e15; // largest value a JS Date accepts

// Read pending note contents for a session (for the viewer), newest first.
export async function readPending(sessionId) {
  const files = await listPending(sessionId);
  const out = [];
  for (const f of files) {
    const base = basename(f);
    const id = base.slice(sessionId.length + 1, -3); // the `<ts>` token — addresses this note for edit/delete
    const ms = parseInt(id, 36);
    let text = '';
    try { text = await readFile(f, 'utf8'); } catch { continue; }
    // The ts is base-36 (addNote writes Date.now().toString(36)); if a filename
    // doesn't conform, fall back to the file's mtime so it never shows "invalid time".
    let savedAt = null;
    if (Number.isFinite(ms) && ms > 0 && ms < MAX_DATE_MS) savedAt = new Date(ms).toISOString();
    else { try { savedAt = (await stat(f)).mtime.toISOString(); } catch { /* leave null */ } }
    out.push({ sessionId, id, savedAt, from: (text.split('\n', 2)[1] || '').match(FROM_RE)?.[1] || '', text });
  }
  out.sort((a, b) => (b.savedAt || '').localeCompare(a.savedAt || ''));
  return out;
}

// A Polymux session's Claude id can change (resume/fork/reboot recreate it);
// resumedFrom (the @ccdeck_resume tmux option) is the stable anchor. Match notes
// across the whole lineage so they don't get orphaned when the live id changes.
const uniq = (ids) => [...new Set(ids.filter(Boolean))];
export function countNotes(counts, ids) { return uniq(ids).reduce((n, id) => n + (counts.get(id) || 0), 0); }
export async function readPendingMany(ids) {
  const out = (await Promise.all(uniq(ids).map(readPending))).flat();
  return out.sort((a, b) => (b.savedAt || '').localeCompare(a.savedAt || ''));
}
export async function consumeNotesSeedMany(ids) {
  const seeds = (await Promise.all(uniq(ids).map(consumeNotesSeed))).filter(Boolean);
  return seeds.length ? seeds.join('\n') : null;
}

// Count of pending notes per session (one readdir), for badges.
export async function pendingCounts() {
  const counts = new Map();
  for (const n of await listFiles()) {
    if (!n.endsWith('.md')) continue;
    const m = n.match(/^([A-Za-z0-9._:-]{8,128})~/);
    if (m) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  return counts;
}

// Mark files delivered (rename .md -> .md.done). Returns the new paths (still
// readable by Claude). Prevents re-injection on the next open.
export async function markDelivered(files) {
  const out = [];
  for (const f of files) {
    const done = `${f}.done`;
    try { await rename(f, done); out.push(done); } catch { out.push(f); }
  }
  return out;
}

// The session read these notes itself (pending_notes): mark them delivered so a resume doesn't type them in again.
export const markRead = async (notes) => markDelivered(notes.map((n) => pendingNoteFile(n.sessionId, n.id)));

// Build a one-line seed instruction pointing Claude at the delivered note files.
export function notesSeedFrom(files) {
  if (!files.length) return null;
  return `Heads up — since you last worked here, related chats saved ${files.length > 1 ? 'updates' : 'an update'}. Read ${files.length > 1 ? 'these files' : 'this file'} and factor ${files.length > 1 ? 'them' : 'it'} in: ${files.join(' ')}`;
}

// Consume all pending notes for a session: mark delivered + return the seed line.
export async function consumeNotesSeed(sessionId) {
  const pending = await listPending(sessionId);
  if (!pending.length) return null;
  const delivered = await markDelivered(pending);
  return notesSeedFrom(delivered);
}
