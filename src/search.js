// Finds a Deep Session by what was said in it: only the user's and the assistant's own words, never tool
// output or files that were read. A worker keeps them in a full text index (node:sqlite, FTS5) in the
// cache folder, secrets masked first, and reads only what a transcript grew by since the last search.
// Why an index: over 871 transcripts (12.9 GB) ripgrep took 429 s. What was said is 26 MB of that:
// indexed once in 5 minutes, in the background, and then most searches add under 150 ms to the list.
// ponytail: 3 typed letters or more, each word matched from its start. Text without spaces (Chinese,
// Japanese) is found only by how a run of it starts; FTS5's trigram tokenizer would fix that for a
// larger index.
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { everySession } from './history.js';
import { isNoise } from './graph.js';
import { codex } from './providers/codex.js';
import { agy } from './providers/agy.js';
import { redact } from './redact.js';

const ROLE = 'polymux-search';
const DB_FILE = join(process.env.POLYMUX_CACHE_DIR || join(homedir(), '.cache', 'cc-deck'), 'search.db');
const NOTHING = { has: [], text: new Map(), left: 0 };
const sleep = (ms, v) => new Promise((r) => { setTimeout(r, ms, v); });

let worker = null, seq = 0;
const pending = new Map(); // id -> resolve
function ask(...args) {
  if (!worker) {
    const w = (worker = new Worker(new URL(import.meta.url), { workerData: ROLE }));
    const settle = (id, r) => { pending.get(id)?.(r); pending.delete(id); if (!pending.size) w.unref(); };
    w.on('message', ({ id, result }) => settle(id, result || NOTHING));
    w.on('error', () => {}); // seen in 'exit'
    w.on('exit', () => { if (worker === w) worker = null; for (const id of [...pending.keys()]) settle(id, NOTHING); });
  }
  const id = ++seq;
  worker.ref();
  return new Promise((resolve) => { pending.set(id, resolve); worker.postMessage({ id, args }); });
}

