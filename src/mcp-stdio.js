#!/usr/bin/env node
// Polymux's /mcp over stdio, for a CLI that can't put this session's name on an HTTP request: agy
// sends header values as written, with no $VAR in them, but hands its own environment to the stdio
// servers it starts. So POLYMUX_SESSION (on every session's launch line) gets through here.
//   POLYMUX_RO=<token> node src/mcp-stdio.js http://127.0.0.1:8787/mcp
import { createInterface } from 'node:readline';

const url = process.argv[2];
const { POLYMUX_RO = '', POLYMUX_SESSION = '' } = process.env;
let sid = '', init = null, ready = Promise.resolve();

const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const post = (msg) => fetch(url, {
  method: 'POST',
  headers: {
    authorization: `Bearer ${POLYMUX_RO}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
    ...(POLYMUX_SESSION && { 'x-polymux-session': POLYMUX_SESSION }), ...(sid && { 'mcp-session-id': sid }),
  },
  body: JSON.stringify(msg),
});
// Every JSON-RPC message in a reply, sent as plain JSON or as an event stream.
async function messages(r) {
  const body = await r.text();
  if (!/event-stream/.test(r.headers.get('content-type') || '')) return body ? [JSON.parse(body)] : [];
  return body.split(/\r?\n/).filter((l) => l.startsWith('data:') && l.length > 6).map((l) => JSON.parse(l.slice(5)));
}
async function open() {
  sid = '';
  const r = await post(init);
  sid = r.headers.get('mcp-session-id') || '';
  return r;
}

async function handle(msg) {
  try {
    let r;
    if (msg.method === 'initialize') {
      init = msg;
      r = await (ready = open());
    } else {
      await ready.catch(() => {});
      const used = sid;
      r = await post(msg);
      // Polymux restarted and forgot us: start over once, quietly, and ask again.
      if (r.status === 404 && init) {
        if (sid === used) ready = open().then(() => post({ jsonrpc: '2.0', method: 'notifications/initialized' }));
        await ready;
        r = await post(msg);
      }
    }
    if (!r.ok) throw new Error(`Polymux answered HTTP ${r.status}`);
    (await messages(r)).forEach(out);
  } catch (e) {
    // agy opens with a server/discover probe Polymux refuses: it needs an answer under its own id.
    if (msg.id !== undefined) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: e.message } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  handle(msg);
});
