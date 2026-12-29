import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, sep, basename, relative } from 'node:path';
import { statSync, createWriteStream, createReadStream } from 'node:fs';
import { mkdir, stat, readdir, rm, access, writeFile, utimes, readFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyCookie from '@fastify/cookie';
import fastifyWebsocket from '@fastify/websocket';
import fastifyMultipart from '@fastify/multipart';
import { config } from './config.js';
import { checkPassword, fromCard, issueToken, verifyToken, redeemSsoToken } from './auth.js';
import {
  listSessions,
  createSession,
  killSession,
  renameSession,
  capturePane,
  listDirs,
  createDir,
  sessionDir,
  resolveAllowedDir,
  sendText,
  relayText,
  openMenu,
  waitState,
  rememberLive,
  relaunch,
} from './tmux.js';
import { registerDevice, apnsEnabled } from './apns.js';
import { attachHandler, nvimHandler } from './pty.js';
import { initServer } from './tmux.js';
import { attachAgents, cliOutdated } from './agents.js';
import { listHistory, cliHistory, keepCliTitles, claudeLiveMeta } from './history.js';
import { buildGraph, buildThread } from './graph.js';
import { runHandoff } from './handoff.js';
import { listArtifacts, deleteArtifacts } from './storage.js';
import { searchSaid, matches, wordsOf } from './search.js';
import { sentBy } from './sent-files.js';
import { createMcpServer, setFridayLink } from './mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as oauth from './oauth.js';
import { consumeNotesSeed, consumeNotesSeedMany, pendingCounts, readPending, readPendingMany, countNotes, deleteNote, editNote } from './notes.js';

// A session's Claude id lineage: the live id (changes on resume/fork/reboot) plus
// resumedFrom (the stable @ccdeck_resume anchor). Notes are matched across all of it.
const lineageIds = (s) => [s?.liveSessionId, s?.resumedFrom];
import { captureSnapshot, restoreIfBoot, loadSnapshot } from './restore.js';
import { startReachMonitor, fridayLinks } from './reach-emit.js';
import { startScratchMover, startCleanupRequests, takeCleanupRequest } from './scratch.js';
import { loadQueue, startSlots, startReaper, queued, cancelQueued } from './slots.js';
import { startSwaps, plan, standIn, mergeBack, switching, prefs as autoPrefs, setPrefs as setAutoPrefs } from './swap.js';
import { onHook, hookKey, startTurnTelemetry } from './turn-telemetry.js';

// Active sessions enriched with each one's live Claude status (busy/idle/waiting),
// Claude's own session name (custom /rename title, else its auto-title), and the
// current permission mode (auto/plan/acceptEdits/default).
async function enrichedSessions() {
  const sessions = await listSessions();
  try {
    await attachAgents(sessions);
    await rememberLive(sessions);
    keepCliTitles(sessions);
    const notes = await pendingCounts(); // external-note counts keyed by Claude id
    await Promise.all(sessions.map(async (s) => {
      if (!s.liveSessionId) return;
      const m = await claudeLiveMeta(s.dir, s.liveSessionId);
      if (m.title) s.title = m.title;
      if (m.mode) s.mode = m.mode;
      s.noteCount = countNotes(notes, lineageIds(s));
    }));
    for (const s of sessions) {
      s.switching = switching(s); // moving to or from a stand-in (swap.js)
      s.outdated = !s.exited && !!s.liveSessionId && cliOutdated(s.panePid); // a newer CLI is installed: Restart
    }
  } catch { /* degrade */ }
  return sessions;
}
import { getBurn } from './burn.js';
import { startUpdateChecks, updateBehind, ROOT } from './update.js';
import { listRemoteSessions } from './remote.js';
import { availableProviders, providerAvailable } from './providers/index.js';
import { registerAgyMcp, registerAgyHooks } from './providers/agy.js';
import { getUsage } from './usage.js';
import { registerPublikRoute, getWallet, runGate, required as publikRequired } from './publik-deck.js';
import { ensureSignedIn, readCredential, resolveProvider } from './publik.js';
import { getPricing } from './pricing.js';
import { writeAtomic } from './atomic.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = join(__dirname, '..', 'public');

// Publik's built-app check: PUBLIK_SELF_TEST=1 npm start prints one line and exits.
if (process.env.PUBLIK_SELF_TEST) await ensureSignedIn();

const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'info' } });

// Tolerate an empty body on requests that declare application/json (e.g. a
// bodyless DELETE/logout) instead of failing with 400 "body cannot be empty".
app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  if (!body || !body.trim()) return done(null, undefined);
  try {
    done(null, JSON.parse(body));
  } catch (err) {
    err.statusCode = 400;
    done(err);
  }
});
// OAuth token + consent endpoints post form-encoded bodies.
app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (req, body, done) => {
  try { done(null, Object.fromEntries(new URLSearchParams(body || ''))); }
  catch (err) { err.statusCode = 400; done(err); }
});

await app.register(fastifyCookie);
await app.register(fastifyWebsocket);
await app.register(fastifyMultipart, { limits: { fileSize: 100 * 1024 * 1024, files: 500 } });
// Serve assets with no-cache so the browser revalidates each load (304 when
// unchanged, fresh when redeployed) — important for iOS home-screen apps that
// otherwise cache the old bundle. ETags still make unchanged loads cheap.
await app.register(fastifyStatic, {
  root: publicDir,
  prefix: '/',
  cacheControl: false,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
});

// Paths reachable without auth (login assets + PWA manifest/icons the browser
// fetches before login).
const PUBLIC_PATHS = new Set([
  '/healthz', // unauthenticated liveness (hosted rollout health poll)
  '/login.html', '/login.css', '/api/login', '/api/login/sso', '/api/pair', '/favicon.ico', '/sw.js',
  '/manifest.webmanifest', '/icon-180.png', '/icon-192.png', '/icon-512.png',
  '/mcp', // MCP endpoint does its own bearer/OAuth auth (below)
  '/api/turn-hook', // CLI turn hooks (telemetry) — shared-key auth (below)
  '/api/creds/import', '/api/creds/sync', // AI-cred sync with the tenant's Friday — MCP-token bearer auth (below)
  // OAuth endpoints for claude.ai connectors — reachable without a Polymux cookie.
  '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-protected-resource/mcp',
  '/oauth/register', '/oauth/authorize', '/oauth/token',
]);

