import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { slash } from '../src/platform.js';

// The real server as a browser uses it, with a stand-in CLI, a private tmux server and a scratch
// HOME that has a space in its name (Windows user folders often do).
const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'polymux server '))); // GitHub's Windows gives RUNNER~1
const proj = join(home, 'My project');
const bin = join(home, 'bin');
mkdirSync(proj); mkdirSync(bin);
const LOG = join(home, 'cli.log');
writeFileSync(join(bin, 'fakeclaude.cjs'), `
const log = (o) => require('fs').appendFileSync(${JSON.stringify(LOG)}, JSON.stringify(o) + '\\n');
log({ argv: process.argv.slice(2), session: process.env.POLYMUX_SESSION, cwd: process.cwd(), ro: process.env.POLYMUX_RO, leaked: [process.env.PORT, process.env.POLYMUX_PASSWORD].filter(Boolean) });
process.stdin.setRawMode(true); process.stdin.resume(); process.stdout.write('\\u276f ');
let buf = ''; process.stdin.on('data', (d) => { for (const c of String(d)) {
  if (c !== '\\r') { buf += c; process.stdout.write(c); continue; }
  log({ line: buf }); process.stdout.write('\\r\\n' + (buf.startsWith('/rename') ? 'Session renamed to it' : 'got ' + buf.length) + '\\r\\n\\u276f '); buf = '';
} });`);
writeFileSync(join(bin, 'fakeclaude'), `#!/bin/sh\nexec '${process.execPath}' '${join(bin, 'fakeclaude.cjs')}' "$@"\n`);
chmodSync(join(bin, 'fakeclaude'), 0o755);
writeFileSync(join(bin, 'fakeclaude.cmd'), `@"${process.execPath}" "${join(bin, 'fakeclaude.cjs')}" %*\r\n`);

const port = await new Promise((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const socket = `polymux-server-${process.pid}`;
let out = '';
const server = spawn(process.execPath, ['src/server.js'], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  env: { ...process.env, HOME: home, USERPROFILE: home, PATH: `${bin}${delimiter}${process.env.PATH}`, PORT: String(port), POLYMUX_BIND: '127.0.0.1',
    POLYMUX_PASSWORD: 'test-password', POLYMUX_SECRET: 'test-secret', POLYMUX_ROOTS: home, POLYMUX_TMUX_SOCKET: socket, POLYMUX_LAUNCH: 'fakeclaude',
    POLYMUX_MCP_TOKEN_READONLY: "ro'token", POLYMUX_SESSION_MCP: 'on', POLYMUX_RESTORE: 'off', POLYMUX_PUBLIK: 'off', POLYMUX_UPDATE_CHECK: 'off', POLYMUX_TURN_TELEMETRY: 'off', POLYMUX_STOP_WITH_STDIN: '1' },
});
for (const s of [server.stdout, server.stderr]) s.on('data', (d) => { out += d; });
test.after(() => { server.kill(); try { execFileSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'pipe' }); } catch {} });

const base = `http://127.0.0.1:${port}`;
let cookie = '';
const http = (path, opts = {}) => fetch(base + path, { ...opts, headers: { cookie, ...(opts.json ? { 'content-type': 'application/json' } : {}) }, body: opts.json ? JSON.stringify(opts.json) : opts.body });
const json = async (path, opts) => (await http(path, opts)).json();
const log = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
async function until(what, fn, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) { const v = await fn(); if (v) return v; }
  assert.fail(`${what}\n${out}\n${JSON.stringify(log())}`);
}

test('log in, start a session, type into it from the browser, move files, close it', async () => {
  await until('the server starts', () => http('/healthz').then((r) => r.ok, () => false));
  assert.equal((await http('/api/sessions')).status, 401);
  assert.equal((await http('/api/login', { method: 'POST', json: { password: 'wrong' } })).status, 401);
  cookie = (await http('/api/login', { method: 'POST', json: { password: 'test-password' } })).headers.get('set-cookie').split(';')[0];

  const { name, error } = await json('/api/sessions', { method: 'POST', json: { dir: proj, title: 'First one', prompt: 'say “hi” — ✓' } });
  assert.ok(name, error);
  await until('the prompt is typed in', () => log().some((l) => l.line === 'say “hi” — ✓'));
  const { argv, session, cwd, ro, leaked } = log()[0];
  assert.deepEqual(leaked, []); // our port and password stay out of sessions
  assert.deepEqual([session, slash(cwd).toLowerCase(), ro], [name, slash(proj).toLowerCase(), "ro'token"]);
  assert.equal(JSON.parse(readFileSync(argv[argv.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.polymux.type, 'http');
  assert.match(argv[argv.indexOf('--append-system-prompt') + 1], /^You are one of several Polymux sessions .* burns tokens fast/);

  const s = (await json('/api/sessions')).sessions.find((x) => x.name === name);
  assert.deepEqual([s.title, s.dir, s.paneCommand, s.exited], ['First one', slash(proj), 'node', false]);
  assert.match((await json(`/api/sessions/${name}/preview`)).text ?? '', /got \d+/);

  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/attach?session=${name}&cols=100&rows=30`, { headers: { cookie } });
  let screen = '', closed;
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (m) => { screen += typeof m.data === 'string' ? m.data : Buffer.from(m.data).toString(); };
  ws.onclose = (e) => { closed = e.code; };
  await until('the terminal draws', () => screen.includes('got'));
  ws.send(JSON.stringify({ type: 'input', data: 'typed é✓ here\r' }));
  await until('typing arrives', () => log().some((l) => l.line === 'typed é✓ here'));

  const form = new FormData();
  form.append('f:sub/a file.txt', new Blob(['hello']), 'a file.txt');
  form.append('f:../../up.txt', new Blob(['no']), 'up.txt');
  assert.deepEqual((await json(`/api/upload?session=${name}`, { method: 'POST', body: form })).names, ['sub/a file.txt', 'up.txt']); // ".." is dropped: it stays in the folder
  const at = `${slash(proj)}/sub`;
  const ls = await json(`/api/files?path=${encodeURIComponent(at)}`);
  assert.deepEqual([ls.path, ls.parent, ls.entries.map((e) => e.name)], [at, slash(proj), ['a file.txt']]);
  assert.equal(await (await http(`/api/files/download?path=${encodeURIComponent(`${at}/a file.txt`)}`)).text(), 'hello');
  for (const p of [tmpdir(), `${home}/..`, `${home}-x`]) assert.equal((await http(`/api/files?path=${encodeURIComponent(p)}`)).status, 400, p);

  assert.equal((await http(`/api/sessions/${name}`, { method: 'DELETE' })).status, 200);
  await until('the terminal hears it ended', () => closed);
  assert.equal(closed, 4404);
  assert.ok(!(await json('/api/sessions')).sessions.some((x) => x.name === name));
  assert.ok(!existsSync(join(home, '.claude', 'cc-deck', 'launch', `${name}.ps1`)));

  server.stdin.end(); // how the desktop app stops it
  await until('the server stops', () => server.exitCode !== null);
  assert.equal(server.exitCode, 0);
});
