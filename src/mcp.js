// Polymux MCP server: exposes your past Deep Session transcripts as tools so
// another Claude (claude.ai web/mobile, Claude Code, etc.) can search them and
// pull relevant context. Reuses the transcript machinery from graph/handoff/history.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { readdir, readFile, stat, mkdir, writeFile, open } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from './config.js';
import { buildGraph, buildThread, isSessionId, findTranscriptFile } from './graph.js';
import { listHistory, isExcludedProjectDir, isHeadless, transcriptMeta } from './history.js';
import { summarize } from './handoff.js';
import { addNote, pendingCounts, countNotes, readPending, readPendingMany, consumeNotesSeed, consumeNotesSeedMany, markRead } from './notes.js';
import { sendText, listSessions, capturePane, answerPrompt, relayText, openMenu, waitState, killSession, seedResult } from './tmux.js';
import { startOrQueue, queued, cancelQueued } from './slots.js';
import { PROVIDER_KINDS, DEFAULT_KIND, getProvider, providerAvailable, isPlain, runsClaude } from './providers/index.js';
import { attachAgents, deckStatus } from './agents.js';
import { switching } from './swap.js';
import { listTabs, claimTab, releaseTab } from './browser.js';
import { proactiveSet } from './origin.js';
import { writeAtomic } from './atomic.js';
import { sendFiles, sentFiles } from './sent-files.js';
import { scratchDirs } from './scratch.js';

const exec = promisify(execFile);

// Callers (Friday, other agents) naturally refer to a session by the human TITLE
// they see, not its UUID — so these tools accept either. Resolve leniently: a valid
// id passes through; otherwise match a session TITLE (unique, case-insensitive:
// exact first, else a unique substring). Ambiguous/no match returns null so the
// caller gets one actionable error instead of looping on a hard reject.

// What a caller hears when its start had to wait for a slot (src/slots.js).
const FULL = (place) => `this deck is already running its limit of ${config.maxSessions}, so it starts by itself as soon as one closes (number ${place} in line) and reports back when it is done. Don't start it again.${config.capNote ? ` ${config.capNote}` : ''}`;

// RUNNING sessions with live status attached (best-effort).
async function liveSessions() {
  const sessions = await listSessions().catch(() => []);
  try { await attachAgents(sessions); } catch { /* */ }
  return sessions.filter((s) => !isPlain(s.kind)); // the user's own shells and editors: no agent types into one
}
// An active Deep Session by its tmux name, a Claude session id, or a unique title.
const findLive = (sessions, val) => sessions.find((x) => x.name === val)
  || (isSessionId(val)
    ? sessions.find((x) => x.liveSessionId === val || x.resumedFrom === val)
    : pickByTitle(sessions, (x) => x.title, val));
// Unique title match in `arr`, or null if zero / more than one.
function pickByTitle(arr, getTitle, q) {
  const lc = String(q || '').trim().toLowerCase();
  if (!lc) return null;
  const exact = arr.filter((x) => (getTitle(x) || '').toLowerCase() === lc);
  const cands = exact.length ? exact : arr.filter((x) => (getTitle(x) || '').toLowerCase().includes(lc));
  return cands.length === 1 ? cands[0] : null;
}
// "title=id" list of running sessions — for actionable error messages.
function liveHint(sessions) {
  return sessions.length ? sessions.map((s) => `"${s.title || s.name}"=${s.liveSessionId || s.resumedFrom || '(no id)'}`).join(', ') : 'none running';
}
// Resolve an id-or-title to a transcript session id (LIVE sessions first, then
// history). Used by the read/note tools, which operate on transcripts (live or past).
async function resolveTranscriptId(arg) {
  const val = String(arg || '').trim();
  if (isSessionId(val)) return val;
  const live = pickByTitle(await liveSessions(), (x) => x.title, val);
  if (live && (live.liveSessionId || live.resumedFrom)) return live.liveSessionId || live.resumedFrom;
  const hist = (await listHistory().catch(() => ({ sessions: [] }))).sessions || [];
  const h = pickByTitle(hist, (x) => x.title, val);
  return h ? h.sessionId : null;
}

// Reopen a past Claude Deep Session with its full conversation (resume_session, and a send to
// one the deck closed). origin 'proactive' lets it close again once its work is done (slots.js).
async function resumePast(session_id, prompt, origin) {
  try {
    const id = await resolveTranscriptId(session_id);
    if (!id) return `ERROR: no Deep Session matches "${session_id}". Pass a sessionId from search_sessions / list_recent_sessions, or an exact title.`;
    const running = (await liveSessions()).find((s) => s.liveSessionId === id || s.resumedFrom === id || s.parked?.main === id);
    if (running?.parked?.main === id) return redact(`"${running.title || running.name}" (${running.name}) holds it, parked in a background job — the user can switch it back with "↩ main" on the dashboard.`);
    if (running) return redact(`"${running.title || running.name}" is already running (${running.name}) — use send_to_session to talk to it.`);
    const dir = await resolveSessionCwd(id);
    if (!dir) return `ERROR: can't tell which folder Deep Session ${id} ran in.`;
    const { title } = await transcriptMeta(await findTranscriptFile(id)).catch(() => ({}));
    const seed = [await consumeNotesSeed(id), prompt].filter(Boolean).join('\n\n') || undefined;
    if (queued().some((q) => q.resume === id)) return redact(`"${title || id}" is already waiting for a slot on this deck; it resumes by itself when one opens.`);
    const { name, queued: place } = await startOrQueue({ dir, title, resume: id, seed, origin });
    if (place) return redact(`Queued Deep Session ${name} ("${title || id}") in ${dir}: ${FULL(place)}`);
    return redact(`Resumed Deep Session ${name} ("${title || id}") in ${dir}${prompt ? ' and typed your prompt into it' : ''}. It has its full conversation back.`);
  } catch (e) { return `ERROR: could not resume — ${e.message}`; }
}

// Resolve an id-or-title to the session's working directory: the cwd recorded in
// its transcript (works for live + past), falling back to a live session's tmux
// dir (for a just-booted session with no transcript yet). Absolute, or null.
async function resolveSessionCwd(arg) {
  const id = await resolveTranscriptId(arg);
  // Head+tail meta (cached), not buildGraph: a full parse just for the cwd took ~5s on big transcripts.
  if (id) { try { const m = await transcriptMeta(await findTranscriptFile(id)); if (m.cwd) return resolve(m.cwd); } catch { /* */ } }
  const sessions = await liveSessions();
  const val = String(arg || '').trim();
  const s = isSessionId(val)
    ? sessions.find((x) => x.liveSessionId === val || x.resumedFrom === val)
    : pickByTitle(sessions, (x) => x.title, val);
  return s && s.dir ? resolve(s.dir) : null;
}