function isAuthed(req) {
  const token = req.cookies?.[config.cookieName];
  return !fromCard(req.headers) && verifyToken(token);
}

// Clickjacking protection: only same-origin (plus any operator-allowlisted origins,
// e.g. the systems /account hub via POLYMUX_FRAME_ANCESTORS) may iframe Polymux. A
// CSP with just frame-ancestors restricts framing only — it doesn't touch scripts
// or styles, so nothing in the app breaks. Set on every response.
const FRAME_ANCESTORS = `frame-ancestors 'self' ${config.frameAncestors.join(' ')}`.trim();
app.addHook('onRequest', async (req, reply) => {
  reply.header('Content-Security-Policy', FRAME_ANCESTORS);
});

// Session-cookie attributes. Inside a hub iframe (another origin) the cookie needs
// CHIPS — SameSite=None; Secure; Partitioned — to flow on every browser (Safari ITP / Firefox
// TCP / Chrome 3PC) and in the cross-domain self-host case; Partitioned keys it to the top-level
// hub site. Over plain-http tailnet access a Secure cookie is dropped, so fall back to Lax there.
// Must match on set AND clear (a Partitioned cookie lives in partitioned storage).
const cookieOpts = (req) => {
  const isHttps = req.headers['x-forwarded-proto'] === 'https' || req.protocol === 'https';
  return { httpOnly: true, path: '/', sameSite: isHttps ? 'none' : 'lax', secure: isHttps, partitioned: isHttps };
};

// Auth gate for every HTTP request except the public allowlist and login assets.
app.addHook('onRequest', async (req, reply) => {
  if (req.raw.url?.startsWith('/ws/')) return; // websockets auth in their own handler
  const path = req.raw.url?.split('?')[0] || '/';
  if (PUBLIC_PATHS.has(path)) return;
  if (path.startsWith('/publik/')) return; // Publik sessions' API route: per-session bearer (publik-deck.js)
  if (isAuthed(req)) return;

  // Unified-hub SSO: the hub frames Polymux as <url>?sso=<token>. Redeem it
  // server-side (systems verifies — no CORS, no local secret), set our session
  // cookie, and 302 to the URL with the token stripped. Only on document GETs; any
  // failure (bad/expired token, wrong app/tenant) falls through to normal login —
  // a stale iframe URL is not a key, so never hard-401 on it.
  if (config.ssoVerifyUrl && req.method === 'GET' && !path.startsWith('/api/')) {
    const qi = (req.raw.url || '').indexOf('?');
    const params = qi >= 0 ? new URLSearchParams(req.raw.url.slice(qi + 1)) : null;
    const token = params?.get('sso');
    if (token && await redeemSsoToken(token)) {
      // Same session cookie as normal login (CHIPS over https — see cookieOpts) so it flows
      // inside the hub iframe on every browser and in the cross-domain self-host case.
      reply.setCookie(config.cookieName, issueToken(), { ...cookieOpts(req), maxAge: config.cookieMaxAge });
      params.delete('sso');
      const qs = params.toString();
      return reply.redirect(path + (qs ? `?${qs}` : ''));
    }
  }

  if (path.startsWith('/api/')) {
    return reply.code(401).send({ error: 'unauthorized' });
  }
  return reply.redirect('/login.html');
});

// Unknown pages get a small HTML page that links home; API-style paths keep Fastify's JSON 404.
app.setNotFoundHandler(async (req, reply) => {
  const path = req.raw.url?.split('?')[0] || '/';
  if (req.method !== 'GET' || /^\/(api|mcp|oauth|ws|\.well-known)(\/|$)/.test(path)) {
    return reply.code(404).send({ message: `Route ${req.method}:${path} not found`, error: 'Not Found', statusCode: 404 });
  }
  return reply.code(404).type('text/html; charset=utf-8').send(await readFile(join(publicDir, '404.html')));
});

// Liveness for the hosted rollout health poll (public — 200 = the server is serving).
app.get('/healthz', async () => ({ ok: true }));
// Publik sessions' Anthropic API calls (see publik-deck.js). Its start-up gate doesn't block when
// another AI is signed in here: an installed Claude, Codex or agy with a login (as the picker sees it).
// ponytail: login files only; an API key exported in the deck's environment doesn't count yet.
registerPublikRoute(app, {
  otherAi: async () => {
    for (const k of ['claude', 'codex', 'agy']) if (await signin(k) && await providerAvailable(k)) return true;
    return false;
  },
});
// claude/codex/agy turn start/end hooks (see turn-telemetry.js). The key is baked into each
// CLI's hook command; the body is read for ids only, never kept.
app.post('/api/turn-hook', async (req, reply) => {
  const k = Buffer.from(String(req.headers['x-turn-key'] || '')), want = Buffer.from(hookKey());
  if (k.length !== want.length || !timingSafeEqual(k, want)) return reply.code(401).send();
  onHook(req.body, { engine: req.headers['x-turn-engine'], event: req.headers['x-turn-event'] });
  // agy has no hook for a message, only one before each model call: the turn's first is call 0.
  if (req.headers['x-turn-engine'] === 'agy') {
    const text = req.headers['x-turn-event'] === 'PreInvocation' && !req.body?.invocationNum && takeCleanupRequest(req.body?.conversationId);
    return text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {};
  }
  const ask = req.body?.hook_event_name === 'UserPromptSubmit' && takeCleanupRequest(req.body.session_id);
  if (ask) return { suppressOutput: true, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ask } };
  return reply.code(204).send();
});

