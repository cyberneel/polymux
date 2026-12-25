import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, readlinkSync, symlinkSync, lstatSync, renameSync, readdirSync, existsSync, rmSync, truncateSync, utimesSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'pmx-scratch-'));
process.env.CLAUDE_CODE_TMPDIR = root;
const { scratchEnv, ownTmp, tmpToDisk, scratchName, listScratch, deleteScratch, moveScratch, relink, cleanupRequest, startCleanupRequests, takeCleanupRequest, SCRATCH_ROOT } = await import('../src/scratch.js');
test.after(() => rmSync(root, { recursive: true, force: true }));

const TMPFS = 0x01021994, EXT4 = 0xef53;
const disk = (tmp, varTmp) => (dir) => (dir === '/tmp' ? tmp : varTmp);

test('sessions keep their scratchpad in a folder nothing clears', () => {
  const pads = `CLAUDE_CODE_TMPDIR='${SCRATCH_ROOT}' `;
  const env = (vars, fsType, resume, from) => scratchEnv(resume, { env: vars, fsType, from });
  assert.equal(env({}, disk(TMPFS, EXT4)), `${pads}TMPDIR=/var/tmp `);
  assert.equal(env({}, disk(EXT4, EXT4)), pads);
  assert.equal(env({}, disk(TMPFS, TMPFS)), pads); // /var/tmp gains nothing
  assert.equal(env({}, () => { throw new Error('ENOENT'); }), pads); // no /var/tmp here
  assert.equal(env({ CLAUDE_CODE_TMPDIR: '/data', TMPDIR: '/data' }, disk(TMPFS, EXT4)), ''); // the user's own choice
  // Resumed before its scratch was moved: it keeps the old place, or it would find its folder empty.
  const from = join(root, 'old'), id = '1d3fbdd8-0713-4815-8262-d5e83a4f422b';
  mkdirSync(join(from, scratchName(id)), { recursive: true });
  assert.equal(env({}, disk(EXT4, EXT4), id, from), "CLAUDE_CODE_TMPDIR='/tmp' ");
  assert.equal(env({}, disk(EXT4, EXT4), 'another', from), pads);
  // Codex and agy have no scratchpad: each session gets a temp folder of its own.
  const own = `ccdeck-own-${process.pid}`, dir = `/var/tmp/polymux-${process.getuid()}/${own}`;
  assert.equal(scratchEnv(null, { env: {}, fsType: disk(TMPFS, EXT4), own }), `${pads}TMPDIR=${dir} `);
  rmSync(dir, { recursive: true });
});

test('scratch is listed by conversation and a running one is never deleted', async () => {
  const live = '1d3fbdd8-0713-4815-8262-d5e83a4f422b', done = '1a3cb25f-4d28-4608-b168-e3b583295191';
  assert.equal(scratchName(live), '644821183332'); // both as Claude Code 2.1.358 named them
  assert.equal(scratchName(done), '463701980202');
  const pads = join(root, `claude-${process.getuid?.() ?? 0}`, 's');
  for (const id of [live, done]) {
    mkdirSync(join(pads, scratchName(id), 'scratchpad'), { recursive: true });
    writeFileSync(join(pads, scratchName(id), 'scratchpad', 'a.txt'), 'x'.repeat(2048));
  }
  mkdirSync(join(pads, '000000000000', 'scratchpad'), { recursive: true }); // empty: not listed
  assert.deepEqual((await listScratch()).map((f) => [f.name, f.sizeKb]).sort(), [['463701980202', 2], ['644821183332', 2]]);
  const r = { deleted: 0, freedKb: 0, errors: [] }, from = join(root, 'ram');
  mkdirSync(from);
  symlinkSync(join(pads, scratchName(done)), join(from, scratchName(done))); // left by a move: goes along
  await deleteScratch([scratchName(live), scratchName(done), '../..'], new Set([live]), r, from);
  assert.deepEqual(readdirSync(from), []);
  assert.deepEqual([r.deleted, r.freedKb, r.errors.length], [1, 2, 2]);
  assert.ok(existsSync(join(pads, scratchName(live), 'scratchpad', 'a.txt')));
  assert.ok(!existsSync(join(pads, scratchName(done))));
});

// moveScratch on a pair of folders standing in for /tmp and the disk.
const N = '000000000001';
function pair(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pmx-move-')), from = join(dir, 'ram'), to = join(dir, 'disk'), pad = join(from, N, 'scratchpad');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(pad, 'sub'), { recursive: true });
  writeFileSync(join(pad, 'a.txt'), 'one');
  writeFileSync(join(pad, 'sub', 'run.sh'), '#!/bin/sh', { mode: 0o755 });
  symlinkSync('sub', join(pad, 'link'));
  return { from, to, pad, opts: { from, to, minFree: 0 } };
}
const linux = { skip: process.platform !== 'linux' };

test('scratch moves to disk under a running session, and every old path keeps working', linux, async (t) => {
  const { from, to, pad, opts } = pair(t);
  assert.deepEqual(await moveScratch(async () => false, opts), []); // busy: copied ahead, not swapped
  assert.ok(lstatSync(join(from, N)).isDirectory());
  appendFileSync(join(pad, 'a.txt'), ' two'); // it goes on working
  rmSync(join(pad, 'sub', 'run.sh'));
  writeFileSync(join(pad, 'sub', 'b.txt'), 'new');
  assert.equal((await moveScratch(async () => true, opts))[0].name, N);
  assert.equal(readlinkSync(join(from, N)), join(to, N));
  assert.equal(readFileSync(join(pad, 'a.txt'), 'utf8'), 'one two');
  assert.deepEqual(readdirSync(join(pad, 'link')), ['b.txt']); // a deleted file stays deleted, a link stays a link
  assert.ok(lstatSync(join(to, N, 'scratchpad', 'link')).isSymbolicLink());
  assert.deepEqual([readdirSync(from), readdirSync(to)], [[N], [N]]); // nothing left behind
  assert.deepEqual(await moveScratch(async () => true, opts), []);
  rmSync(join(from, N)); // a reboot
  const id = '1d3fbdd8-0713-4815-8262-d5e83a4f422b';
  renameSync(join(to, N), join(to, scratchName(id)));
  relink(id, opts); relink(id, opts);
  assert.equal(readFileSync(join(from, scratchName(id), 'scratchpad', 'a.txt'), 'utf8'), 'one two');
});

