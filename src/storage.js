import { readdir, stat, unlink, statfs } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import './config.js'; // loads .env and the old CCDECK_* names before the env reads below
import { findTranscriptFile, isSessionId } from './graph.js';
import { transcriptMeta } from './history.js';
import { listScratch, deleteScratch, scratchName, SCRATCH_ROOT } from './scratch.js';

// App-owned artifact locations.
const HANDOFF_DIR = join(homedir(), '.claude', 'cc-deck', 'handoffs');
const CACHE_DIR = process.env.POLYMUX_CACHE_DIR || join(homedir(), '.cache', 'cc-deck');
const PROJECTS_DIR = join(homedir(), '.claude', 'projects');
const SESSION_ID_RE = /^[0-9a-fA-F-]{36}$/;

async function listFiles(dir) {
  let names;
  try { names = await readdir(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    const f = join(dir, name);
    const s = await stat(f).catch(() => null);
    if (s && s.isFile()) out.push({ name, sizeKb: Math.round(s.size / 1024), mtime: s.mtimeMs });
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

// All Claude transcripts on disk, grouped by project directory — including ones
// the History tab hides (e.g. POLYMUX_EXCLUDE_DIRS), so the hub can purge junk
// like headless /tmp runs. Deletion keys off the exact sessionId, never the cwd label.
async function listTranscripts() {
  let dirs;
  try { dirs = await readdir(PROJECTS_DIR, { withFileTypes: true }); } catch { return []; }
  const groups = [];
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = join(PROJECTS_DIR, d.name);
    let names;
    try { names = await readdir(dir); } catch { continue; }
    const items = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const id = name.slice(0, -6);
      if (!SESSION_ID_RE.test(id)) continue;
      const s = await stat(join(dir, name)).catch(() => null);
      if (s && s.isFile()) items.push({ sessionId: id, sizeKb: Math.round(s.size / 1024), mtime: s.mtimeMs });
    }
    if (!items.length) continue;
    items.sort((a, b) => b.mtime - a.mtime);
    groups.push({
      encoded: d.name,
      // The real cwd from the newest transcript; the dir-name decode is lossy ('-' becomes '/').
      cwd: (await transcriptMeta(join(dir, `${items[0].sessionId}.jsonl`)).catch(() => null))?.cwd || '/' + d.name.replace(/^-/, '').replace(/-/g, '/'),
      count: items.length,
      sizeKb: items.reduce((n, x) => n + x.sizeKb, 0),
      items,
    });
  }
  groups.sort((a, b) => b.sizeKb - a.sizeKb);
  return groups;
}

// Everything the hub manages: Polymux's own artifacts (handoffs, caches) plus all
// Claude transcripts grouped by directory.
export async function listArtifacts() {
  const [handoffs, caches, transcripts, fsu, scratch] = await Promise.all([
    listFiles(HANDOFF_DIR), listFiles(CACHE_DIR), listTranscripts(), statfs(homedir()).catch(() => null), listScratch(),
  ]);
  // Whose scratch is it? The folder name comes from the conversation's id.
  const owner = new Map(transcripts.flatMap((g) => g.items.map((x) => [scratchName(x.sessionId), { id: x.sessionId, dir: g.encoded }])));
  for (const f of scratch) {
    const o = owner.get(f.name);
    if (!o) continue;
    f.sessionId = o.id;
    f.title = (await transcriptMeta(join(PROJECTS_DIR, o.dir, `${o.id}.jsonl`)).catch(() => null))?.title || '';
  }
  const sum = (a) => a.reduce((n, x) => n + x.sizeKb, 0);
  const tKb = transcripts.reduce((n, g) => n + g.sizeKb, 0);
  const tCount = transcripts.reduce((n, g) => n + g.count, 0);
  return {
    handoffs, caches, transcripts, scratch,
    dirs: { handoffs: HANDOFF_DIR, caches: CACHE_DIR, scratch: SCRATCH_ROOT },
    totals: { handoffsKb: sum(handoffs), cachesKb: sum(caches), scratchKb: sum(scratch), transcriptsKb: tKb, transcriptCount: tCount },
    // df-style used/total of HOME's filesystem. In the hosted VM HOME is /data, so this is the honest
    // "disk used" for systems /account — the host's view of the VM disk file never shrinks on delete.
    disk: fsu && { total: fsu.blocks * fsu.bsize, used: (fsu.blocks - fsu.bfree) * fsu.bsize },
  };
}

// Delete a single basename within a fixed dir (no path traversal).
async function unlinkIn(dir, name, result) {
  const base = basename(name || '');
  if (!base || base !== name) { result.errors.push(`${name}: invalid name`); return; }
  const f = join(dir, base);
  try {
    const s = await stat(f);
    await unlink(f);
    result.deleted += 1; result.freedKb += Math.round(s.size / 1024);
  } catch (e) { result.errors.push(`${name}: ${e.code || e.message}`); }
}

// Selectively delete chosen artifacts. `protectedIds` = session ids that are
// currently running (their transcripts are refused to avoid corrupting a live
// session). Everything is explicit/opt-in — nothing is deleted that wasn't named.
export async function deleteArtifacts({ handoffs = [], caches = [], transcripts = [], scratch = [] }, protectedIds = new Set()) {
  const result = { deleted: 0, freedKb: 0, errors: [] };
  for (const n of handoffs) await unlinkIn(HANDOFF_DIR, n, result);
  for (const n of caches) await unlinkIn(CACHE_DIR, n, result);
  await deleteScratch(scratch, protectedIds, result);
  for (const id of transcripts) {
    if (!isSessionId(id)) { result.errors.push(`${id}: invalid id`); continue; }
    if (protectedIds.has(id)) { result.errors.push(`${id}: session is running`); continue; }
    const f = await findTranscriptFile(id);
    if (!f) { result.errors.push(`${id}: not found`); continue; }
    try {
      const s = await stat(f);
      await unlink(f);
      result.deleted += 1; result.freedKb += Math.round(s.size / 1024);
    } catch (e) { result.errors.push(`${id}: ${e.code || e.message}`); }
  }
  return result;
}
