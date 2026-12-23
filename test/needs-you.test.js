// ux-audit-3 S10: one rule for "needs you". deckStatus is the rule (the push reads it); matchAgents
// clears waitingFor where it doesn't hold (the workspace badge and the phone read that field).
import test from 'node:test';
import assert from 'node:assert/strict';
import { deckStatus, matchAgents } from '../src/agents.js';

const run = (extra, agent = {}) => {
  const s = { name: 'ccdeck-n', dir: '/w', paneCommand: 'claude', resumeId: 'sid-n', ...extra };
  matchAgents([s], [{ kind: 'interactive', pid: 1, cwd: '/w', sessionId: 'sid-n', status: 'idle', waitingFor: 'permission prompt', ...agent }]);
  return [deckStatus(s), s.waitingFor];
};

test('a session asking something needs you, on every front', () => {
  assert.deepEqual(run({}), ['waiting_input', 'permission prompt']);
  assert.deepEqual(run({}, { status: 'busy' }), ['waiting_input', 'permission prompt'], 'a prompt wins over busy, as the tile shows it');
});

test('an exited or stopped session never needs you, on any front', () => {
  assert.deepEqual(run({ exited: true }), ['idle', null]);
  assert.deepEqual(run({}, { waitingFor: undefined }), ['idle', null]);
  assert.equal(deckStatus({ paneCommand: 'claude', waitingFor: 'x', outOfUsage: 'limit' }), 'idle');
  assert.equal(deckStatus({ paneCommand: 'bash', waitingFor: 'x' }), 'done');
});