test('a folder some process is working in is left alone', linux, async (t) => {
  const { from, pad, opts } = pair(t);
  const p = spawn('sleep', ['30'], { cwd: join(pad, 'sub'), stdio: 'ignore' });
  await new Promise((r) => p.once('spawn', r));
  assert.deepEqual(await moveScratch(async () => true, opts), []);
  assert.ok(lstatSync(join(from, N)).isDirectory());
  p.kill(); await new Promise((r) => p.once('exit', r));
  assert.equal((await moveScratch(async () => true, opts)).length, 1);
});

test('a move cut short loses nothing', linux, async (t) => {
  const { from, to, pad, opts } = pair(t);
  // Stopped while copying: a short file, newer than its original, is copied again.
  await moveScratch(async () => false, opts);
  truncateSync(join(to, `.${N}.copy`, 'scratchpad', 'a.txt'), 1);
  // Not enough disk left: not touched.
  assert.deepEqual(await moveScratch(async () => true, { ...opts, minFree: 2 ** 60 }), []);
  await moveScratch(async () => true, opts);
  assert.equal(readFileSync(join(pad, 'a.txt'), 'utf8'), 'one');
  // Stopped between the two renames, with a file written at the last moment and one changed since.
  rmSync(join(from, N));
  const old = join(from, `.${N}.old`, 'scratchpad');
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, 'late.txt'), 'late');
  writeFileSync(join(old, 'a.txt'), 'stale'); utimesSync(join(old, 'a.txt'), 1, 1);
  await moveScratch(async () => true, opts);
  assert.equal(readFileSync(join(pad, 'late.txt'), 'utf8'), 'late');
  assert.equal(readFileSync(join(pad, 'a.txt'), 'utf8'), 'one');
  assert.deepEqual(readdirSync(from), [N]);
  // The conversation got a second folder in /tmp: the two are merged.
  rmSync(join(from, N)); mkdirSync(pad, { recursive: true }); writeFileSync(join(pad, 'c.txt'), 'second');
  await moveScratch(async () => true, opts);
  assert.deepEqual(readdirSync(pad).sort(), ['a.txt', 'c.txt', 'late.txt', 'link', 'sub']);
});

test('a session is asked to clean up with a message, once, and only when it is worth it', async () => {
  const id = '99999999-2222-4333-8444-555555555555', pad = join(root, `claude-${process.getuid?.() ?? 0}`, 's', scratchName(id), 'scratchpad');
  const size = (mb) => { writeFileSync(join(pad, 'frames', 'a.png'), ''); truncateSync(join(pad, 'frames', 'a.png'), mb * 2 ** 20); }; // sparse
  mkdirSync(join(pad, 'frames'), { recursive: true });
  writeFileSync(join(pad, 'report.txt'), 'x');
  const day = 24 * 3_600_000, now = Date.now();
  size(400);
  assert.equal(await cleanupRequest(pad), null); // small
  size(600);
  assert.match((await cleanupRequest(pad)).text, /holds 600 MB \(biggest: "frames\/" 600 MB/);
  assert.equal(await cleanupRequest(pad, { at: now - 2 * day, sizeKb: 600 * 1024 }), null); // it kept them: no nagging
  assert.ok(await cleanupRequest(pad, { at: now - 2 * day, sizeKb: 50 * 1024 }));
  assert.equal(await cleanupRequest(pad, { at: now - day / 2, sizeKb: 50 * 1024 }), null); // asked today
  assert.equal(await cleanupRequest(join(pad, 'nothing')), null);

  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let used = 0.9, asks = 0;
  const own = tmpToDisk() && ownTmp(`ccdeck-test-${process.pid}`); // null where /tmp is a disk already
  if (own) { assert.equal(statSync(own).mode & 0o777, 0o700); writeFileSync(join(own, 'big'), ''); truncateSync(join(own, 'big'), 600 * 2 ** 20); }
  const pass = async (ms) => { const n = asks; mock.timers.tick(ms); while (asks === n) await new Promise(setImmediate); for (let i = 0; i < 200; i++) await new Promise(setImmediate); };
  startCleanupRequests(async () => [{ kind: 'codex', name: `ccdeck-test-${process.pid}`, liveSessionId: 'cx' }, { kind: 'shell', name: 'sh' }, { kind: 'claude', liveSessionId: id }], async (kind) => { if (kind === 'claude') asks++; return [{ used }]; });
  await pass(30_000);
  assert.equal(takeCleanupRequest(id), null); // the plan is nearly used up
  used = 0.2;
  await pass(570_000);
  assert.match(takeCleanupRequest(id), /600 MB/);
  assert.equal(takeCleanupRequest(id), null);
  if (own) assert.match(takeCleanupRequest('cx'), new RegExp(`this session's temporary folder ${own} holds 600 MB`));
  mock.timers.tick(600_000);
  for (let i = 0; i < 400; i++) await new Promise(setImmediate);
  assert.equal(takeCleanupRequest(id), null);
  if (own) rmSync(own, { recursive: true });
  mock.timers.reset();
});
