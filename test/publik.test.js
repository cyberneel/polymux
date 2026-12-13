import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'publik-test-'));
Object.assign(process.env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, '.config'), XDG_CONFIG_HOME: join(home, '.config'), POLYMUX_SECRET: 's', PUBLIK_ORIGIN: 'https://publik.test', PUBLIK_APP_TOKEN: 'pat_test' });
for (const k of ['PUBLIK_API_KEY', 'DO_NOT_TRACK', 'PUBLIK_TELEMETRY']) delete process.env[k];
const { fold, sessionToken, registerPublikRoute, runGate, required } = await import('../src/publik-deck.js');
const { default: Fastify } = await import('fastify');

test('fold moves system messages into the system prompt and maps models', () => {
  const b = fold({ model: 'claude-opus-4-8', system: 'base', messages: [
    { role: 'user', content: 'hi' },
    { role: 'system', content: [{ type: 'text', text: 'env' }] },
    { role: 'system', content: 'more' },
  ] });
  assert.equal(b.model, 'publik-smart');
  assert.equal(b.messages.length, 1);
  assert.deepEqual(b.system.map((x) => x.text), ['base', 'env', 'more']);
  for (const [m, want] of [['haiku', 'publik-fast'], ['sonnet', 'publik-balanced'], ['publik-fast', 'publik-fast']]) {
    const o = fold({ model: m, messages: [] });
    assert.equal(o.model, want);
    assert.equal(o.system, undefined);
  }
});

test('route: per-session token, key from ~/.publik/key, folded body', async () => {
  const app = Fastify();
  registerPublikRoute(app);
  const body = { model: 'claude-haiku-4-5', messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: 'env' }] };
  const call = (tok, name = 'pm-a') => app.inject({ method: 'POST', url: `/publik/${name}/v1/messages?beta=true`, headers: { authorization: `Bearer ${tok}`, 'anthropic-version': '2023-06-01' }, payload: body });

  assert.equal((await call('nope')).statusCode, 401);
  assert.equal((await call(sessionToken('pm-b'))).statusCode, 401); // another session's token
  assert.match((await call(sessionToken('pm-a'))).body, /isn't set up/); // no key yet

  mkdirSync(join(home, '.publik'));
  writeFileSync(join(home, '.publik', 'key'), 'pk_test_x\n');
  const sent = [];
  mock.method(globalThis, 'fetch', async (url, o) => {
    sent.push({ url, o });
    return new Response('{"ok":1}', { status: 200, headers: { 'x-publik-charge-micros': '1500', 'content-type': 'application/json' } });
  });
  const r = await call(sessionToken('pm-a'));
  mock.restoreAll();
  assert.equal(r.statusCode, 200);
  assert.equal(r.body, '{"ok":1}');
  assert.equal(sent[0].url, 'https://publik.test/api/v1/messages?beta=true'); // PUBLIK_ORIGIN (tests); publikhq.com otherwise
  assert.equal(sent[0].o.headers.authorization, 'Bearer pk_test_x');
  assert.equal(sent[0].o.headers['anthropic-version'], '2023-06-01');
  const fwd = JSON.parse(sent[0].o.body);
  assert.equal(fwd.model, 'publik-fast');
  assert.deepEqual(fwd.system, [{ type: 'text', text: 'env' }]);

  // Friday's synced credential routes its key through the systems sponsor proxy; another key's doesn't.
  const cred = join(home, '.config', 'publik', 'apps', 'fridayos.json');
  mkdirSync(join(home, '.config', 'publik', 'apps'), { recursive: true });
  const urls = [];
  mock.method(globalThis, 'fetch', async (url) => { urls.push(String(url)); return new Response('{}', { status: 200 }); });
  writeFileSync(cred, JSON.stringify({ key: 'pk_test_x', base_url: 'https://sys.test/api/publik/v1' }));
  await call(sessionToken('pm-a'));
  writeFileSync(cred, JSON.stringify({ key: 'pk_other', base_url: 'https://sys.test/api/publik/v1' }));
  await call(sessionToken('pm-a'));
  mock.restoreAll();
  rmSync(cred);
  assert.deepEqual(urls, ['https://sys.test/api/publik/v1/messages?beta=true', 'https://publik.test/api/v1/messages?beta=true']);
});

