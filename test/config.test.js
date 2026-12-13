import { test } from 'node:test';
import assert from 'node:assert/strict';

// Old cc-deck env names keep working, and the new name wins when both are set.
// A Polymux session's shell and this checkout's .env have the real ones: '' (not delete) so dotenv can't put them back.
for (const k of ['POLYMUX_PASSWORD', 'POLYMUX_MCP_TOKEN_READONLY', 'CCDECK_MCP_TOKEN_READONLY']) process.env[k] = '';
Object.assign(process.env, {
  CCDECK_PASSWORD: 'old', CCDECK_TENANT_ID: 't1', POLYMUX_TENANT_ID: '',
  CCDECK_SECRET: 'old-secret', POLYMUX_SECRET: 'new-secret', CCDECK_SESSION_MCP: 'on',
});
const { config } = await import('../src/config.js');

test('config: CCDECK_* fills unset or empty POLYMUX_*, POLYMUX_* wins', () => {
  assert.equal(config.password, 'old');
  assert.equal(config.tenantId, 't1'); // tenant guard stays on for old hosted envs
  assert.equal(config.secret, 'new-secret');
  assert.match(config.mcpTokenReadonly, /^[0-9a-f]{64}$/); // hosted: session MCP on, read-only token derived
});
