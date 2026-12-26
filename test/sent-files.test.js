import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const home = mkdtempSync(join(tmpdir(), 'pmx-sent-'));
process.env.HOME = home;
const { createMcpServer, setFridayLink } = await import('../src/mcp.js');
const { claudeSent, sentBy, sentFiles } = await import('../src/sent-files.js');
const { scratchDirs, scratchName } = await import('../src/scratch.js');

const connect = async (opts) => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '1' });
  await Promise.all([createMcpServer(opts).connect(a), client.connect(b)]);
  return client;
};
const tools = async (c) => (await c.listTools()).tools.map((t) => t.name);

test('send_file notes what a session of any CLI sends, and says what is not there', async () => {
  await setFridayLink({ url: 'http://127.0.0.1:1', token: 't' });
  const pic = join(home, 'map.png'), page = join(home, 'plan.html');
  writeFileSync(pic, 'x'); writeFileSync(page, 'y');
  const session = await connect({ caller: 'ccdeck-trip' });
  assert.match(session.getInstructions(), /send_file/);
  const send = async (args) => (await session.callTool({ name: 'send_file', arguments: args })).content[0].text;
  assert.match(await send({ files: [pic, join(home, 'gone.png')], caption: 'The map' }), /^1 file will show.*\nERROR: no such file: .*gone\.png$/s);
  await Promise.all([send({ files: [page] }), send({ files: ['~/map.png'] })]); // two at once: neither is lost
  const got = await sentFiles('ccdeck-trip', null);
  assert.deepEqual(got.map((f) => f.path).sort(), [pic, pic, page].sort());
  assert.deepEqual([got[0].path, got[0].caption], [pic, 'The map']);
  assert.deepEqual(await sentFiles('ccdeck-trip', null, got.at(-1).at), []); // only what came after
  assert.deepEqual(await sentFiles('ccdeck-other', null), []);
  // Polymux's own list of them: a caption with a secret in it is masked.
  await send({ files: [page], caption: 'password=correct-horse-battery' });
  const own = await sentBy({ name: 'ccdeck-trip', kind: 'codex', dir: home }, got.at(-1).at);
  assert.deepEqual(own.map((f) => f.path), [page]);
  assert.ok(own[0].caption && !own[0].caption.includes('correct-horse'));
  assert.deepEqual(await sentBy({ name: 'ccdeck-other', kind: 'claude', dir: home }), []);
  // Friday reads it; an outside chat can neither send nor read.
  const friday = await connect({ sessionControl: true });
  assert.ok((await tools(friday)).includes('get_sent_files') && !(await tools(friday)).includes('send_file'));
  const none = await friday.callTool({ name: 'get_sent_files', arguments: { session_id: 'ccdeck-gone' } });
  assert.deepEqual(JSON.parse(none.content[0].text), { files: [], scratch: [] });
  const outside = await tools(await connect({}));
  assert.ok(!outside.includes('send_file') && !outside.includes('get_sent_files'));
});

test("Claude's SendUserFile counts as sent: in order, this round's only, no failed or helper ones", async () => {
  const at = (s) => new Date(Date.UTC(2026, 0, 1, 10, 0, s)).toISOString();
  const call = (id, s, files, more = {}) => ({ type: 'assistant', timestamp: at(s), cwd: '/work/trip', message: { content: [{ type: 'tool_use', id, name: 'SendUserFile', input: { files, caption: `c-${id}`, status: 'normal' } }] }, ...more });
  const result = (id, s, is_error) => ({ type: 'user', timestamp: at(s), message: { content: [{ type: 'tool_result', tool_use_id: id, ...(is_error && { is_error }) }] } });
  const file = join(home, 't.jsonl');
  const filler = { type: 'user', timestamp: at(6), message: { content: 'SendUserFile é '.repeat(20) } };
  writeFileSync(file, [
    call('old', 1, ['/work/trip/old.png']), result('old', 2),
    call('a', 5, ['/work/trip/one.png', 'two.png']), result('a', 6), ...Array(20).fill(filler),
    call('bad', 7, ['/work/trip/missing.png']), result('bad', 8, true),
    call('sub', 9, ['/work/trip/sub.png'], { isSidechain: true }),
    call('b', 10, ['/work/trip/plan.html']), result('b', 11), 'half a li',
  ].map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'));
  const since = Date.parse(at(3));
  // A tiny first read has to reach back for the start of the round.
  for (const step of [undefined, 1000]) {
    const sent = await claudeSent(file, since, step);
    assert.deepEqual(sent.map((s) => [s.files, s.caption]), [
      [['/work/trip/one.png', '/work/trip/two.png'], 'c-a'], [['/work/trip/plan.html'], 'c-b']]);
  }
  assert.deepEqual((await sentFiles('ccdeck-x', file, since)).map((f) => f.path), ['/work/trip/one.png', '/work/trip/two.png', '/work/trip/plan.html']);
  assert.deepEqual(await sentFiles('ccdeck-x', join(home, 'no-such.jsonl')), []);
});

test("a session's own scratch folders: Claude's by conversation, the others' by session", () => {
  const id = '1d3fbdd8-0713-4815-8262-d5e83a4f422b';
  const dirs = scratchDirs({ kind: 'claude', name: 'ccdeck-a', liveSessionId: id });
  assert.ok(dirs.length === 2 && dirs.every((d) => d.endsWith(join(scratchName(id), 'scratchpad'))));
  for (const kind of ['codex', 'agy']) assert.deepEqual(scratchDirs({ kind, name: 'ccdeck-b', liveSessionId: id }), [`/var/tmp/polymux-${process.getuid()}/ccdeck-b`]);
});
