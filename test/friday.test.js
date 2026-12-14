import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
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
