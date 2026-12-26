import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// A scratch HOME with made-up sessions of all three kinds: the real ones are never read.
const home = process.env.HOME = mkdtempSync(join(tmpdir(), 'pmx-said-'));
process.env.POLYMUX_ROOTS = '/work';
process.env.POLYMUX_EXCLUDE_DIRS = '/work/robot';
process.env.POLYMUX_TMUX_SOCKET = `pmx-said-${process.pid}`; // no such server: nothing is running
process.env.CCDECK_PARSE_CHUNK = '700'; // shorter than some lines, so a line is read over several chunks
delete process.env.POLYMUX_CACHE_DIR; delete process.env.CODEX_HOME;
const { createMcpServer } = await import('../src/mcp.js');
const { searchSaid, matches, wordsOf } = await import('../src/search.js');
const { redact } = await import('../src/redact.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const write = (file, rows, n) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map((o) => JSON.stringify(o)).join('\n') + '\n');
  utimesSync(file, 1.79e9 - n * 60, 1.79e9 - n * 60); // the higher n, the older
};
const file = (n, dir = '/work/app') => join(home, '.claude', 'projects', dir.replace(/\//g, '-'), `${id(n)}.jsonl`);
const user = (content, more) => ({ type: 'user', entrypoint: 'cli', cwd: '/work/app', gitBranch: 'main', message: { role: 'user', content }, ...more });
const claude = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
function session(n, title, rows, { dir = '/work/app', entrypoint = 'cli' } = {}) {
  write(file(n, dir), [user('Hello there', { cwd: dir, entrypoint }), ...rows, { type: 'custom-title', customTitle: title }], n);
}
const long = 'x '.repeat(3000);
session(1, 'Garden plan', [user('Where do the heliotropes go?'), claude(`${long} The heliotropes go by the <b>south</b> wall. ${long}`)]);
session(2, 'Heliotropes to buy', [claude('A list.')]);
session(3, 'Tools only', [
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: { file_path: '/work/app/quokka.txt' } }] } },
  user([{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'quokka in a file' }] }]),
  user('quokka from a helper', { isSidechain: true }), user('quokka from the harness', { isMeta: true }),
  user('<task-notification>quokka</task-notification>'),
]);
session(4, 'Deploy', [claude(`Use API_KEY=quetzal99plume and "token": "quetzal77crest", then ${'sk-' + 'ant-'}quetzal1234567890abcdefgh.`)]);
session(5, 'Excluded', [claude('narwhal')], { dir: '/work/robot' });
session(6, 'A script', [claude('narwhal')], { entrypoint: 'sdk-cli' });
session(7, 'Made by Friday', [claude('A narwhal and a zephyr.')]);
write(join(home, '.claude', 'cc-deck', 'proactive-sessions.json'), [], 0);
writeFileSync(join(home, '.claude', 'cc-deck', 'proactive-sessions.json'), JSON.stringify([id(7)]));

const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const say = (role, text) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] } });
const rollout = (n) => join(home, '.codex', 'sessions', `rollout-${n}.jsonl`);
write(rollout(1), [say('user', 'Trace the heliotropes bug'), { type: 'response_item', payload: { type: 'function_call_output', output: 'quokka' } }, say('assistant', 'The marmoset cache was stale.')], 20);
write(rollout(2), [say('user', 'archived narwhal')], 21);
const cx = new DatabaseSync(join(home, '.codex', 'state_5.sqlite'));
cx.exec('CREATE TABLE threads (id text, title text, name text, cwd text, git_branch text, source text, archived integer, updated_at integer, updated_at_ms integer, rollout_path text)');
for (const [n, title, archived] of [[1, 'Parser fix', 0], [2, 'Old one', 1]]) cx.prepare('INSERT INTO threads VALUES (?, ?, null, ?, null, ?, ?, 0, ?, ?)').run(`01a113cc-0000-7000-8000-00000000000${n}`, title, '/work/app', 'cli', archived, 1789999000000, rollout(n));
cx.close();
const gem = 'aaaaaaaa-0000-4000-8000-000000000001', agy = join(home, '.gemini', 'antigravity-cli');
write(join(agy, 'brain', gem, '.system_generated', 'logs', 'transcript.jsonl'), [
  { type: 'USER_INPUT', content: '<USER_REQUEST>Draw the heliotropes</USER_REQUEST><X>quokka</X>' },
  { type: 'TOOL_OUTPUT', content: 'quokka' }, { type: 'PLANNER_RESPONSE', content: 'The axolotl poster is done.' }], 30);
const gm = new DatabaseSync(join(agy, 'conversation_summaries.db'));
gm.exec('CREATE TABLE conversation_summaries (conversation_id text, title text, workspace_uris text, last_modified_time datetime, nesting_depth integer)');
gm.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, 0)').run(gem, 'Poster', '["file:///work/app"]', '2026-09-20 10:00:00+00:00');
gm.close();

