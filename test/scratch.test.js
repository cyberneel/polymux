import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'pmx-scratch-'));
process.env.CLAUDE_CODE_TMPDIR = root;
const { scratchEnv, scratchName, listScratch, deleteScratch, SCRATCH_ROOT } = await import('../src/scratch.js');
test.after(() => rmSync(root, { recursive: true, force: true }));

const TMPFS = 0x01021994, EXT4 = 0xef53;
const disk = (tmp, varTmp) => (dir) => (dir === '/tmp' ? tmp : varTmp);

test('sessions keep their scratchpad in a folder nothing clears', () => {
  const pads = `CLAUDE_CODE_TMPDIR='${SCRATCH_ROOT}' `;
  assert.equal(scratchEnv({}, disk(TMPFS, EXT4)), `${pads}TMPDIR=/var/tmp `);
  assert.equal(scratchEnv({}, disk(EXT4, EXT4)), pads);
  assert.equal(scratchEnv({}, disk(TMPFS, TMPFS)), pads); // /var/tmp gains nothing
  assert.equal(scratchEnv({}, () => { throw new Error('ENOENT'); }), pads); // no /var/tmp here
  assert.equal(scratchEnv({ CLAUDE_CODE_TMPDIR: '/data', TMPDIR: '/data' }, disk(TMPFS, EXT4)), ''); // the user's own choice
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
  const r = { deleted: 0, freedKb: 0, errors: [] };
  await deleteScratch([scratchName(live), scratchName(done), '../..'], new Set([live]), r);
  assert.deepEqual([r.deleted, r.freedKb, r.errors.length], [1, 2, 2]);
  assert.ok(existsSync(join(pads, scratchName(live), 'scratchpad', 'a.txt')));
  assert.ok(!existsSync(join(pads, scratchName(done))));
});