// AI-login sync with the tenant's Friday (same account, static MCP bearer). The account's
// logins live in Friday (connected/disconnected on the /account page); the deck follows so its
// claude/codex/agy sessions use the SAME accounts. Friday offers the mtimes of the logins it
// holds: we return our newer copies (a token refresh here — codex rotates its refresh token, the
// older copy is dead), list the ones we want, and delete the ones the account disconnected. A
// login made by hand here that Friday doesn't hold is never touched. Only these files ever move.
const CRED_FILES = {
  claude: ['.claude/.credentials.json', '.claude/.oauth-token'], // + Friday's Connect Claude token
  codex: ['.codex/auth.json'],
  agy: ['.gemini/antigravity-cli/antigravity-oauth-token', '.gemini/oauth_creds.json'],
  publik: ['.publik/key', '.config/publik/apps/fridayos.json'], // Friday's Connect Publik + its base_url
};
const credDest = (rel) => Object.values(CRED_FILES).flat().includes(rel) ? join(process.env.HOME || homedir(), rel) : null;
const mtimeOf = async (p) => Math.floor((await stat(p).catch(() => null))?.mtimeMs || 0);
// Logins Friday offered on its last sync = the account's. ponytail: in memory, so after a
// restart the picker says "on this deck" until Friday's next tick (≤1 min).
let accountCreds = new Set();
// For the New Session picker: is this CLI signed in through the account, on this deck, or not at all?
async function signin(kind) {
  const rels = CRED_FILES[kind] || [];
  if (rels.some((r) => accountCreds.has(r))) return 'account';
  for (const r of rels) if (await mtimeOf(credDest(r))) return 'deck';
  if (kind === 'publik' && resolveProvider().kind === 'publik') return 'deck'; // "Use Publik models"
  return null;
}

app.post('/api/creds/sync', async (req, reply) => {
  if (!mcpIsStatic(req)) return reply.code(401).send({ error: 'unauthorized' });
  const theirs = req.body?.mtimes;
  if (!theirs || typeof theirs !== 'object') return reply.code(400).send({ error: 'no mtimes' });
  await setFridayLink(req.body?.friday).catch(() => {});
  // The user's own Friday palette (task-832), or null on a preset: the pages paint it outside the hub.
  if (req.body?.look?.v === 1) {
    const t = JSON.stringify({ colors: req.body.look.colors ?? null, access: req.body.look.access ?? null });
    if (t !== await readFile(OWN_LOOK, 'utf8').catch(() => '')) await mkdir(dirname(OWN_LOOK), { recursive: true }).then(() => writeFile(OWN_LOOK, t)).catch(() => {});
  }
  for (const rel of Array.isArray(req.body?.remove) ? req.body.remove : []) {
    const dest = credDest(rel);
    if (dest && !(rel in theirs)) await rm(dest, { force: true });
  }
  accountCreds = new Set(Object.keys(theirs).filter(credDest));
  const newer = {}, want = [];
  for (const rel of accountCreds) {
    const dest = credDest(rel);
    const mine = await mtimeOf(dest), their = Number(theirs[rel]) || 0;
    if (mine > their) newer[rel] = { b64: (await readFile(dest)).toString('base64'), mtime: mine };
    else if (their > mine) want.push(rel);
  }
  return { newer, want };
});

// Friday sends files (right after a connect, or the ones /sync said we want).
app.post('/api/creds/import', async (req, reply) => {
  if (!mcpIsStatic(req)) return reply.code(401).send({ error: 'unauthorized' });
  const files = req.body?.files;
  if (!files || typeof files !== 'object') return reply.code(400).send({ error: 'no files' });
  let written = 0, kept = 0;
  for (const [rel, b64] of Object.entries(files)) {
    const dest = credDest(rel);
    if (!dest || typeof b64 !== 'string') continue;
    const mt = Number(req.body?.mtimes?.[rel]) || 0;
    if (mt && (await mtimeOf(dest)) > mt) { kept++; continue; }
    await mkdir(dirname(dest), { recursive: true });
    // temp + rename: a running CLI may read this file at any moment.
    const tmp = `${dest}.sync-tmp`;
    await writeFile(tmp, Buffer.from(b64, 'base64'), { mode: 0o600 });
    if (mt) await utimes(tmp, new Date(), new Date(mt)); // the source's time, so the next compare is fair
    await rename(tmp, dest);
    written++;
  }
  return { ok: true, written, kept };
});

// ---- Auth routes ----
app.post('/api/login', async (req, reply) => {
  const { password } = req.body || {};
  if (!checkPassword(password)) {
    return reply.code(401).send({ error: 'invalid password' });
  }
  const token = issueToken();
  reply.setCookie(config.cookieName, token, { ...cookieOpts(req), maxAge: config.cookieMaxAge });
  return { ok: true };
});

// Hosted tenants: the login page offers "Sign in with your FridayOS account".
// Only the origin-derived SSO link goes out — ACCOUNT_URL itself carries a token.
app.get('/api/login/sso', async () => {
  try {
    return { url: config.accountUrl ? `${new URL(config.accountUrl).origin}/api/tenant/sso/open?app=ccdeck` : null };
  } catch { return { url: null }; }
});

// Phone sign-in by QR (systems /account): the app trades the QR's short-lived SSO token for the
// password it then logs in with, as Friday's and indrajaal's /api/pair do.
app.post('/api/pair', async (req, reply) => {
  if (!(await redeemSsoToken(req.body?.sso))) return reply.code(401).send({ ok: false });
  return { ok: true, password: config.password };
});

app.post('/api/logout', async (req, reply) => {
  reply.clearCookie(config.cookieName, cookieOpts(req));
  return { ok: true };
});

// ---- Session API ----
app.get('/api/sessions', async () => {
  // queued: Friday's starts waiting for a slot; max: the session cap (0 = none).
  const [sessions, links] = await Promise.all([enrichedSessions(), fridayLinks()]);
  for (const s of sessions) { // the Friday threads it reports to, one per thread (Friday keys by live id or tmux name)
    const ids = [s.liveSessionId, s.resumedFrom, s.name].filter(Boolean);
    const mine = links.filter((l) => ids.includes(l.session_id) || l.name === s.name);
    s.fridayThreads = [...new Map(mine.map((l) => [l.conversation_id, { title: l.title, url: l.url }])).values()];
  }
  // The look rides this poll, so an open page follows Friday without a reload.
  return { sessions, queued: queued(), max: config.maxSessions, ...(await ownLook()) };
});

// tmux sessions on other tailnet hosts (POLYMUX_REMOTE_HOSTS), listed over SSH.
// Attach via /ws/attach?session=remote:<host>:<name>. Read-only listing; the
// heavy session actions (kill/rename/notes) stay local-only for now.
app.get('/api/remote/sessions', async () => {
  return { hosts: config.remoteHosts.map((h) => h.label), sessions: await listRemoteSessions() };
});

