// Files a session sent the user, so Friday can show them with the round they belong to. Any CLI sends
// with polymux's send_file, noted here; Claude's own SendUserFile does the same, read off its transcript.
import { open, readFile, mkdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { writeAtomic } from './atomic.js';
import { runsClaude } from './providers/index.js';
import { findTranscriptFile, isSessionId } from './graph.js';
import { redact } from './redact.js';

const FILE = join(homedir(), '.claude', 'cc-deck', 'sent-files.json');
const KEEP = 300; // sends, over all sessions: Friday picks a round up within minutes
const load = () => readFile(FILE, 'utf8').then(JSON.parse).catch(() => []);

let writing = Promise.resolve(); // one read-change-write at a time
// Note files a session (its tmux name) sent. Returns the paths that aren't there, which aren't noted.
export async function sendFiles(session, dir, files, caption = '') {
  const missing = [], found = [];
  for (const f of files) {
    const path = resolve(dir, f.replace(/^~\//, `${homedir()}/`));
    (await stat(path).then((s) => s.isFile(), () => false) ? found : missing).push(path);
  }
  if (found.length) {
    writing = writing.catch(() => {}).then(async () => {
      await mkdir(dirname(FILE), { recursive: true });
      const all = [...await load(), { session, at: Date.now(), files: found, caption }].slice(-KEEP);
      await writeAtomic(FILE, JSON.stringify(all), { mode: 0o600 });
    });
    await writing;
  }
  return missing;
}

// Claude's SendUserFile calls after `since` (ms), oldest first. Reads back from the end of the
// transcript, further only while the round began before what was read.
// ponytail: a round that wrote over 64 MB of transcript loses its earliest sends.
export async function claudeSent(file, since = 0, step = 4 << 20) {
  const { size } = await stat(file);
  let lines = [];
  for (let n = step; ; n *= 4) {
    const from = Math.max(0, size - n), fh = await open(file, 'r');
    try {
      const buf = Buffer.alloc(size - from);
      await fh.read(buf, 0, buf.length, from);
      lines = buf.toString('utf8').split('\n').slice(from ? 1 : 0); // the first is cut in half
    } finally { await fh.close(); }
    const first = lines.map((l) => /"timestamp":"([^"]+)"/.exec(l)?.[1]).find(Boolean);
    if (!from || n >= step * 16 || (first && Date.parse(first) <= since)) break;
  }
  const out = [], failed = new Set();
  for (const line of lines) {
    if (!line.includes('SendUserFile') && !(out.length && line.includes('"is_error":true'))) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.isSidechain || !Array.isArray(e.message?.content)) continue;
    for (const p of e.message.content) {
      if (p?.type === 'tool_result' && p.is_error) failed.add(p.tool_use_id);
      if (e.type !== 'assistant' || p?.type !== 'tool_use' || p.name !== 'SendUserFile') continue;
      const files = (Array.isArray(p.input?.files) ? p.input.files : []).filter((f) => typeof f === 'string' && f);
      const at = Date.parse(e.timestamp);
      if (files.length && at > since) out.push({ id: p.id, at, files: files.map((f) => resolve(e.cwd || '/', f)), caption: String(p.input.caption || '') });
    }
  }
  return out.filter((s) => !failed.has(s.id));
}

// Everything a session sent after `since` (ms), in order: [{ path, caption, at }].
export async function sentFiles(session, transcript, since = 0) {
  const own = (await load()).filter((s) => s.session === session && s.at > since);
  const claude = transcript ? await claudeSent(transcript, since).catch(() => []) : [];
  return [...own, ...claude].sort((a, b) => a.at - b.at)
    .flatMap((s) => s.files.map((path) => ({ path, caption: s.caption, at: s.at })));
}

// The same for a running session, as liveSessions lists it; captions masked.
export async function sentBy(s, since = 0) {
  const id = s.swap?.main || s.liveSessionId || s.resumedFrom;
  const transcript = runsClaude(s.kind) && isSessionId(id) ? await findTranscriptFile(id, s.dir) : null;
  return (await sentFiles(s.name, transcript, since)).map((f) => ({ ...f, caption: redact(f.caption) }));
}
