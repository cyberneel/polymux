import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A private tmux server, a scratch HOME and a fake CLI: nothing touches the real Polymux.
const dir = mkdtempSync(join(tmpdir(), 'ccdeck-close-'));
process.env.HOME = dir;
process.env.POLYMUX_ROOTS = dir;
process.env.POLYMUX_TMUX_SOCKET = `ccdeck-close-${process.pid}`;
process.env.POLYMUX_TURN_TELEMETRY = 'off';
writeFileSync(join(dir, 'cli.cjs'), `process.stdin.setRawMode(true); process.stdout.write('\\u276f ');
process.stdin.on('data', (d) => { require('fs').appendFileSync(${JSON.stringify(join(dir, 'typed'))}, d); process.stdout.write(String(d).includes('\\r') ? '\\x1b[2J\\x1b[H\\u276f ' : d); });`);
process.env.POLYMUX_LAUNCH = `node ${join(dir, 'cli.cjs')}`;

const { createSession, listSessions } = await import('../src/tmux.js');
const { createMcpServer, setFridayLink } = await import('../src/mcp.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const tmux = (...a) => execFileSync('tmux', ['-L', process.env.POLYMUX_TMUX_SOCKET, ...a], { stdio: 'pipe' });
test.after(() => { try { tmux('kill-server'); } catch {} });

async function connect(sessionControl, caller) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer({ sessionControl, caller }).connect(a);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
  return client;
}
const call = async (client, name, args) => (await client.callTool({ name, arguments: args })).content[0].text;

test('close_session closes a Deep Session by title, for session-control callers only', async () => {
  await createSession({ dir, title: 'Done building', name: 'ccdeck-closeme' });
  await createSession({ dir, title: 'Keep me', name: 'ccdeck-keepme' });

  const plain = await connect(false); // an ordinary session's MCP: no close tool
  assert.ok(!(await plain.listTools()).tools.some((t) => t.name === 'close_session'));

  const friday = await connect(true);
  assert.match(await call(friday, 'close_session', { session_id: 'nothing like it' }), /^ERROR: no active Deep Session matches/);
  assert.match(await call(friday, 'close_session', { session_id: 'Done building' }), /^Closed "Done building"\./);
  const names = (await listSessions()).map((s) => s.name);
  assert.ok(!names.includes('ccdeck-closeme'));
  assert.ok(names.includes('ccdeck-keepme'));
});

test('a long note lands as a file both ways: fetched by a session, and sent along with a message', async (t) => {
  const note = 'A made-up line of a long note.\n'.repeat(366); // about 11 KB
  const web = createServer((req, res) => req.resume().on('end', () => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [], item: { name: 'Long note.md', title: '“Long note” (note-45)', text: note } } }));
  }));
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  const name = `ccdeck-long${process.pid}`, own = `/var/tmp/polymux-${process.getuid()}/${name}`;
  t.after(() => { web.close(); rmSync(own, { recursive: true, force: true }); });
  await setFridayLink({ url: `http://127.0.0.1:${web.address().port}`, token: 't' });
  await createSession({ dir, title: 'Long one', name });

  const got = await call(await connect(false, name), 'get_from_friday', { what: 'note-45' });
  const path = join(own, 'Long note.md');
  assert.ok(got.length < 300 && got.includes(`"${path}"`) && got.includes('11,346 characters'), got);
  assert.equal(readFileSync(path, 'utf8'), note);
  assert.equal(statSync(path).mode & 0o777, 0o600);

  const sent = await call(await connect(true), 'send_to_session', { session_id: 'Long one', text: 'Use the note.', files: [{ name: 'Long note.md', text: note }] });
  assert.match(sent, /^Delivered to "Long one"/);
  const up = join(dir, '.polymux', 'uploads', 'Long note.md');
  assert.equal(readFileSync(up, 'utf8'), note);
  const typed = readFileSync(join(dir, 'typed'), 'utf8');
  assert.ok(typed.includes(`Use the note. Attached, saved for you to read: "${up}".`) && !typed.includes('made-up line'), typed);
});