// Files changed/created in the last 24h under `cwd` (deliverable-hunting for a
// non-git dir; git dirs use `git status` instead). ponytail: shell `find`, not a
// hand-rolled walk — it's on the box and does the prune + mtime filter in one call.
async function recentFiles(cwd) {
  try {
    // -prune, not -not -path: the latter still descends every node_modules/target tree
    // (18s on ~/Documents/github → hit the timeout → []); pruned it's <1s.
    const { stdout } = await exec('find', [cwd,
      '(', '-name', '.git', '-o', '-name', 'node_modules', '-o', '-name', 'target', '-o', '-name', 'dist',
      '-o', '-name', '.venv', '-o', '-name', '__pycache__', ')', '-prune',
      '-o', '-type', 'f', '-mmin', '-1440', '-print'],
      { timeout: 8000, maxBuffer: 1 << 20 });
    return stdout.split('\n').filter(Boolean)
      .map((p) => (p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p)).slice(0, 40);
  } catch { return []; }
}

const PROJECTS_DIR = join(homedir(), '.claude', 'projects');
const READ_CAP = 1_000_000; // bytes read per transcript when searching
// Any provider's resume-id shape (Claude/Codex UUID, agy id) — used so a note can
// be keyed to a Codex/agy session by its raw conversation id, not just a title.
const ANY_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

// Best-effort scrub of likely secrets before transcript text leaves the server.
export function redact(s) {
  if (!s) return s;
  return String(s)
    .replace(/-----BEGIN[\s\S]{0,80}?PRIVATE KEY-----[\s\S]*?-----END[\s\S]{0,80}?-----/g, '[REDACTED KEY BLOCK]')
    .replace(/\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9]{20,}\b/g, '[REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED JWT]')
    // KEY=VALUE where the key name looks secret
    .replace(/\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY)[A-Za-z0-9_]*)(\s*[:=]\s*)["']?[^\s"']{6,}/gi, '$1$2[REDACTED]')
    // long hex blobs (hashes/keys)
    .replace(/\b[A-Fa-f0-9]{40,}\b/g, '[REDACTED]');
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((p) => p && p.type === 'text' && p.text).map((p) => p.text).join('\n');
  return '';
}
function isNoise(t) {
  return /^\s*<(command-name|command-message|local-command|user-memory|system-reminder|bash-input|bash-stdout|bash-stderr)/.test(t) ||
    /^\s*Caveat: The messages below/.test(t) || /^\s*\[Request interrupted/.test(t) || !t.trim();
}

// Parse a transcript's readable text + metadata from raw JSONL text.
function parseTranscript(text) {
  let cwd = '', gitBranch = '', custom = null, ai = null, first = '';
  const chunks = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (!cwd && o.cwd) cwd = o.cwd;
    if (!gitBranch && o.gitBranch) gitBranch = o.gitBranch;
    if (o.type === 'custom-title' && o.customTitle) custom = o.customTitle;
    else if (o.type === 'ai-title' && o.aiTitle) ai = o.aiTitle;
    else if (o.customTitle) custom = o.customTitle;
    else if (o.aiTitle) ai = o.aiTitle;
    if ((o.type === 'user' || o.type === 'assistant') && !o.isSidechain && o.message) {
      const t = contentText(o.message.content);
      if (t && !isNoise(t)) { chunks.push(t); if (!first && o.type === 'user') first = t.replace(/\s+/g, ' ').trim().slice(0, 120); }
    }
  }
  return { cwd, gitBranch, title: custom || ai || first || '(untitled session)', body: chunks.join('\n') };
}

