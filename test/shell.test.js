import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDER_KINDS, getProvider, providerList, isPlain } from '../src/providers/index.js';

test('a shell is a session kind but not an engine: no picker, swap or Friday create_session', () => {
  assert.equal(getProvider('shell').kind, 'shell');
  assert.equal(PROVIDER_KINDS.includes('shell'), false);
  assert.equal(providerList().some((p) => p.kind === 'shell'), false);
  assert.equal(getProvider('shell').launchArgs(), ''); // nothing typed into the pane
});

test('Neovim is a plain kind too: typed into a shell, never an engine', () => {
  assert.equal(getProvider('nvim').kind, 'nvim');
  assert.equal(getProvider('nvim').command(), 'nvim');
  assert.equal(PROVIDER_KINDS.includes('nvim'), false);
  assert.equal(isPlain('nvim') && isPlain('shell'), true);
  assert.equal(PROVIDER_KINDS.some(isPlain), false); // no engine is plain
});
