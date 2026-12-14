import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shownName, matchAgents, deckStatus, outOfUsage } from '../src/agents.js';

test('shownName strips Claude status glyphs from the pane title', () => {
  assert.equal(shownName('✳ Friday (ctx)'), 'Friday (ctx)');
  assert.equal(shownName('⠂ Friday (ctx) (2)'), 'Friday (ctx) (2)');
  assert.equal(shownName('Friday (ctx)'), 'Friday (ctx)');
  assert.equal(shownName(''), '');
});

test('a parked pane maps to its job and is flagged with its main conversation', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ccdeck-agents-'));
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  const kid = spawn('sleep', ['30']); // stands in for the pane's (parked) claude process
  t.after(() => { kid.kill(); process.env.HOME = prevHome; });
  await new Promise((r) => kid.once('spawn', r));
  mkdirSync(join(home, '.claude', 'sessions'), { recursive: true });
  const reg = (o) => writeFileSync(join(home, '.claude', 'sessions', `${kid.pid}.json`), JSON.stringify(o));
  const jobs = [
    { kind: 'background', id: 'aaaa1111', name: 'Friday (ctx)', sessionId: 'job-a', status: 'idle' },
    { kind: 'background', id: 'bbbb2222', name: 'Friday (ctx) (2)', sessionId: 'job-b', status: 'busy' },
  ];
  const pane = () => ({ name: 'ccdeck-x', dir: '/x', panePid: process.pid, paneTitle: '⠂ Friday (ctx) (2)' });

  reg({ sessionId: 'main-1', parkedJobId: 'aaaa1111' });
  let [s] = matchAgents([pane()], jobs);
  assert.equal(s.liveSessionId, 'job-b'); // the title wins over the stale parkedJobId
  assert.deepEqual(s.parked, { main: 'main-1', job: 'bbbb2222', jobName: 'Friday (ctx) (2)' });

  reg({ sessionId: 'main-1' }); // not parked → no flag
  [s] = matchAgents([pane()], jobs);
  assert.equal(s.parked, undefined);
});

test('a new session never takes over the one it replaced in the same folder', async (t) => {
  const kid = spawn('sleep', ['30']); // the new pane's claude, not in the (older) agents list yet
  t.after(() => kid.kill());
  await new Promise((r) => kid.once('spawn', r));
  const old = { kind: 'interactive', pid: 1, cwd: '/w', sessionId: 'old', status: 'idle' };
  const pane = () => ({ name: 'ccdeck-new', dir: '/w', panePid: process.pid, paneCommand: 'claude' });
  assert.equal(matchAgents([pane()], [old])[0].liveSessionId, null);
  assert.equal(matchAgents([pane()], [old, { ...old, pid: kid.pid, sessionId: 'new' }])[0].liveSessionId, 'new');
});

test('busy with only background work left reads idle once the turn ended', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ccdeck-agents-'));
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = prevHome; });
  const dir = join(home, '.claude', 'projects', '-w-my-app');
  mkdirSync(dir, { recursive: true });
  const write = (...rows) => writeFileSync(join(dir, 'sid-1.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const agent = [{ kind: 'interactive', pid: 1, cwd: '/w/my.app', sessionId: 'sid-1', status: 'busy' }];
  const status = () => deckStatus(matchAgents([{ name: 'ccdeck-x', dir: '/w/my.app', paneCommand: 'claude' }], agent)[0]);

  write({ type: 'user' }, { type: 'assistant' }); // mid-turn
  assert.equal(status(), 'running');
  write({ type: 'assistant' }, { type: 'system', subtype: 'stop_hook_summary' }, { type: 'system', subtype: 'turn_duration' }, { type: 'system', subtype: 'away_summary' }, { type: 'attachment' });
  assert.equal(status(), 'idle'); // turn over, a background agent still running
  write({ type: 'system', subtype: 'turn_duration' }, { type: 'user' }); // its notification started a new turn
  assert.equal(status(), 'running');
  // The snapshot's "busy" was read before the turn ended: that's the turn itself, not background.
  const ended = (ms) => write({ type: 'assistant' }, { type: 'system', subtype: 'turn_duration', timestamp: new Date(ms).toISOString() });
  agent[0].seenAt = Date.now();
  ended(agent[0].seenAt + 1000);
  assert.equal(status(), 'running');
  ended(agent[0].seenAt - 10_000); // ended well before the snapshot: background work
  assert.equal(status(), 'idle');
});

