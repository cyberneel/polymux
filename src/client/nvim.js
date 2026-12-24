// The Neovim view: instead of tmux's terminal stream, the browser attaches to the session's Neovim
// as a UI of its own (msgpack-RPC over /ws/nvim, see nvimHandler in src/pty.js). Neovim sends the
// screen as a grid of cells, which this paints into the pane's xterm, and keys go in through
// nvim_input. Owning the grid is what allows local echo: in insert and command-line mode a typed
// character is drawn the moment you press it, and the next redraw from Neovim confirms or
// replaces it, so typing feels instant however far away the server is.
//
// NvimLink stands in for the pane's WebSocket (readyState, send, close, onopen, onclose), so the
// pane code, key bar and paste paths in terminal.js work on it unchanged.
import { encode, Decoder } from './msgpack.js';
import { TERM_THEME } from './look.js';

const TILDE = { 1: 'Home', 2: 'Insert', 3: 'Del', 4: 'End', 5: 'PageUp', 6: 'PageDown', 7: 'Home', 8: 'End', 11: 'F1', 12: 'F2', 13: 'F3', 14: 'F4', 15: 'F5', 17: 'F6', 18: 'F7', 19: 'F8', 20: 'F9', 21: 'F10', 23: 'F11', 24: 'F12' };
const LETTER = { A: 'Up', B: 'Down', C: 'Right', D: 'Left', H: 'Home', F: 'End', P: 'F1', Q: 'F2', R: 'F3', S: 'F4' };

// One character as key notation, without the brackets.
function charName(ch) {
  const c = ch.charCodeAt(0);
  if (ch === '\r') return 'CR';
  if (ch === '\t') return 'Tab';
  if (ch === '\x1b') return 'Esc';
  if (ch === '\x7f') return 'BS';
  if (c === 0) return 'C-Space';
  if (c < 0x20) return `C-${String.fromCharCode(c + 64).toLowerCase()}`;
  if (ch === '<') return 'lt';
  if (ch === ' ') return 'Space';
  return ch;
}

// xterm's modifier parameter (1 + shift|alt<<1|ctrl<<2) as notation prefixes.
const mods = (m) => { const b = (Number(m) || 1) - 1; return (b & 1 ? 'S-' : '') + (b & 2 ? 'M-' : '') + (b & 4 ? 'C-' : ''); };

