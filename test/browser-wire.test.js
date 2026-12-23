import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

process.env.HOME = mkdtempSync(join(tmpdir(), 'polymux-wire-'));
const { claude } = await import('../src/providers/claude.js');

test('browser wiring: the installed chrome tool runs without npx, a bare box keeps npx', async () => {
  const flags = await claude.wireFlags({ browser: true });
  const path = join(process.env.HOME, '.claude', 'cc-deck', 'browser-mcp.json');
  assert.ok(flags.includes(`--mcp-config ${path}`));
  const { command, args } = JSON.parse(readFileSync(path, 'utf8')).mcpServers.chrome;
  const bin = join(dirname(process.execPath), 'chrome-devtools-mcp');
  if (existsSync(bin)) assert.deepEqual([command, args[0]], [process.execPath, bin]);
  else assert.deepEqual([command, args[0]], ['npx', 'chrome-devtools-mcp@1.9.0']);
  assert.equal(args.at(-2), '--browser-url');
});