test('a prompt is answered by its option key, never a blind Enter', async () => {
  const { menuOptions, pickOption } = await import('../src/tmux.js');
  const screen = [
    'Plan: 1. migrate  2. deploy',
    '1. old list item',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    "   2. Yes, and don't ask again for rm commands",
    '   3. No, and tell Claude what to do differently (esc)',
  ].join('\n');
  const opts = menuOptions(screen);
  assert.deepEqual(opts.map((o) => o.n), ['1', '2', '3']); // the last menu, not the list above
  assert.equal(pickOption(opts, 'yes').key, '1');
  assert.equal(pickOption(opts, ' No ').key, '3');
  assert.equal(pickOption(opts, '2').key, '2');
  assert.equal(pickOption(opts, 'esc').key, 'Escape');
  assert.equal(pickOption(opts, 'y'), null); // not a whole word of any label
  assert.equal(pickOption(opts, 'ship it'), null);
  const { promptText } = await import('../src/tmux.js');
  const dialog = ['● Pushing now.', '──────────────────', ' Bash command', '', '   git push origin main', '   Push to remote', '', screen.split('\n').slice(2).join('\n'), ' Esc to cancel'].join('\n');
  assert.equal(promptText(dialog), "Bash command\ngit push origin main\nPush to remote\nDo you want to proceed?\n1. Yes\n2. Yes, and don't ask again for rm commands\n3. No, and tell Claude what to do differently (esc)");
  assert.equal(promptText('just output, no menu'), '');
  const picker = menuOptions('❯ 1. Postgres\n     fast\n  2. SQLite\n  3. Type something.\n  4. Chat about this');
  assert.deepEqual(pickOption(picker, 'sqlite'), { key: '2', label: 'SQLite' });
  assert.equal(pickOption(picker, 'use duckdb instead').type, true);
  // agy: the Write-in number opens a text field. Codex: its number submits "None of the above"
  // bare, so the highlight is moved there and Tab opens notes (both verified live 2026-10-07).
  const agy = menuOptions('> 1. Red\n  2. Blue\n  3. Write-in...');
  assert.deepEqual(pickOption(agy, 'teal'), { key: '3', label: 'Write-in...', type: true });
  const codex = menuOptions('    1. Red                Choose red.\n  › 2. Blue               Choose blue.\n    3. None of the above  Optionally, add details in notes (tab).');
  assert.equal(pickOption(codex, 'red').key, '1');
  assert.deepEqual(pickOption(codex, 'teal').keys, ['Down', 'Tab']);
});