const connect = async (opts) => {
  const [a, b] = InMemoryTransport.createLinkedPair(), c = new Client({ name: 't', version: '1' });
  await Promise.all([createMcpServer(opts).connect(a), c.connect(b)]);
  return async (name, args) => (await c.callTool({ name, arguments: args })).content[0].text;
};
const friday = await connect({ sessionControl: true }), outside = await connect({});
const NONE = 'No past Deep Sessions found.';
const titles = (text) => [...text.matchAll(/^\d+\. (.*)$/gm)].map((m) => m[1]);
const said = async (query) => titles(await friday('list_recent_sessions', { query, owner: true, limit: 40 }));
const found = async (q) => { const w = wordsOf(q); return matches(w, await searchSaid(w, { wait: 5000 })); };

test('a session of any kind is found by what was said in it, titles first', async () => {
  const got = await found('heliotropes');
  assert.equal(got[0].title, 'Heliotropes to buy'); // the only title match, though not the newest
  assert.deepEqual(new Set(got.slice(1).map((s) => s.kind || 'claude')), new Set(['claude', 'codex', 'agy']));
  assert.equal(got.find((s) => s.title === 'Garden plan').text.match(/\x02(.*?)\x03/)[1], 'heliotropes');
  assert.ok(got.every((s) => (s.text || '').length < 400));
  for (const [q, title] of [['marmoset', 'Parser fix'], ['axolotl', 'Poster'], ['SOUTH helio', 'Garden plan']]) assert.deepEqual((await found(q)).map((s) => s.title), [title], q);
  for (const q of ['"', '*', 'helio" OR "x', 'NEAR(a b)', '-- ;', '…']) assert.deepEqual(await found(q), [], q); // typed text is never query syntax
});

test('only what the two of them said counts, and no secret is kept, shown or confirmed', async () => {
  assert.deepEqual(await found('quokka'), []);
  assert.deepEqual(await found('quetzal'), []);
  const deploy = await friday('search_sessions', { query: 'deploy API_KEY token', owner: true });
  assert.match(deploy, /Deploy[\s\S]*REDACTED/);
  assert.ok(!/quetzal/.test(deploy));
  const db = join(home, '.cache', 'cc-deck', 'search.db');
  assert.equal(statSync(db).mode & 0o777, 0o600);
  assert.ok(!readFileSync(db).includes('quetzal'));
  assert.equal(redact('the password is hunter22, postgres://me:hunter22@db'), 'the password is [REDACTED] postgres://me:[REDACTED]@db');
  assert.equal(redact('The password is stored in the token store: see it.'), 'The password is stored in the token store: see it.');
});

test('nothing the plain lists hide, and nothing more for an outside chat', async () => {
  assert.deepEqual((await found('narwhal')).map((s) => s.title), ['Made by Friday']); // on the deck's own History, as before
  assert.deepEqual(await said('narwhal'), []); // Friday's list hides what it started itself
  assert.deepEqual((await said('heliotropes')).sort(), ['Garden plan', 'Heliotropes to buy', 'Parser fix', 'Poster']);
  assert.match(await friday('list_recent_sessions', { query: 'marmoset', owner: true }), /\n   said: The marmoset cache was stale\.$/);
  assert.equal(await friday('list_recent_sessions', { query: 'marmoset' }), NONE); // titles only unless asked
  assert.equal(await outside('list_recent_sessions', { query: 'south', owner: true }), NONE);
  assert.match(await outside('search_sessions', { query: 'marmoset' }), /^No Deep Sessions matched/);
  assert.deepEqual(titles(await outside('search_sessions', { query: 'heliotropes' })), ['Heliotropes to buy', 'Garden plan']);
  assert.deepEqual(titles(await friday('search_sessions', { query: 'axolotl', owner: true })), ['Poster']);
  // What the owner's turn found it can read. An outside chat can't, whatever it sends, and nor can a turn
  // Friday doesn't mark as the owner's (Slack, a group).
  const read = { session_id: gem, format: 'transcript' };
  assert.match(await friday('get_session_context', { ...read, owner: true }), /axolotl poster/);
  for (const [ask, more] of [[outside, { owner: true }], [friday, {}]]) {
    assert.match(await ask('search_sessions', { query: 'axolotl', ...more }), /^No Deep Sessions matched/);
    assert.ok(!/axolotl/.test(await ask('get_session_context', { ...read, ...more })));
  }
});

test('new text is found at the next search, a deleted transcript is not, and a broken index is made again', async () => {
  appendFileSync(file(2), JSON.stringify(claude('Also a pangolin.')) + '\n' + JSON.stringify(claude('half a wom')).slice(0, -8));
  assert.deepEqual((await found('pangolin')).map((s) => s.title), ['Heliotropes to buy']);
  assert.equal((await searchSaid(['pangolin'], { wait: 5000 })).left, 0);
  rmSync(file(1));
  assert.ok(!(await found('heliotropes')).some((s) => s.title === 'Garden plan'));
  const db = join(home, '.cache', 'cc-deck', 'search.db');
  assert.ok(!readFileSync(db).includes('south')); // gone from the file as well
  rmSync(db);
  assert.equal((await found('pangolin')).length, 1);
});
