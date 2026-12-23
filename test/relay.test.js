import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A private tmux server, so nothing lands on the real Polymux socket.
process.env.POLYMUX_TMUX_SOCKET = `ccdeck-test-${process.pid}`;
const { relayText, answerPrompt, openMenu, unsent, liveMenu } = await import('../src/tmux.js');
const { screenWaits, deckStatus } = await import('../src/agents.js');
const tmux = (...a) => execFileSync('tmux', ['-L', process.env.POLYMUX_TMUX_SOCKET, ...a], { stdio: 'pipe' });
const dir = mkdtempSync(join(tmpdir(), 'ccdeck-relay-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Stands in for a CLI: shows each menu screen in turn and Esc moves to the next (agy skips one
// question per Esc); after the last, a prompt takes lines. Any other key while a menu is up is
// logged as a menu press (what Enter-on-a-picker did to relayed text).
writeFileSync(join(dir, 'cli.cjs'), `
const fs = require('fs'); const [out, file] = process.argv.slice(2);
const { screens, idle } = JSON.parse(fs.readFileSync(file, 'utf8'));
process.stdin.setRawMode(true); process.stdin.resume();
let i = 0, buf = '';
const show = () => process.stdout.write('\\x1b[2J\\x1b[H' + (i < screens.length ? screens[i] : idle + '\\r\\n> '));
show();
process.stdin.on('data', (d) => { const s = d.toString();
  if (i < screens.length) { if (s === '\\x1b') { i++; show(); } else fs.appendFileSync(out, 'menu-key\\n'); return; }
  buf += s; if (buf.includes('\\r')) { fs.appendFileSync(out, 'line:' + buf.replace('\\r', '') + '\\n'); buf = ''; }
});`);

let n = 0;
async function pane(t, screens, idle = ['declined']) {
  const name = `ccdeck-relay${++n}`, out = join(dir, `${n}.log`), file = join(dir, `${n}.json`);
  writeFileSync(file, JSON.stringify({ screens: screens.map((s) => s.join('\r\n')), idle: idle.join('\r\n') }));
  tmux('new-session', '-d', '-s', name, '-x', '140', '-y', '30', `node ${join(dir, 'cli.cjs')} ${out} ${file}`);
  t.after(() => { try { tmux('kill-session', '-t', name); } catch {} });
  await sleep(600);
  return { name, log: () => (existsSync(out) ? readFileSync(out, 'utf8') : '') };
}

// Real screens, trimmed (Claude Code; Codex 0.151 and agy 1.2.17 captured 2026-10-07).
const claudePicker = ['❯ 1. Texas schools', '  2. Housing', '  3. Type something.'];
const claudePerm = ['❯ 1. Yes', '  2. No'];
const codexApproval = [
  '  Would you like to run the following command?',
  '  $ touch /tmp/probe.txt',
  '› 1. Yes, proceed (y)',
  "  2. Yes, and don't ask again for commands that start with `touch /tmp/probe.txt` (p)",
  '  3. No, and tell Codex what to do differently (esc)',
  '  Press enter to confirm or esc to cancel',
];
const codexPicker = [
  '  Question 1/2 (2 unanswered)', '  Which color?',
  '  › 1. Red                Choose red.',
  '    2. Blue               Choose blue.',
  '    3. None of the above  Optionally, add details in notes (tab).',
  '  tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt',
];
const agyQ = (k, q, a, b) => [`Question ${k}/2: ${q}`, `> 1. ${a}`, `  2. ${b}`, '  3. Write-in...', '  ↑/↓ Navigate · enter Select · esc Skip'];

test('Claude: a question picker is closed with Esc and the text arrives as a reply', async (t) => {
  const p = await pane(t, [claudePicker]);
  assert.deepEqual(await relayText(p.name, 'Pick housing, and find me a dataset', true), { dismissed: true });
  await sleep(300);
  assert.equal(p.log(), 'line:Pick housing, and find me a dataset\n');
});

test('Claude: a permission menu is left for the user and nothing is typed', async (t) => {
  const p = await pane(t, [claudePerm]);
  const r = await relayText(p.name, 'yes go ahead', true);
  assert.deepEqual(r.opts.map((o) => o.label), ['Yes', 'No']);
  await sleep(300);
  assert.equal(p.log(), '');
});

test('Codex (no waiting state): an approval is read off the screen and never answered', async (t) => {
  const p = await pane(t, [codexApproval]);
  const r = await relayText(p.name, 'I pick the second one', null);
  assert.deepEqual(r.opts.map((o) => o.n), ['1', '2', '3']);
  await sleep(300);
  assert.equal(p.log(), '');
});

test('Codex: a request_user_input picker closes on one Esc', async (t) => {
  const p = await pane(t, [codexPicker]);
  assert.deepEqual(await relayText(p.name, 'Blue', null), { dismissed: true });
  await sleep(300);
  assert.equal(p.log(), 'line:Blue\n');
});

test('agy: each question is skipped, then the text arrives', async (t) => {
  const p = await pane(t, [agyQ(1, 'Which color?', 'Red', 'Blue'), agyQ(2, 'Which size?', 'Small', 'Large')]);
  assert.deepEqual(await relayText(p.name, 'Blue and Large', null), { dismissed: true });
  await sleep(300);
  assert.equal(p.log(), 'line:Blue and Large\n');
});

// A CLI that swallows an Enter keeps the text in its prompt: press Enter again, never type twice.
async function deaf(t, drop) {
  const name = `ccdeck-deaf${++n}`, out = join(dir, `${n}.log`);
  writeFileSync(join(dir, 'deaf.cjs'), `
let buf = '', drop = ${drop}; process.stdin.setRawMode(true); process.stdin.resume();
const show = () => process.stdout.write('\\x1b[2J\\x1b[H────\\r\\n❯ ' + buf + '\\r\\n────\\r\\n  auto mode on'); show();
process.stdin.on('data', (d) => { for (const c of d.toString()) {
  if (c !== '\\r') buf += c; else if (drop-- <= 0) { require('fs').appendFileSync('${out}', 'line:' + buf + '\\n'); buf = ''; } } show(); });`);
  tmux('new-session', '-d', '-s', name, '-x', '140', '-y', '30', `node ${join(dir, 'deaf.cjs')}`);
  t.after(() => { try { tmux('kill-session', '-t', name); } catch {} });
  await sleep(600);
  return { name, log: () => (existsSync(out) ? readFileSync(out, 'utf8') : '') };
}

test('a lost Enter is pressed again and the message goes in once', async (t) => {
  const p = await deaf(t, 2);
  assert.deepEqual(await relayText(p.name, 'please requeue the job', false), { dismissed: false });
  assert.equal(p.log(), 'line:please requeue the job\n');
});

test('a message the CLI never takes is reported, not called delivered', async (t) => {
  const p = await deaf(t, 99);
  assert.deepEqual(await relayText(p.name, 'please requeue the job', false), { dismissed: false, unsent: true });
  assert.equal(p.log(), '');
});

test('unsent: only our text in the input row, never a menu or an echoed message', () => {
  assert.equal(unsent('❯ go ahead\n● On it.\n────\n❯ \n  auto mode on', 'go ahead'), false);
  assert.equal(unsent('────\n❯ [Pasted text #1 +3 lines]\n────', 'a long brief'), true);
  assert.equal(unsent('────\n❯ \n  12k tokens ok', 'ok'), false);
  assert.equal(unsent('❯ 1. Yes\n  2. No', '1. Yes'), false);
});

test('a numbered list in the conversation is not a menu', async (t) => {
  const p = await pane(t, [], ['Plan:', '1. migrate', '2. deploy']);
  assert.deepEqual(await openMenu(p.name, null), []);
  assert.deepEqual(await openMenu(p.name, false), []);
});

test('handoff into a running session waits out a menu, then types', async (t) => {
  const { sendWhenNoMenu } = await import('../src/handoff.js');
  const p = await pane(t, [codexApproval]);
  assert.equal(await sendWhenNoMenu(p.name, 'read the handoff', { every: 100, ms: 400 }), false);
  const sent = sendWhenNoMenu(p.name, 'read the handoff', { every: 100, ms: 5000 });
  await sleep(500);
  assert.equal(p.log(), ''); // nothing typed into the approval
  tmux('send-keys', '-t', p.name, 'Escape'); // the user answers it
  assert.equal(await sent, true);
  await sleep(300);
  assert.equal(p.log(), 'line:read the handoff\n');
});

test('a tap meant for an earlier question presses nothing on the next one', async (t) => {
  const p = await pane(t, [['❯ 1. Small', '  2. Large', '  3. Type something.']]);
  assert.deepEqual((await answerPrompt(p.name, '1', true, 'Red')).changed, true);
  assert.equal((await answerPrompt(p.name, '2', true, 'Large')).key, '2');
  await sleep(300);
  assert.equal(p.log(), 'menu-key\n');
});

// A pane left scrolled up is in tmux copy-mode, where send-keys is read as scroll commands.
for (const keys of ['emacs', 'vi']) {
  test(`a scrolled-up pane still gets the text and the menu key (${keys} copy-mode)`, async (t) => {
    const p = await pane(t, [claudePicker]), m = await pane(t, [claudePerm]);
    tmux('set', '-gw', 'mode-keys', keys);
    tmux('copy-mode', '-t', p.name); tmux('copy-mode', '-t', m.name);
    assert.deepEqual(await relayText(p.name, 'please requeue the job', true), { dismissed: true });
    assert.equal((await answerPrompt(m.name, 'yes', true)).key, '1');
    await sleep(300);
    assert.equal(p.log(), 'line:please requeue the job\n');
    assert.equal(m.log(), 'menu-key\n');
  });
}

test.after(() => { try { tmux('kill-server'); } catch {} });

// "Needs you" for Codex and agy: neither logs an approval request, so it is read off the screen.
test('liveMenu: the CLI\'s own menu counts, an echoed list or a quoted one does not', () => {
  for (const s of [codexApproval, codexPicker, agyQ(1, 'Which?', 'A', 'B')]) assert.ok(liveMenu(s.join('\n')).length >= 2, s[0]);
  const echoed = ['› 1. Fix the tests', '  2. Update the docs', '• Working (3s • esc to interrupt)', '› Ask Codex to do anything', '  enter to send'];
  const quoted = ['> 1. first', '> 2. second', 'press enter to continue'];
  for (const s of [echoed, quoted, claudePerm]) assert.deepEqual(liveMenu(s.join('\n')), [], s[0]);
});

test('a busy Codex session showing an approval needs you; idle it does not, and nothing is typed', async (t) => {
  const p = await pane(t, [codexApproval]), q = await pane(t, [codexPicker]);
  const mk = (name, claudeStatus) => ({ name, kind: 'codex', claudeStatus, liveSessionId: 'x', waitingFor: null });
  const [a, idle, b] = await screenWaits([mk(p.name, 'busy'), mk(p.name, 'idle'), mk(q.name, 'busy')]);
  assert.deepEqual([a.waitingFor, deckStatus(a)], ['permission prompt', 'waiting_input']);
  assert.deepEqual([idle.waitingFor, deckStatus(idle)], [null, 'idle']);
  assert.equal(b.waitingFor, 'question');
  const gone = { ...mk(p.name, 'busy'), outOfUsage: 'limit' };
  assert.equal((await screenWaits([gone]))[0].waitingFor, null);
  assert.equal(p.log() + q.log(), '');
});
