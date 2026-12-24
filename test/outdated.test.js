import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliOutdated } from '../src/agents.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// A pane stand-in: a shell whose child is the "CLI" (a copy of sleep), as a session's pane runs it.
test('cliOutdated: an update moves the link (Claude) or replaces the file (agy, Codex)', { skip: !existsSync('/proc/self/task') }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pmx-old-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'));
  copyFileSync('/bin/sleep', join(dir, 'v1'));
  copyFileSync('/bin/sleep', join(dir, 'v2'));
  symlinkSync(join(dir, 'v1'), join(dir, 'bin', 'cli'));
  const pane = spawn('sh', ['-c', 'cli 30; true'], { env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin` } });
  t.after(() => pane.kill('SIGKILL'));
  await wait(300);
  assert.equal(cliOutdated(pane.pid), false, 'still the installed version');
  unlinkSync(join(dir, 'bin', 'cli'));
  symlinkSync(join(dir, 'v2'), join(dir, 'bin', 'cli'));
  assert.equal(cliOutdated(pane.pid), true, 'the command now leads to another file');
  unlinkSync(join(dir, 'bin', 'cli'));
  symlinkSync(join(dir, 'v1'), join(dir, 'bin', 'cli'));
  assert.equal(cliOutdated(pane.pid), false, 'back on the same file');
  unlinkSync(join(dir, 'v1'));
  assert.equal(cliOutdated(pane.pid), true, 'its file was replaced while it ran');
});
