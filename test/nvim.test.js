import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { encode, Decoder } from '../src/client/msgpack.js';
import { toKeys, apply, NvimLink } from '../src/client/nvim.js';

test('msgpack round-trips and decodes across split chunks', () => {
  const v = [2, 'redraw', [['grid_line', [1, 0, 0, [['a', 1], ['é', 2, 300], ['🙂']], false]]], { rgb: true, n: -5, big: 70000, neg: -40000, f: 1.5, s: 'x'.repeat(40) }, null];
  const b = encode(v);
  assert.deepEqual(new Decoder().push(b), [v]);
  const d = new Decoder(), got = [];
  for (let i = 0; i < b.length; i += 3) got.push(...d.push(b.subarray(i, i + 3)));
  got.push(...d.push(encode('next')));
  assert.deepEqual(got, [v, 'next']);
});

test('terminal keys become Neovim key notation', () => {
  assert.equal(toKeys('ab<'), 'ab<lt>');
  assert.equal(toKeys('\r\t\x7f\x1b'), '<CR><Tab><BS><Esc>');
  assert.equal(toKeys('\x03\x00'), '<C-c><C-Space>');
  assert.equal(toKeys('\x1b[A\x1bOB\x1b[1;5C\x1b[3~\x1b[5;2~\x1b[Z'), '<Up><Down><C-Right><Del><S-PageUp><S-Tab>');
  assert.equal(toKeys('\x1bx\x1b\r'), '<M-x><M-CR>');
  assert.equal(toKeys('\x1b[I'), ''); // a focus report: dropped
});

const row = (s) => [...s].map((ch) => [ch, 0]);
const text = (cells) => cells.map((c) => c[0]).join('');

test('a guessed insert shifts text only up to the first double blank', () => {
  const cells = row('ab cd   |xy');
  assert.ok(apply(cells, { op: 'ins', ch: 'Z', hl: 0, before: [0, 1] }));
  assert.equal(text(cells), 'aZb cd  |xy'); // the split's |xy stays put
  assert.ok(apply(cells, { op: 'bs', before: [0, 2] }));
  assert.equal(text(cells), 'ab cd   |xy');
});