test('Use Publik models: the gate from the browser, then the install key wins; Change = Use my own key; the start-up gate has no Cancel', async () => {
  const app = Fastify();
  let otherAi = false;
  registerPublikRoute(app, { otherAi: async () => otherAi });
  const get = async () => (await app.inject({ url: '/api/publik' })).json();
  const post = async (path, body) => (await app.inject({ method: 'POST', url: `/api/publik/${path}`, payload: body || {} })).json();
  const waitFor = async (pred) => {
    for (const end = Date.now() + 8000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { const st = await get(); if (pred(st)) return st; }
    assert.fail(`timed out; last state ${JSON.stringify(await get())}`);
  };
  let claimed = false;
  const events = [], upstream = [];
  mock.method(globalThis, 'fetch', async (url, o = {}) => {
    const u = String(url);
    if (u === 'https://publik.test/api/v1/installs') return Response.json({ key: 'pk_live_t', install_id: 'i1', claim_url: 'https://publik.test/claim/x', base_url: 'https://publik.test/api/v1' }, { status: 201 });
    if (u === 'https://publik.test/api/v1/wallet') return Response.json(claimed
      ? { claim_state: 'claimed', plan: { kind: 'plan', label: 'Pro' }, balance_micros: 50000, top_up_url: 'https://publik.test/top-up' }
      : { claim_state: 'anonymous', claim_url: 'https://publik.test/claim/x' });
    if (u === 'https://publik.test/api/v1/telemetry') { events.push(JSON.parse(o.body).event); return new Response(null, { status: 204 }); }
    upstream.push({ url: u, auth: o.headers?.authorization });
    return Response.json({ ok: 1 });
  });
  try {
    assert.equal((await get()).state, 'connected'); // ~/.publik/key from the test above
    let st = await post('start');
    assert.equal(st.state, 'gate');
    st = await waitFor((x) => x.screen?.id === 'sign_in');
    assert.equal((await post('action', { action: 'nope' })).error, 'That screen is gone. Try again.');
    st = await post('action', { action: 'sign_in' });
    assert.equal(st.open_url, 'https://publik.test/claim/x');
    claimed = true; // the person signs in in the browser; the gate's 3 s poll sees it
    st = await waitFor((x) => x.state === 'connected'); // no pay screen: publik is the choice

    const cred = join(home, '.config', 'publik', 'apps', 'polymux.json');
    if (process.platform !== 'win32') assert.equal(statSync(cred).mode & 0o777, 0o600); // Windows: the user folder's own permissions
    assert.equal(JSON.parse(readFileSync(cred, 'utf8')).choice, 'publik');
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(events, ['app_opened']);

    const session = () => app.inject({ method: 'POST', url: '/publik/pm-a/v1/messages', headers: { authorization: `Bearer ${sessionToken('pm-a')}` }, payload: { model: 'sonnet', messages: [] } });
    await session();
    assert.deepEqual(upstream.at(-1), { url: 'https://publik.test/api/v1/messages', auth: 'Bearer pk_live_t' }); // the install key beats ~/.publik/key

    // Change = Use my own key: off the install key (back to ~/.publik/key here); Use Publik models again puts it back.
    assert.equal((await post('start')).state, 'connected');
    assert.equal(JSON.parse(readFileSync(cred, 'utf8')).choice, 'own_key');
    await session();
    assert.equal(upstream.at(-1).auth, 'Bearer pk_test_x');
    await post('start');
    await waitFor((x) => x.state === 'connected');
    assert.equal(JSON.parse(readFileSync(cred, 'utf8')).choice, 'publik');

    // The start-up gate: on unless POLYMUX_PUBLIK=off or another AI is signed in, and Cancel doesn't get past it.
    assert.equal(await required(), true);
    process.env.POLYMUX_PUBLIK = 'off';
    assert.equal(await required(), false);
    delete process.env.POLYMUX_PUBLIK;
    otherAi = true;
    assert.equal(await required(), false);
    otherAi = false;
    claimed = false;
    runGate(true);
    st = await waitFor((x) => x.screen?.id === 'sign_in');
    assert.equal(st.required, true);
    assert.equal((await post('cancel')).state, 'gate');
    // An AI signed in while the gate is up: it no longer blocks, and Cancel gets past it.
    otherAi = true;
    assert.equal((await get()).required, false);
    assert.notEqual((await post('cancel')).state, 'gate');
    otherAi = false;
    runGate(true);
    await waitFor((x) => x.screen?.id === 'sign_in');
    claimed = true;
    await waitFor((x) => x.state === 'connected');
  } finally { mock.restoreAll(); }
});