// What xterm.js emits for keys -> Neovim key notation for nvim_input.
export function toKeys(d) {
  let out = '';
  for (let i = 0; i < d.length;) {
    const ch = String.fromCodePoint(d.codePointAt(i));
    if (ch === '\x1b' && i + 1 < d.length) {
      const m = /^\x1b(?:\[([\d;]*)([A-Za-z~])|O([A-Z]))/.exec(d.slice(i, i + 16));
      if (m) {
        i += m[0].length;
        if (m[3]) { if (LETTER[m[3]]) out += `<${LETTER[m[3]]}>`; continue; }
        const [a, b] = m[1].split(';');
        if (m[2] === 'Z') { out += '<S-Tab>'; continue; }
        const k = m[2] === '~' ? TILDE[a] : LETTER[m[2]];
        if (k) out += `<${mods(b)}${k}>`; // anything else (focus reports, …) is dropped
        continue;
      }
      const next = String.fromCodePoint(d.codePointAt(i + 1));
      out += `<M-${charName(next)}>`; // Alt+key arrives as ESC + key
      i += 1 + next.length;
      continue;
    }
    i += ch.length;
    out += ch < ' ' || ch === '\x7f' || ch === '<' ? `<${charName(ch)}>` : ch;
  }
  return out;
}

// --- local echo ---
// A prediction is one op on the cursor's row: 'ins' (insert mode: the char goes in and the text
// to its right moves over), 'rep' (replace mode) or 'bs'. Text moves only up to the first run of
// two blanks, which keeps a split window's content to the right where it is.
function blankRun(cells, c) {
  for (let e = c; e + 1 < cells.length; e++) {
    const t = cells[e][0];
    if (t === '') return -1; // a wide character: don't guess
    if (t === ' ' && cells[e + 1][0] === ' ') return e;
  }
  return -1;
}

export function apply(cells, p) {
  const c = p.before[1];
  if (p.op === 'rep') { cells[c] = [p.ch, p.hl]; return true; }
  const e = blankRun(cells, c);
  if (e < 0) return false;
  if (p.op === 'ins') { cells.splice(e, 1); cells.splice(c, 0, [p.ch, p.hl]); }
  else { const pad = [' ', cells[e][1]]; cells.splice(c - 1, 1); cells.splice(e - 1, 0, pad); }
  return true;
}

const PREDICT = new Set(['insert', 'replace', 'cmdline_normal', 'cmdline_insert']);
const SHAPES = { block: 'block', horizontal: 'underline', vertical: 'bar' };
// Alt screen (no scrollback, no reflow), no autowrap, SGR mouse with drag, bracketed paste.
const MODES_ON = '\x1b[?1049h\x1b[?7l\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?2004h';
const MODES_OFF = '\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?7h\x1b[?25h\x1b[0m\x1b[?1049l';
const rgb = (n) => `${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}`;
const hex = (n) => `#${n.toString(16).padStart(6, '0')}`;
const blank = (w) => Array.from({ length: w }, () => [' ', 0]);
// Copying: in the tmux view a yank reached the browser as tmux's OSC 52, but here no tmux
// client is attached, so Neovim tells each Polymux UI (named by nvim_set_client_info) itself.
// Same rule as the clipboard provider: "+ / "* yanks, or any yank with 'clipboard' unnamed*.
// Also LazyVim's smooth scrolling and other Snacks animations off: every frame crosses the network.
const ATTACH_LUA = `vim.g.snacks_animate = false
vim.api.nvim_create_autocmd('TextYankPost', { group = vim.api.nvim_create_augroup('polymux_copy', {}), callback = function()
  local e = vim.v.event
  if not (e.regname == '+' or e.regname == '*' or (e.regname == '' and vim.o.clipboard:find('unnamed'))) then return end
  local text = table.concat(e.regcontents, '\\n') .. (e.regtype == 'V' and '\\n' or '')
  for _, c in ipairs(vim.api.nvim_list_chans()) do
    if c.client and c.client.name == 'polymux' then vim.rpcnotify(c.id, 'polymux_copy', text) end
  end
end })`;
// Neovim draws at the smallest attached UI's size, so a second Polymux view of the session (another
// tab or device) would pin this one to its size. As with tmux's window-size latest, the view in use
// owns Neovim: attaching tells the other Polymux views to let go (nvim_ui_detach), and they take it
// back when their window gets the focus or on their next key or click.
// Each view ignores its own yield by its token (nvim_get_chan_info(0) isn't the caller in exec_lua).
const YIELD_LUA = `for _, c in ipairs(vim.api.nvim_list_chans()) do
  if c.client and c.client.name == 'polymux' then vim.rpcnotify(c.id, 'polymux_yield', ...) end
end`;

export class NvimLink {
  constructor(url, term) {
    this.term = term;
    const { theme, cursorStyle, minimumContrastRatio } = term.options;
    this.saved = { theme, cursorStyle, minimumContrastRatio };
    this.own = false; // Neovim's own colours are up
    this.readyState = WebSocket.CONNECTING;
    this.onopen = this.onclose = null;
    this.dec = new Decoder();
    this.rows = []; this.W = 0; this.H = 0;
    this.hl = [{}]; this.sgrs = new Map(); this.def = { fg: -1, bg: -1, sp: -1 };
    this.dirty = new Set();
    this.cur = [0, 0];
    this.mode = ''; this.modeInfo = []; this.busy = false;
    this.pred = []; this.prow = null; // predictions, and their row as drawn
    this.fence = 0; // blind (no guessing) while a fence request is out: its id, else 0
    this.id = 0;
    this.tok = Math.random().toString(36).slice(2);
    this.net = []; this.key = []; this.probing = null; this.keyAt = -Infinity; // the latency readout's samples
    const ws = this.ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      if (this.done) return;
      this.readyState = WebSocket.OPEN;
      term.reset();
      term.write(MODES_ON);
      if (this.seen()) this.attach(); else this.yielded();
      this.call('nvim_set_client_info', ['polymux', {}, 'ui', {}, {}]);
      this.call('nvim_exec_lua', [ATTACH_LUA, []]);
      this.onopen?.();
    };
    ws.onmessage = (ev) => {
      if (this.done || typeof ev.data === 'string') return;
      for (const m of this.dec.push(new Uint8Array(ev.data))) this.recv(m);
    };
    ws.onclose = (ev) => { this.restore(); this.readyState = WebSocket.CLOSED; this.onclose?.(ev); };
    // xterm reports only up/down wheel motion, so sideways scrolls (trackpad, Shift+wheel) go to
    // Neovim from here, one notch per 6 cells moved (its 'mousescroll' hor:6 default).
    this.wheelX = 0;
    this.onWheel = (e) => {
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) || this.readyState !== WebSocket.OPEN || this.detached) return;
      e.preventDefault(); e.stopPropagation(); // also keeps the browser's swipe-back off
      const box = term.element.querySelector('.xterm-screen').getBoundingClientRect(), cw = box.width / term.cols;
      this.wheelX += e.deltaMode ? e.deltaX * cw : e.deltaX;
      const n = Math.trunc(this.wheelX / (cw * 6));
      if (!n) return;
      this.wheelX -= n * cw * 6;
      const row = Math.max(0, Math.floor((e.clientY - box.top) / (box.height / term.rows))), col = Math.max(0, Math.floor((e.clientX - box.left) / cw));
      for (let i = 0; i < Math.abs(n); i++) this.call('nvim_input_mouse', ['wheel', n > 0 ? 'right' : 'left', '', 0, row, col]);
      this.fenceUp();
    };
    term.element?.addEventListener('wheel', this.onWheel, { capture: true, passive: false });
    this.onFocus = () => { if (this.detached && this.readyState === WebSocket.OPEN && this.seen()) this.attach(); };
    globalThis.addEventListener?.('focus', this.onFocus);
  }

  // In use here: the page has the focus and this pane is on screen (not a hidden warm pane).
  seen() { return (globalThis.document?.hasFocus?.() ?? true) && (this.term.element?.offsetWidth ?? 1) > 0; }
  attach() {
    this.detached = false;
    if (this.sized) this.ws.send(this.sized); // tmux follows the view in use too
    this.call('nvim_ui_attach', [this.term.cols, this.term.rows, { rgb: true, ext_linegrid: true }]);
    this.call('nvim_exec_lua', [YIELD_LUA, [this.tok]]);
  }
  yielded() {
    this.detached = true;
    this.pred = []; this.prow = null;
    this.term.write(`\x1b[${this.term.rows};1H\x1b[0;7m Neovim is in use in another view. Click or press a key to use it here. \x1b[0m\x1b[K`);
  }

  close() { this.restore(); this.readyState = WebSocket.CLOSING; this.ws.close(); }

  // Hand the terminal back as it was. Runs at close() too, so a link replaced right away
  // (scroll toggle, fallback) can't undo its successor's setup when its close event lands.
  restore() {
    if (this.done) return;
    this.done = true;
    this.term.element?.removeEventListener('wheel', this.onWheel, { capture: true });
    globalThis.removeEventListener?.('focus', this.onFocus);
    if (this.readyState !== WebSocket.OPEN) return;
    this.term.write(MODES_OFF);
    this.own = false;
    Object.assign(this.term.options, this.saved);
  }

  call(method, params) { this.ws.send(encode([2, method, params])); }
  // nvim_get_mode is answered once the input sent before it is done and, when nvim is idle, after
  // the flush that shows it (state.c flushes before running queued requests). So the reply ends
  // the blind spell: drop what's left of the guesses and draw the truth.
  fenceUp() { this.fence = ++this.id; this.fenceAt = performance.now(); this.ws.send(encode([0, this.id, 'nvim_get_mode', []])); }

  // The status line's latency readout. "net" times an nvim_get_mode sent while Neovim is idle
  // (nothing blind out, no key for a second), which it answers in well under a millisecond: the
  // network round trip. "key" times each blind key's fence: network plus Neovim's work for the key.
  probe() {
    if (this.readyState !== WebSocket.OPEN || this.fence || this.probing || performance.now() - this.keyAt < 1000) return;
    this.probing = { id: ++this.id, t: performance.now() };
    this.ws.send(encode([0, this.id, 'nvim_get_mode', []]));
  }
  latency() {
    const med = (a) => Math.round([...a].sort((x, y) => x - y)[a.length >> 1]);
    return (this.net.length ? ` · net ${med(this.net)}ms` : '') + (this.key.length ? ` · key ${med(this.key)}ms` : '');
  }

  send(d) {
    if (this.readyState !== WebSocket.OPEN || !d) return;
    this.keyAt = performance.now();
    if (d[0] === '{') {
      try {
        const o = JSON.parse(d);
        if (o.type === 'resize') { // text frame: the server sizes tmux too
          this.sized = d;
          if (!this.detached) { this.ws.send(d); this.call('nvim_ui_try_resize', [o.cols, o.rows]); } else if (o.active && this.seen()) this.attach();
          return;
        }
      } catch { /* a typed { */ }
    }
    if (this.detached) { this.attach(); if (!d.startsWith('\x1b[200~')) return; } // a key or click only takes over: the screen here is stale
    if (d.startsWith('\x1b[200~')) { this.call('nvim_paste', [d.slice(6).replace(/\x1b\[201~$/, ''), true, -1]); this.fenceUp(); return; }
    if (d.startsWith('\x1b[<')) { this.mouse(d); this.fenceUp(); return; }
    const keys = toKeys(d);
    if (!keys) return;
    const guessed = this.guess(d);
    this.call('nvim_input', [keys]);
    if (!guessed) this.fenceUp();
  }

  mouse(d) {
    for (const m of d.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)) {
      const b = +m[1];
      const mod = (b & 4 ? 'S' : '') + (b & 8 ? 'A' : '') + (b & 16 ? 'C' : '');
      let button, action;
      if (b & 64) { button = 'wheel'; action = ['up', 'down', 'left', 'right'][b & 3]; }
      else { button = ['left', 'middle', 'right', ''][b & 3]; action = b & 32 ? 'drag' : m[4] === 'M' ? 'press' : 'release'; }
      if (button) this.call('nvim_input_mouse', [button, action, mod, 0, +m[3] - 1, +m[2] - 1]);
    }
  }

  at() { return this.pred.length ? this.pred[this.pred.length - 1].after : this.cur; }

  // Draw a typed key now, if it's one whose effect is certain enough. False = go blind.
  guess(d) {
    if (this.fence || this.busy || !PREDICT.has(this.mode) || !this.H) return false;
    const [r, c] = this.at();
    if (r >= this.H || c + 2 >= this.W) return false;
    const cells = this.prow ? this.prow.cells : this.rows[r];
    let p;
    if (d.length === 1 && d >= ' ' && d <= '~') {
      const left = c > 0 && /^[!-~]$/.test(cells[c - 1][0]);
      p = { op: this.mode === 'replace' ? 'rep' : 'ins', ch: d, hl: (left ? cells[c - 1] : cells[c])[1], before: [r, c], after: [r, c + 1] };
    } else if (d === '\x7f' && this.mode !== 'replace' && c > 0 && /^[!-~]$/.test(cells[c - 1][0])) {
      p = { op: 'bs', before: [r, c], after: [r, c - 1] };
    } else return false;
    const next = cells.slice();
    if (!apply(next, p)) return false;
    p.t = Date.now();
    this.pred.push(p);
    this.prow = { r, cells: next };
    this.dirty.add(r);
    this.render();
    return true;
  }

  drop() { if (this.prow) this.dirty.add(this.prow.r); this.pred = []; this.prow = null; }

  // On each flush: retire the guesses nvim's cursor shows it has done, redraw the rest on top of
  // the new truth, or give up on them (and go blind) when the truth went another way.
  reconcile() {
    if (!this.pred.length) return;
    const [r, c] = this.cur, same = (q) => q[0] === r && q[1] === c;
    let k = -1;
    this.pred.forEach((p, i) => { if (same(p.after)) k = i; });
    if (k >= 0) this.pred.splice(0, k + 1);
    else if (!same(this.pred[0].before) || Date.now() - this.pred[0].t > 2000) { this.drop(); if (!this.fence) this.fenceUp(); return; }
    if (!this.pred.length) { this.drop(); return; }
    const row = this.pred[0].before[0], cells = this.rows[row].slice();
    for (const p of this.pred) if (!apply(cells, p)) { this.drop(); if (!this.fence) this.fenceUp(); return; }
    this.dirty.add(row);
    if (this.prow && this.prow.r !== row) this.dirty.add(this.prow.r);
    this.prow = { r: row, cells };
  }

  recv(m) {
    if (m[0] === 1) {
      const add = (a, t) => { a.push(performance.now() - t); if (a.length > 9) a.shift(); }; // median of the last 9
      if (m[1] === this.probing?.id) { add(this.net, this.probing.t); this.probing = null; }
      if (m[1] === this.fence) { add(this.key, this.fenceAt); this.fence = 0; this.drop(); this.render(); }
      return;
    }
    if (m[0] !== 2) return;
    if (m[1] === 'nvim_error_event') { console.warn('[nvim]', m[2]?.[1]); return; }
    if (m[1] === 'polymux_yield') { if (!this.detached && m[2][0] !== this.tok) { this.call('nvim_ui_detach', []); this.yielded(); } return; }
    if (m[1] === 'polymux_copy') { navigator.clipboard?.writeText(m[2][0]).catch(() => {}); return; }
    if (m[1] !== 'redraw' || this.detached) return; // let go: the notice stays, and taking over brings a full redraw
    for (const [name, ...calls] of m[2]) {
      const f = EVENTS[name];
      if (f) for (const a of calls) f.apply(this, a);
    }
  }

  sgr(id) {
    let s = this.sgrs.get(id);
    if (s) return s;
    const a = this.hl[id] || {}, d = this.def;
    const fg = a.foreground ?? d.fg, bg = a.background ?? d.bg, sp = a.special ?? d.sp;
    s = '\x1b[0';
    if (a.bold) s += ';1';
    if (a.italic) s += ';3';
    if (a.reverse) s += ';7';
    if (a.strikethrough) s += ';9';
    const ul = a.undercurl ? '4:3' : a.underdouble ? '4:2' : a.underdotted ? '4:4' : a.underdashed ? '4:5' : a.underline ? '4' : '';
    if (ul) s += `;${ul}`;
    if (fg >= 0) s += `;38;2;${rgb(fg)}`;
    if (bg >= 0) s += `;48;2;${rgb(bg)}`;
    if (ul && a.special != null) s += `;58;2;${rgb(sp)}`;
    s += 'm';
    this.sgrs.set(id, s);
    return s;
  }

  all() { for (let r = 0; r < this.H; r++) this.dirty.add(r); }

  render() {
    const term = this.term, H = Math.min(this.H, term.rows), W = Math.min(this.W, term.cols);
    let s = '';
    for (const r of this.dirty) {
      if (r >= H) continue;
      const cells = this.prow?.r === r ? this.prow.cells : this.rows[r];
      s += `\x1b[${r + 1};1H`;
      let last = -1;
      for (let c = 0; c < W; c++) {
        const [t, h] = cells[c];
        if (t === '') continue; // right half of a wide char
        if (h !== last) { s += this.sgr(h); last = h; }
        // A wide char: blank both cells first and re-place the cursor after it, so a width
        // xterm judges differently from nvim can't shift the rest of the row.
        if (c + 1 < W && cells[c + 1][0] === '') s += `  \x1b[${c + 1}G${t}\x1b[${c + 3}G`;
        else s += t;
      }
    }
    this.dirty.clear();
    const [r, c] = this.at();
    term.write(`${s}\x1b[${r + 1};${c + 1}H`);
  }
}

