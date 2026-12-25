import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.POLYMUX_SECRET = 'test-secret';

test('a card Friday designed cannot use the sign-in cookie', async () => {
  const { isRequestAuthed, issueToken } = await import('../src/auth.js');
  const { config } = await import('../src/config.js');
  const cookie = `${config.cookieName}=${encodeURIComponent(issueToken())}`;
  const ok = (h) => isRequestAuthed({ cookie, ...h });
  // What Firefox sends from a sandboxed frame, then a socket from Chromium's.
  assert.equal(ok({ origin: 'null', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'websocket' }), false);
  assert.equal(ok({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }), false);
  assert.equal(ok({ origin: 'null' }), false);
  // Our own page, a hub on another domain opening us in its frame, and a plain client.
  assert.equal(ok({ origin: 'https://deck.example.com', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'websocket' }), true);
  assert.equal(ok({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }), true);
  assert.equal(ok({}), true);
});