export const wordsOf = (query) => [...new Set(String(query || '').toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 8);

// Every past session, newest first, and which of `words` were said in it: { sessions, has: one Set of
// session ids per word (as the start of a word), text: id -> the text around the match, with \x02 and
// \x03 about each match, left: how many transcripts are still to be read }. `wait`: how long new text may hold it up.
export async function searchSaid(words, { wait = 250 } = {}) {
  const sessions = await everySession();
  const files = sessions.filter((s) => s.file).map((s) => ({ id: s.sessionId, kind: s.kind || 'claude', file: s.file, size: s.bytes }));
  // Under 3 letters nearly every session matches. Without node:sqlite (Node before 22.5) only titles are searched.
  const said = words.join('').length < 3 ? [] : words;
  const r = await Promise.race([ask(files, said, wait), sleep(wait + 2000, { ...NOTHING, left: 1 })]);
  return { sessions, ...r, has: words.map((_, i) => r.has[i] || new Set()) };
}

// What a list shows for `words`: every word in the title first, then every word said in the session.
export function matches(words, { sessions, has, text }) {
  const named = [], said = [], seen = new Set();
  for (const s of sessions) {
    if (seen.has(s.sessionId)) continue; // the same conversation in two folders: the newest
    seen.add(s.sessionId);
    if (words.every((w) => s.title.toLowerCase().includes(w))) named.push(s);
    else if (words.every((_, i) => has[i]?.has(s.sessionId))) said.push({ ...s, text: text.get(s.sessionId) });
  }
  return [...named, ...said];
}

// ---- in the worker ----
const VERSION = 1; // raise it when what is kept changes (extraction, masking): the index is made again
const CHUNK = Number(process.env.CCDECK_PARSE_CHUNK) || 8 << 20;
const MAX_TEXT = 200_000; // of one message
const PER_FILE = 2 ** 24; // rowid = file * PER_FILE + message, so one file's messages are a range
let db = null;

function openDb() {
  if (db && existsSync(DB_FILE)) return; // deleted in the Storage window: make it again
  close();
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  mkdirSync(dirname(DB_FILE), { recursive: true });
  if (!existsSync(DB_FILE)) writeFileSync(DB_FILE, '', { mode: 0o600 });
  db = new DatabaseSync(DB_FILE, { timeout: 3000 });
  // Nothing waits for the disk: a busy one held a search up for 2 s. Broken by a power cut, it is made again.
  db.exec('PRAGMA synchronous = OFF');
  const { user_version: v } = db.prepare('PRAGMA user_version').get();
  if (v === VERSION) return;
  if (v) { drop(); return openDb(); }
  db.exec(`PRAGMA secure_delete = ON; BEGIN;
    CREATE TABLE files (id INTEGER PRIMARY KEY, file TEXT UNIQUE, sid TEXT, kind TEXT, at INTEGER, n INTEGER);
    CREATE VIRTUAL TABLE said USING fts5(text, tokenize = "unicode61 remove_diacritics 2");
    INSERT INTO said(said, rank) VALUES ('secure-delete', 1);
    PRAGMA user_version = ${VERSION}; COMMIT`);
}
function close() { try { db?.close(); } catch { /* */ } db = null; }
function drop() { close(); for (const x of ['', '-journal']) rmSync(DB_FILE + x, { force: true }); }
const damaged = (e) => { if ([11, 26].includes(e.errcode & 255)) drop(); }; // made again at the next search

function forget(f) {
  db.prepare('DELETE FROM said WHERE rowid BETWEEN ? AND ?').run(f.id * PER_FILE, (f.id + 1) * PER_FILE - 1);
  db.prepare('DELETE FROM files WHERE id = ?').run(f.id);
}

// The words in one transcript line (a Buffer). Most of a transcript is tool output: skipped unparsed.
const TEXT = Buffer.from('"type":"text"'), PLAIN = Buffer.from('"content":"'), USER = Buffer.from('"type":"user"');
function claudeSaid(line) {
  if (!line.includes(TEXT) && !(line.includes(USER) && line.includes(PLAIN))) return '';
  let o; try { o = JSON.parse(line.toString('utf8')); } catch { return ''; }
  if ((o.type !== 'user' && o.type !== 'assistant') || o.isSidechain || o.isMeta || o.isCompactSummary) return '';
  const c = o.message?.content;
  const t = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n') : '';
  return isNoise(t) || /^\s*<task-notification/.test(t) ? '' : t;
}
const SAID = {
  claude: (lines) => lines.map(claudeSaid),
  codex: (lines) => codex.messages(lines.map(String)).map((m) => m.text),
  agy: (lines) => agy.messages(lines.map(String)).map((m) => m.text),
};

// Add what `s` grew by. Transcripts are only appended to; one that shrank is read again from the start.
async function read(s) {
  let f = db.prepare('SELECT * FROM files WHERE file = ?').get(s.file);
  if (f && s.size < f.at) { forget(f); f = null; }
  f ??= { id: Number(db.prepare('INSERT INTO files (file, sid, kind, at, n) VALUES (?, ?, ?, 0, 0)').run(s.file, s.id, s.kind).lastInsertRowid), at: 0, n: 0 };
  const add = db.prepare('INSERT INTO said (rowid, text) VALUES (?, ?)'), done = db.prepare('UPDATE files SET at = ?, n = ? WHERE id = ?');
  const fh = await open(s.file, 'r');
  try {
    for (let size = CHUNK; f.at < s.size;) {
      const buf = Buffer.allocUnsafe(Math.min(size, s.size - f.at));
      const { bytesRead } = await fh.read(buf, 0, buf.length, f.at);
      const end = buf.subarray(0, bytesRead).lastIndexOf(10) + 1; // a line still being written waits
      if (!end) { if (bytesRead < size) break; size *= 2; continue; } // one line longer than the chunk
      const lines = [];
      for (let from = 0, to; from < end; from = to + 1) { to = buf.indexOf(10, from); lines.push(buf.subarray(from, to)); }
      db.exec('BEGIN');
      try {
        for (const t of SAID[s.kind]?.(lines) || []) if (t) add.run(f.id * PER_FILE + f.n++, redact(t.slice(0, MAX_TEXT)));
        done.run(f.at += end, f.n, f.id);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      size = CHUNK;
      await new Promise(setImmediate); // let a search in
    }
  } finally { await fh.close(); }
}

let syncing = null, left = 0;
async function sync(files) {
  const known = new Map(db.prepare('SELECT * FROM files').all().map((f) => [f.file, f]));
  const listed = new Set(files.map((s) => s.file)), kinds = new Set(files.map((s) => s.kind));
  // No session of a CLI at all is more likely a folder that can't be read just now: keep those. They are never shown.
  for (const f of known.values()) if (!listed.has(f.file) && kinds.has(f.kind)) forget(f);
  const more = (s) => { const at = known.get(s.file)?.at || 0; return s.size < at ? s.size : s.size - at; };
  // The least to read first: nearly every session is in within seconds, the few huge ones follow.
  const todo = files.filter((s) => s.size !== (known.get(s.file)?.at || 0)).sort((a, b) => more(a) - more(b));
  left = todo.length;
  for (const s of todo) {
    await read(s).catch((e) => { if (e.errcode) throw e; }); // gone meanwhile: the next search drops it
    left--;
  }
}

async function find(files, words, wait) {
  openDb();
  syncing ??= sync(files).catch(damaged).finally(() => { syncing = null; });
  await Promise.race([syncing, sleep(wait)]);
  const ids = new Map(db.prepare('SELECT id, sid FROM files').all().map((f) => [f.id, f.sid]));
  const term = (w) => (/[\p{L}\p{N}]/u.test(w) ? `"${w.replaceAll('"', '""')}"*` : null);
  const latest = db.prepare(`SELECT rowid / ${PER_FILE} f, max(rowid) r FROM said WHERE said MATCH ? GROUP BY 1`);
  const per = words.map((w) => { const t = term(w); return t ? latest.all(t) : []; });
  const terms = words.map(term).filter(Boolean), text = new Map();
  if (terms.length) {
    // The message to show: the last with every word in it, else the last with one of them.
    const row = new Map([...per.flat(), ...(terms.length > 1 ? latest.all(terms.join(' AND ')) : [])].map((x) => [x.f, x.r]));
    // `+rowid`: go through the matches once, not once for each row.
    for (const x of db.prepare(`SELECT rowid / ${PER_FILE} f, snippet(said, 0, char(2), char(3), '…', 24) t FROM said
      WHERE said MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`).all(terms.join(' OR '), JSON.stringify([...row.values()]))) text.set(ids.get(x.f), x.t);
  }
  return { has: per.map((rows) => new Set(rows.map((x) => ids.get(x.f)))), text, left };
}

if (workerData === ROLE) {
  parentPort.on('message', async ({ id, args }) => {
    let result = null;
    try { result = await find(...args); } catch (e) { damaged(e); }
    parentPort.postMessage({ id, result });
  });
}
