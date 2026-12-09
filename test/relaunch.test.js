import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A private tmux server, a scratch HOME and a fake CLI: nothing touches the real Polymux.
const dir = mkdtempSync(join(tmpdir(), 'ccdeck-relaunch-'));
process.env.HOME = dir;
process.env.POLYMUX_ROOTS = dir;
process.env.POLYMUX_TMUX_SOCKET = `ccdeck-relaunch-${process.pid}`;
process.env.POLYMUX_TURN_TELEMETRY = 'off';
// Quits at launch while <dir>/<session>.fail exists (the MCP config read half-written at boot,
// 2026-12-09); otherwise draws a prompt and logs what it is given.
writeFileSync(join(dir, 'cli.cjs'), `
const fs = require('fs'), name = process.env.POLYMUX_SESSION, log = (l) => fs.appendFileSync(${JSON.stringify(dir)} + '/' + name + '.log', l + '\\n');
log('argv:' + process.argv.slice(2).join(' '));
let fails = 0; try { fails = +fs.readFileSync(${JSON.stringify(dir)} + '/' + name + '.fail', 'utf8'); } catch {}
if (fails) { fs.writeFileSync(${JSON.stringify(dir)} + '/' + name + '.fail', String(fails - 1)); console.error('Error: MCP config is not a valid JSON'); process.exit(1); }
process.stdin.setRawMode(true); process.stdin.resume(); process.stdout.write('\\u276f ');
let buf = ''; process.stdin.on('data', (d) => { buf += d; if (buf.includes('\\r')) { log('line:' + buf.replace(/\\r/g, '')); buf = ''; } if (buf.includes('\\u0004')) process.exit(0); });`);
process.env.POLYMUX_LAUNCH = `node ${join(dir, 'cli.cjs')}`;

const { createSession, listSessions, relaunch, rememberLive, initServer } = await import('../src/tmux.js');
const tmux = (...a) => execFileSync('tmux', ['-L', process.env.POLYMUX_TMUX_SOCKET, ...a], { stdio: 'pipe' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (name) => (existsSync(join(dir, `${name}.log`)) ? readFileSync(join(dir, `${name}.log`), 'utf8') : '');
const launches = (name) => (log(name).match(/^argv:/gm) || []).length;
const session = async (name) => (await listSessions()).find((s) => s.name === name);
async function until(fn, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) if (await fn()) return true;
  return false;
}
test.after(() => { try { tmux('kill-server'); } catch {} });

test('a CLI that quits at launch is launched again, then boots as normal', async () => {
  const name = 'ccdeck-flaky';
  writeFileSync(join(dir, `${name}.fail`), '1');
  await createSession({ dir, name, seed: 'carry on' });
  assert.ok(await until(() => /^line:carry on$/m.test(log(name))), log(name)); // booted: the seed went in
  assert.equal(launches(name), 2);
  const s = await session(name);
  assert.equal(s.exited, false);
  assert.equal(s.paneCommand, 'node');
});

test('one that keeps quitting stops after three launches and shows as exited; Relaunch resumes its conversation', async () => {
  const name = 'ccdeck-dead', id = '11111111-2222-4333-8444-555555555555';
  writeFileSync(join(dir, `${name}.fail`), '9');
  await createSession({ dir, title: 'Dead', name });
  assert.ok(await until(async () => (await session(name))?.exited), 'shows as exited');
  await sleep(9000); // the retries' back-off (2s, then 4s), and then some
  assert.equal(launches(name), 3);

  // The conversation it ran, seen while it was live, outlives the CLI.
  await rememberLive([{ name, liveSessionId: id, lastLive: null }]);
  assert.equal((await session(name)).lastLive, id);

  writeFileSync(join(dir, `${name}.fail`), '0');
  await relaunch(name, { kind: 'claude', resume: (await session(name)).lastLive });
  assert.ok(await until(() => launches(name) === 4 && (session(name).then((s) => s.paneCommand === 'node'))));
  assert.match(log(name), new RegExp(`^argv:--resume ${id}`, 'm'));
  assert.equal((await session(name)).exited, false);

  // The user quits it later: the exit mark makes it read as exited straight away.
  tmux('send-keys', '-t', name, 'C-d');
  assert.ok(await until(async () => (await session(name))?.exited, 5000));
});

test("tmux's right-click menus (Kill, Respawn, ...) are gone; right-click still reaches the app", async () => {
  await initServer();
  const keys = tmux('list-keys', '-T', 'root').toString();
  assert.doesNotMatch(keys, /MouseDown3Status/);
  assert.doesNotMatch(keys, /kill-pane|respawn-pane|kill-window|kill-session/);
  assert.match(keys, / MouseDown3Pane +select-pane -t = \\; send-keys -M\n/);
});