test('typing is drawn at once, then confirmed or dropped by the redraws', () => {
  const sent = [];
  globalThis.WebSocket = class { static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3; send(b) { sent.push(new Decoder().push(b)[0]); } close() {} };
  let out = '';
  const term = { cols: 20, rows: 3, options: { theme: {}, cursorStyle: 'block' }, reset() {}, write(s) { out += s; } };
  const nv = new NvimLink('ws://x', term);
  nv.ws.onopen();
  assert.equal(sent[0][1], 'nvim_ui_attach');
  const redraw = (...ev) => nv.ws.onmessage({ data: encode([2, 'redraw', ev]).buffer });
  redraw(['grid_resize', [1, 20, 3]], ['mode_info_set', [true, [{ cursor_shape: 'block' }, { cursor_shape: 'vertical' }]]],
    ['grid_line', [1, 0, 0, [['a', 0], ['b'], [' ', 0, 18]], false]], ['grid_cursor_goto', [1, 0, 2]], ['mode_change', ['insert', 1]], ['flush', []]);
  assert.equal(term.options.cursorStyle, 'bar');

  out = '';
  nv.send('c'); nv.send('d');
  assert.equal(text(nv.prow.cells).trim(), 'abcd');
  assert.match(out, /c[^]*d[^]*\x1b\[1;5H$/); // drawn, cursor after the d, before any reply
  assert.deepEqual(sent.slice(-2).map((m) => m[2][0]), ['c', 'd']);

  redraw(['grid_line', [1, 0, 2, [['c', 0]], false]], ['grid_cursor_goto', [1, 0, 3]], ['flush', []]);
  assert.equal(nv.pred.length, 1); // c confirmed, d still a guess
  assert.equal(text(nv.prow.cells).trim(), 'abcd');
  redraw(['grid_line', [1, 0, 3, [['d', 0]], false]], ['grid_cursor_goto', [1, 0, 4]], ['flush', []]);
  assert.equal(nv.pred.length, 0);

  nv.send('\x1b[D'); // <Left>: not guessed, so blind until nvim has it
  assert.equal(sent.at(-1)[2], 'nvim_get_mode');
  nv.send('x');
  assert.equal(nv.pred.length, 0);
  const fence = sent.at(-1); // each blind key moves the fence past itself
  assert.equal(fence[2], 'nvim_get_mode');
  redraw(['grid_line', [1, 0, 3, [['x', 0], ['d', 0]], false]], ['grid_cursor_goto', [1, 0, 4]], ['flush', []]);
  assert.equal(nv.fence, fence[1]); // still blind: the flush alone doesn't say every key is in
  nv.ws.onmessage({ data: encode([1, fence[1], null, { mode: 'i' }]).buffer }); // nvim flushes before replying
  assert.equal(nv.fence, 0);
  nv.send('y');
  assert.equal(nv.pred.length, 1); // guessing again

  redraw(['grid_cursor_goto', [1, 2, 0]], ['flush', []]); // the truth went elsewhere: drop it
  assert.equal(nv.pred.length, 0);
  assert.equal(sent.at(-1)[2], 'nvim_get_mode');
});

test('the latency readout times idle probes and blind keys apart', () => {
  const sent = [];
  globalThis.WebSocket = class { static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3; send(b) { sent.push(new Decoder().push(b)[0]); } close() {} };
  const nv = new NvimLink('ws://x', { cols: 20, rows: 3, options: { theme: {}, cursorStyle: 'block' }, reset() {}, write() {} });
  nv.ws.onopen();
  const reply = (id) => nv.ws.onmessage({ data: encode([1, id, null, { mode: 'n' }]).buffer });
  assert.equal(nv.latency(), '');
  nv.probe();
  const probe = sent.at(-1);
  assert.equal(probe[2], 'nvim_get_mode');
  nv.probe();
  assert.equal(sent.at(-1), probe); // one probe out at a time
  reply(probe[1]);
  assert.match(nv.latency(), /^ · net \d+ms$/);
  nv.send('j'); // a blind key: its fence is the "key" sample
  const fence = sent.at(-1);
  nv.probe();
  assert.equal(sent.at(-1), fence); // no idle probe right after a key
  reply(fence[1]);
  assert.match(nv.latency(), /^ · net \d+ms · key \d+ms$/);
  assert.equal(nv.fence, 0);
});

test('a clipboard yank in Neovim reaches the browser clipboard', { skip: spawnSync('nvim', ['--version']).error && 'no nvim' }, async () => {
  const nvim = spawn('nvim', ['--embed', '--headless', '--clean'], { stdio: ['pipe', 'pipe', 'inherit'] });
  globalThis.WebSocket = class { static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3; send(b) { nvim.stdin.write(b); } close() {} };
  const copied = [];
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (t) => { copied.push(t); } } }, configurable: true });
  const nv = new NvimLink('ws://x', { cols: 40, rows: 5, options: { theme: {}, cursorStyle: 'block' }, reset() {}, write() {} });
  nvim.stdout.on('data', (b) => nv.ws.onmessage({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }));
  nv.ws.onopen();
  const noop = 'function() end';
  nv.call('nvim_exec_lua', [`vim.g.clipboard = { name = 'test', copy = { ['+'] = ${noop}, ['*'] = ${noop} }, paste = { ['+'] = ${noop}, ['*'] = ${noop} } }
    vim.o.clipboard = 'unnamedplus'
    vim.api.nvim_buf_set_lines(0, 0, -1, true, { 'one', 'two' })`, []]);
  nv.call('nvim_command', ['normal! yy"ayjj"*yiw']); // the "a yank stays in Neovim. (nvim_input would run before the setup above)
  for (let i = 0; i < 100 && copied.length < 2; i++) await new Promise((r) => setTimeout(r, 30));
  nvim.kill();
  assert.deepEqual(copied, ['one\n', 'two']);
});

test('two views of one Neovim: the one in use owns its size, the other lets go', { skip: spawnSync('nvim', ['--version']).error && 'no nvim' }, async (t) => {
  const sock = `${mkdtempSync(`${tmpdir()}/pmx-`)}/nvim.sock`;
  const nvim = spawn('nvim', ['--embed', '--headless', '--clean', '--listen', sock], { stdio: ['pipe', 'pipe', 'inherit'] });
  const wait = async (f) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 30)); };
  const uis = () => JSON.parse(spawnSync('nvim', ['--headless', '--clean', '--server', sock, '--remote-expr', 'json_encode(map(nvim_list_uis(), "v:val.width"))'], { encoding: 'utf8' }).stdout);
  await wait(() => spawnSync('test', ['-S', sock]).status === 0);
  const pipes = { 'ws://a': nvim.stdin, 'ws://b': connect(sock) };
  t.after(() => { pipes['ws://b'].destroy(); nvim.kill(); });
  globalThis.WebSocket = class { static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3; constructor(url) { this.out = pipes[url]; } send(b) { if (typeof b !== 'string') this.out.write(b); } close() {} };
  const view = (url, cols, src) => {
    const nv = new NvimLink(url, { cols, rows: 5, options: { theme: {}, cursorStyle: 'block' }, reset() {}, write() {} });
    src.on('data', (b) => nv.ws.onmessage({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }));
    nv.ws.onopen();
    return nv;
  };
  const a = view('ws://a', 60, nvim.stdout);
  await wait(() => uis().length === 1);
  const b = view('ws://b', 30, pipes['ws://b']);
  await wait(() => a.detached);
  assert.equal(b.detached, false);
  assert.deepEqual(uis(), [30]); // only B is attached: A no longer pins Neovim's width
  a.send('j'); // a key in A takes Neovim back (and is swallowed: A's screen was stale)
  await wait(() => b.detached);
  assert.deepEqual(uis(), [60]);
});
