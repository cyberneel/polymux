import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, statSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

// The Friday link is saved under the data dir: a scratch HOME, so the real one stays.
process.env.HOME = mkdtempSync(join(tmpdir(), 'ccdeck-friday-'));
const { createMcpServer, setFridayLink } = await import('../src/mcp.js');
const { saveFile, withFiles } = await import('../src/sent-files.js');

async function listen(t, handler) {
  const s = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; }).on('end', () => handler(req, JSON.parse(b), res));
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => s.close());
  return `http://127.0.0.1:${s.address().port}`;
}

test('ask_friday tells Friday which session is asking, and the session how to work with Friday', async (t) => {
  const seen = [];
  const url = await listen(t, (req, body, res) => {
    seen.push(req.headers['x-polymux-session']);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: body.params.arguments.message }] } }));
  });
  await setFridayLink({ url, token: 't' });
  const connect = async (opts) => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '1' });
    await Promise.all([createMcpServer(opts).connect(a), client.connect(b)]);
    return client;
  };
  const session = await connect({ caller: 'ccdeck-lhr' });
  const r = await session.callTool({ name: 'ask_friday', arguments: { message: 'what is due?' } });
  assert.equal(r.content[0].text, 'what is due?');
  assert.match(session.getInstructions(), /ask_friday/);
  await (await connect({})).callTool({ name: 'ask_friday', arguments: { message: 'hi' } });
  assert.deepEqual(seen, ['ccdeck-lhr', undefined]);
  // Friday itself gets neither the tool nor the advice.
  const friday = await connect({ sessionControl: true });
  assert.equal(friday.getInstructions(), undefined);
  assert.ok(!(await friday.listTools()).tools.some((x) => x.name === 'ask_friday'));
});

test('get_from_friday carries the session, brings short text back and masks what looks like a key', async (t) => {
  const seen = [];
  const items = {
    'note-1': { name: 'Plan.md', title: '“Plan” (note-1)', text: 'Two lines.\nWord for word.' },
    'note-2': { name: 'Keys.md', title: '“Keys” (note-2)', text: 'API_TOKEN=abcdef123456 stays private' },
  };
  const url = await listen(t, (req, body, res) => {
    seen.push([body.params.name, req.headers['x-polymux-session']]);
    const item = items[body.params.arguments.what];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'Several match: note-1, note-2' }], ...(item && { item }) } }));
  });
  await setFridayLink({ url, token: 't' });
  const connect = async (opts) => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '1' });
    await Promise.all([createMcpServer(opts).connect(a), client.connect(b)]);
    return client;
  };
  const s = await connect({ caller: 'ccdeck-lhr' });
  const get = async (what) => (await s.callTool({ name: 'get_from_friday', arguments: { what } })).content[0].text;
  assert.equal(await get('note-1'), '“Plan” (note-1)\n\nTwo lines.\nWord for word.');
  const keys = await get('note-2');
  assert.ok(!keys.includes('abcdef123456') && keys.includes('[REDACTED]') && /password or key/.test(keys), keys);
  assert.equal(await get('plan'), 'Several match: note-1, note-2'); // a list is passed on as it is
  assert.deepEqual(seen, Array(3).fill(['get_from_friday', 'ccdeck-lhr']));
  // No session on the other end (an outside chat, or Friday itself): no such tool.
  for (const opts of [{}, { sessionControl: true, caller: 'ccdeck-lhr' }])
    assert.ok(!(await (await connect(opts)).listTools()).tools.some((x) => x.name === 'get_from_friday'));
});

test('files that go with a message are saved in the session folder, once each, and never outside it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polymux-files-'));
  const line = await withFiles(dir, [{ name: '../../Trip “plan”.md', text: 'one\nPASSWORD=hunter2hunter2' }, { name: 'photo.png', base64: Buffer.from([1, 2, 3]).toString('base64') }]);
  const up = join(dir, '.polymux', 'uploads'), note = join(up, 'Trip “plan”.md');
  assert.ok(line.includes(`"${note}"`) && line.includes(`"${join(up, 'photo.png')}"`) && line.includes('[REDACTED]'), line);
  assert.equal(readFileSync(note, 'utf8'), 'one\nPASSWORD=[REDACTED]');
  assert.equal(statSync(note).mode & 0o777, 0o600);
  assert.deepEqual([...readFileSync(join(up, 'photo.png'))], [1, 2, 3]);
  assert.equal(readFileSync(join(dir, '.polymux', '.gitignore'), 'utf8'), '*\n');
  // The same file again is the same path; another one with that name is kept beside it.
  assert.equal(await saveFile(up, { name: 'photo.png', base64: 'AQID' }), join(up, 'photo.png'));
  assert.equal(await saveFile(up, { name: 'photo.png', base64: 'AQIE' }), join(up, 'photo (1).png'));
  assert.equal(await saveFile(up, { name: '\n..', text: 'x' }), join(up, 'file'));
  assert.ok((await saveFile(up, { name: 'é'.repeat(300) + '.md', text: 'x' })).endsWith('é.md'));
  assert.equal(await withFiles(dir, []), '');
  // A link in the repo doesn't lead them elsewhere, and a missing folder isn't made.
  const evil = mkdtempSync(join(tmpdir(), 'polymux-files-')), out = mkdtempSync(join(tmpdir(), 'polymux-out-'));
  mkdirSync(join(evil, '.polymux')); symlinkSync(out, join(evil, '.polymux', 'uploads'));
  await assert.rejects(withFiles(evil, [{ name: 'a.md', text: 'x' }]), /outside/);
  assert.ok(!existsSync(join(out, 'a.md')));
  await assert.rejects(withFiles(join(dir, 'gone'), [{ name: 'a.md', text: 'x' }]));
});

test('the stdio bridge carries the session name, answers a refused probe, and survives a Polymux restart', async (t) => {
  const seen = [];
  let n = 0, live = '';
  const url = await listen(t, (req, body, res) => {
    const sid = req.headers['mcp-session-id'];
    seen.push([body.method, req.headers['x-polymux-session'], req.headers.authorization]);
    const reply = (code, m, type = 'application/json') => { res.writeHead(code, { 'content-type': type, ...(live && { 'mcp-session-id': live }) }); res.end(m); };
    if (body.method === 'initialize') { live = `s${++n}`; return reply(200, `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { n } })}\n\n`, 'text/event-stream'); }
    if (!sid || sid !== live) return reply(sid ? 404 : 400, '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"no"}}');
    if (body.id === undefined) return reply(202, '');
    reply(200, JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: live } }));
  });
  const p = spawn(process.execPath, [join(import.meta.dirname, '..', 'src', 'mcp-stdio.js'), url],
    { env: { POLYMUX_RO: 'tok', POLYMUX_SESSION: 'ccdeck-g' }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => p.kill());
  const lines = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  const ask = async (m) => { p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'); return JSON.parse((await lines.next()).value); };
  const probe = await ask({ id: 7, method: 'server/discover' });
  assert.equal(probe.id, 7);
  assert.ok(probe.error);
  assert.deepEqual((await ask({ id: 1, method: 'initialize' })).result, { n: 1 });
  assert.deepEqual((await ask({ id: 2, method: 'tools/list' })).result, { ok: 's1' });
  live = 'restarted';
  assert.deepEqual(await ask({ id: 3, method: 'tools/list' }), { jsonrpc: '2.0', id: 3, result: { ok: 's2' } });
  assert.ok(seen.every(([, name, auth]) => name === 'ccdeck-g' && auth === 'Bearer tok'), JSON.stringify(seen));
});
