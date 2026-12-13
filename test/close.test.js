import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A private tmux server, a scratch HOME and a fake CLI: nothing touches the real Polymux.
const dir = mkdtempSync(join(tmpdir(), 'ccdeck-close-'));
process.env.HOME = process.env.USERPROFILE = dir;
process.env.POLYMUX_ROOTS = dir;
process.env.POLYMUX_TMUX_SOCKET = `ccdeck-close-${process.pid}`;
process.env.POLYMUX_TURN_TELEMETRY = 'off';
writeFileSync(join(dir, 'cli.cjs'), "process.stdin.setRawMode(true); process.stdin.resume(); process.stdout.write('\\u276f ');");
process.env.POLYMUX_LAUNCH = `node ${join(dir, 'cli.cjs')}`;

const { createSession, listSessions } = await import('../src/tmux.js');
const { createMcpServer } = await import('../src/mcp.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const tmux = (...a) => execFileSync('tmux', ['-L', process.env.POLYMUX_TMUX_SOCKET, ...a], { stdio: 'pipe' });
test.after(() => { try { tmux('kill-server'); } catch {} });

async function connect(sessionControl) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer({ sessionControl }).connect(a);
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
