import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scratchEnv } from '../src/tmux.js';

const TMPFS = 0x01021994, EXT4 = 0xef53;
const disk = (tmp, varTmp) => (dir) => (dir === '/tmp' ? tmp : varTmp);

test('sessions keep their scratch on disk only where /tmp is a RAM disk', () => {
  assert.equal(scratchEnv({}, disk(TMPFS, EXT4)), 'CLAUDE_CODE_TMPDIR=/var/tmp TMPDIR=/var/tmp ');
  assert.equal(scratchEnv({}, disk(EXT4, EXT4)), '');
  assert.equal(scratchEnv({}, disk(TMPFS, TMPFS)), ''); // nothing gained
  assert.equal(scratchEnv({ TMPDIR: '/data/tmp' }, disk(TMPFS, EXT4)), 'CLAUDE_CODE_TMPDIR=/var/tmp ');
  assert.equal(scratchEnv({}, () => { throw new Error('ENOENT'); }), ''); // no /var/tmp here
});