// prompt: typed into the CLI once it boots (the iOS app's Siri and share sheet start work this way).
app.post('/api/sessions', async (req, reply) => {
  const { dir, title, resume, fork, browser, kind, model, prompt } = req.body || {};
  if (!dir) return reply.code(400).send({ error: 'dir is required' });
  try {
    // Don't launch a duplicate: if the session being resumed is already running,
    // hand back the existing one so the client can just open it. Forking is the
    // exception — it intentionally branches off into a NEW session even when the
    // original is live, so skip the dedup guard.
    if (resume && !fork) {
      const existing = (await enrichedSessions()).find(
        (s) => s.resumedFrom === resume || s.liveSessionId === resume,
      );
      if (existing) return { name: existing.name, alreadyRunning: true };
    }
    // Resuming a session? Seed it with any external notes saved from outside chats
    // so it picks up what happened elsewhere (consumed so it won't re-inject).
    const notes = resume && !fork ? await consumeNotesSeed(resume) : undefined;
    const seed = [notes, typeof prompt === 'string' ? prompt.trim() : ''].filter(Boolean).join('\n\n') || undefined;
    const name = await createSession({ dir, title, resume, fork, seed, browser, kind, model });
    return { name };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// Past Claude, Codex and agy sessions on disk (resumable), excluding any
// that are currently running — those live in the Active tab, so History stays clean.
app.get('/api/history', async () => {
  const hist = await listHistory(), cliPast = await cliHistory();
  hist.sessions = [...hist.sessions, ...cliPast].sort((a, b) => b.lastModified - a.lastModified);
  hist.total = (hist.total ?? 0) + cliPast.length;
  try {
    const live = new Set();
    for (const s of await enrichedSessions()) {
      if (s.liveSessionId) live.add(s.liveSessionId);
      if (s.resumedFrom) live.add(s.resumedFrom);
    }
    const notes = await pendingCounts();
    const sessions = hist.sessions
      .filter((s) => !live.has(s.sessionId))
      .map((s) => ({ ...s, noteCount: notes.get(s.sessionId) || 0 }));
    const excluded = hist.sessions.length - sessions.length;
    return { ...hist, sessions, total: Math.max(sessions.length, hist.total - excluded) };
  } catch {
    return hist;
  }
});

// Every session, running or past, with the typed words in its title or said in it: the search box on
// the deck. `text` = the words around the match, \x02 and \x03 about each match, secrets masked.
app.get('/api/history/search', async (req) => {
  const words = wordsOf(String(req.query.q || '').slice(0, 200));
  if (!words.length) return { sessions: [], left: 0 };
  const found = await searchSaid(words);
  return { sessions: matches(words, found).slice(0, 60).map(({ file, bytes, ...s }) => s), left: found.left };
});

// Read pending external notes for a session (for the note viewer). If the id
// belongs to a running session's lineage, show notes for the whole lineage (so
// the viewer matches the badge count even after the live id changed on resume).
app.get('/api/notes/:sessionId', async (req, reply) => {
  try {
    const id = req.params.sessionId;
    let s;
    try { s = (await enrichedSessions()).find((x) => lineageIds(x).includes(id)); } catch { /* offline */ }
    return { notes: s ? await readPendingMany(lineageIds(s)) : await readPending(id) };
  } catch (err) { return reply.code(err.statusCode || 500).send({ error: err.message }); }
});

// Drop a single pending note the user no longer wants (before it's delivered).
app.delete('/api/notes/:sessionId/:id', async (req, reply) => {
  try { await deleteNote(req.params.sessionId, req.params.id); return { ok: true }; }
  catch (err) { return reply.code(err.statusCode || 500).send({ error: err.message }); }
});

// Edit a single pending note's text.
app.patch('/api/notes/:sessionId/:id', async (req, reply) => {
  try {
    const summary = (req.body?.summary ?? req.body?.text ?? '').toString().trim();
    if (!summary) return reply.code(400).send({ error: 'note text is empty' });
    await editNote(req.params.sessionId, req.params.id, summary);
    return { ok: true };
  } catch (err) { return reply.code(err.statusCode || 500).send({ error: err.message }); }
});

app.delete('/api/sessions/:name', async (req, reply) => {
  try {
    // Still waiting for a slot → there is nothing to kill, just take it out of line.
    if (await cancelQueued(req.params.name)) return { ok: true, cancelled: true };
    await killSession(req.params.name);
    return { ok: true };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// A parked pane is showing a background job (summary-seeded), not its full-context main
// conversation. Swap the pane for one resumed on main. Killing the pane only drops the
// job's viewer — the job itself runs in Claude's daemon.
app.post('/api/sessions/:name/main', async (req, reply) => {
  try {
    const all = await enrichedSessions();
    const s = all.find((x) => x.name === req.params.name);
    if (!s?.parked?.main) return reply.code(409).send({ error: 'This session is not on a background job' });
    const open = all.find((x) => x !== s && (x.liveSessionId === s.parked.main || x.resumedFrom === s.parked.main));
    if (open) return { name: open.name, alreadyRunning: true };
    await killSession(s.name); // before resuming, so two processes never share main
    const name = await createSession({ dir: s.dir, title: s.title, resume: s.parked.main, kind: s.kind, origin: s.origin });
    return { name };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// The status can be 10 s old (claude agents), so the screen has the last word: a turn shows
// "esc to interrupt".
const betweenTurns = async (s) => s.claudeStatus === 'idle' && !s.waitingFor && !/esc to (interrupt|cancel)/i.test(await capturePane(s.name, 0));

// Its CLI quit (sessions show `exited`), or it's idle and the user wants it restarted (Restart: a
// newer CLI is installed): launch it again in the same tile, on the conversation it last ran.
app.post('/api/sessions/:name/relaunch', async (req, reply) => {
  try {
    const all = await enrichedSessions();
    const s = all.find((x) => x.name === req.params.name);
    if (!s) return reply.code(404).send({ error: 'No such session' });
    // A restart mid-turn would cut the turn off.
    if (!s.exited && !await betweenTurns(s))
      return reply.code(409).send({ error: 'It is working. Restart it once it is idle.' });
    // On a stand-in (swap.js) the tag is the other engine's conversation: only its own last one fits.
    const resume = s.lastLive || (s.swap ? undefined : s.resumedFrom) || undefined;
    if (resume && all.some((x) => x !== s && x.liveSessionId === resume)) return reply.code(409).send({ error: 'That conversation is open in another session' });
    await relaunch(s.name, { kind: s.kind, resume, tag: s.resumedFrom || undefined, swap: s.swap });
    return { name: s.name };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// Continue a session on another connected engine, after its own ran out, in the same tile
// (swap.js; what auto-continue does on its own). Picking the engine it started on goes back.
app.post('/api/sessions/:name/continue', async (req, reply) => {
  try {
    const kind = req.body?.kind;
    const s = (await enrichedSessions()).find((x) => x.name === req.params.name);
    if (!s?.liveSessionId) return reply.code(409).send({ error: 'This session has no conversation to continue' });
    if (kind === (s.kind || 'claude') || !(await availableProviders()).some((p) => p.kind === kind && p.gate !== 'setup')) return reply.code(400).send({ error: 'Pick another connected engine' });
    await standIn(s, kind);
    return { name: s.name };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// Back from a stand-in to the session's own engine and conversation, with what the stand-in did.
app.post('/api/sessions/:name/back', async (req, reply) => {
  try {
    const s = (await enrichedSessions()).find((x) => x.name === req.params.name);
    if (!s?.swap) return reply.code(409).send({ error: 'This session is on its own engine' });
    await mergeBack(s);
    return { name: s.name };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// Auto-continue settings: { auto, publik } (swap.js). Publik is opt-in: it bills per turn.
app.get('/api/auto-continue', async () => autoPrefs());
app.post('/api/auto-continue', async (req) => setAutoPrefs(req.body || {}));

// The look, Soft (default) or Bold (FridayOS theme pack): kept here so it follows the user across devices.
const LOOK_FILE = join(homedir(), '.claude', 'cc-deck', 'look');
const OWN_LOOK = join(homedir(), '.claude', 'cc-deck', 'own-look.json');
const readLook = () => readFile(LOOK_FILE, 'utf8').then((t) => (t.trim() === 'bold' ? 'bold' : 'soft'), () => 'soft');
app.post('/api/look', async (req) => {
  const look = req.body?.look === 'bold' ? 'bold' : 'soft';
  await mkdir(dirname(LOOK_FILE), { recursive: true });
  await writeAtomic(LOOK_FILE, look);
  return { look };
});

// Inject any pending external notes into a RUNNING session (live), then consume.
app.post('/api/sessions/:name/apply-notes', async (req, reply) => {
  try {
    const s = (await enrichedSessions()).find((x) => x.name === req.params.name);
    if (!s?.liveSessionId) return reply.code(400).send({ error: 'No live Claude session to apply notes to' });
    // Before consuming: typing the notes into a prompt would answer it, so they stay pending.
    if ((await openMenu(s.name, waitState(s))).length) return reply.code(409).send({ error: 'The session is showing a prompt. Answer it first; the notes are kept.' });
    const seed = await consumeNotesSeedMany(lineageIds(s));
    if (!seed) return { applied: 0 };
    await sendText(req.params.name, seed);
    return { applied: 1 };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// Type a line into a running session (the iOS share sheet), as MCP send_to_session: a question
// picker is closed and the text answers it; a permission dialog is never answered (409).
app.post('/api/sessions/:name/send', async (req, reply) => {
  const text = (req.body?.text ?? '').toString().trim();
  if (!text) return reply.code(400).send({ error: 'Nothing to send.' });
  try {
    const s = (await enrichedSessions()).find((x) => x.name === req.params.name);
    if (!s) return reply.code(410).send({ error: 'That Deep Session has ended.' });
    const r = await relayText(s.name, text, waitState(s));
    if (r.opts) return reply.code(409).send({ error: 'It is waiting on a choice. Answer it in Polymux first; nothing was sent.' });
    if (r.unsent) return reply.code(409).send({ error: 'It is typed in, but the session did not take the Enter. Press Enter there in Polymux.' });
    return { ok: true };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// The iOS app's device token for push (stored either way; pushes go out only with POLYMUX_APNS_*).
app.post('/api/push/apns', async (req, reply) => {
  try {
    await registerDevice(req.body || {});
    return { ok: true, enabled: apnsEnabled() };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

app.patch('/api/sessions/:name', async (req, reply) => {
  const { title } = req.body || {};
  try {
    await renameSession(req.params.name, title);
    return { ok: true };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

app.get('/api/sessions/:name/preview', async (req, reply) => {
  try {
    const text = await capturePane(req.params.name);
    return { text };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// ---- Session graph (read-only branch/conversation tree) ----
app.get('/api/transcripts/:id/graph', async (req, reply) => {
  try {
    return await buildGraph(req.params.id, req.query.cwd);
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});
app.get('/api/transcripts/:id/thread', async (req, reply) => {
  try {
    return await buildThread(req.params.id, req.query.uuid, req.query.cwd);
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// Share context from one session into a new or running session (handoff).
app.post('/api/handoff', async (req, reply) => {
  const b = req.body || {};
  if (!b.sourceId && !(Array.isArray(b.sources) && b.sources.length)) {
    return reply.code(400).send({ error: 'sourceId or sources is required' });
  }
  try {
    return await runHandoff({
      sourceId: b.sourceId, cwd: b.cwd, uuid: b.uuid || null,
      sources: Array.isArray(b.sources) ? b.sources : null, // multi-session seed
      scope: b.scope === 'thread' ? 'thread' : 'summary',
      dest: b.dest === 'running' ? 'running' : 'new',
      targetSession: b.targetSession, targetDir: b.targetDir, title: b.title,
      browser: !!b.browser,
    });
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// Upload files/folders into a session's working directory. Multipart; each
// part's filename carries its relative path (for folder uploads). Writes are
// confined to the session's cwd (which must be under an allowed root).
function safeRelPath(name) {
  const parts = String(name || '').split('/').filter((p) => p && p !== '.' && p !== '..');
  return parts.join('/');
}
const pathExists = (p) => access(p).then(() => true).catch(() => false);

// Find a non-conflicting path by appending " (1)", " (2)", … before the extension.
async function uniquePath(p) {
  if (!(await pathExists(p))) return p;
  const dir = dirname(p), b = basename(p);
  const dot = b.lastIndexOf('.');
  const stem = dot > 0 ? b.slice(0, dot) : b;
  const ext = dot > 0 ? b.slice(dot) : '';
  for (let i = 1; i < 10000; i++) {
    const cand = join(dir, `${stem} (${i})${ext}`);
    if (!(await pathExists(cand))) return cand;
  }
  return p;
}

// Which of the given relative names already exist under `dir` (overwrite check).
app.post('/api/upload/check', async (req, reply) => {
  let baseDir;
  try { baseDir = await resolveAllowedDir(req.query.dir); } catch (err) { return reply.code(err.statusCode || 400).send({ error: err.message }); }
  const names = Array.isArray(req.body?.names) ? req.body.names : [];
  const exists = [];
  for (const n of names) {
    const rel = safeRelPath(n);
    if (rel && (await pathExists(resolve(baseDir, rel)))) exists.push(rel);
  }
  return { exists };
});

app.post('/api/upload', async (req, reply) => {
  let baseDir;
  try {
    // Prefer an explicit (validated) destination dir; fall back to the session cwd.
    baseDir = req.query.dir ? await resolveAllowedDir(req.query.dir) : await sessionDir(req.query.session);
  } catch (err) { return reply.code(err.statusCode || 400).send({ error: err.message }); }
  // attach=1: files for a prompt go in .polymux/uploads, a folder git ignores (its .gitignore is
  // "*"), so a photo shared to a session never lands in a commit. Same-named files are kept.
  if (req.query.attach === '1') {
    const top = join(baseDir, '.polymux');
    await mkdir(top, { recursive: true });
    await writeFile(join(top, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => {});
    baseDir = join(top, 'uploads');
  }
  // On a name conflict: 'skip' (default), 'overwrite', or 'rename' (keep both).
  const mode = req.query.attach === '1' ? 'rename' : req.query.mode || (req.query.overwrite === '1' ? 'overwrite' : 'skip');
  const names = [];
  const skipped = [];
  try {
    for await (const part of req.files()) {
      // The relative path is carried in the field name ("f:<path>") because
      // multipart basenames part.filename — so folder structure survives.
      const raw = part.fieldname && part.fieldname.startsWith('f:') ? part.fieldname.slice(2) : part.filename;
      const rel = safeRelPath(raw);
      if (!rel) { part.file.resume(); continue; }
      let dest = resolve(baseDir, rel);
      // Defense in depth: the resolved path must stay inside the target dir.
      if (dest !== baseDir && !dest.startsWith(baseDir + sep)) { part.file.resume(); continue; }
      if (await pathExists(dest)) {
        if (mode === 'skip') { part.file.resume(); skipped.push(rel); continue; }
        if (mode === 'rename') dest = await uniquePath(dest);
        // 'overwrite' keeps dest as-is
      }
      await mkdir(dirname(dest), { recursive: true });
      await pipeline(part.file, createWriteStream(dest));
      names.push(relative(baseDir, dest)); // actual written path (may be renamed)
    }
  } catch (err) {
    return reply.code(500).send({ error: err.message });
  }
  return { count: names.length, dir: baseDir, names, skipped };
});

// ---- file explorer (browse / download / delete within allowed roots) ----
app.get('/api/files', async (req, reply) => {
  try {
    const abs = await resolveAllowedDir(req.query.path || config.roots[0]);
    const ents = await readdir(abs, { withFileTypes: true });
    const entries = [];
    for (const e of ents) {
      if (e.name.startsWith('.')) continue; // hide dotfiles
      const s = await stat(join(abs, e.name)).catch(() => null);
      entries.push({
        name: e.name,
        type: e.isDirectory() ? 'dir' : 'file',
        sizeKb: s && s.isFile() ? Math.round(s.size / 1024) : null,
        mtime: s ? s.mtimeMs : null,
      });
    }
    entries.sort((a, b) => (a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : a.name.localeCompare(b.name)));
    const parent = config.roots.some((r) => abs === r) ? null : dirname(abs);
    return { path: abs, parent, roots: config.roots, entries };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

const inRoots = (p) => config.roots.some((r) => p === r || p.startsWith(r + sep));
app.get('/api/files/download', async (req, reply) => {
  try {
    const p = resolve(req.query.path || '');
    if (!inRoots(p)) return reply.code(400).send({ error: 'Path must be under an allowed root' });
    const s = await stat(p);
    if (!s.isFile()) return reply.code(400).send({ error: 'Not a file' });
    reply.header('Content-Disposition', `attachment; filename="${basename(p).replace(/"/g, '')}"`);
    reply.header('Content-Type', 'application/octet-stream');
    return reply.send(createReadStream(p));
  } catch (err) {
    return reply.code(err.statusCode || 404).send({ error: 'File not found' });
  }
});

// Files a running session sent the user, newest first, each once. They open through the download route
// above; `why` says why one doesn't (it serves the allowed roots only).
app.get('/api/sessions/:name/sent', async (req, reply) => {
  const s = (await enrichedSessions()).find((x) => x.name === req.params.name);
  if (!s) return reply.code(404).send({ error: 'No such session' });
  const last = new Map((await sentBy(s)).map((f) => [f.path, f]));
  const there = (p) => stat(p).then((x) => x.isFile(), () => false);
  return { files: await Promise.all([...last.values()].sort((a, b) => b.at - a.at).map(async (f) => ({
    ...f, why: !inRoots(f.path) ? 'Outside the folders Polymux may open' : await there(f.path) ? '' : 'No longer there',
  }))) };
});

app.post('/api/files/delete', async (req, reply) => {
  const paths = Array.isArray(req.body?.paths) ? req.body.paths : [];
  const result = { deleted: 0, errors: [] };
  for (const raw of paths) {
    const p = resolve(String(raw || ''));
    // Refuse to delete an allowed root itself; only things strictly under one.
    const inside = config.roots.some((r) => p.startsWith(r + sep)) && !config.roots.includes(p);
    if (!inside) { result.errors.push(`${raw}: outside allowed roots`); continue; }
    try { await rm(p, { recursive: true, force: false }); result.deleted += 1; }
    catch (e) { result.errors.push(`${basename(p)}: ${e.code || e.message}`); }
  }
  return result;
});

// ---- Storage / retention hub (controlled, selective deletes) ----
app.get('/api/storage', async (req, reply) => {
  try {
    return await listArtifacts();
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});
app.post('/api/storage/delete', async (req, reply) => {
  const b = req.body || {};
  try {
    // Protect transcripts of currently-running sessions from deletion.
    const protectedIds = new Set();
    for (const s of await enrichedSessions()) {
      if (s.liveSessionId) protectedIds.add(s.liveSessionId);
      if (s.resumedFrom) protectedIds.add(s.resumedFrom);
      if (s.lastLive) protectedIds.add(s.lastLive); // its CLI has quit, but Relaunch reopens this one
    }
    const r = await deleteArtifacts(
      { handoffs: b.handoffs || [], caches: b.caches || [], transcripts: b.transcripts || [], scratch: b.scratch || [] },
      protectedIds,
    );
    searchSaid([]).catch(() => {}); // what a deleted transcript said leaves the search index too
    return r;
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// ---- MCP endpoint (remote Model Context Protocol, Streamable HTTP) ----
// Lets another Claude (claude.ai, Claude Code, …) search + pull context from your
// past sessions. Bearer-gated; disabled unless POLYMUX_MCP_TOKEN is set. Stateful:
// initialize creates a session (server+transport) keyed by Mcp-Session-Id.
const mcpSessions = new Map(); // sessionId -> { server, transport, seen, streams }
// Clients that never DELETE (Friday opens a session per tool call) would pile sessions up
// until node OOMs — that took down a 1 GB hosted VM in ~15h. Drop sessions idle this long
// unless a GET stream is open; an expired id gets 404, which tells spec clients to re-init.
const MCP_IDLE_MS = Number(process.env.POLYMUX_MCP_IDLE_MS) || 30 * 60_000;
setInterval(() => {
  const cutoff = Date.now() - MCP_IDLE_MS;
  for (const [id, e] of mcpSessions) {
    if (e.streams > 0 || e.seen > cutoff) continue;
    mcpSessions.delete(id);
    e.server.close().catch(() => {});
  }
}, Math.min(60_000, MCP_IDLE_MS)).unref();
// Accept either the static bearer token (Claude Code) or an OAuth access token (claude.ai).
function mcpAuthed(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return false;
  const tok = h.slice(7);
  if (config.mcpToken && tok === config.mcpToken) return true;
  if (config.mcpTokenReadonly && tok === config.mcpTokenReadonly) return true;
  return !!oauth.verifyAccessToken(tok);
}
// True only for the static-bearer (e.g. Claude Code / a headless agent), not OAuth connectors —
// gates the session-control tools that spawn/drive real claude processes.
function mcpIsStatic(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') && !!config.mcpToken && h.slice(7) === config.mcpToken;
}
function mcpUnauthorized(req, reply) {
  reply.header('WWW-Authenticate', `Bearer resource_metadata="${oauth.baseUrl(req)}/.well-known/oauth-protected-resource"`);
  return reply.code(401).send({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });
}

// OAuth 2.1 metadata + endpoints (for claude.ai remote connectors).
app.get('/.well-known/oauth-protected-resource', async (req) => oauth.protectedResourceMeta(oauth.baseUrl(req)));
app.get('/.well-known/oauth-protected-resource/mcp', async (req) => oauth.protectedResourceMeta(oauth.baseUrl(req)));
app.get('/.well-known/oauth-authorization-server', async (req) => oauth.authServerMeta(oauth.baseUrl(req)));
app.post('/oauth/register', async (req, reply) => {
  try { return reply.code(201).send(oauth.registerClient(req.body || {})); }
  catch (err) { return reply.code(err.statusCode || 400).send({ error: err.message }); }
});
app.get('/oauth/authorize', async (req, reply) => {
  try { return reply.type('text/html').send(oauth.authorizePage(req.query)); }
  catch (err) { return reply.code(err.statusCode || 400).send(err.message); }
});
app.post('/oauth/authorize', async (req, reply) => {
  const form = req.body || {};
  try { return reply.redirect(oauth.approveAuthorize(form)); }
  catch (err) {
    if (err.statusCode === 401) return reply.type('text/html').send(oauth.authorizePage({ ...form, _err: err.message }));
    return reply.code(err.statusCode || 400).send(err.message);
  }
});
app.post('/oauth/token', async (req, reply) => {
  reply.header('Cache-Control', 'no-store');
  try { return oauth.tokenExchange(req.body || {}); }
  catch (err) { return reply.code(err.statusCode || 400).send({ error: err.message }); }
});

// Friday sends files along with a message (20 MB of them, as base64). Checked before the body is read.
app.post('/mcp', { bodyLimit: 32 << 20, onRequest: async (req, reply) => { if (!mcpAuthed(req)) return mcpUnauthorized(req, reply); } }, async (req, reply) => {
  const sid = req.headers['mcp-session-id'];
  const isInit = req.body && !Array.isArray(req.body) && req.body.method === 'initialize';
  let transport;
  if (sid && mcpSessions.has(sid)) {
    const entry = mcpSessions.get(sid);
    entry.seen = Date.now();
    transport = entry.transport;
  } else if (!sid && isInit) {
    // Which Polymux session is calling, by its own say-so (a header its launch config sets). Not a
    // connector's: a session gets notes and files from Friday that no outside chat does.
    const own = [config.mcpToken, config.mcpTokenReadonly].some((t) => t && req.headers.authorization === `Bearer ${t}`);
    const caller = own && /^[\w.-]{1,64}$/.test(req.headers['x-polymux-session'] || '') ? req.headers['x-polymux-session'] : '';
    const server = createMcpServer({ sessionControl: mcpIsStatic(req), caller });
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => mcpSessions.set(id, { server, transport, seen: Date.now(), streams: 0 }),
    });
    transport.onclose = () => { if (transport.sessionId) mcpSessions.delete(transport.sessionId); };
    await server.connect(transport);
  } else {
    return reply.code(sid ? 404 : 400).send({ jsonrpc: '2.0', id: null, error: { code: -32000, message: sid ? 'Session not found' : 'No valid session ID' } });
  }
  reply.hijack();
  await transport.handleRequest(req.raw, reply.raw, req.body);
});
// GET = server→client SSE stream; DELETE = end session. Both need a live session.
async function mcpBySession(req, reply) {
  if (!mcpAuthed(req)) return reply.code(401).send({ error: 'Unauthorized' });
  const sid = req.headers['mcp-session-id'];
  const entry = sid && mcpSessions.get(sid);
  if (!entry) return reply.code(sid ? 404 : 400).send({ error: sid ? 'Session not found' : 'No valid session ID' });
  entry.seen = Date.now();
  if (req.method === 'GET') {
    entry.streams++;
    req.raw.on('close', () => { entry.streams--; entry.seen = Date.now(); });
  }
  reply.hijack();
  await entry.transport.handleRequest(req.raw, reply.raw);
}
app.get('/mcp', mcpBySession);
app.delete('/mcp', mcpBySession);

// ---- Filesystem picker ----
app.get('/api/fs', async (req, reply) => {
  const path = req.query.path || config.roots[0];
  try {
    return await listDirs(path);
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

// Create a folder under `parent`, then return the refreshed listing + new path.
app.post('/api/fs', async (req, reply) => {
  const { parent, name } = req.body || {};
  try {
    const created = await createDir(parent, name);
    return { created, ...(await listDirs(parent)) };
  } catch (err) {
    return reply.code(err.statusCode || 500).send({ error: err.message });
  }
});

async function ownLook() {
  const own = await readFile(OWN_LOOK, 'utf8').then(JSON.parse, () => null); // { colors, access }; before A04 the bare colours
  return { ownLook: own && 'colors' in own ? own.colors : own, ownAccess: own?.access ?? null };
}
app.get('/api/config', async () => {
  return { look: await readLook(), ...(await ownLook()), roots: config.roots, launchCommand: config.launchCommand, home: process.env.HOME || '', providers: await Promise.all((await availableProviders()).map(async (p) => ({ ...p, signin: await signin(p.kind) }))), account_url: config.accountUrl };
});

// Build version = the client bundle's mtime. The UI polls this and offers a
// reload when it changes (so a redeploy is picked up without manual refresh).
// behind = upstream commits not installed yet (self-host git checkouts; else null).
app.get('/api/version', async () => {
  let v = 0;
  try { v = Math.round(statSync(join(publicDir, 'dashboard.js')).mtimeMs); } catch { /* not built */ }
  const behind = updateBehind();
  return behind ? { v, behind, dir: ROOT } : { v };
});

// ---- Usage / ROI ----
app.get('/api/burn', async () => {
  const [burn, publik, auto] = await Promise.all([getBurn(), getWallet(), autoPrefs()]);
  return publik ? { ...burn, publik, auto } : burn;
});

app.get('/api/usage', async (req, reply) => {
  try {
    return await getUsage(req.query.billingDay);
  } catch (err) {
    return reply.code(500).send({ error: err.message });
  }
});

// Metadata about the last snapshot (for the "last snapshot" indicator).
app.get('/api/restore', async () => {
  const snap = await loadSnapshot();
  return { at: snap?.at || null, count: snap?.sessions?.length || 0 };
});

// Snapshot the active sessions now (so they're restored on next startup/reboot).
// Also reports how many are still "working" (in-flight) so the UI can tell you
// whether it's safe to reboot for a clean restore.
app.post('/api/restore/snapshot', async (req, reply) => {
  try {
    const count = await captureSnapshot();
    let busy = 0;
    try { busy = (await enrichedSessions()).filter((s) => s.claudeStatus === 'busy').length; } catch { /* */ }
    return { count, busy };
  } catch (err) { return reply.code(500).send({ error: err.message }); }
});

// ---- WebSocket: terminal attach ----
app.register(async (instance) => {
  instance.get('/ws/attach', { websocket: true }, (socket, req) => {
    attachHandler(socket, req.raw);
  });
  instance.get('/ws/nvim', { websocket: true }, (socket, req) => {
    nvimHandler(socket, req.raw);
  });
});

await loadQueue();
const address = await app.listen({ port: config.port, host: config.bind });
app.log.info(`Polymux listening on ${address} (roots: ${config.roots.join(', ')})`);

// Keep Polymux's dedicated tmux server alive even when it has no sessions.
await initServer().catch(() => {});

// Sign in with publik: Publik's gate runs at each start, before the deck (the browser shows it), and
// counts usage (off with DO_NOT_TRACK=1 or PUBLIK_TELEMETRY=off). Another AI signed in here, or
// POLYMUX_PUBLIK=off, skips it unless someone picked "Use Publik models"; then nobody else contacts Publik.
const publikAtStart = await publikRequired();
if (publikAtStart || readCredential()?.choice) runGate(publikAtStart);

// Register the read-only Polymux MCP with agy (persistent, idempotent) so agy
// sessions get the same handoff-aware toolset as Claude/Codex. Best-effort.
registerAgyMcp().catch(() => {});
registerAgyHooks().catch(() => {}); // + turn-telemetry hooks (hosted only)

// Push session-state transitions to Friday the instant they happen (opt-in; no-op unless
// POLYMUX_FRIDAY_REACH_URL is set) — so Friday reacts without polling.
startReachMonitor();
startTurnTelemetry(); // per-turn RAM/CPU → systems (hosted only; inert otherwise)
startUpdateChecks(); // self-host "update" pill (off on hosted tenants)
setTimeout(() => searchSaid([]).catch(() => {}), 30_000).unref(); // read what was said since the last run, after a start's own rush

// On a fresh boot (no sessions running), restore the sessions that were active
// before the box went down; then keep a periodic snapshot as a safety net.
restoreIfBoot()
  .then((r) => {
    if (r?.restored) app.log.info(`restored ${r.restored}/${r.total} session(s) from snapshot`);
    else if (r?.reason) app.log.info(`session restore skipped: ${r.reason}`);
  })
  .catch((e) => app.log.warn(`session restore failed: ${e.message}`))
  .finally(() => { setInterval(() => captureSnapshot().catch(() => {}), 120_000); startSlots(); startReaper(); startSwaps(enrichedSessions); startScratchMover(enrichedSessions, betweenTurns); startCleanupRequests(enrichedSessions, plan); });

// Snapshot on graceful stop (systemctl stop / reboot) so nothing is lost.
let ccdeckStopping = false;
async function snapshotAndExit() {
  if (ccdeckStopping) return;
  ccdeckStopping = true;
  try { await Promise.race([captureSnapshot({ skipIfEmpty: true }), new Promise((r) => setTimeout(r, 5000))]); } catch { /* */ }
  process.exit(0);
}
process.on('SIGTERM', snapshotAndExit);
process.on('SIGINT', snapshotAndExit);

// Warm the pricing cache in the background so the first Usage load is instant.
getPricing()
  .then((p) => app.log.info(`pricing: ${p.source}${p.stale ? ' (stale)' : ''}`))
  .catch(() => {});
