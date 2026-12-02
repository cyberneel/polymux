import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trustKey, onPrompt } from '../src/tmux.js';
import { claude } from '../src/providers/claude.js';

// Claude 2.1.299's trust menu, as a Deep Session showed it on 2026-10-14 (cursor on "No, exit").
const menu = (cursorOnYes) => [
  "claude --append-system-prompt 'if unsure, answer yes or no.",
  "> keep going'",
  ' Accessing workspace:',
  ' /home/me/projects/demo-app',
  " Claude Code'll be able to read, edit, and execute files here.",
  `${cursorOnYes ? '  ' : ' ❯'} No, exit`,
  `${cursorOnYes ? ' ❯' : '  '} Yes, I trust this folder`,
  ' Enter to confirm · Esc to cancel',
].join('\n');

test('trust: move onto "Yes" first, Enter only once the screen shows it there', () => {
  const yes = claude.trust.yes;
  assert.ok(claude.trust.re.test(menu(false)));
  assert.equal(trustKey(menu(false), yes), 'Down'); // never Enter on "No, exit"
  assert.equal(trustKey(menu(true), yes), 'Enter');
  assert.equal(trustKey(' ❯ Yes, proceed\n   No, exit', yes), 'Enter');
  assert.equal(trustKey('   1. Yes, proceed\n › 2. No, exit', yes), 'Up');
  assert.equal(trustKey('Do you trust this folder?', yes), null); // menu not drawn yet
  assert.notEqual(trustKey(menu(false).replace(' ❯', '  '), yes), 'Enter'); // drawn before its highlight: Enter would pick No
});

// Claude 2.1.334 while booting: the prompt row still shows its placeholder, not the typed keys.
test('onPrompt: only the prompt row that shows the typed line counts', () => {
  const line = '/rename CellGemma reel project';
  const booting = ['❯ /rename old title', '  ⎿  Session renamed to: old title', '────', '❯ Try "write a test for <filepath>"', '────', '/rc connecting…'].join('\n');
  assert.equal(onPrompt(booting, line), false);
  assert.equal(onPrompt(booting.replace('Try "write a test for <filepath>"', line), line), true);
  assert.equal(onPrompt('', line), false);
});
