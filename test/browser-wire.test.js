import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

process.env.HOME = mkdtempSync(join(tmpdir(), 'polymux-wire-'));
const { claude } = await import('../src/providers/claude.js');
const { codex } = await import('../src/providers/codex.js');
const { config } = await import('../src/config.js');
const { tmpToDisk } = await import('../src/scratch.js');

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

test('a Claude session loses the claude.ai Friday connector only when it has Polymux\'s own Friday tools', async () => {
  const dir = join(process.env.HOME, '.claude', 'cc-deck');
  const deny = async () => { await claude.wireFlags(); return JSON.parse(readFileSync(join(dir, 'turn-hooks.json'), 'utf8')).permissions?.deny; };
  const was = { sessionMcp: config.sessionMcp, mcpTokenReadonly: config.mcpTokenReadonly };
  Object.assign(config, { sessionMcp: true, mcpTokenReadonly: 'test' });
  assert.equal(await deny(), undefined); // Friday not linked
  writeFileSync(join(dir, 'friday-link.json'), '{}');
  assert.deepEqual(await deny(), ['mcp__claude_ai_Friday*']);
  config.sessionMcp = false;
  assert.equal(await deny(), undefined);
  Object.assign(config, was);
});

test('a Codex that will not start does not hold up its session, and gets no hooks', { timeout: 20_000 }, async () => {
  config.codexCommand = 'false';
  assert.ok(!(await codex.wireFlags()).includes('hooks.'));
});

test('a Codex session gets the same browser and instructions, each flag one shell argument', async () => {
  Object.assign(config, { sessionBrowser: false, sessionMcp: false });
  assert.ok(!(await codex.wireFlags()).includes('mcp_servers.chrome'));
  Object.assign(config, { sessionMcp: true, mcpTokenReadonly: 'ro' });
  const argv = execFileSync('sh', ['-c', `printf '%s\\n' ${await codex.wireFlags({ browser: true })}`], { encoding: 'utf8' }).trim().split('\n');
  const val = (k) => { const a = argv.filter((x) => x.startsWith(k + '=')); assert.equal(a.length, 1, k); assert.equal(argv[argv.indexOf(a[0]) - 1], '-c'); return JSON.parse(a[0].slice(k.length + 1)); };
  const bin = join(dirname(process.execPath), 'chrome-devtools-mcp');
  assert.equal(val('mcp_servers.chrome.command'), existsSync(bin) ? process.execPath : 'npx');
  assert.deepEqual(val('mcp_servers.chrome.args').slice(-2), ['--browser-url', config.browserCdp]);
  assert.match(val('developer_instructions'), /several Polymux sessions.*Polymux's broker.*NEVER navigate, click, or close a tab you did not open/);
  // Named literally: the shell must not expand it. Only said where sessions do get another TMPDIR.
  assert.equal(val('developer_instructions').includes('in $TMPDIR, never in /tmp'), tmpToDisk());
});

test('a Gemini session gets the shared browser only when it is switched on', async () => {
  const { registerAgyMcp } = await import('../src/providers/agy.js');
  const log = join(process.env.HOME, 'agy.log'), fake = join(process.env.HOME, 'agy');
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${log}\n`, { mode: 0o755 }); // stands in for agy
  Object.assign(config, { agyCommand: fake, sessionMcp: true, mcpTokenReadonly: 'ro', sessionBrowser: false });
  await registerAgyMcp();
  assert.ok(!readFileSync(log, 'utf8').includes(' chrome '));
  config.sessionBrowser = true;
  await registerAgyMcp();
  const add = readFileSync(log, 'utf8').split('\n').filter((l) => l.includes(' chrome '));
  assert.equal(add.length, 1);
  assert.ok(add[0].startsWith('mcp add --type stdio chrome -- ') && add[0].endsWith(` --browser-url ${config.browserCdp}`));
  assert.match(add[0], /chrome-devtools-mcp/);
});