async function allTranscripts() {
  const out = [];
  let dirs;
  try { dirs = await readdir(PROJECTS_DIR, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory() || isExcludedProjectDir(d.name)) continue; // same POLYMUX_EXCLUDE_DIRS as History
    let names; try { names = await readdir(join(PROJECTS_DIR, d.name)); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const id = n.slice(0, -6);
      if (!isSessionId(id)) continue;
      const file = join(PROJECTS_DIR, d.name, n);
      const s = await stat(file).catch(() => null);
      if (s && s.isFile() && s.size >= 200 && !(await isHeadless(file, s))) out.push({ id, file, mtime: s.mtimeMs, size: s.size });
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

// Transcripts containing `word` (case-insensitive) via ripgrep — scanning all 1.5GB in
// JS took ~17s. null = rg unavailable (e.g. no ripgrep in the image) → caller scans all.
async function rgFiles(word) {
  try {
    const { stdout } = await exec('rg', ['-l', '-i', '-F', '--no-ignore', '--glob', '*.jsonl', '-e', word, PROJECTS_DIR], { timeout: 15000, maxBuffer: 8 << 20 });
    return new Set(stdout.split('\n').filter(Boolean));
  } catch (e) {
    return e.code === 1 ? new Set() : null; // exit 1 = no matches
  }
}

// First `n` bytes of a file without reading the rest (readFile().slice read it all).
async function readHead(file, n) {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.toString('utf8', 0, bytesRead);
  } finally { await fh.close(); }
}

// The title the user sees on the deck, by transcript id (RUNNING sessions only).
async function deckTitles() {
  const m = new Map();
  for (const s of await liveSessions()) for (const id of [s.liveSessionId, s.resumedFrom]) if (id && s.title) m.set(id, s.title);
  return m;
}

// Which of `cands` ({ title, has: Set of query words found in the transcript, mtime }) a search
// for `words` returns: the ones holding the MOST of the words (title or transcript), if that's at
// least half of them. Title hits first, then newest. A caller describes a session in its own
// words ("RTK base station survey-in"), so demanding every word found nothing.
export function rankSessions(words, cands) {
  // `w` starts a word of the title: "day" is not in "Friday".
  const named = (t, w) => {
    for (let i = t.indexOf(w); i >= 0; i = t.indexOf(w, i + 1)) if (i === 0 || !/[a-z0-9]/.test(t[i - 1])) return true;
    return false;
  };
  const scored = cands.map((c) => {
    const t = (c.title || '').toLowerCase();
    const inTitle = words.filter((w) => named(t, w));
    return { ...c, inTitle: inTitle.length, hit: words.filter((w) => inTitle.includes(w) || c.has.has(w)).length };
  });
  const best = Math.max(0, ...scored.map((c) => c.hit));
  if (best * 2 < words.length) return [];
  return scored.filter((c) => c.hit === best).sort((a, b) => b.inTitle - a.inTitle || b.mtime - a.mtime);
}

const TITLE_POOL = 40; // candidates whose own transcript title is read for ranking

export async function searchSessions(query, limit) {
  const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 8);
  if (!words.length) return [];
  // Sessions Friday started are searched too: they're the ones the user asks it about by name.
  const [files, deck, ...sets] = await Promise.all([allTranscripts(), deckTitles(), ...words.map(rgFiles)]);
  const rg = sets.every(Boolean);
  const heads = new Map(); // file → first READ_CAP bytes, read at most once
  const head = async (f) => {
    if (!heads.has(f.file)) heads.set(f.file, await readHead(f.file, READ_CAP).catch(() => ''));
    return heads.get(f.file);
  };
  const cands = [];
  for (const f of files) {
    // ripgrep sees the whole transcript; without it, the first READ_CAP bytes (the old scan).
    const lc = rg ? '' : (await head(f)).toLowerCase();
    const has = new Set(words.filter((w, i) => (rg ? sets[i].has(f.file) : lc.includes(w))));
    cands.push({ ...f, has, title: deck.get(f.id) || '' });
  }
  // ponytail: a past session's own title is read for the TITLE_POOL best only (deck titles
  // count for all); rank every title if an old, well-named session ever loses to newer noise.
  const pool = rankSessions(words, cands).slice(0, TITLE_POOL);
  for (const c of pool) {
    if (!c.title) c.title = (await transcriptMeta(c.file, { mtimeMs: c.mtime, size: c.size }).catch(() => ({}))).title || '';
  }
  const results = [];
  for (const c of rankSessions(words, pool).slice(0, limit)) {
    const meta = parseTranscript(await head(c));
    const hay = meta.body.toLowerCase();
    const at = words.map((w) => hay.indexOf(w)).find((i) => i >= 0) || 0;
    const snippet = redact(meta.body.slice(Math.max(0, at - 140), at + 220).replace(/\s+/g, ' ').trim());
    results.push({
      sessionId: c.id, title: redact(c.title || meta.title), cwd: meta.cwd, gitBranch: meta.gitBranch,
      lastModified: new Date(c.mtime).toISOString(), snippet,
    });
  }
  return results;
}

// `${sessionId}:${headId}` → summary text (see getContext). Loaded once at startup.
const SUMMARY_FILE = process.env.POLYMUX_SUMMARY_FILE || join(homedir(), '.claude', 'cc-deck', 'summaries.json');
const savedSummaries = readFile(SUMMARY_FILE, 'utf8').then(JSON.parse).catch(() => ({})); // missing/corrupt → cold
const inflightSummaries = new Map(); // same key → Promise, so concurrent asks share one claude -p

async function getContext(sessionId, format, maxChars, allowStale = false) {
  // The deck title ("lhrdash → lhre-2027 prod migration") is the name the user knows; the
  // transcript's own title is often just the first prompt. Folder = what a voice can say.
  const live = (await liveSessions()).find((x) => x.liveSessionId === sessionId || x.resumedFrom === sessionId);
  let g, head, messages;
  // On a stand-in (swap.js) the session answers to its original id: read the stand-in's own.
  if (live?.swap && !live.transcript && live.liveSessionId) sessionId = live.liveSessionId;
  if (live?.transcript) { // a running Codex/agy session: its own transcript (agents.js)
    messages = getProvider(live.kind).messages((await readFile(live.transcript, 'utf8')).split('\n'));
    g = { cwd: live.dir, title: live.title };
    head = { id: `m${messages.length}` }; // keys the summary cache: a new message → a fresh summary
  } else {
    g = await buildGraph(sessionId); // throws 404 if not found
    head = g.nodes.find((n) => n.current) || g.nodes[g.nodes.length - 1];
    if (!head) return `Deep Session ${sessionId} has no conversation content.`;
    ({ messages } = await buildThread(sessionId, head.id));
  }
  // Friday's relay reads the last "## Claude" or "## Assistant" block.
  const who = live?.transcript ? 'Assistant' : 'Claude';
  const folder = g.cwd ? basename(g.cwd) : '';
  const header = `# ${redact((live && live.title) || g.title)}\n_folder: ${folder || '?'} (${g.cwd || '?'})${g.gitBranch ? ' · branch: ' + g.gitBranch : ''} · ${messages.length} messages_\n\n`;
  if (format === 'summary') {
    // Memoized per (session, latest message): the claude -p summary takes ~40s, which a voice
    // call spent in dead air. Friday's episode indexer fetches this once a session settles, so
    // by the time the user asks about it the answer is warm. New activity → new head.id → fresh.
    // Persisted so a Polymux restart doesn't put the next ask back at 40s.
    const key = `${sessionId}:${head.id}`;
    const saved = await savedSummaries;
    if (saved[key]) return header + saved[key];
    // allowStale (opt-in, for latency-critical callers like a voice call): any new message in
    // a live session changes head.id, forcing a cold ~40s summary. Serve the session's latest
    // saved summary now and refresh in the background. Opt-in because background callers
    // (episode indexing, "build finished" gists) must see the fresh state, not an old one.
    let stale = null;
    if (allowStale) for (const k of Object.keys(saved)) if (k.startsWith(sessionId + ':')) stale = saved[k];
    let p = inflightSummaries.get(key);
    if (!p) {
      // Tail, not head: a long session's current state is at the end (Friday's episodic memory
      // was getting summaries of only the opening of multi-day sessions).
      const src = redact(messages.map((m) => `${m.role === 'user' ? 'User' : who}: ${m.text}`).join('\n\n').slice(-120_000));
      p = summarize(src).then(redact).then(async (s) => {
        saved[key] = s;
        const keys = Object.keys(saved); // insertion order → oldest first
        for (const k of keys.slice(0, Math.max(0, keys.length - 50))) delete saved[k];
        try {
          await mkdir(dirname(SUMMARY_FILE), { recursive: true });
          await writeAtomic(SUMMARY_FILE, JSON.stringify(saved), { mode: 0o600 });
        } catch { /* best effort — still cached in memory */ }
        return s;
      }).finally(() => inflightSummaries.delete(key)); // a failed summary is never saved
      inflightSummaries.set(key, p);
    }
    if (stale) { p.catch(() => {}); return header.replace(/_\n\n$/, ' · summary may lag the newest messages_\n\n') + stale; }
    return header + await p;
  }
  const body = redact(messages.map((m) => `## ${m.role === 'user' ? 'User' : who}\n${m.text}`).join('\n\n'));
  // Keep the END, not the start: the latest messages (the deliverable / current
  // state) are what a caller wants; the old opening is the disposable part. Marker
  // deliberately avoids the word "truncated" so Friday's relay (which falls back to
  // the lossy summary on "[truncated") trusts this intact tail. ponytail: char slice.
  const capped = body.length > maxChars
    ? '…[earlier context omitted — ask for format:"summary" for the whole thing]\n\n' + body.slice(body.length - maxChars)
    : body;
  return header + capped;
}

const text = (t) => ({ content: [{ type: 'text', text: t }] });

// Friday's ask_friday, forwarded: a hosted Friday hands the deck its MCP url + bearer on each cred
// sync (server.js), so every session, whatever its engine, can ask Friday with no per-engine wiring.
// Ask only: friday_decide stays with the user in Friday, so no session approves its own proposal.
const FRIDAY_LINK = join(homedir(), '.claude', 'cc-deck', 'friday-link.json');
let fridayLink = null;
try { fridayLink = JSON.parse(readFileSync(FRIDAY_LINK, 'utf8')); } catch { /* not linked */ }
export async function setFridayLink(l) {
  if (typeof l?.url !== 'string' || !/^https?:\/\//.test(l.url) || typeof l.token !== 'string' || !l.token) return;
  if (fridayLink?.url === l.url && fridayLink.token === l.token) return;
  fridayLink = { url: l.url, token: l.token };
  await mkdir(dirname(FRIDAY_LINK), { recursive: true });
  await writeAtomic(FRIDAY_LINK, JSON.stringify(fridayLink), { mode: 0o600 });
}
// How a session works with Friday. Also the server's instructions, which Claude and Codex show even
// while the tools themselves are deferred; agy only reads the tool's description.
const FRIDAY_HOW = "Friday is the user's assistant and knows their tasks, projects, notes, calendars, decisions and past work, and already follows this session's progress. When you need any of that, ask Friday with polymux's ask_friday instead of asking the user to repeat it. Use this ask_friday, not another Friday connector: it tells Friday which session is asking. A change Friday proposes waits for the user's approval in Friday: tell the user, don't retry. The outcome comes back as a note (pending_notes). When you make something the user should see (a picture, page, PDF, sheet or other document), send it with send_file: a path in your reply is text they can't open.";

// `caller` goes along so Friday knows a session is asking, and which one, not the user.
async function askFriday(args, caller) {
  try {
    const r = await fetch(fridayLink.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${fridayLink.token}`, 'content-type': 'application/json', ...(caller && { 'x-polymux-session': caller }) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_friday', arguments: args } }),
      signal: AbortSignal.timeout(600_000), // a Friday turn can run for minutes
    });
    const j = r.ok ? await r.json() : {};
    return j.result || text(`Friday couldn't answer (${j.error?.message || `HTTP ${r.status}`}).`);
  } catch (e) { return text(`Friday is unreachable: ${e.message}`); }
}

// `caller`: the Polymux session (tmux name) on the other end, '' for an outside chat or Friday.
export function createMcpServer({ sessionControl = false, caller = '' } = {}) {
  const friday = !sessionControl && fridayLink; // not for Friday itself (the static bearer)
  const server = new McpServer({ name: 'polymux', version: '1.0.0' }, friday && caller ? { instructions: FRIDAY_HOW } : {});

  server.registerTool('search_sessions', {
    title: 'Search past Deep Sessions',
    description: "Search the user's past Deep Session transcripts by keyword to find Deep Sessions relevant to the current question. Returns matching Deep Sessions with a snippet and a sessionId you can pass to get_session_context.",
    inputSchema: {
      query: z.string().min(1).max(200).describe('Keywords to search for across Deep Session transcripts (e.g. "logsync annotations", "proto field ids").'),
      limit: z.number().int().min(1).max(25).optional().describe('Max results (default 8).'),
    },
  }, async ({ query, limit }) => {
    const r = await searchSessions(query, limit || 8);
    if (!r.length) return text(`No Deep Sessions matched "${query}".`);
    return text(r.map((s, i) =>
      `${i + 1}. ${s.title}\n   sessionId: ${s.sessionId}\n   dir: ${s.cwd || '?'}${s.gitBranch ? ' · ' + s.gitBranch : ''} · ${s.lastModified.slice(0, 10)}\n   …${s.snippet}…`).join('\n\n'));
  });

  server.registerTool('list_recent_sessions', {
    title: 'List recent Deep Sessions',
    description: "List the user's most recent Deep Sessions (title, directory, date). Use to see what they've been working on lately, or with query to find an older one by its title.",
    inputSchema: {
      limit: z.number().int().min(1).max(40).optional().describe('How many (default 15).'),
      query: z.string().max(200).optional().describe('Only sessions with all of these words in the title, out of every past one. Quick: transcripts are not searched (search_sessions does that).'),
    },
  }, async ({ limit, query }) => {
    const words = (query || '').toLowerCase().split(/\s+/).filter(Boolean);
    const { sessions } = await listHistory({ all: words.length > 0 });
    // Friday-made sessions stay out of "what have I worked on", except the ones open on the
    // deck: the user sees those, and leaving them out read as Friday forgetting them.
    const [hidden, deck] = await Promise.all([proactiveSet(), deckTitles()]);
    const top = sessions.filter((s) => deck.has(s.sessionId) || !hidden.has(s.sessionId))
      .map((s) => ({ ...s, title: redact(deck.get(s.sessionId) || s.title) }))
      // Only what is shown is matched, so a query can't confirm a redacted part.
      .filter((s) => words.every((w) => s.title.toLowerCase().includes(w))).slice(0, limit || 15);
    if (!top.length) return text('No past Deep Sessions found.');
    return text(top.map((s, i) =>
      `${i + 1}. ${s.title}\n   sessionId: ${s.sessionId}\n   dir: ${s.cwd || '?'}${s.gitBranch ? ' · ' + s.gitBranch : ''} · ${new Date(s.lastModified).toISOString().slice(0, 10)}`).join('\n\n'));
  });

  server.registerTool('get_session_context', {
    title: 'Get context from a Deep Session',
    description: "Fetch the content of a specific past Deep Session so you can use it as context. format 'summary' returns a concise AI briefing (goal, decisions, current state, files, next steps); format 'transcript' returns the raw conversation (truncated).",
    inputSchema: {
      session_id: z.string().describe("A sessionId (from search_sessions / list_recent_sessions) OR the Deep Session's title."),
      format: z.enum(['summary', 'transcript']).optional().describe("'summary' (default) or 'transcript'."),
      max_chars: z.number().int().min(2000).max(120000).optional().describe('For transcript format, cap on characters (default 40000).'),
      allow_stale: z.boolean().optional().describe("Summary format only: if the session moved on since its last summary, return that earlier summary instantly (refreshing in the background) instead of waiting ~40s for a new one. Use when latency matters more than the last few messages (e.g. a live voice call)."),
    },
  }, async ({ session_id, format, max_chars, allow_stale }) => {
    const id = await resolveTranscriptId(session_id);
    if (!id) return text(`No Deep Session matches "${session_id}". Pass a sessionId from search_sessions / list_recent_sessions, or an exact Deep Session title.`);
    try { return text(await getContext(id, format || 'summary', max_chars || 40000, !!allow_stale)); }
    catch (e) { return text(`Could not load Deep Session: ${e.message}`); }
  });

  server.registerTool('save_session_summary', {
    title: 'Save a summary back to a Deep Session',
    description:
      "Save a concise summary of THIS conversation's outcomes back into a specific Deep Session (any CLI — Claude, Codex, or agy), so that Deep Session becomes aware of what happened here the next time the user opens or resumes it. This is the cross-Deep-Session note channel: it reaches a Deep Session even while it is offline. Never target your OWN session — its transcript already records the work. " +
      'IMPORTANT: Only call this AFTER explicitly asking the user whether they want a summary saved back to that Deep Session, and confirming which session_id it should attach to (from a prior search_sessions / get_session_context result). ' +
      'The summary should capture decisions made, conclusions reached, and any action items relevant to that Deep Session\'s work. ' +
      "Not for the user's own notes: \"make a note\" or \"save it in Friday\" means Friday, the assistant (ask_friday), not a Deep Session that has Friday in its name.",
    inputSchema: {
      session_id: z.string().describe('The sessionId this summary attaches to (from search_sessions / get_session_context) — or the Deep Session title.'),
      summary: z.string().min(1).max(8000).describe('A concise summary of the outcomes/decisions/action-items from this conversation, written for the other Deep Session to pick up.'),
    },
  }, async ({ session_id, summary }) => {
    // Resolve id-or-title; if that misses but the arg is itself a valid CLI
    // conversation id (Codex/agy sessions aren't in the Claude transcript index),
    // key the note to it directly so cross-provider notes still land.
    const arg = String(session_id || '').trim();
    const id = (await resolveTranscriptId(arg)) || (ANY_ID_RE.test(arg) ? arg : null);
    if (!id) return text(`No Deep Session matches "${session_id}". Pass a sessionId (from search_sessions / get_session_context / list_sessions) or an exact Deep Session title.`);
    // Stamped with the session that wrote it, so whoever is driving knows A left this for B.
    const me = caller && (await liveSessions()).find((x) => x.name === caller);
    try { await addNote(id, summary, me ? `the Deep Session “${me.title || me.name}”` : undefined, me ? me.name : ''); }
    catch (e) { return text(`Could not save: ${e.message}`); }
    return text('Saved. This summary will surface in that Deep Session the next time the user opens or resumes it.');
  });

  server.registerTool('list_sessions', {
    title: 'List active Deep Sessions with live status',
    description:
      "List the user's currently ACTIVE Deep Sessions (Claude Code) with live, structured status — for detecting state transitions (a Deep Session finishing, waiting for the user, or exiting). " +
      'Returns a JSON array; poll and diff the `status`/`needs_input` fields to notice transitions. Each item: ' +
      '{ session_id, name, title, dir, status, needs_input, waiting_for, background, attached, last_activity, pending_notes, out_of_usage }. ' +
      "`out_of_usage` = its last turn stopped on the account: 'limit' (out of usage or credit) or 'login' (signed out); else null. " +
      '`background` = idle at its prompt, but agents it started are still working (more rounds will follow). ' +
      '`pending_notes` counts saved notes (save_session_summary) not yet delivered — read them with pending_notes, deliver with apply_notes. ' +
      "`status` is one of: running (Claude is working), waiting_input (blocked on the user — a prompt/permission/question), idle (at its prompt, not working), done (Claude exited, the shell remains), queued (the deck is at its session limit; it starts when a slot opens). " +
      '`name` is stable for the Deep Session\'s lifetime; `session_id` is the live conversation id of its CLI (Claude, Codex or agy; changes across resume/fork) or null if the CLI isn\'t running.',
    inputSchema: {},
  }, async () => {
    const sessions = await listSessions();
    try { await attachAgents(sessions); } catch { /* claude agents unavailable → status degrades to idle/done */ }
    const notes = await pendingCounts().catch(() => new Map());
    const out = sessions.map((s) => {
      const status = switching(s) ? 'running' : deckStatus(s); // about to carry on elsewhere (swap.js)
      return {
        // On a stand-in CLI (swap.js) it keeps its original conversation's id: Friday's links stay put.
        session_id: s.swap?.main || s.liveSessionId || s.resumedFrom || null,
        name: s.name,
        title: redact(s.title),
        dir: s.dir,
        status,
        needs_input: status === 'waiting_input',
        waiting_for: s.waitingFor || null,
        background: status === 'idle' && !!s.background,
        attached: s.attached,
        // Output too: tmux's session activity moves only on a client's keys, so a session Friday
        // seeded looked untouched until the user opened it, and its finished reply never relayed.
        last_activity: s.lastActivity || s.outputAt ? new Date(Math.max(s.lastActivity || 0, s.outputAt || 0)).toISOString() : null,
        pending_notes: countNotes(notes, [s.liveSessionId, s.resumedFrom]),
        out_of_usage: status === 'running' ? null : s.outOfUsage || null,
      };
    });
    // Starts waiting for a slot (the deck is at POLYMUX_MAX_SESSIONS).
    for (const q of queued()) {
      out.push({ session_id: null, name: q.name, title: redact(q.title || q.dir.split('/').pop()), dir: q.dir, status: 'queued', needs_input: false, waiting_for: null, attached: false, last_activity: new Date(q.at).toISOString(), pending_notes: 0 });
    }
    return text(JSON.stringify(out, null, 2));
  });

  server.registerTool('pending_notes', {
    title: "Read a Deep Session's undelivered notes",
    description: "The notes saved to a Deep Session (save_session_summary) that it hasn't received yet — they're delivered when the user resumes it, or right away with apply_notes. Leave out session_id for your own session's notes; reading your own marks them delivered, so they aren't typed in again on resume. Returns JSON [{ id, savedAt, from, text }], newest first; [] means none pending. `from` is the name (as in list_sessions) of the Deep Session that wrote the note, '' when it came from outside one.",
    inputSchema: {
      session_id: z.string().optional().describe("A Claude session id, the Deep Session's name (from list_sessions), or its title. Leave it out for your own session."),
    },
  }, async ({ session_id }) => {
    const val = String(session_id || caller).trim();
    if (!val) return text('Pass session_id: this chat is not a Polymux session.');
    const sessions = await liveSessions();
    const s = sessions.find((x) => x.name === val || x.liveSessionId === val || x.resumedFrom === val)
      || (isSessionId(val) ? null : pickByTitle(sessions, (x) => x.title, val));
    const id = s ? null : await resolveTranscriptId(val);
    if (!s && !id) return text(`No Deep Session matches "${val}". Live now: ${liveHint(sessions)}.`);
    const notes = s ? await readPendingMany([s.liveSessionId, s.resumedFrom]) : await readPending(id);
    if (s && s.name === caller) await markRead(notes).catch(() => {}); // the session has them now
    return text(redact(JSON.stringify(notes.map(({ id, savedAt, from, text: t }) => ({ id, savedAt, from, text: t })), null, 2)));
  });

  // Shared-browser broker: a visible lock registry over the one logged-in browser,
  // so many sessions (and Friday) coordinate instead of fighting over tabs. Read/
  // coordination tools — available to any authed caller (the auto-wired sessions).
  if (config.sessionBrowser) {
    server.registerTool('browser_tabs', {
      title: 'List shared-browser tabs + who has them',
      description: "See every tab in the SHARED logged-in browser and who has claimed it (the visible lock registry). Call this BEFORE touching the browser so you don't disturb tabs other Deep Sessions or Friday rely on. Returns JSON: [{ target_id, title, url, claimed_by, claimed_since }].",
      inputSchema: {},
    }, async () => { try { return text(JSON.stringify(await listTabs(), null, 2)); } catch (e) { return text('Shared browser unavailable: ' + e.message); } });

    server.registerTool('browser_claim', {
      title: 'Claim a shared-browser tab',
      description: "Register a tab you are driving in the SHARED browser so other Deep Sessions/Friday see it's in use. Open your OWN tab first (chrome new_page) and navigate it, then claim it by target_id or url with a short note. Never claim or drive a tab someone else already claimed — open your own instead.",
      inputSchema: {
        note: z.string().min(1).max(200).describe('Short description of what you are using the tab for (shown to other agents).'),
        target_id: z.string().optional().describe('The tab target id (from browser_tabs).'),
        url: z.string().optional().describe('Or identify the tab by the url you navigated it to.'),
      },
    }, async ({ note, target_id, url }) => { try { return text(JSON.stringify(await claimTab({ note, target_id, url }))); } catch (e) { return text('Could not claim: ' + e.message); } });

    server.registerTool('browser_release', {
      title: 'Release a shared-browser tab',
      description: 'Free a tab you previously claimed (call when done, then close it with chrome close_page). Identify by target_id or url.',
      inputSchema: { target_id: z.string().optional(), url: z.string().optional() },
    }, async ({ target_id, url }) => { try { return text(JSON.stringify(await releaseTab({ target_id, url }))); } catch (e) { return text('Could not release: ' + e.message); } });
  }

  if (friday) {
    server.registerTool('ask_friday', {
      title: 'Ask Friday',
      description: "Ask Friday, the user's assistant, about their tasks, projects, notes, calendars or past work, or have it change something there. The user's own notes and tasks (indrajaal) live here: \"make a note in Friday\" or \"in indrajaal\" means ask_friday with the note's full content. Pass the request close to verbatim; pass conversationId from the reply to continue that thread. " + FRIDAY_HOW,
      inputSchema: {
        message: z.string().min(1).describe('What to ask or tell Friday'),
        conversationId: z.string().optional().describe('Continue an existing Friday conversation'),
      },
    }, (args) => askFriday(args, caller));
    // Claude has SendUserFile for this, and Friday reads both (get_sent_files); Codex and agy have only this one.
    if (caller) server.registerTool('send_file', {
      title: 'Send the user a file',
      description: "Show the user files you made, in Friday, with your report at the end of this turn: pictures inline, pages and PDFs as a card they can open, anything else as a download. Use it whenever you made something they should see (a screenshot, chart, mockup, web page, PDF, sheet or document), without being asked. Not for source code or logs. Files must be in your working folder or your own temporary folder.",
      inputSchema: {
        files: z.array(z.string().min(1).max(4096)).min(1).max(10).describe('Absolute paths, in the order to show them.'),
        caption: z.string().max(500).optional().describe('One plain sentence on what they are.'),
      },
    }, async ({ files, caption }) => {
      const me = (await liveSessions()).find((x) => x.name === caller);
      const missing = await sendFiles(caller, me?.dir || homedir(), files, caption);
      const n = files.length - missing.length;
      return text([n && `${n} file${n > 1 ? 's' : ''} will show in Friday with your report when this turn ends.`,
        missing.length && `ERROR: no such file: ${missing.join(', ')}`].filter(Boolean).join('\n'));
    });
  }

  // Session-control tools (spawn/drive real claude processes) — only exposed to
  // the static-bearer caller (e.g. Claude Code / a headless agent), never OAuth connectors.
  if (sessionControl) {
    server.registerTool('create_session', {
      title: 'Start a Deep Session',
      description: 'Launch a new Deep Session (a coding-agent CLI: Claude Code, Codex or agy) in a repo directory, seeded with a task/context prompt that is typed into the CLI once it boots. Use to spin up work on a task.',
      inputSchema: {
        dir: z.string().describe(`Path to the repo/working directory: absolute under an allowed root (${config.roots.join(', ')}), or relative to ${config.roots[0]} (e.g. friday-sessions/fix-printer). Missing folders are created.`),
        prompt: z.string().min(1).describe('The task + context to type into the CLI after it boots.'),
        title: z.string().optional().describe('Short Deep Session title; defaults to the folder name.'),
        kind: z.enum(PROVIDER_KINDS).optional().describe(`Which CLI runs the session (default ${DEFAULT_KIND}).`),
      },
    }, async ({ dir, prompt, title, kind }) => {
      try {
        // Relative (or ~/) paths land under the first root — callers (Friday in a
        // microVM) don't know this host's layout, and resolve() against our cwd
        // would put "friday-sessions/x" outside every root.
        const abs = isAbsolute(dir) ? resolve(dir) : resolve(config.roots[0], dir.replace(/^~\/?/, ''));
        if (!config.roots.some((r) => abs === r || abs.startsWith(r + '/'))) {
          return text(`ERROR: could not start Deep Session — ${abs} is outside this deck's roots (${config.roots.join(', ')}). Retry with a folder under one, e.g. friday-sessions/<short-slug>.`);
        }
        // Auto-create the missing target (the common "new project folder" case).
        await mkdir(abs, { recursive: true });
        // Asked-for CLI not installed here → run the default rather than fail the hand-off.
        let note = '';
        if (kind && !(await providerAvailable(kind))) { note = ` (${getProvider(kind).label} isn't installed on this deck)`; kind = DEFAULT_KIND; }
        const { name, queued: place } = await startOrQueue({ dir: abs, title, seed: prompt, origin: 'proactive', kind });
        if (place) return text(redact(`Queued Deep Session ${name} in ${abs}${note}: ${FULL(place)}`));
        // Say what really happened to the brief, so the caller never reports an idle session as working.
        const seeded = await seedResult(name, 45000);
        const state = seeded === 'ok' ? 'It has your brief and is working on it.'
          : seeded === 'failed' ? `But the brief did NOT go in: the session is idle at an empty prompt. Send it with send_to_session (session_id "${title || abs.split('/').pop()}"), or tell the user.`
          : "It's still booting and hasn't confirmed the brief yet; check it with get_session_context before saying it's working.";
        return text(redact(`Started Deep Session ${name} in ${abs} running ${getProvider(kind).label}${note}. ${state} Its sessionId will appear shortly via list_recent_sessions.`));
      } catch (e) { return text(`ERROR: could not start Deep Session — ${e.message}`); }
    });

    // The dashboard's Resume (POST /api/sessions with resume) for callers: reopen a PAST
    // Claude Deep Session, full conversation intact, in the folder it ran in.
    server.registerTool('resume_session', {
      title: 'Resume a past Deep Session',
      description: "Reopen a past (not running) Claude Code Deep Session with its FULL conversation, in its original folder — the dashboard's Resume. Its pending notes are delivered as it resumes. If it is already running, says so (use send_to_session to talk to it). Optionally types a prompt into it once it's back.",
      inputSchema: {
        session_id: z.string().describe('A sessionId (from search_sessions / list_recent_sessions) or the Deep Session title.'),
        prompt: z.string().optional().describe('Optional instruction to type into it once it has resumed.'),
      },
    }, async ({ session_id, prompt }) => text(await resumePast(session_id, prompt)));

    // "Start it in my sds folder" — the caller (Friday) runs elsewhere (a microVM on hosted),
    // so only THIS host can say which folders exist here. Searches folder NAMES under the
    // allowed roots; spaces/case/punctuation ignored so "SDS 324E" matches sds324e.
    server.registerTool('find_folders', {
      title: 'Find a folder on this machine',
      description: "Find existing folders on this Polymux's machine by name (the user's repos, class folders, projects), under its allowed roots. Call this BEFORE create_session to start work in the user's existing folder instead of inventing one. Returns absolute paths on this machine.",
      inputSchema: {
        query: z.string().min(1).describe('Folder name or part of it, e.g. "sds 324e" or "friday". Case, spaces, and punctuation are ignored.'),
      },
    }, async ({ query }) => {
      const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
      const q = norm(query);
      if (!q) return text('ERROR: query has no letters or digits.');
      const hits = [];
      for (const root of config.roots) {
        // ponytail: depth 4 + pruned hidden/build dirs (~0.4s on a full home); raise the depth if a folder sits deeper
        const { stdout } = await exec('find', [root, '-maxdepth', '4',
          '(', '-name', '.*', '-o', '-name', 'node_modules', '-o', '-name', 'target', '-o', '-name', '__pycache__', '-o', '-name', 'venv', ')',
          '-prune', '-o', '-type', 'd', '-print'], { timeout: 15000, maxBuffer: 8 << 20 }).catch((e) => ({ stdout: e.stdout || '' }));
        for (const p of stdout.split('\n')) if (p && norm(p.slice(p.lastIndexOf('/') + 1)).includes(q)) hits.push(p);
      }
      // Exact name first, then shallower paths (the project root over its subfolders).
      const exact = (p) => norm(p.slice(p.lastIndexOf('/') + 1)) === q;
      hits.sort((a, b) => exact(b) - exact(a) || a.split('/').length - b.split('/').length);
      if (!hits.length) return text(`No folder matching "${query}" under ${config.roots.join(', ')}. create_session will create a new folder under a root if you pass a new path.`);
      return text(hits.slice(0, 20).join('\n'));
    });

    server.registerTool('send_to_session', {
      title: 'Send input to a running Deep Session',
      description: "Type a line into a Deep Session (a live nudge, submitted with Enter). One that isn't running (closed once its work was done) is resumed with its full conversation and the line typed in, so a follow-up never needs a new session. If it's showing a question picker, the picker is closed and the text is delivered as the answer, so put every answer in the text. A permission dialog is never answered: nothing is sent and its options come back.",
      inputSchema: {
        session_id: z.string().describe("A Claude session id OR the Deep Session's title (as shown in Polymux)."),
        text: z.string().min(1).describe('The text to send; it is submitted with Enter.'),
      },
    }, async ({ session_id, text: line }) => {
      const sessions = await liveSessions();
      const val = String(session_id || '').trim();
      const s = isSessionId(val)
        ? sessions.find((x) => x.liveSessionId === val || x.resumedFrom === val)
        : pickByTitle(sessions, (x) => x.title, val);
      // Not running: a past one (the deck closes Friday's once done) resumes with the line as its prompt.
      if (!s && await resolveTranscriptId(val)) return text(await resumePast(val, line, 'proactive'));
      if (!s) return text(`ERROR: no Deep Session matches "${session_id}". Live now: ${liveHint(sessions)}. Pass one of those ids or an exact title.`);
      // Only the instruction was delivered — callers narrated "Sent to X" as the task being done.
      const who = `"${s.title || s.name}"`;
      try {
        const r = await relayText(s.name, line, waitState(s));
        const list = () => r.opts.map((o) => `${o.n}. ${o.label}`).join(' · ');
        if (r.stuck) return text(redact(`ERROR: ${who} is showing a question picker that didn't close, so nothing was sent. Options: ${list()}. The user needs to answer it in Polymux.`));
        if (r.opts) return text(redact(`ERROR: ${who} is waiting on a choice only the user can make, so nothing was sent: ${list()}. Ask the user to answer it in Polymux.`));
        if (r.unsent) return text(redact(`ERROR: the message is typed into ${who} but it never took the Enter, so it hasn't started. Don't send it again; the user can press Enter there in Polymux.`));
        return text(redact(`${r.dismissed ? `Closed the question picker in ${who} and delivered the message as the answer` : `Delivered to ${who}`}. It's working on it now; the result isn't known until it replies.`));
      } catch (e) { return text(`ERROR: could not send — ${e.message}`); }
    });

    // Friday calls this only with the user's own answer (its pip / an answer thread) and keeps
    // it from its model, so a menu press is the user's choice, never an agent's.
    server.registerTool('answer_prompt', {
      title: "Answer a Deep Session's prompt for the user",
      description: "Pass the user's own answer to a live Deep Session. If it's showing a choice (permission dialog, question picker), presses the matching option: a number, \"esc\", or the start of an option's label (\"yes\", \"no\"); other text goes to its free-text row (Claude \"Type something\", agy \"Write-in...\", Codex \"None of the above\" notes). Otherwise types the answer and submits it. Never presses Enter on a menu blindly.",
      inputSchema: {
        session_id: z.string().describe("A Claude session id, the Deep Session's name (from list_sessions), or its title — must be live."),
        answer: z.string().min(1).describe("The user's answer, verbatim."),
        expect: z.string().optional().describe("The label of the option the user picked, as they saw it. If the menu on screen no longer has it at that number (the question moved on), nothing is pressed."),
      },
    }, async ({ session_id, answer, expect }) => {
      const sessions = await liveSessions();
      const val = String(session_id || '').trim();
      const s = sessions.find((x) => x.name === val || x.liveSessionId === val || x.resumedFrom === val)
        || (isSessionId(val) ? null : pickByTitle(sessions, (x) => x.title, val));
      if (!s) return text(`ERROR: no live Deep Session matches "${session_id}". Live now: ${liveHint(sessions)}.`);
      const who = `"${s.title || s.name}"`;
      try {
        const r = await answerPrompt(s.name, answer, waitState(s), expect);
        if (r.changed) return text(redact(`ERROR: ${who} moved on to another question before that landed, so nothing was sent. It now shows: ${r.opts.map((o) => `${o.n}. ${o.label}`).join(' · ')}.`));
        if (r.opts) return text(redact(`ERROR: ${who} is showing a choice, so nothing was sent. Answer with one of: ${r.opts.map((o) => `${o.n}. ${o.label}`).join(' · ')}, or esc.`));
        if (r.unsent) return text(redact(`ERROR: the answer is typed into ${who} but it never took the Enter. Don't send it again; the user can press Enter there in Polymux.`));
        if (r.typed) return text(redact(`Typed the answer into ${who}.`));
        return text(redact(r.key === 'Escape' ? `Pressed Esc in ${who}.` : `Chose ${r.key}. ${r.label} in ${who}${r.type ? ' and typed the answer' : ''}.`));
      } catch (e) { return text(`ERROR: could not answer — ${e.message}`); }
    });

    // Same as the dashboard's "apply notes" button (POST /api/sessions/:name/apply-notes).
    server.registerTool('apply_notes', {
      title: 'Deliver pending notes to a running Deep Session',
      description: "Deliver a LIVE Deep Session's pending notes (see pending_notes / list_sessions.pending_notes) into it now, instead of waiting for the next resume: types the 'Heads up — related chats saved an update…' line pointing it at the note files.",
      inputSchema: {
        session_id: z.string().describe("A Claude session id, the Deep Session's name (from list_sessions), or its title — must be live."),
      },
    }, async ({ session_id }) => {
      const sessions = await liveSessions();
      const val = String(session_id || '').trim();
      const s = sessions.find((x) => x.name === val || x.liveSessionId === val || x.resumedFrom === val)
        || (isSessionId(val) ? null : pickByTitle(sessions, (x) => x.title, val));
      if (!s) return text(`ERROR: no live Deep Session matches "${session_id}". Live now: ${liveHint(sessions)}.`);
      if (!s.liveSessionId) return text(`ERROR: "${s.title || s.name}" has no running Claude to deliver to — resume it first (notes are delivered on resume anyway).`);
      try {
        // Checked before the notes are consumed: a note isn't an answer, so a prompt keeps them pending.
        const menu = await openMenu(s.name, waitState(s));
        if (menu.length) return text(redact(`ERROR: "${s.title || s.name}" is showing a prompt (${menu.map((o) => `${o.n}. ${o.label}`).join(' · ')}), so the notes were kept for later. Ask the user to answer it in Polymux first.`));
        const seed = await consumeNotesSeedMany([s.liveSessionId, s.resumedFrom]);
        if (!seed) return text(redact(`"${s.title || s.name}" has no pending notes.`));
        await sendText(s.name, seed);
        return text(redact(`Delivered the pending notes to "${s.title || s.name}".`));
      } catch (e) { return text(`ERROR: could not apply notes — ${e.message}`); }
    });

    // Friday's in-thread picture-in-picture polls this every few seconds while a thread is
    // driving the session, so it must stay cheap: one tmux capture, no transcript parse.
    server.registerTool('peek_session', {
      title: "Peek at a Deep Session's live screen",
      description: "The live terminal screen of an active Deep Session (the bottom of its tmux pane, plain text): what it's doing right now — tool calls in flight, spinners, a pending prompt. Cheap. Use get_session_context for the conversation itself.",
      inputSchema: {
        session_id: z.string().describe("A Claude session id, the Deep Session's name (from list_sessions), or its title."),
        lines: z.number().int().min(5).max(200).optional().describe('Scrollback lines above the visible screen to include (default 40).'),
      },
    }, async ({ session_id, lines }) => {
      const sessions = await liveSessions();
      const s = findLive(sessions, String(session_id || '').trim());
      if (!s) return text(`ERROR: no active Deep Session matches "${session_id}". Active now: ${liveHint(sessions)}.`);
      try { return text(redact((await capturePane(s.name, lines || 40)).replace(/\s+$/, ''))); }
      catch (e) { return text(`ERROR: could not read the screen — ${e.message}`); }
    });

    // The dashboard's Kill. The conversation stays on disk, so resume_session brings it back;
    // a turn in flight would be cut off, so a busy session is refused.
    server.registerTool('close_session', {
      title: 'Close a Deep Session',
      description: "Close an active Deep Session (the dashboard's Kill): its terminal and CLI end and it leaves the active list. The conversation is kept: resume_session reopens it later. Refused while it is mid-turn, so no work is cut off. One still waiting for a slot is just taken out of line. The user's own shells and editors can't be closed here.",
      inputSchema: {
        session_id: z.string().describe("A Claude session id, the Deep Session's name (from list_sessions), or its title."),
      },
    }, async ({ session_id }) => {
      const val = String(session_id || '').trim();
      if (await cancelQueued(val)) return text(`Took ${val} out of the queue; it had not started.`);
      const sessions = await liveSessions();
      const s = findLive(sessions, val);
      if (!s) return text(`ERROR: no active Deep Session matches "${session_id}". Active now: ${liveHint(sessions)}.`);
      const who = `"${s.title || s.name}"`;
      if (deckStatus(s) === 'running') return text(`ERROR: ${who} is mid-turn; closing it now would cut that work off. Wait until it is idle, or the user can close it in Polymux.`);
      const id = s.liveSessionId || s.lastLive || s.resumedFrom;
      try { await killSession(s.name); }
      catch (e) { return text(`ERROR: could not close ${who} — ${e.message}`); }
      return text(redact(`Closed ${who}.${id ? ` Its conversation is kept: resume_session ${id} reopens it.` : ''}`));
    });

    server.registerTool('get_session_files', {
      title: 'List files a Deep Session changed',
      description: "Show the files a Deep Session created/modified in its working directory (git status --short, or recently-modified files for a non-git dir). Use this to find the deliverable a Deep Session produced — a report, doc, or code file — then read_session_file to read it.",
      inputSchema: {
        session_id: z.string().describe("A sessionId (from search_sessions / list_recent_sessions) OR the Deep Session's title."),
      },
    }, async ({ session_id }) => {
      const cwd = await resolveSessionCwd(session_id);
      if (!cwd) return text(`No Deep Session/dir matches "${session_id}". Pass a sessionId or an exact Deep Session title.`);
      const parts = [`dir: ${cwd}`];
      try {
        const { stdout } = await exec('git', ['-C', cwd, 'status', '--short'], { timeout: 8000, maxBuffer: 1 << 20 });
        parts.push(stdout.trim() ? 'changed files (git status --short):\n' + stdout.trimEnd() : '(git repo, working tree clean)');
      } catch {
        const recent = await recentFiles(cwd);
        parts.push(recent.length ? 'recently modified files (last 24h):\n' + recent.join('\n') : '(not a git repo; no files modified in the last 24h)');
      }
      return text(redact(parts.join('\n\n')));
    });

    // For Friday, once a round is over. `roots` are the folders a sent file may come from: Friday checks.
    server.registerTool('get_sent_files', {
      title: 'Files a Deep Session sent the user',
      description: 'Files an active Deep Session sent the user (send_file, or Claude\'s SendUserFile), oldest first. Returns JSON: { files: [{ path, caption, at }], roots: [folders they may come from] }.',
      inputSchema: {
        session_id: z.string().describe("A Claude session id, the Deep Session's name (from list_sessions), or its title."),
        since: z.number().optional().describe('Only those sent after this time (ms since 1970).'),
      },
    }, async ({ session_id, since }) => {
      const s = findLive(await liveSessions(), String(session_id || '').trim());
      if (!s) return text(JSON.stringify({ files: [], roots: [] }));
      const id = s.swap?.main || s.liveSessionId || s.resumedFrom;
      const transcript = runsClaude(s.kind) && isSessionId(id) ? await findTranscriptFile(id, s.dir) : null;
      const files = await sentFiles(s.name, transcript, since || 0);
      return text(JSON.stringify({ files: files.map((f) => ({ ...f, caption: redact(f.caption) })), roots: [s.dir, ...scratchDirs(s)].filter(Boolean) }));
    });

    server.registerTool('read_session_file', {
      title: 'Read a file from a Deep Session directory',
      description: "Read the contents of a file inside a Deep Session's working directory (e.g. a report/doc/code file it produced). The path is confined to the Deep Session's own directory and secrets are redacted. Use get_session_files to discover paths.",
      inputSchema: {
        session_id: z.string().describe("A sessionId OR the Deep Session's title."),
        path: z.string().min(1).describe("File path relative to the Deep Session's working directory (an absolute path inside it also works)."),
      },
    }, async ({ session_id, path }) => {
      const cwd = await resolveSessionCwd(session_id);
      if (!cwd) return text(`No Deep Session/dir matches "${session_id}".`);
      const abs = resolve(cwd, path); // absolute `path` overrides cwd; the guard below re-confines it
      if (abs !== cwd && !abs.startsWith(cwd + '/')) return text(`ERROR: path escapes the Deep Session directory (${cwd}).`);
      try {
        const st = await stat(abs);
        if (!st.isFile()) return text(`ERROR: not a file: ${path}`);
        if (st.size > 512_000) return text(`ERROR: file too large (${st.size} bytes, cap 512KB). Read a smaller file or a specific part.`);
        return text(redact(`# ${path}\n\n` + await readFile(abs, 'utf8')));
      } catch (e) { return text(`Could not read "${path}": ${e.message}`); }
    });
  }

  return server;
}