test('a Codex/agy session gets its id, busy/idle and conversation from the transcript its CLI holds open', async (t) => {
  const { openSync, appendFileSync, readFileSync } = await import('node:fs');
  const { codex } = await import('../src/providers/codex.js');
  const { agy } = await import('../src/providers/agy.js');
  const id = '01a113cc-338e-7402-b51a-bb6c879b5a8c';
  const dir = join(mkdtempSync(join(tmpdir(), 'ccdeck-cli-')), 'sessions', '2026', '10', '11');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-10-11T08-00-00-${id}.jsonl`);
  const line = (o) => JSON.stringify(o) + '\n';
  const msg = (role, text) => line({ type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] } });
  writeFileSync(file, line({ type: 'session_meta', payload: { id } }) + line({ type: 'event_msg', payload: { type: 'task_started' } })
    + msg('user', '<environment_context>cwd</environment_context>') + msg('user', 'check the syllabi'));
  const kid = spawn('sleep', ['30'], { stdio: [openSync(file, 'r'), 'ignore', 'ignore'] }); // stands in for codex holding its rollout
  t.after(() => kid.kill());
  await new Promise((r) => kid.once('spawn', r));
  const s = () => matchAgents([{ name: 'ccdeck-c', kind: 'codex', dir: '/w', panePid: process.pid, paneCommand: 'node' }], [])[0];
  assert.equal(s().liveSessionId, id);
  assert.equal(deckStatus(s()), 'running');
  appendFileSync(file, msg('assistant', 'All three are due Nov 3.') + line({ type: 'event_msg', payload: { type: 'task_complete' } }));
  assert.equal(deckStatus(s()), 'idle');
  assert.deepEqual(codex.messages(readFileSync(file, 'utf8').split('\n')), [{ role: 'user', text: 'check the syllabi' }, { role: 'assistant', text: 'All three are due Nov 3.' }]);
  assert.equal(deckStatus({ kind: 'codex', paneCommand: 'bash' }), 'done', 'no transcript held open = the CLI exited');

  const steps = [{ type: 'USER_INPUT', content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' }, { type: 'PLANNER_RESPONSE', tool_calls: [{}] }, { type: 'GENERIC', content: 'ok' }];
  const L = (a) => a.map((x) => JSON.stringify(x));
  assert.equal(agy.turnEnded(L(steps)), false);
  assert.equal(agy.turnEnded(L([...steps, { type: 'PLANNER_RESPONSE', content: 'Hello.' }])), true);
  assert.deepEqual(agy.messages(L([...steps, { type: 'PLANNER_RESPONSE', content: 'Hello.' }])), [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'Hello.' }]);
  assert.equal(agy.transcriptOf(`/h/.gemini/antigravity-cli/conversations/${id}.db-wal`).file, `/h/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`);
  assert.equal(agy.transcriptOf(`/h/.gemini/antigravity-cli/presence/${id}.lock`).id, id); // what a live agy holds open
});

test('a session whose last turn hit the account limit reads out of usage, until the next prompt', async () => {
  const L = (...a) => a.map((x) => JSON.stringify(x));
  const err = (error, apiErrorStatus, text) => ({ type: 'assistant', isApiErrorMessage: true, error, apiErrorStatus, message: { model: '<synthetic>', content: [{ type: 'text', text }] } });
  const user = { type: 'user', message: { content: 'go on' } };
  assert.equal(outOfUsage(L(user, err('rate_limit', 429, "You've hit your weekly limit · resets 5pm"), { type: 'system', subtype: 'turn_duration' })), 'limit');
  assert.equal(outOfUsage(L(user, err('rate_limit', 429, "You've hit your session limit · resets 2am"))), 'limit');
  assert.equal(outOfUsage(L(user, err('invalid_request', 402, 'Insufficient balance'))), 'limit'); // Publik out of credit
  assert.equal(outOfUsage(L(user, err('authentication_failed', 401, 'Login expired · Please run /login'))), 'login');
  assert.equal(outOfUsage(L(user, err('rate_limit', 429, 'API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited'))), null);
  assert.equal(outOfUsage(L(user, err('server_error', 500, 'API Error: 500'))), null);
  // A local command after the error (/model) doesn't clear it; a real prompt does.
  const local = [{ type: 'user', message: { content: '<command-name>/model</command-name>' } }, { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Set model' }] } }];
  assert.equal(outOfUsage(L(err('rate_limit', 429, "You've hit your weekly limit"), ...local)), 'limit');
  assert.equal(outOfUsage(L(err('rate_limit', 429, "You've hit your weekly limit"), user)), null);
  assert.equal(outOfUsage(L(user, { type: 'assistant', message: { model: 'claude-opus-5-5', content: [] } })), null);

  // matchAgents reads it off an idle session's transcript.
  const home = mkdtempSync(join(tmpdir(), 'ccdeck-agents-')), prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    mkdirSync(join(home, '.claude', 'projects', '-w'), { recursive: true });
    writeFileSync(join(home, '.claude', 'projects', '-w', 'sid-2.jsonl'), L(user, err('rate_limit', 429, "You've hit your weekly limit")).join('\n') + '\n');
    const s = (status) => matchAgents([{ name: 'ccdeck-o', dir: '/w', paneCommand: 'claude' }], [{ kind: 'interactive', pid: 1, cwd: '/w', sessionId: 'sid-2', status }])[0].outOfUsage;
    assert.equal(s('idle'), 'limit');
    assert.equal(s('busy'), null);
  } finally { process.env.HOME = prevHome; }

  const { codex } = await import('../src/providers/codex.js');
  const ev = (payload) => JSON.stringify({ type: 'event_msg', payload });
  assert.equal(codex.outOfUsage([ev({ type: 'task_started' }), ev({ type: 'error', message: "You've hit your usage limit. Try again later." }), ev({ type: 'task_complete' })]), 'limit');
  assert.equal(codex.outOfUsage([ev({ type: 'error', message: 'You have hit your usage limit' }), ev({ type: 'task_started' })]), null);

  const { agy } = await import('../src/providers/agy.js');
  const st = (type, content, x) => JSON.stringify({ type, content, ...x });
  const quota = st('ERROR_MESSAGE', 'Error: RESOURCE_EXHAUSTED: quota exceeded');
  assert.equal(agy.turnEnded([st('USER_INPUT', 'hi'), quota]), true);
  assert.equal(agy.outOfUsage([st('USER_INPUT', 'hi'), quota]), 'limit');
  assert.equal(agy.outOfUsage([st('ERROR_MESSAGE', 'Error: please sign in again')]), 'login');
  const drop = st('ERROR_MESSAGE', 'Error: The stream was interrupted. Please continue the task you were working on.');
  assert.equal(agy.turnEnded([st('USER_INPUT', 'hi'), drop]), false); // agy retries a dropped stream
  assert.equal(agy.outOfUsage([quota, st('PLANNER_RESPONSE', 'ok')]), null);
  assert.equal(agy.turnEnded([st('PLANNER_RESPONSE', 'x', { tool_calls: [{}] })]), false);
  assert.equal(agy.turnEnded([]), null);
});
