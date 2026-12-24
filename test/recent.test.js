import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A scratch HOME full of made-up transcripts and a private tmux server: nothing touches the real Polymux.
process.env.HOME = mkdtempSync(join(tmpdir(), 'ccdeck-recent-'));
process.env.POLYMUX_ROOTS = '/work';
process.env.POLYMUX_EXCLUDE_DIRS = '/work/robot';
process.env.POLYMUX_TMUX_SOCKET = `ccdeck-recent-${process.pid}`;
const { createMcpServer } = await import('../src/mcp.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const tmux = (...a) => execFileSync('tmux', ['-L', process.env.POLYMUX_TMUX_SOCKET, ...a], { stdio: 'pipe' });
test.after(() => { try { tmux('kill-server'); } catch {} });

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// The higher n, the older. 420 lines: past where the head of a transcript stops being read.
function transcript(n, title, { dir = '/work/app', entrypoint = 'cli' } = {}) {
  const folder = join(process.env.HOME, '.claude', 'projects', dir.replace(/\//g, '-'));
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${id(n)}.jsonl`);
  writeFileSync(file, [
    { type: 'user', entrypoint, cwd: dir, gitBranch: 'main', message: { role: 'user', content: 'zebra is only in the text' } },
    ...Array(420).fill({ type: 'assistant', message: { role: 'assistant', content: 'ok' } }),
    { type: 'custom-title', customTitle: title },
  ].map((o) => JSON.stringify(o)).join('\n') + '\n');
  utimesSync(file, 1.79e9 - n * 60, 1.79e9 - n * 60);
}
for (let n = 1; n <= 800; n++) transcript(n, n % 100 ? `Job ${n}` : `Solar pump ${n}`);
const odd = 'Größe: (a+b)* [x] "50%" \\d 🚀 naïve';
transcript(801, odd);
transcript(802, 'Solar secret plan'); // Friday made it, and it isn't open
transcript(803, 'Solar nightly check'); // Friday made it, and it is open on the deck as "Greenhouse"
transcript(804, 'Solar excluded', { dir: '/work/robot' });
transcript(805, 'Solar script', { entrypoint: 'sdk-cli' });
transcript(806, 'Solar API_KEY=hunter2hunter2');
mkdirSync(join(process.env.HOME, '.claude', 'cc-deck'), { recursive: true });
writeFileSync(join(process.env.HOME, '.claude', 'cc-deck', 'proactive-sessions.json'), JSON.stringify([id(802), id(803)]));
tmux('new-session', '-d', '-s', 'ccdeck-open', 'sleep 120');
// Not a Claude tile, so no `claude agents` run is needed to say which session it holds.
for (const [k, v] of [['kind', 'codex'], ['resume', id(803)], ['title', 'Greenhouse']]) tmux('set-option', '-t', 'ccdeck-open', `@ccdeck_${k}`, v);

const [a, b] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'test', version: '1' });
await Promise.all([createMcpServer().connect(a), client.connect(b)]);
const ask = async (args) => (await client.callTool({ name: 'list_recent_sessions', arguments: args })).content[0].text;
const ids = (text) => [...text.matchAll(/sessionId: \S*?(\d+)$/gm)].map((m) => Number(m[1]));
const openFiles = () => (existsSync('/proc/self/fd') ? readdirSync('/proc/self/fd').length : 0);

test('query finds any past session by its title, however old, newest first', async (t) => {
  const files = openFiles();
  const time = async (args) => { const at = performance.now(); return [await ask(args), Math.round(performance.now() - at)]; };
  // Typing asks again before the first, cold answer is back.
  const [[text, cold]] = await Promise.all([time({ query: 'solar PUMP', limit: 40 }), ask({ query: 'so' }), ask({ query: 'sol' })]);
  assert.deepEqual(ids(text), [100, 200, 300, 400, 500, 600, 700, 800]);
  assert.match(text, /^1\. Solar pump 100\n   sessionId: \S+\n   dir: \/work\/app · main · 2026-\d\d-\d\d\n\n2\. Solar pump 200\n/);
  const [, warm] = await time({ query: 'pump', limit: 40 });
  t.diagnostic(`806 transcripts: cold ${cold} ms, warm ${warm} ms`);
  assert.ok(warm < 1500, `warm call took ${warm} ms, longer than Friday waits`);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(openFiles() - files < 20, 'transcripts left open');

  assert.deepEqual(ids(await ask({ query: 'pump 700 solar' })), [700]); // every word, in any order
  assert.deepEqual(ids(await ask({ query: 'job', limit: 3 })), [1, 2, 3]);
  assert.equal(ids(await ask({ query: 'job' })).length, 15);
  for (const q of [odd, 'größe:', '(a+b)*', '\\d', '50%"', '🚀']) assert.deepEqual(ids(await ask({ query: q })), [801], q);
  assert.equal(await ask({ query: 'zebra' }), 'No past Deep Sessions found.'); // titles only
});

test('query shows nothing the plain list hides', async () => {
  for (const q of ['secret plan', 'excluded', 'script', 'hunter2']) assert.equal(await ask({ query: q }), 'No past Deep Sessions found.', q);
  assert.ok(!(await ask({ query: 'solar api_key' })).includes('hunter2'));
  // Made by Friday but open on the deck: listed, under the name it has there.
  assert.deepEqual(ids(await ask({ query: 'greenhouse' })), [803]);
  assert.equal(await ask({ query: 'nightly check' }), 'No past Deep Sessions found.');
});

test('without a query the list is the newest ones, as before', async () => {
  const plain = await ask({ limit: 40 });
  assert.deepEqual(ids(plain), Array.from({ length: 40 }, (_, i) => i + 1));
  assert.equal(await ask({ limit: 40, query: ' ' }), plain);
  assert.equal(ids(await ask({})).length, 15);
});