const EVENTS = {
  grid_resize(_g, w, h) {
    this.W = w; this.H = h;
    this.rows = Array.from({ length: h }, () => blank(w));
    this.drop();
    this.term.write('\x1b[0m\x1b[2J');
    this.all();
  },
  grid_clear() { this.rows = this.rows.map(() => blank(this.W)); this.all(); },
  grid_line(_g, row, col, cells) {
    const line = this.rows[row];
    if (!line) return;
    let c = col, hl = 0;
    for (const cell of cells) {
      if (cell.length > 1) hl = cell[1];
      const n = cell.length > 2 ? cell[2] : 1;
      for (let i = 0; i < n && c < this.W; i++) line[c++] = [cell[0], hl];
    }
    this.dirty.add(row);
  },
  grid_scroll(_g, top, bot, left, right, rows) {
    const move = (r) => { const src = this.rows[r + rows], dst = this.rows[r]; for (let c = left; c < right; c++) dst[c] = src[c]; };
    if (rows > 0) for (let r = top; r < bot - rows; r++) move(r);
    else for (let r = bot - 1; r >= top - rows; r--) move(r);
    for (let r = top; r < bot; r++) this.dirty.add(r);
  },
  grid_cursor_goto(_g, r, c) { this.cur = [r, c]; },
  hl_attr_define(id, attrs) { this.hl[id] = attrs; this.sgrs.delete(id); },
  default_colors_set(fg, bg, sp) {
    this.def = { fg, bg, sp };
    this.sgrs.clear();
    if (fg >= 0 && bg >= 0) {
      this.own = true;
      this.term.options.theme = { ...TERM_THEME, foreground: hex(fg), background: hex(bg), cursor: hex(fg), cursorAccent: hex(bg) };
      this.term.options.minimumContrastRatio = 1; // a colorscheme's faint text is meant
    }
    this.all();
  },
  mode_info_set(_on, info) { this.modeInfo = info; },
  mode_change(mode, idx) {
    this.mode = mode;
    const shape = SHAPES[this.modeInfo[idx]?.cursor_shape] || 'block';
    if (this.term.options.cursorStyle !== shape) this.term.options.cursorStyle = shape;
    if (!PREDICT.has(mode)) this.drop();
  },
  busy_start() { this.busy = true; this.term.write('\x1b[?25l'); },
  busy_stop() { this.busy = false; this.term.write('\x1b[?25h'); },
  flush() { this.reconcile(); this.render(); },
};
