import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trustKey, onPrompt, seedState } from '../src/tmux.js';
import { claude } from '../src/providers/claude.js';
import { codexSuccessor } from '../src/providers/codex.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

// A seeded brief, as Claude 2.1.346 drew it on 2026-12-12: lost (BLE reel), typed but unsent, sent.
test('seedState: retype only when the brief left no trace, else Enter or leave it', () => {
  const brief = 'New reel for @cyber_neel: Bluetooth 6 Channel Sounding.\n\nHook first.';
  const top = ['❯ /rename BLE Channel Sounding reel', '  ⎿  Session renamed to: BLE Channel Sounding reel', ''];
  const foot = ['────', '  [PONYTAIL]', '  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent'];
  const screen = (...mid) => [...top, ...mid, ...foot].join('\n');
  assert.equal(seedState(screen('────', '❯ '), brief), 'lost');
  assert.equal(seedState(screen('────', '❯ [Pasted text #1 +10 lines]'), brief), 'typed');
  assert.equal(seedState(screen('────', '❯ New reel for @cyber_neel: Bluetooth 6'), brief), 'typed');
  assert.equal(seedState(screen('❯ New reel for @cyber_neel: Bluetooth 6 Channel Sounding.', '● On it.', '────', '❯ '), brief), 'taken');
  assert.equal(seedState(screen('✢ Puttering…', '────', '❯ ').replace('← 1 agent', 'esc to interrupt'), brief), 'taken');
  // No prompt row this function knows (another CLI): any trace means Enter, never a second copy.
  assert.equal(seedState('Working\nNew reel for @cyber_neel: Bluetooth 6 Channel', brief), 'typed');
  assert.equal(seedState('some other CLI, empty', brief), 'lost');
  // Codex 0.180's startup notice, the whole screen on 2026-12-24: a menu with no trace of the brief.
  const notice = '  GPT-5.6 Terra retires on December 23, 2026.\n  Switch to GPT-6.1 Terra to continue working in Codex.\n› 1. Try new model\n  2. Use existing model\n  enter/esc confirm · ^c quit';
  assert.equal(seedState(notice, brief), 'menu');
  // Numbered tips on a startup screen are no menu: nothing highlighted, no key hint.
  assert.equal(seedState('Tips for getting started:\n 1. Ask questions, edit files, or run commands.\n 2. Be specific for the best results.\n> \n  ? for shortcuts', brief), 'lost');
  // Asked a question after taking the brief: the brief sits above the menu.
  assert.equal(seedState(screen('❯ New reel for @cyber_neel: Bluetooth 6 Channel Sounding.', '● Which hook?', '❯ 1. Question', '  2. Stat'), brief), 'taken');
});

// The pin and cache as Codex 0.180 held them on 2026-12-24.
test('codexSuccessor: the model Codex names for a retiring pin, else null', () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-'));
  const models = { models: [
    { slug: 'gpt-6.1-terra', upgrade: null },
    { slug: 'gpt-5.6-terra', upgrade: { model: 'gpt-6.1-terra', retirement_at: '2026-12-23T20:00:00Z' } },
  ] };
  writeFileSync(join(home, 'models_cache.json'), JSON.stringify(models));
  writeFileSync(join(home, 'config.toml'), 'model = "gpt-5.6-terra"\nmodel_reasoning_effort = "medium"\n');
  assert.equal(codexSuccessor(home), 'gpt-6.1-terra');
  writeFileSync(join(home, 'config.toml'), 'model = "gpt-6.1-terra"\n');
  assert.equal(codexSuccessor(home), null);
  assert.equal(codexSuccessor(join(home, 'missing')), null);
});
