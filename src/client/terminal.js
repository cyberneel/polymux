import './dialogs.js';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { CanvasAddon } from '@xterm/addon-canvas';
import './friday-face.js'; // Wisp, Friday's character: a straight copy of friday/web/friday-face.js
import { hubCtx, hubWhere, toHub } from './drawLayer.js'; // task-830: Friday's marks over this page when it sits in the FridayOS hub
import css from './styles.css';
import { registerServiceWorker, applyUpdate } from './swreg.js';
import { openShare } from './graph.js';
import { openNotes } from './notes.js';
import { openNewModal as openNewModalShared, continueTargets, swapText, backText } from './newsession.js';
import { gateAtStart } from './publikgate.js';
import { pickFiles, sendFiles, toast } from './upload.js';
import { fetchBurn, renderBurnPill, openBurnPopover } from './burnpill.js';
import { NvimLink } from './nvim.js';
import { installPalette } from './palette.js';
import { TERM_THEME, followOwn, pagePalette, scale, still, termLook } from './look.js'; // Friday's look, here and on the dashboard

const styleEl = document.createElement('style');
styleEl.textContent = css;
document.head.appendChild(styleEl);

const params = new URLSearchParams(location.search);
let currentSession = params.get('session');

// The FridayOS workspace rail keeps Polymux's tabs while a session is open (it only hears them from the
// dashboard): New opens here, a tab goes back to the dashboard on that tab. frame-ancestors decides the parent.
if (parent !== window) addEventListener('message', (e) => {
  const d = e.data;
  if (e.source !== parent || !d || d.hub !== 'go') return;
  if (d.id === 'new') return openNewModal();
  localStorage.setItem('ccdeck.tab', String(d.id));
  location.href = '/';
});

const isMobile = matchMedia('(max-width: 700px)').matches;
let scrollMode = localStorage.getItem('ccdeck.scroll') || 'tmux';
// On phones the sidebar is an overlay drawer — start it closed so the terminal is full-width.
let sidebarOpen = isMobile ? false : localStorage.getItem('ccdeck.sidebar') !== 'closed';
let ctrlArm = false; // sticky Ctrl for the on-screen key bar
let metaArm = false; // sticky Meta/Alt for the on-screen key bar

// How many sessions to keep warm (current + most-recent others).
const WARM = 3;

let mru = [];
try { mru = JSON.parse(localStorage.getItem('ccdeck.mru') || '[]'); } catch { mru = []; }
function bumpMru(name) {
  mru = [name, ...mru.filter((n) => n !== name)];
  localStorage.setItem('ccdeck.mru', JSON.stringify(mru.slice(0, 50)));
}
if (currentSession) bumpMru(currentSession);

let sessions = [];
let remoteCache = []; // tmux sessions on other tailnet hosts (attach-only), polled separately
// Sessions that need your attention (blocked on you, or just finished). Cleared
// when you view them or they start working again.
const attention = new Set();
const prevStatus = {};

document.body.innerHTML = `
  <div id="app-term" class="${sidebarOpen ? '' : 'collapsed'}">
    <aside id="sidebar">
      <div class="sb-head"><span>Deep Sessions</span><button id="sb-collapse" class="icon" title="Hide the sidebar">Hide</button></div>
      <button id="sb-new" class="sb-new">New Deep Session</button>
      <button id="sb-resume" class="sb-new sb-resume">Resume a Deep Session</button>
      <div id="sb-list" tabindex="0" role="region" aria-label="Deep Sessions"></div>
      <div class="sb-foot faint">Alt+\` to cycle, Alt+1–9 to jump${isMobile ? '' : '. Drag one onto the terminal to split it, Alt+arrows to move between splits'}</div>
    </aside>
    <div id="sb-backdrop"></div>
    <main id="main">
      <div class="term-bar">
        <button id="sb-toggle" class="icon" title="Show or hide the Deep Sessions sidebar">Sessions<span id="sb-badge" class="sb-badge" style="display:none"></span></button>
        <a id="tb-dash" href="/">Dashboard</a>
        <h1 class="title" id="title">${esc(currentSession || 'session')}</h1>
        <button id="main-btn" class="burn-pill" style="display:none">Back to main</button>
        <span id="cont-btns"></span>
        <div class="spacer" style="flex:1"></div>
        <button id="notes-btn" class="icon" title="Updates from outside chats" style="display:none"></button>
        <button id="burn-btn" class="burn-pill" title="Usage limits (ccburn)" style="display:none"></button>
        <button id="sent-btn" class="icon" title="Files this Deep Session sent you">Sent files</button>
        <button id="upload-btn" class="icon" title="Send files or a folder to this Deep Session">Upload</button>
        <button id="tb-theme" class="icon" title="Switch light or dark mode" aria-label="Switch light or dark mode"><svg data-wiggle="tilt" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.5a6.5 6.5 0 0 1 0 13z" fill="currentColor"/></svg></button>
        <button id="reload-btn" class="icon" title="Reload app">Reload</button>
        <button id="scroll-toggle" class="icon" title="Scroll mode. tmux keeps full history; Fast scrolls locally and smoothly."></button>
        <span class="status" id="status" role="status"></span>
        <button id="opts-btn" class="icon opts-btn" title="More options" aria-haspopup="true" aria-expanded="false">More</button>
        <div class="opts-menu" id="opts-menu">
          <button data-target="tb-dash">Dashboard</button>
          <button data-target="sent-btn">Files it sent you</button>
          <button data-target="upload-btn">Upload files</button>
          <button data-target="scroll-toggle" id="opts-scroll">Scroll mode</button>
          <button data-target="tb-theme">Light or dark mode</button>
          <button data-target="reload-btn">Reload app</button>
          <div class="opts-size"><span>Text size</span><button data-font="-1" aria-label="Smaller text">A−</button><button data-font="1" aria-label="Larger text">A+</button></div>
        </div>
      </div>
      <div id="terminal"></div>
      <div class="keybar" id="keybar"></div>
    </main>
  </div>
  <div id="switcher" class="switcher" style="display:none"><div class="sw-box" id="sw-box"></div></div>`;

const statusEl = document.getElementById('status');
const titleEl = document.getElementById('title');
// Shown when this pane is on a background job (summary-seeded) instead of its full-context
// main conversation; one click swaps the pane for main.
const mainBtn = document.getElementById('main-btn');
// Out of usage: one button per other connected engine (POST /continue).
const contEl = document.getElementById('cont-btns');
let providers = null;
function renderParked() {
  const s = sessions.find((x) => x.name === currentSession), p = s?.parked;
  mainBtn.style.display = p ? '' : 'none';
  if (p) mainBtn.title = `On background job${p.jobName ? ` “${p.jobName}”` : ''} (summary-only context). Go back to your full-context main conversation.`;
  if (s?.outOfUsage && !providers) { providers = []; api('/api/config').then((c) => { providers = c.providers || []; renderParked(); }, () => { providers = null; }); }
  if (s?.swap && !providers) { providers = []; api('/api/config').then((c) => { providers = c.providers || []; renderParked(); }, () => { providers = null; }); }
  contEl.innerHTML = (s?.exited ? '<button class="burn-pill" data-relaunch="1" title="Its CLI quit. Start it again here, on the conversation it last ran.">Relaunch</button>' : '')
    + (s?.outdated ? '<button class="burn-pill" data-relaunch="1" title="A newer version of its CLI is installed. Restart it here, on the same conversation, to use it.">Restart</button>' : '')
    + continueTargets(s, providers).map((t) => `<button class="burn-pill" data-kind="${esc(t.kind)}">Continue on ${esc(t.label)}</button>`).join('')
    + (s?.swap ? `<span class="faint" title="Its own plan ran out. It goes back with what was done once the plan resets.">${esc(swapText(s, providers))}</span><button class="burn-pill" data-back="1">${esc(backText(s, providers))}</button>` : '');
}
contEl.addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  b.disabled = true;
  try {
    const old = currentSession;
    const { name } = b.dataset.relaunch ? await api(`/api/sessions/${encodeURIComponent(old)}/relaunch`, { method: 'POST' })
      : b.dataset.back
      ? await api(`/api/sessions/${encodeURIComponent(old)}/back`, { method: 'POST' })
      : await api(`/api/sessions/${encodeURIComponent(old)}/continue`, { method: 'POST', body: JSON.stringify({ kind: b.dataset.kind }) });
    if (name !== old) { switchTo(name); disposePane(old); } // the same tile now (swap.js); kept for older servers
    await refreshSessions();
  } catch (err) { b.disabled = false; toast(err.message, { kind: 'error' }); }
});
mainBtn.addEventListener('click', async () => {
  const old = currentSession;
  try {
    const { name } = await api(`/api/sessions/${encodeURIComponent(old)}/main`, { method: 'POST' });
    switchTo(name);
    disposePane(old);
    await refreshSessions();
  } catch (err) { toast(err.message, { kind: 'error' }); }
});
const appEl = document.getElementById('app-term');
const termHost = document.getElementById('terminal');

let lastStatus = '';
function setStatus(text, cls, html) {
  const key = `${cls}|${html || text}`;
  if (key === lastStatus) return; // the 1s ticker repaints only on change (keeps Retry focusable)
  lastStatus = key;
  statusEl.className = `status ${cls || ''}`;
  if (html) statusEl.innerHTML = html; else statusEl.textContent = text;
}

// Connection status for the current pane. While it can't connect the words
// escalate — "Connecting…", elapsed after 3s, "Still connecting…" at 10s, and at
// 30s "Can't reach Polymux. Retry". Background retries keep going regardless;
// Retry probes now and restarts the clock.
function renderConn() {
  const p = panes.get(currentSession);
  if (!p) return;
  if (p.ended) return setStatus('', 'closed', 'This Deep Session has ended');
  if (p.ws?.readyState === WebSocket.OPEN) {
    p.ws.probe?.(); // the Neovim view's latency readout, sampled on this 1s ticker
    return setStatus(`${scrollMode === 'fast' ? 'connected, fast' : 'connected'}${p.ws.latency?.() || ''}`, 'connected');
  }
  const s = Math.floor((Date.now() - (p.since ||= Date.now())) / 1000);
  if (s >= 30) return setStatus('', 'closed', `Can't reach Polymux<button data-retry>Retry</button>`);
  const word = s >= 10 ? 'Still connecting…' : p.lost ? 'Reconnecting…' : 'Connecting…';
  setStatus('', 'connecting', `<span class="cdot"></span>${word}${s >= 3 ? ` ${s}s` : ''}`);
}
statusEl.addEventListener('click', (e) => {
  if (!e.target.closest('[data-retry]')) return;
  const p = panes.get(currentSession);
  if (!p) return;
  p.since = Date.now();
  clearTimeout(p.rc);
  reconnectWhenUp(p);
  renderConn();
});
setInterval(renderConn, 1000);
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

const TERM_OPTS = {
  fontFamily: "'JetBrains Mono','SF Mono','Fira Code','Symbols Nerd Font Mono',ui-monospace,monospace",
  fontSize: +localStorage.getItem('ccdeck.fontSize') || 13, lineHeight: 1.0, // phones change size in the More menu
  cursorBlink: true, scrollback: 10000, allowProposedApi: true,
  theme: TERM_THEME,
};

// Canvas/WebGL drawing never triggers a webfont load, and the WebGL atlas keeps any
// glyph it drew as tofu, so load the icon font explicitly and redraw once it's in. Its unicode-range
// (terminal.html) leaves the space out: with it, a new text size would take its line height, not the text font's.
document.fonts.load("13px 'Symbols Nerd Font Mono'", '\ue0b0').then(() => {
  for (const p of panes.values()) { p.term.clearTextureAtlas(); p.term.refresh(0, p.term.rows - 1); }
}).catch(() => {});

function shortcutGuard(e) {
  if (e.type !== 'keydown') return true;
  if (e.ctrlKey && e.key === 'Tab') return false;
  if (e.altKey && e.code === 'Backquote') return false;
  if (e.altKey && /^Digit[1-9]$/.test(e.code)) return false; // e.code: on a Mac Alt+1 types ¡
  return true;
}

// Friday's look on the terminals themselves; CSS does the page around them. Your own A−/A+ size wins over the look's.
function paintTerms() {
  const p = pagePalette(), colors = termLook(p);
  const fontSize = +localStorage.getItem('ccdeck.fontSize') || Math.round(13 * scale);
  document.documentElement.toggleAttribute('data-ownterm', !!p);
  Object.assign(TERM_OPTS, colors, { fontSize, cursorBlink: !still });
  for (const { term, ws } of panes.values()) {
    term.options.fontSize = fontSize;
    // ponytail: only stops it (tmux or the program picks after that), so one may still ask for a blink again.
    if (still) term.options.cursorBlink = false;
    if (ws?.saved) Object.assign(ws.saved, colors); // Neovim draws in its own colours: these are for when it quits
    if (!ws?.own) Object.assign(term.options, colors);
  }
  fitAll();
}
addEventListener('look', paintTerms);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', paintTerms);

// ---- pane pool: one warm xterm + ws per kept-alive session ----
const panes = new Map(); // name -> pane
let gCols = 80;
let gRows = 24;

// ---- split panes (desktop): drag a session from the sidebar onto a pane's edge to split it, or
// onto its middle to put it there; drag a pane's header to move it. The layout is a tree: a leaf
// is a session name, a split is { dir: 'row' | 'col', a, b, r } with r = a's share. Phones keep one.
const leaves = (n) => (typeof n === 'string' ? [n] : [...leaves(n.a), ...leaves(n.b)]);
const mapLeaf = (n, f) => (typeof n === 'string' ? f(n) : { ...n, a: mapLeaf(n.a, f), b: mapLeaf(n.b, f) });
// The tree without that leaf (its sibling takes the split's place); null if it was the only one.
const without = (n, name) => {
  if (typeof n === 'string') return n === name ? null : n;
  const a = without(n.a, name), b = without(n.b, name);
  return a && b ? { ...n, a, b } : a || b;
};
let layout = currentSession;
if (!isMobile && currentSession) {
  try {
    // The saved arrangement comes back, with this session in the pane that had focus. Per tab
    // (sessionStorage, kept across reloads): another Polymux tab doesn't pick up this one's panes.
    const saved = JSON.parse(sessionStorage.getItem('ccdeck.layout') || 'null');
    const tree = saved && (leaves(saved.tree).includes(currentSession) ? saved.tree : mapLeaf(saved.tree, (n) => (n === saved.focus ? currentSession : n)));
    if (tree && leaves(tree).includes(currentSession)) layout = tree;
  } catch { /* none saved, or garbled */ }
}
const saveLayout = () => { if (!isMobile) try { sessionStorage.setItem('ccdeck.layout', JSON.stringify({ tree: layout, focus: currentSession })); } catch { /* */ } };
const park = document.createElement('div'); // hidden warm panes wait here
park.hidden = true;
const layEl = document.createElement('div');
layEl.className = 'lay';
const hint = document.createElement('div'); // where a dragged session will land
hint.id = 'drop-hint';
hint.hidden = true;
termHost.append(layEl, park, hint);

function makePane(name) {
  const wrap = document.createElement('div');
  wrap.className = 'pane';
  wrap.style.cssText = 'position:absolute;inset:0;';
  park.appendChild(wrap);
  wrap.addEventListener('focusin', () => setCurrent(name)); // clicked into a split pane

  const term = new Terminal(TERM_OPTS);
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(wrap);
  // The scrollbar is hidden (styles.css), but xterm measures 0 as "overlay" and FitAddon still
  // keeps 15px for it. ponytail: private field of xterm 5; xterm 6 drops the native scrollbar.
  term._core.viewport.scrollBarWidth = 0;
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => { webgl.dispose(); try { term.loadAddon(new CanvasAddon()); } catch { /* */ } });
    term.loadAddon(webgl);
  } catch { try { term.loadAddon(new CanvasAddon()); } catch { /* */ } }
  term.attachCustomKeyEventHandler(shortcutGuard);
  // Clipboard sync: tmux copy-mode yanks arrive as an OSC 52 sequence — turn that
  // into a system-clipboard write so terminal selections reach the device clipboard.
  try {
    term.parser.registerOscHandler(52, (data) => {
      const b64 = data.slice(data.indexOf(';') + 1);
      try {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        navigator.clipboard?.writeText(new TextDecoder().decode(bytes)).catch(() => {});
      } catch { /* not base64 */ }
      return true;
    });
  } catch { /* older xterm */ }
  // Copy-on-select for fast scroll mode (where xterm owns the selection).
  wrap.addEventListener('mouseup', () => {
    const s = term.getSelection();
    if (s) navigator.clipboard?.writeText(s).catch(() => {});
  });
  term.resize(gCols, gRows);

  const pane = { name, wrap, term, fit, ws: null, dispose: false, manual: false, rc: null };
  term.onData((d) => {
    // Sticky Ctrl/Meta (mobile key bar): fold the next typed char to a control
    // code and/or prefix ESC (how terminals encode Meta/Alt+key).
    if ((ctrlArm || metaArm) && d.length === 1) {
      if (ctrlArm) d = String.fromCharCode(d.charCodeAt(0) & 0x1f);
      if (metaArm) d = `\x1b${d}`;
      ctrlArm = metaArm = false; updateCtrlBtn(); updateMetaBtn();
    }
    if (pane.ws?.readyState === WebSocket.OPEN) pane.ws.send(d);
  });
  panes.set(name, pane);
  connectPaneWs(pane);
  return pane;
}

// A Neovim session whose pane is in Neovim gets the UI-protocol view (nvim.js) instead of the
// tmux stream. noNvim: it fell back (no Neovim there after all) until the pane leaves Neovim.
function wantsNvim(pane) {
  const s = sessions.find((x) => x.name === pane.name);
  return !pane.noNvim && s?.kind === 'nvim' && s.paneCommand === 'nvim';
}

function connectPaneWs(pane) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const q = `session=${encodeURIComponent(pane.name)}`;
  const nv = wantsNvim(pane);
  const ws = nv
    ? new NvimLink(`${proto}://${location.host}/ws/nvim?${q}`, pane.term)
    : new WebSocket(`${proto}://${location.host}/ws/attach?${q}&cols=${pane.term.cols}&rows=${pane.term.rows}&scroll=${scrollMode}`);
  pane.sent = null;
  pane.ws = ws;
  pane.since ||= Date.now();
  ws.onopen = () => { pane.since = 0; pane.lost = false; sendPaneResize(pane); if (pane.name === currentSession) renderConn(); };
  if (!nv) {
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (ev) => { pane.term.write(typeof ev.data === 'string' ? ev.data : new Uint8Array(ev.data)); };
  }
  ws.onclose = (ev) => {
    if (ev.code === 4401) { location.href = '/login.html'; return; }
    if (ev.code === 4404 || ev.code === 4400) {
      pane.ended = true;
      if (leaves(layout).length > 1) dropPane(pane.name); // a split closes; a lone pane says it ended
      else if (pane.name === currentSession) renderConn();
      return;
    }
    if (pane.dispose) return;
    if (pane.manual) { pane.manual = false; return; }
    if (ev.code === 4409) { pane.noNvim = true; connectPaneWs(pane); return; } // Neovim quit: back to the shell
    pane.since ||= Date.now();
    pane.lost = true;
    if (pane.name === currentSession) renderConn();
    clearTimeout(pane.rc);
    pane.rc = setTimeout(() => reconnectWhenUp(pane), 1500);
  };
}

// Firefox (Zen) delays every websocket to a host after each failed handshake. The delay
// grows x1.5 up to a minute and survives reloads. Blind retries during an outage (restart,
// sleep, network change) left panes on "connecting…" long after the server came back. A
// fetch doesn't count toward that delay, so probe with one and open the socket only once
// the server answers.
function reconnectWhenUp(pane) {
  if (pane.ended) return;
  fetch('/api/version', { cache: 'no-store' })
    .then((r) => {
      if (r.status >= 500) throw r;
      // Another path (tab refocus, scroll toggle) may have reconnected meanwhile.
      if (!pane.dispose && pane.ws?.readyState === WebSocket.CLOSED) connectPaneWs(pane);
    })
    .catch(() => { if (!pane.dispose) pane.rc = setTimeout(() => reconnectWhenUp(pane), 1500); });
}

function sendPaneResize(pane) {
  if (pane.ws?.readyState !== WebSocket.OPEN) return;
  // active:true for the panes on screen -> the server sizes each one's tmux window to
  // this device. Hidden warm panes resize just their own client terminal.
  const { cols, rows } = pane.term, active = leaves(layout).includes(pane.name), key = `${cols}x${rows}${active}`;
  if (pane.sent === key) return;
  pane.sent = key;
  pane.ws.send(JSON.stringify({ type: 'resize', cols, rows, active }));
}

function disposePane(name) {
  const p = panes.get(name);
  if (!p) return;
  p.dispose = true;
  clearTimeout(p.rc);
  try { p.ws?.close(); } catch { /* */ }
  try { p.term.dispose(); } catch { /* */ }
  p.wrap.remove();
  panes.delete(name);
}

// Hidden warm panes keep the focused pane's size, so switching one in needs no reflow.
function setSize(cols, rows) {
  if (!cols || !rows) return;
  gCols = cols; gRows = rows;
  const shown = leaves(layout);
  for (const p of panes.values()) if (!shown.includes(p.name)) { try { p.term.resize(cols, rows); } catch { /* */ } sendPaneResize(p); }
}

// Each pane on screen fits its own box.
function fitAll() {
  for (const n of leaves(layout)) {
    const p = panes.get(n);
    if (!p) continue;
    try { p.fit.fit(); } catch { /* */ }
    sendPaneResize(p);
  }
  const p = panes.get(currentSession);
  if (p) setSize(p.term.cols, p.term.rows);
}

function buildLayout(n, multi) {
  if (typeof n === 'string') {
    const leaf = document.createElement('div');
    leaf.className = 'leaf';
    leaf.dataset.name = n;
    if (multi) leaf.innerHTML = '<div class="leaf-head" draggable="true" title="Drag to move this pane"><span class="lh-title"></span><button class="lh-close" title="Close this pane. The session keeps running." aria-label="Close pane">×</button></div>';
    const body = document.createElement('div');
    body.className = 'leaf-body';
    body.appendChild(panes.get(n).wrap);
    leaf.appendChild(body);
    return leaf;
  }
  const box = document.createElement('div');
  box.className = `split ${n.dir}`;
  const a = buildLayout(n.a, multi), b = buildLayout(n.b, multi), bar = document.createElement('div');
  bar.className = 'divider';
  const size = () => { a.style.flex = `${n.r} 1 0`; b.style.flex = `${1 - n.r} 1 0`; };
  size();
  // Drag the divider to resize, like tmux's pane borders.
  bar.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    bar.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const r = box.getBoundingClientRect();
      n.r = Math.min(0.9, Math.max(0.1, n.dir === 'row' ? (ev.clientX - r.left) / r.width : (ev.clientY - r.top) / r.height));
      size();
      onResize();
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', () => { bar.removeEventListener('pointermove', move); saveLayout(); panes.get(currentSession)?.term.focus(); }, { once: true });
  });
  box.append(a, bar, b);
  return box;
}

function renderLayout() {
  const shown = leaves(layout);
  for (const n of shown) if (!panes.has(n)) makePane(n);
  for (const p of panes.values()) park.appendChild(p.wrap);
  layEl.replaceChildren(buildLayout(layout, shown.length > 1));
  updateLeafHeads();
  saveLayout();
  // Once the panes are in their boxes, fit and force a repaint: a renderer that was
  // hidden hasn't painted its buffer to the canvas yet.
  requestAnimationFrame(() => {
    fitAll();
    for (const n of shown) { const t = panes.get(n)?.term; try { t.refresh(0, t.rows - 1); } catch { /* */ } }
    panes.get(currentSession)?.term.focus();
  });
  renderConn();
}

// Alt+arrows: the split pane on that side of the focused one, nearest by edge gap plus how far
// off-line it sits. Null when there is none, so the key goes on to the terminal as usual.
function paneToward(e) {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !/^Arrow(Left|Right|Up|Down)$/.test(e.key)) return null;
  const els = [...layEl.querySelectorAll('.leaf')];
  const cur = els.find((el) => el.dataset.name === currentSession)?.getBoundingClientRect();
  if (!cur) return null;
  const mid = (a, b) => (a + b) / 2, across = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
  let best = null, bestD = Infinity;
  for (const el of els) {
    const r = el.getBoundingClientRect();
    const gap = { ArrowLeft: cur.left - r.right, ArrowRight: r.left - cur.right, ArrowUp: cur.top - r.bottom, ArrowDown: r.top - cur.bottom }[e.key];
    if (gap < -1) continue; // not on that side (the focused pane itself included)
    const d = gap + (across ? Math.abs(mid(r.top, r.bottom) - mid(cur.top, cur.bottom)) : Math.abs(mid(r.left, r.right) - mid(cur.left, cur.right)));
    if (d < bestD) { bestD = d; best = el.dataset.name; }
  }
  return best;
}

function updateLeafHeads() {
  for (const el of layEl.querySelectorAll('.leaf')) {
    const t = el.querySelector('.lh-title');
    if (t) t.textContent = titleOf(el.dataset.name);
    el.classList.toggle('focused', el.dataset.name === currentSession);
  }
}

// The Friday thread a session reports to, newest first (ids are conv-<micros>, so they sort by age).
// ponytail: the newest only; a session in several threads opens its latest in the hub's dock.
const threadOf = (s) => (s?.fridayThreads || []).map((t) => t.url.split('#/t/')[1]).filter(Boolean).sort().at(-1);
// task-842: tell the hub which thread the open session reports to, so ⌥A opens Friday on it.
const tellHub = () => { hubCtx({ conv: threadOf(sessions.find((s) => s.name === currentSession)) }); hubWhere(); };

// The session the top bar, key bar and uploads act on.
function setCurrent(name) {
  if (!name || name === currentSession) return;
  currentSession = name;
  bumpMru(name);
  attention.delete(name); // you're now viewing it
  history.replaceState({}, '', `?session=${encodeURIComponent(name)}`);
  titleEl.textContent = document.title = titleOf(name);
  renderParked();
  renderSidebar();
  updateLeafHeads();
  tellHub();
  renderConn();
  saveLayout();
}

// Put `name` at `side` of the pane showing `target`: an edge splits it, the middle swaps in
// (one already on screen trades places).
function placePane(name, target, side) {
  if (name === target) return;
  if (side === 'center') layout = mapLeaf(layout, (n) => (n === target ? name : n === name ? target : n));
  else {
    if (leaves(layout).includes(name)) layout = without(layout, name);
    const first = side === 'left' || side === 'top';
    layout = mapLeaf(layout, (n) => (n === target ? { dir: side === 'left' || side === 'right' ? 'row' : 'col', r: 0.5, a: first ? name : target, b: first ? target : name } : n));
  }
  setCurrent(name);
  renderLayout();
  reconcileWarm();
}

// Close a pane (its session keeps running). A gone session's last pane moves to another session.
function dropPane(name) {
  if (!leaves(layout).includes(name)) return;
  const rest = without(layout, name);
  if (!rest) {
    const next = groupedSessions().find((s) => s.name !== name); // prefers a native session
    if (next) switchTo(next.name); else location.href = '/'; // nothing left to show
    return;
  }
  layout = rest;
  if (name === currentSession) setCurrent(leaves(rest)[0]);
  renderLayout();
  reconcileWarm();
}

const DRAG = 'text/x-polymux-session';
let dragging = false; // the sidebar holds still while one of its items is dragged
function dropZone(e) {
  const leaf = e.target.closest?.('.leaf');
  if (!leaf) return null;
  const r = leaf.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  const dx = Math.min(x, 1 - x), dy = Math.min(y, 1 - y);
  const side = Math.min(dx, dy) > 0.25 ? 'center' : dx < dy ? (x < 0.5 ? 'left' : 'right') : (y < 0.5 ? 'top' : 'bottom');
  return { leaf, r, side };
}
if (!isMobile) {
  layEl.addEventListener('dragstart', (e) => {
    const h = e.target.closest?.('.leaf-head');
    if (h) { e.dataTransfer.setData(DRAG, h.parentElement.dataset.name); e.dataTransfer.effectAllowed = 'move'; }
  });
  layEl.addEventListener('click', (e) => {
    const close = e.target.closest('.lh-close');
    if (close) { e.stopPropagation(); dropPane(close.closest('.leaf').dataset.name); }
  });
  termHost.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes(DRAG)) return;
    const z = dropZone(e);
    if (!z) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const h = termHost.getBoundingClientRect(), { r } = z;
    const [x, y, w, ht] = { left: [0, 0, 0.5, 1], right: [0.5, 0, 0.5, 1], top: [0, 0, 1, 0.5], bottom: [0, 0.5, 1, 0.5], center: [0, 0, 1, 1] }[z.side];
    Object.assign(hint.style, { left: `${r.left - h.left + x * r.width}px`, top: `${r.top - h.top + y * r.height}px`, width: `${w * r.width}px`, height: `${ht * r.height}px` });
    hint.hidden = false;
  });
  termHost.addEventListener('dragleave', (e) => { if (!termHost.contains(e.relatedTarget)) hint.hidden = true; });
  termHost.addEventListener('drop', (e) => {
    hint.hidden = true;
    const name = e.dataTransfer.getData(DRAG), z = dropZone(e);
    if (!name || !z) return;
    e.preventDefault();
    placePane(name, z.leaf.dataset.name, z.side);
  });
  document.addEventListener('dragstart', (e) => { if (e.target.closest?.('.sb-item')) dragging = true; });
  document.addEventListener('dragend', () => { if (dragging) { dragging = false; renderSidebar(); } hint.hidden = true; });
}

// Keep the panes on screen + the most-recent others (WARM in all) attached; drop the rest.
function reconcileWarm() {
  const order = mruOrderedExisting();
  const warm = new Set(order.slice(0, WARM));
  for (const n of leaves(layout)) warm.add(n);
  for (const name of warm) if (name && !panes.has(name)) makePane(name);
  for (const n of [...panes.keys()]) if (!warm.has(n)) disposePane(n);
}

function applySidebar() {
  appEl.classList.toggle('collapsed', !sidebarOpen);
  setTimeout(fitAll, 60);
}

// ---- scroll mode toggle: re-attach every pane with the new mode ----
const scrollBtn = document.getElementById('scroll-toggle');
function refreshScrollBtn() { scrollBtn.textContent = scrollMode === 'fast' ? 'Fast' : 'tmux'; }
refreshScrollBtn();
scrollBtn.addEventListener('click', () => {
  scrollMode = scrollMode === 'fast' ? 'tmux' : 'fast';
  localStorage.setItem('ccdeck.scroll', scrollMode);
  refreshScrollBtn();
  for (const p of panes.values()) { p.manual = true; clearTimeout(p.rc); try { p.ws?.close(); } catch { /* */ } p.term.reset(); connectPaneWs(p); }
});

document.getElementById('sb-toggle').addEventListener('click', () => {
  sidebarOpen = !sidebarOpen;
  localStorage.setItem('ccdeck.sidebar', sidebarOpen ? 'open' : 'closed');
  applySidebar();
});
document.getElementById('sb-collapse').addEventListener('click', () => {
  sidebarOpen = false; localStorage.setItem('ccdeck.sidebar', 'closed'); applySidebar();
});
document.getElementById('sb-backdrop').addEventListener('click', () => {
  sidebarOpen = false; localStorage.setItem('ccdeck.sidebar', 'closed'); applySidebar();
});
document.getElementById('sb-new').addEventListener('click', openNewModal);
document.getElementById('sb-resume').addEventListener('click', openResumeModal);
document.getElementById('reload-btn').addEventListener('click', () => applyUpdate(pendingWorker));
// Phone "More" menu: items click the (phone-hidden) bar buttons, so there's one set of handlers.
const optsBtn = document.getElementById('opts-btn'), optsMenu = document.getElementById('opts-menu');
const closeOpts = () => { optsMenu.classList.remove('open'); optsBtn.setAttribute('aria-expanded', 'false'); };
optsMenu.querySelectorAll('button[data-target]').forEach((b) =>
  b.addEventListener('click', () => { closeOpts(); document.getElementById(b.dataset.target)?.click(); }));
optsMenu.querySelectorAll('button[data-font]').forEach((b) => b.addEventListener('click', () => {
  const n = Math.min(26, Math.max(9, TERM_OPTS.fontSize + +b.dataset.font)); // 26: Friday's largest text (2x)
  TERM_OPTS.fontSize = n; localStorage.setItem('ccdeck.fontSize', n);
  for (const p of panes.values()) p.term.options.fontSize = n;
  fitAll();
}));
optsBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  document.getElementById('opts-scroll').textContent = `Scroll mode: ${scrollBtn.textContent}`;
  const open = optsMenu.classList.toggle('open');
  optsBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    const close = (ev) => { if (optsMenu.contains(ev.target)) return; closeOpts(); document.removeEventListener('click', close); };
    setTimeout(() => document.addEventListener('click', close), 0);
  }
});
// Same flip as the dashboard's; the terminal itself stays black either way, unless the look has colours of its own.
document.getElementById('tb-theme').addEventListener('click', () => {
  const el = document.documentElement;
  const dark = el.dataset.theme ? el.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  el.dataset.theme = dark ? 'light' : 'dark';
  localStorage.setItem('ccdeck.theme', el.dataset.theme);
  paintTerms();
});

installPalette(async () => [
  ...groupedSessions().map((s, i) => ({ label: s.title || s.name, meta: s.dir, keys: i < 9 ? `Alt+${i + 1}` : '', run: () => switchTo(s.name) })),
  { label: 'New Deep Session', run: openNewModal },
  { label: 'Resume a Deep Session', run: openResumeModal },
  { label: 'Go to the dashboard', run: () => { location.href = '/'; } },
  { label: 'Show or hide the sidebar', run: () => document.getElementById('sb-toggle').click() },
  { label: 'Switch light or dark mode', run: () => document.getElementById('tb-theme').click() },
]);

// Resume a past session: filterable list of on-disk sessions (History) → resume.
async function openResumeModal() {
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" style="max-width:520px">
    <h2>Resume a Deep Session</h2>
    <input id="rs-filter" aria-label="Filter Deep Sessions" placeholder="filter by title / directory…" spellcheck="false" autocomplete="off" style="margin-bottom:6px" />
    <div id="rs-list" class="seed-list"><div class="faint" style="padding:8px">Loading…</div></div>
    <div class="modal-actions"><button id="rs-cancel">Cancel</button></div>
  </div>`;
  document.body.appendChild(bg);
  const close = () => bg.remove();
  bg.querySelector('#rs-cancel').addEventListener('click', close);
  bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
  const list = bg.querySelector('#rs-list');
  let items = [];
  try { items = (await api('/api/history')).sessions.filter((s) => s.cwd); }
  catch (e) { list.innerHTML = `<div class="faint" style="padding:8px">${esc(e.message)}</div>`; return; }
  list.innerHTML = items.map((s) =>
    `<div class="seed-item" data-id="${esc(s.sessionId)}" data-dir="${esc(s.cwd)}" data-title="${esc(s.title)}" data-kind="${esc(s.kind || '')}">
      <span class="seed-item-main"><span class="seed-item-title">${esc(s.title)}</span><span class="seed-item-meta faint">${esc(s.cwd)}${s.gitBranch ? ', ' + esc(s.gitBranch) : ''}</span></span>
    </div>`).join('') || '<div class="faint" style="padding:8px">No past Deep Sessions.</div>';
  bg.querySelector('#rs-filter').addEventListener('input', (e) => {
    const q = e.target.value.toLowerCase();
    list.querySelectorAll('.seed-item').forEach((el) => { el.style.display = el.textContent.toLowerCase().includes(q) ? '' : 'none'; });
  });
  list.querySelectorAll('.seed-item').forEach((el) => el.addEventListener('click', async () => {
    el.style.opacity = '.5';
    try {
      const { name } = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ dir: el.dataset.dir, title: el.dataset.title, resume: el.dataset.id, kind: el.dataset.kind || undefined }) });
      close();
      await refreshSessions();
      switchTo(name);
    } catch (e) { el.style.opacity = ''; toast('Resume failed: ' + e.message, { kind: 'error' }); }
  }));
}

// ---- new session modal (shared with the dashboard) ----
let cfg = null;
async function openNewModal() {
  if (!cfg) { try { cfg = await api('/api/config'); } catch { cfg = { roots: [] }; } }
  openNewModalShared({ api, cfg, onCreated: async (name) => { await refreshSessions(); switchTo(name); } });
}

// Tapping the terminal focuses the pane tapped (raises the iOS keyboard).
termHost.addEventListener('click', (e) => { panes.get(e.target.closest('.leaf')?.dataset.name || currentSession)?.term.focus(); });

// Touch scrolling in tmux mode: xterm only sends mouse *drag* on touch over the
// alt-screen, so tmux copy-mode never scrolls (desktop uses the wheel). Translate
// one-finger vertical swipes into tmux mouse-wheel events. (Fast mode scrolls the
// xterm buffer natively, so we leave touch alone there.)
let touchY = null, touchAccum = 0;
const TOUCH_STEP = 22; // px per wheel "tick"
const wheelSeq = (up) => `\x1b[<${up ? 64 : 65};1;1M`; // SGR mouse wheel up/down
termHost.addEventListener('touchstart', (e) => {
  if (scrollMode === 'tmux' && e.touches.length === 1) { touchY = e.touches[0].clientY; touchAccum = 0; }
  else touchY = null;
}, { capture: true, passive: true });
termHost.addEventListener('touchmove', (e) => {
  if (touchY === null || scrollMode !== 'tmux' || e.touches.length !== 1) return;
  const ws = activeWs();
  if (!ws) return;
  const y = e.touches[0].clientY;
  touchAccum += y - touchY; // finger down (dy>0) -> scroll up (older content)
  touchY = y;
  while (Math.abs(touchAccum) >= TOUCH_STEP) {
    const up = touchAccum > 0;
    ws.send(wheelSeq(up));
    touchAccum += up ? -TOUCH_STEP : TOUCH_STEP;
  }
  e.preventDefault();
  e.stopPropagation();
}, { capture: true, passive: false });
termHost.addEventListener('touchend', () => { touchY = null; }, { capture: true, passive: true });

// ---- on-screen key bar (mobile) ----
function activeWs() { const p = panes.get(currentSession); return p?.ws?.readyState === WebSocket.OPEN ? p.ws : null; }
function sendKey(seq) { activeWs()?.send(seq); panes.get(currentSession)?.term.focus(); }
function updateCtrlBtn() { document.getElementById('kb-ctrl')?.classList.toggle('armed', ctrlArm); }
function updateMetaBtn() { document.getElementById('kb-meta')?.classList.toggle('armed', metaArm); }
const KEYS = [
  { label: 'esc', seq: '\x1b' },
  { label: '⌫', aria: 'Backspace', seq: '\x7f', repeat: true, title: 'Backspace (hold to repeat)' },
  { label: 'tab', seq: '\t' },
  { label: '⇧⇥', aria: 'Shift+Tab', seq: '\x1b[Z', title: 'Shift+Tab (cycles the permission mode)' },
  { label: 'ctrl', ctrl: true },
  { label: 'meta', meta: true },
  { label: '←', aria: 'Left', seq: '\x1b[D', repeat: true },
  { label: '↑', aria: 'Up', seq: '\x1b[A', repeat: true },
  { label: '↓', aria: 'Down', seq: '\x1b[B', repeat: true },
  { label: '→', aria: 'Right', seq: '\x1b[C', repeat: true },
  { label: '^C', aria: 'Ctrl+C', seq: '\x03' },
  { label: 'Dictate', dictate: true, title: 'Dictate or type a message, then send' },
  { label: 'Copy', copy: true, title: 'Copy on-screen text' },
  { label: 'Paste', paste: true, title: 'Paste from clipboard' },
  { label: 'Attach', attach: true, title: 'Attach a photo or file to your next prompt' },
];

// Copy the terminal's on-screen text out — xterm is a canvas so there's no native
// selection on touch; show it in a real (selectable) field to Copy-all or
// long-press-select. Uses xterm's buffer (the visible screen incl. scrollback).
function openCopyBox() {
  const term = panes.get(currentSession)?.term;
  if (!term) return;
  const buf = term.buffer.active;
  const out = [];
  for (let i = 0; i < buf.length; i++) out.push(buf.getLine(i)?.translateToString(true) ?? '');
  const textVal = out.join('\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" style="max-width:480px">
    <h2>Copy</h2>
    <p class="faint">Long-press to select text and use the OS <b>Copy</b>, or tap “Copy all”.</p>
    <textarea id="cp-ta" aria-label="On-screen text" readonly rows="9" style="width:100%;resize:vertical;font-family:var(--mono);font-size:12px"></textarea>
    <div class="modal-actions"><button id="cp-close">Close</button><button class="primary" id="cp-all">Copy all</button></div>
  </div>`;
  document.body.appendChild(bg);
  const ta = bg.querySelector('#cp-ta');
  ta.value = textVal || '(empty)';
  const close = () => { bg.remove(); panes.get(currentSession)?.term.focus(); };
  bg.querySelector('#cp-close').addEventListener('click', close);
  bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
  bg.querySelector('#cp-all').addEventListener('click', async () => {
    let ok = false;
    try { await navigator.clipboard.writeText(textVal); ok = true; } catch { /* */ }
    if (!ok) { try { ta.removeAttribute('readonly'); ta.focus(); ta.setSelectionRange(0, ta.value.length); ok = document.execCommand('copy'); ta.setAttribute('readonly', ''); } catch { /* */ } }
    toast(ok ? 'Copied to clipboard' : 'Select the text and use the OS Copy', { kind: ok ? 'ok' : undefined });
    if (ok) close();
  });
}

// Paste into the active session as a bracketed paste (multi-line stays intact).
// iOS PWAs frequently block navigator.clipboard.readText() (esp. content copied
// from another app), so the reliable path is a real focused field the OS can
// paste into; the async clipboard API is just a fast auto-fill when it works.
function pasteClipboard() {
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" style="max-width:440px">
    <h2>Paste</h2>
    <p class="faint">Long-press the box, choose <b>Paste</b>, then Send. (On desktop, just press ⌘/Ctrl+V into the terminal.)</p>
    <textarea id="pb-ta" aria-label="Text to paste" rows="4" style="width:100%;resize:vertical" placeholder="paste here…"></textarea>
    <div class="modal-actions"><button id="pb-cancel">Cancel</button><button class="primary" id="pb-send">Send</button></div>
  </div>`;
  document.body.appendChild(bg);
  const ta = bg.querySelector('#pb-ta');
  ta.focus(); // synchronous, inside the tap gesture, so iOS raises the keyboard
  let sent = false;
  const close = () => { bg.remove(); panes.get(currentSession)?.term.focus(); };
  const send = () => {
    if (sent) return; sent = true;
    const v = ta.value;
    if (v) activeWs()?.send(`\x1b[200~${v}\x1b[201~`);
    close();
  };
  bg.querySelector('#pb-cancel').addEventListener('click', close);
  bg.querySelector('#pb-send').addEventListener('click', send);
  bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
  ta.addEventListener('paste', () => setTimeout(send, 30)); // auto-send after a native paste
  // Fast path: if the clipboard API is allowed, auto-fill + send instantly.
  navigator.clipboard?.readText?.().then((t) => { if (t && !sent) { ta.value = t; send(); } }).catch(() => {});
}
// Dictate/type a message in a normal textarea, then send it to the terminal.
// iOS keyboard dictation garbles input typed straight into xterm (each word
// doubles), but works correctly in a plain <textarea> — so compose here (tap the
// keyboard's mic to dictate), review, then send it to the session as one paste.
function composeAndSend() {
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" style="max-width:440px">
    <h2>Speak or type</h2>
    <p class="faint">Tap the microphone on your keyboard to dictate (or just type), then <b>Send</b>. Dictation doubles words when typed straight into the terminal, but is clean here.</p>
    <textarea id="cs-ta" aria-label="Message" rows="4" style="width:100%;resize:vertical" placeholder="Speak or type your message…"></textarea>
    <div class="modal-actions">
      <label class="faint" style="margin-right:auto;display:flex;align-items:center;gap:6px"><input type="checkbox" id="cs-submit" checked> Press Enter after</label>
      <button id="cs-cancel">Cancel</button><button class="primary" id="cs-send">Send</button>
    </div>
  </div>`;
  document.body.appendChild(bg);
  const ta = bg.querySelector('#cs-ta');
  ta.focus(); // synchronous, inside the tap gesture, so iOS raises the keyboard
  let sent = false;
  const close = () => { bg.remove(); panes.get(currentSession)?.term.focus(); };
  const send = () => {
    if (sent) return; sent = true;
    const v = ta.value;
    if (v) {
      activeWs()?.send(`\x1b[200~${v}\x1b[201~`); // bracketed paste keeps multi-line intact
      if (bg.querySelector('#cs-submit').checked) activeWs()?.send('\r'); // submit to Claude
    }
    close();
  };
  bg.querySelector('#cs-cancel').addEventListener('click', close);
  bg.querySelector('#cs-send').addEventListener('click', send);
  bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
}

const keybar = document.getElementById('keybar');
keybar.innerHTML = KEYS.map((k, i) =>
  `<button ${k.ctrl ? 'id="kb-ctrl"' : ''}${k.meta ? 'id="kb-meta"' : ''} data-i="${i}" title="${k.title || ''}"${k.aria ? ` aria-label="${k.aria}"` : ''}>${k.label}</button>`).join('');
keybar.querySelectorAll('button').forEach((btn) => {
  const k = KEYS[Number(btn.dataset.i)];
  if (k.repeat) {
    // iOS soft keyboards don't auto-repeat on hold, so do it ourselves.
    let delay, iv;
    const stop = () => { clearTimeout(delay); clearInterval(iv); };
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      sendKey(k.seq);
      delay = setTimeout(() => { iv = setInterval(() => activeWs()?.send(k.seq), 55); }, 400);
    });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) btn.addEventListener(ev, stop);
    return;
  }
  // A file picker opens only from a click (a touch pointerdown isn't a user activation).
  if (k.attach) { btn.addEventListener('click', attachToPrompt); return; }
  // Use pointerdown + preventDefault so tapping a key doesn't steal focus/raise-dismiss the keyboard.
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (k.ctrl) { ctrlArm = !ctrlArm; updateCtrlBtn(); }
    else if (k.meta) { metaArm = !metaArm; updateMetaBtn(); }
    else if (k.dictate) { composeAndSend(); }
    else if (k.paste) { pasteClipboard(); }
    else if (k.copy) { openCopyBox(); }
    else sendKey(k.seq);
  });
});

// ---- ccburn quick-view (plan limits) in the top bar ----
let burn = null;
const burnBtn = document.getElementById('burn-btn');
async function loadBurn() { burn = await fetchBurn(); renderBurnPill(burnBtn, burn); return burn; }
burnBtn.addEventListener('click', (e) => { e.stopPropagation(); openBurnPopover(burnBtn, burn, loadBurn); });
loadBurn();
setInterval(loadBurn, 60_000);

// ---- attach a photo or file to the next prompt ----
// Uploads to the session's .polymux/uploads (git ignores it) and types the path(s) into the
// prompt without Enter, so you write the rest ("what's wrong in this screenshot?"). Claude Code
// turns a pasted image path into an attached image.
function attachToPrompt() {
  const name = currentSession;
  pickFiles(false, async (files) => {
    // iOS names every picked photo image.jpeg: a stamp keeps names unique and space-free (the
    // server's rename would add " (1)"), so the pasted path stays one word.
    const stamp = Date.now().toString(36);
    const form = new FormData();
    files.forEach((f, i) => form.append(`f:${stamp}-${i}-${f.name.replace(/[\s'"\\]+/g, '-')}`, f, f.name));
    toast(`Attaching ${files.length} file${files.length === 1 ? '' : 's'}…`, { ms: 600e3 });
    try {
      const r = await fetch(`/api/upload?session=${encodeURIComponent(name)}&attach=1`, { method: 'POST', body: form });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      const paths = j.names.map((n) => { const p = `${j.dir}/${n}`; return /[\s"]/.test(p) ? `'${p}'` : p; }).join(' ');
      const ws = panes.get(name)?.ws;
      if (ws?.readyState !== WebSocket.OPEN) throw new Error(`saved, but the session isn't connected. Paste ${paths}`);
      ws.send(`\x1b[200~${paths} \x1b[201~`);
      toast('Attached. Type your prompt.', { kind: 'ok' });
      panes.get(name)?.term.focus();
    } catch (e) { toast('Attach failed: ' + e.message, { kind: 'error' }); }
  });
}

// ---- send files / folder to the session ----
function pickAndUpload(folder) {
  pickFiles(folder, (files, withPaths) => openUploadModal(files, withPaths));
}

// Show the selected files and let the user choose/browse the destination folder
// (defaulting to the current session's cwd) before sending.
function openUploadModal(files, withPaths) {
  const cur = sessions.find((s) => s.name === currentSession);
  let currentPath = (cur && cur.dir) || '/';
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `
    <div class="modal">
      <h2>Send ${files.length} item${files.length === 1 ? '' : 's'}</h2>
      <div class="field">
        <label for="up-dir">Destination folder</label>
        <input id="up-dir" value="${esc(currentPath)}" spellcheck="false" />
        <div class="browser" id="up-browser"></div>
        <div class="mkdir-row">
          <input id="up-mk" aria-label="New folder name" placeholder="new-folder-name" spellcheck="false" autocapitalize="off" autocomplete="off" />
          <button type="button" id="up-mk-btn">Create folder here</button>
        </div>
      </div>
      <div class="field">
        <label>Sending</label>
        <div class="up-files" tabindex="0" role="region" aria-label="Files to send">${files.map((f) => `<div class="up-f">${esc((withPaths && f.webkitRelativePath) || f.name)}</div>`).join('')}</div>
      </div>
      <div class="error" id="up-err"></div>
      <div class="modal-actions">
        <button id="up-cancel">Cancel</button>
        <button class="primary" id="up-go">Upload here</button>
      </div>
    </div>`;
  document.body.appendChild(bg);
  const dirInput = bg.querySelector('#up-dir');
  const browser = bg.querySelector('#up-browser');
  const errEl = bg.querySelector('#up-err');
  async function browse(path) {
    try {
      const { path: abs, dirs } = await api(`/api/fs?path=${encodeURIComponent(path)}`);
      currentPath = abs; dirInput.value = abs;
      const parent = abs.split('/').slice(0, -1).join('/') || '/';
      browser.innerHTML = `<div class="row up" data-path="${esc(parent)}">..</div>` +
        dirs.map((d) => `<div class="row" data-path="${esc(d.path)}">${esc(d.name)}/</div>`).join('');
      browser.querySelectorAll('.row').forEach((r) => r.addEventListener('click', () => browse(r.dataset.path)));
    } catch (e) { errEl.textContent = e.message; }
  }
  browse(currentPath);
  dirInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') browse(dirInput.value); });
  const mk = bg.querySelector('#up-mk');
  async function mkdirHere() {
    const name = mk.value.trim();
    if (!name) { mk.focus(); return; }
    errEl.textContent = '';
    try { const { created } = await api('/api/fs', { method: 'POST', body: JSON.stringify({ parent: currentPath, name }) }); mk.value = ''; await browse(created); }
    catch (e) { errEl.textContent = e.message; }
  }
  bg.querySelector('#up-mk-btn').addEventListener('click', mkdirHere);
  mk.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); mkdirHere(); } });
  const close = () => bg.remove();
  bg.querySelector('#up-cancel').addEventListener('click', close);
  bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
  bg.querySelector('#up-go').addEventListener('click', () => {
    const dir = dirInput.value.trim();
    close();
    sendFiles(files, withPaths, dir);
  });
}

// Files this session sent the user (send_file, or Claude's own way), through the Files tab's download route.
document.getElementById('sent-btn').addEventListener('click', async () => {
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" style="max-width:520px">
    <h2>Files it sent you</h2>
    <div id="sent-list" class="seed-list" style="max-height:min(50vh, 360px)"><div class="faint" style="padding:8px">Loading…</div></div>
    <div class="modal-actions"><button data-esc>Close</button></div>
  </div>`;
  document.body.appendChild(bg);
  bg.addEventListener('click', (e) => { if (e.target === bg || e.target.closest('[data-esc]')) bg.remove(); });
  let html;
  try {
    const { files } = await api(`/api/sessions/${encodeURIComponent(currentSession)}/sent`);
    html = files.map((f) => {
      const row = `<span class="seed-item-main"><span class="seed-item-title">${esc(f.path.split('/').pop())}</span><span class="seed-item-meta faint" title="${esc(f.path)}">${esc([f.why || new Date(f.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }), f.caption || f.path].join(', '))}</span></span>`;
      return f.why ? `<div class="seed-item off">${row}</div>`
        : `<a class="seed-item" href="/api/files/download?path=${encodeURIComponent(f.path)}" download>${row}</a>`;
    }).join('') || '<div class="faint" style="padding:8px">None yet. Files a Deep Session makes for you show up here.</div>';
  } catch (e) { html = `<div class="faint" style="padding:8px">${esc(e.message)}</div>`; }
  bg.querySelector('#sent-list').innerHTML = html;
});

document.getElementById('upload-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  const open = document.getElementById('upload-menu');
  if (open) { open.remove(); return; }
  const m = document.createElement('div');
  m.id = 'upload-menu';
  m.className = 'upload-menu';
  const desktop = !matchMedia('(max-width: 700px)').matches; // iOS can't pick folders
  m.innerHTML = `<button data-attach="1" title="Upload it and put its path in your next prompt">Attach to prompt…</button><button data-folder="0">Files…</button>${desktop ? '<button data-folder="1">Folder…</button>' : ''}`;
  const btn = e.currentTarget.offsetParent ? e.currentTarget : document.getElementById('opts-btn'); // on phones it lives in More
  const r = btn.getBoundingClientRect();
  m.style.top = `${(r.bottom + 4) / scale}px`; // the menu is zoomed, its button's box is not
  m.style.right = `${Math.max(8, window.innerWidth - r.right) / scale}px`;
  document.body.appendChild(m);
  m.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    m.remove();
    if (b.dataset.attach) attachToPrompt(); else pickAndUpload(b.dataset.folder === '1');
  }));
  setTimeout(() => document.addEventListener('click', function h() { m.remove(); document.removeEventListener('click', h); }, { once: true }), 0);
});

// Keep the layout (and key bar) above the iOS on-screen keyboard — but ONLY while
// the keyboard is actually up. Pinning to the visual-viewport height when it's
// down leaves a gap at the bottom in standalone mode, so otherwise fall back to
// the CSS 100dvh (clear the inline height).
if (isMobile && window.visualViewport) {
  const vv = window.visualViewport;
  const onVV = () => {
    const keyboardUp = window.innerHeight - vv.height > 120;
    appEl.style.height = keyboardUp ? `${vv.height}px` : '';
    fitAll();
  };
  vv.addEventListener('resize', onVV);
  vv.addEventListener('scroll', onVV);
}

// ---- session list + sidebar ----
async function api(path, opts = {}) {
  const headers = opts.body ? { 'Content-Type': 'application/json' } : {};
  const res = await fetch(path, { headers, ...opts });
  if (res.status === 401) { location.href = '/login.html'; throw new Error('unauthorized'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
function isLive(s) { return !!s.liveSessionId || /node|claude/i.test(s.paneCommand || '') || (s.lastActivity && Date.now() - s.lastActivity < 15000); }
// Status dot color: accent=needs you, green=working, blue=ready/your turn, grey=idle.
function statusDot(s) {
  if (s.remote) return s.attached ? 'live' : 'ready'; // no claude status over SSH — show reachability
  if (s.waitingFor) return 'attn';
  if (s.claudeStatus === 'busy') return 'live';
  if (s.claudeStatus === 'idle') return 'ready';
  return isLive(s) ? 'live' : 'idle';
}
// Friday started it or a Friday thread follows it: Wisp stands in for the status dot.
const byFriday = (s) => s.origin === 'proactive' || !!s.fridayThreads?.length;
function needsAttention(s) {
  return attention.has(s.name);
}
function titleOf(name) { return sessions.find((s) => s.name === name)?.title || name; }
function baseName(p) { if (!p) return ''; return p.replace(/\/$/, '').split('/').slice(-2).join('/'); }
// Most recently active first, so the session you just typed in rises to the top.
function orderedSessions() { return [...sessions].sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0)); }
// Sidebar/jump order: native sessions first, then remote — each activity-sorted.
// The single source of truth for both the rendered grouping and Alt+1–9 numbering.
function groupedSessions() { const a = orderedSessions(); return [...a.filter((s) => !s.remote), ...a.filter((s) => s.remote)]; }
function mruOrderedExisting() {
  const names = new Set(sessions.map((s) => s.name));
  const inMru = mru.filter((n) => names.has(n));
  return [...inMru, ...sessions.map((s) => s.name).filter((n) => !inMru.includes(n))];
}

let hubWaiting = -1;
async function refreshSessions() {
  try {
    const got = await api('/api/sessions'), list = got.sessions;
    followOwn(got);
    sessions = list.concat(remoteCache); // remote sessions ride along (inert in the status logic below)
    // The workspace badge keeps counting while a session is the framed page (ux-audit-3 S10). Same
    // count as the dashboard's; not recorded as sent until the workspace has said hello.
    const waiting = list.filter((s) => s.waitingFor).length;
    if (waiting !== hubWaiting && toHub({ hub: 'badge', n: waiting, what: 'waiting for you' })) hubWaiting = waiting;
    // Flag a session for attention when it's blocked on you (waitingFor) or it
    // just finished (busy -> idle). Clear when it resumes working. Current session
    // is never flagged (you're looking at it). Background output alone doesn't flag.
    for (const s of sessions) {
      if (s.name !== currentSession) {
        if (s.waitingFor || (prevStatus[s.name] === 'busy' && s.claudeStatus === 'idle')) attention.add(s.name);
        else if (s.claudeStatus === 'busy') attention.delete(s.name);
      }
      prevStatus[s.name] = s.claudeStatus;
    }
    attention.delete(currentSession);
    // A pane that went into Neovim switches to the Neovim view; one that left it may again later.
    for (const p of panes.values()) {
      if (sessions.find((x) => x.name === p.name)?.paneCommand !== 'nvim') p.noNvim = false;
      else if (wantsNvim(p) && !(p.ws instanceof NvimLink) && p.ws?.readyState === WebSocket.OPEN) { p.manual = true; p.ws.close(); connectPaneWs(p); }
    }
    titleEl.textContent = document.title = titleOf(currentSession);
    renderParked();
    renderSidebar();
    tellHub(); // a thread Friday linked since
    updateLeafHeads();
  } catch { /* */ }
}

// Poll remote tmux sessions (over SSH, server-side) on their own cadence so a
// slow/unreachable host never stalls the local session refresh. Attach-only.
async function refreshRemote() {
  let next;
  // name := the remote id ("remote:<host>:<tmux>"), so every s.name code path
  // (sidebar, switchTo, panes, the /ws/attach URL) works unchanged.
  try { const r = await api('/api/remote/sessions'); next = (r.sessions || []).filter((s) => !s.error && s.id).map((s) => ({ ...s, name: s.id })); }
  catch { return; } // keep the last good list on a hiccup
  remoteCache = next;
  sessions = sessions.filter((s) => !s.remote).concat(remoteCache);
  renderSidebar();
}

// share/branch glyph (inline SVG → renders identically everywhere)
const SHARE_ICON = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2h5v5M14 2 7 9M12 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5"/></svg>';

// Top-bar note badge for the CURRENT session (kept out of the hover-actions
// overlay). Driven from the sessions list on every refresh + switch.
function updateNotesBtn() {
  const btn = document.getElementById('notes-btn');
  const s = sessions.find((x) => x.name === currentSession);
  const n = s?.noteCount || 0;
  if (!n) { btn.style.display = 'none'; return; }
  btn.textContent = `${n} note${n === 1 ? '' : 's'}`;
  btn.title = `${n} update(s) from outside chats. View or apply them.`;
  btn.style.display = '';
}
document.getElementById('notes-btn').addEventListener('click', () => {
  const s = sessions.find((x) => x.name === currentSession);
  if (s) openNotes(s.liveSessionId || s.resumedFrom, s.name, refreshSessions);
});

const DONE_TAG = '<span class="sb-done">Done</span>';
function sidebarItemHtml(s, i) {
  const cur = s.name === currentSession;
  const att = needsAttention(s);
  const done = att && !s.waitingFor; // finished a turn while you were elsewhere
  const num = i < 9 ? `<span class="sb-num">${i + 1}</span>` : '';
  const dirLine = s.remote ? `${esc(s.host)}: ${esc(baseName(s.dir))}` : esc(baseName(s.dir));
  // Badge non-Claude CLIs (e.g. codex) so it's clear which tool a session runs.
  const cliTag = (s.kind && s.kind !== 'claude') ? `<span class="sb-cli" title="${{ shell: 'A plain shell, no AI', nvim: 'Neovim, no AI' }[s.kind] || `${esc(s.kind)} CLI`}">${esc(s.kind)}</span>` : '';
  // Deep Sessions Friday started or reports to show Wisp in the status dot's place, in the
  // dot's color; clicking it lists those Friday threads.
  const label = s.fridayThreads?.length ? 'Reports to Friday' : 'Started by Friday';
  const dot = byFriday(s)
    ? `<button type="button" class="sb-dot sb-wisp ${statusDot(s)}" aria-label="${label}" title="${label}" data-wisp="${esc(s.name)}"><friday-face size="16" aria-hidden="true"></friday-face></button>`
    : `<span class="sb-dot ${statusDot(s)}"></span>`;
  // Remote sessions (over SSH) are attach-only for now — no rename/kill/share.
  const actions = s.remote
    ? `<span class="sb-remote-tag" title="Remote tmux session on ${esc(s.host)}, attach only">${esc(s.paneCommand || 'remote')}</span>`
    : `${s.liveSessionId ? `<button class="sb-share" title="Share this Deep Session's context" data-share="${esc(s.name)}">${SHARE_ICON}</button>` : ''}
        <button class="sb-rename" title="Rename Deep Session" aria-label="Rename Deep Session" data-rename="${esc(s.name)}"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 2.5 13.5 5 5.5 13H3v-2.5z"/></svg></button>
        <button class="sb-kill" title="Kill Deep Session" aria-label="Kill Deep Session" data-kill="${esc(s.name)}"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>`;
  const shown = !cur && leaves(layout).includes(s.name); // in another split pane
  return `<div class="sb-item ${cur ? 'current' : ''} ${shown ? 'shown' : ''} ${att ? 'attn' : ''} ${done ? 'done' : ''} ${s.remote ? 'remote' : ''}" data-name="${esc(s.name)}"${isMobile ? '' : ' draggable="true"'}>
      ${dot}
      <span class="sb-meta"><span class="sb-title">${cliTag}${esc(s.title)}</span><span class="sb-dir">${dirLine}</span></span>
      ${done ? DONE_TAG : att ? '<span class="sb-attn" role="img" title="Needs your attention" aria-label="Needs your attention"></span>' : num}
      <div class="sb-actions">${actions}</div>
    </div>`;
}

// The Friday threads a Deep Session reports to, each opening in Friday. Lives on <body> so the
// sidebar's re-render on every poll doesn't take it away.
function openWispMenu(b) {
  const open = document.getElementById('wisp-menu');
  open?.remove();
  if (open?.dataset.for === b.dataset.wisp) return; // a second click closes it
  const s = sessions.find((x) => x.name === b.dataset.wisp);
  if (!s) return;
  const m = document.createElement('div');
  m.id = 'wisp-menu';
  m.className = 'upload-menu wisp-menu';
  m.dataset.for = s.name;
  const threads = s.fridayThreads || [];
  m.innerHTML = (s.origin === 'proactive' ? '<p>Started by Friday</p>' : '')
    + (threads.length ? `<p>Reports to</p>${threads.map((t) => `<a href="${esc(t.url)}" target="_blank" rel="noopener" title="Open in Friday">${esc(t.title || 'Untitled thread')}</a>`).join('')}` : '');
  const r = b.getBoundingClientRect();
  m.style.top = `${(r.bottom + 4) / scale}px`;
  m.style.left = `${r.left / scale}px`;
  document.body.appendChild(m);
  // In the FridayOS hub a thread opens in its Friday dock, beside the session, instead of a new tab (task-842).
  m.addEventListener('click', (e) => {
    const conv = e.target.closest('a')?.href.split('#/t/')[1];
    if (conv && toHub({ hub: 'summon', conv })) e.preventDefault();
  });
  const close = (e) => {
    if (e.type === 'keydown' ? e.key !== 'Escape' : m.contains(e.target) && !e.target.closest('a')) return;
    m.remove();
    document.removeEventListener('click', close);
    document.removeEventListener('keydown', close);
  };
  setTimeout(() => { document.addEventListener('click', close); document.addEventListener('keydown', close); }, 0);
}

function renderSidebar() {
  if (dragging) return; // re-rendering would pull the dragged item out from under the drag
  const list = document.getElementById('sb-list');
  const ordered = orderedSessions();
  const local = ordered.filter((s) => !s.remote);
  const remote = ordered.filter((s) => s.remote);
  const group = (label) => `<div class="sb-group">${esc(label)}</div>`;
  // Numbering is continuous across the grouped order (native then remote) so it
  // matches groupedSessions() / Alt+1–9. Headers only appear once remotes exist.
  let idx = 0;
  let html = '';
  if (remote.length && local.length) html += group('Native');
  html += local.map((s) => sidebarItemHtml(s, idx++)).join('');
  if (remote.length) { html += group('Remote'); html += remote.map((s) => sidebarItemHtml(s, idx++)).join(''); }
  list.innerHTML = html || '<div class="faint" style="padding:12px">No active Deep Sessions</div>';
  list.querySelectorAll('.sb-item').forEach((el) => {
    el.addEventListener('click', (e) => { if (!e.target.closest('.sb-kill, .sb-rename, .sb-share, .sb-wisp')) switchTo(el.dataset.name); });
    el.addEventListener('dragstart', (e) => { e.dataTransfer.setData(DRAG, el.dataset.name); e.dataTransfer.effectAllowed = 'move'; });
  });
  list.querySelectorAll('.sb-wisp').forEach((b) =>
    b.addEventListener('click', (e) => { e.stopPropagation(); openWispMenu(b); }));
  updateNotesBtn();
  list.querySelectorAll('.sb-rename').forEach((b) =>
    b.addEventListener('click', (e) => { e.stopPropagation(); renameSessionFromSidebar(b.dataset.rename); }));
  list.querySelectorAll('.sb-kill').forEach((b) =>
    b.addEventListener('click', (e) => { e.stopPropagation(); killSessionFromSidebar(b.dataset.kill); }));
  list.querySelectorAll('.sb-share').forEach((b) =>
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const s = sessions.find((x) => x.name === b.dataset.share);
      if (s && s.liveSessionId) openShare(s.liveSessionId, { cwd: s.dir, title: s.title });
    }));
  const attnCount = sessions.filter(needsAttention).length;
  const badge = document.getElementById('sb-badge');
  badge.style.display = attnCount ? '' : 'none';
  badge.textContent = attnCount;
}

async function renameSessionFromSidebar(name) {
  const s = sessions.find((x) => x.name === name);
  const title = prompt('Rename Deep Session', s?.title || '');
  if (title == null) return;
  const rename = async () => {
    try { await api(`/api/sessions/${name}`, { method: 'PATCH', body: JSON.stringify({ title }) }); }
    catch (e) { toast('Rename failed: ' + e.message, { kind: 'error', action: 'Retry', onAction: rename }); return; }
    await refreshSessions();
  };
  await rename();
}

async function killSessionFromSidebar(name) {
  const s = sessions.find((x) => x.name === name);
  if (!confirm(`Kill Deep Session "${s?.title || name}"? Its CLI and tmux session will be stopped.`)) return;
  await killSession(name);
}
async function killSession(name) {
  try { await api(`/api/sessions/${name}`, { method: 'DELETE' }); }
  catch (e) { toast('Kill failed: ' + e.message, { kind: 'error', action: 'Retry', onAction: () => killSession(name) }); return; }
  await refreshSessions();
  dropPane(name); // its split closes; a lone pane moves to the next session
  if (panes.has(name)) disposePane(name);
}

// ---- switching (instant when the target is already warm) ----
// One on screen gets focus; any other takes the focused pane's place.
function switchTo(name) {
  if (!name || name === currentSession) return;
  const shown = leaves(layout);
  if (!shown.includes(name)) layout = shown.includes(currentSession) ? mapLeaf(layout, (n) => (n === currentSession ? name : n)) : name;
  setCurrent(name);
  if (isMobile && sidebarOpen) { sidebarOpen = false; applySidebar(); } // close the drawer
  if (shown.includes(name)) panes.get(name)?.term.focus(); else renderLayout();
  reconcileWarm();
}

let resizeTimer;
const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(fitAll, 100); };
window.addEventListener('resize', onResize);
new ResizeObserver(onResize).observe(termHost);

// ---- Ctrl+Tab / Alt+` MRU quick-switch ----
const sw = document.getElementById('switcher');
const swBox = document.getElementById('sw-box');
let switching = false;
let switchMod = null;
let swList = [];
let swIdx = 0;

function openSwitcher(dir, mod) {
  swList = mruOrderedExisting();
  if (swList.length < 2) return;
  switching = true; switchMod = mod;
  swIdx = dir < 0 ? swList.length - 1 : dir;
  renderSwitcher();
  sw.style.display = 'flex';
}
function stepSwitcher(dir) { swIdx = (swIdx + dir + swList.length) % swList.length; renderSwitcher(); }
function cycle(mod, reverse) { if (!switching) openSwitcher(reverse ? -1 : 1, mod); else stepSwitcher(reverse ? -1 : 1); }
// A grid, so a long MRU list fits on screen. Columns fill the width (max 6);
// arrows move by cell/row, Enter or a click picks.
const swCols = () => Math.max(1, Math.min(swList.length, 6, Math.floor((innerWidth * 0.9 / scale - 20) / 226)));
function renderSwitcher() {
  swBox.style.setProperty('--cols', swCols());
  swBox.innerHTML = swList.map((name, i) => {
    const s = sessions.find((x) => x.name === name) || {};
    return `<div class="sw-item ${i === swIdx ? 'sel' : ''}" data-i="${i}">
      ${byFriday(s) ? `<span class="sb-dot sb-wisp ${statusDot(s)}"><friday-face size="16" aria-hidden="true"></friday-face></span>` : `<span class="sb-dot ${statusDot(s)}"></span>`}<span class="sw-t">${esc(titleOf(name))}${needsAttention(s) ? (s.waitingFor ? ' <span class="sb-attn" role="img" aria-label="Needs your attention"></span>' : ` ${DONE_TAG}`) : ''}</span>
      <span class="sw-d">${esc(baseName(s.dir))}</span>
    </div>`;
  }).join('');
  swBox.children[swIdx]?.scrollIntoView({ block: 'nearest' });
}
sw.addEventListener('click', (e) => {
  const it = e.target.closest('.sw-item');
  if (it) { swIdx = Number(it.dataset.i); commitSwitcher(); } else if (e.target === sw) { sw.style.display = 'none'; switching = false; switchMod = null; }
});
function commitSwitcher() {
  sw.style.display = 'none';
  if (switching && swList[swIdx]) switchTo(swList[swIdx]);
  switching = false; switchMod = null;
}

window.addEventListener('keydown', (e) => {
  const toward = !switching && paneToward(e);
  if (toward) { e.preventDefault(); e.stopPropagation(); switchTo(toward); return; } // not to the terminal or browser Back
  if (e.altKey && e.code === 'Backquote') { e.preventDefault(); cycle('Alt', e.shiftKey); return; }
  if (e.ctrlKey && e.key === 'Tab') { e.preventDefault(); cycle('Control', e.shiftKey); return; }
  if (switching && /^Arrow(Left|Right|Up|Down)$/.test(e.key)) {
    e.preventDefault(); e.stopPropagation(); // not to the terminal, not browser back/forward
    const c = swCols();
    stepSwitcher({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -c, ArrowDown: c }[e.key]);
    return;
  }
  if (switching && e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); commitSwitcher(); return; }
  if (switching && e.key === 'Escape') { sw.style.display = 'none'; switching = false; switchMod = null; e.preventDefault(); return; }
  if (e.altKey && /^Digit[1-9]$/.test(e.code)) { const t = groupedSessions()[Number(e.code.slice(5)) - 1]; if (t) { e.preventDefault(); switchTo(t.name); } }
}, true);
window.addEventListener('keyup', (e) => {
  if (!switching || !switchMod) return;
  const released = (switchMod === 'Alt' && (e.key === 'Alt' || !e.altKey)) || (switchMod === 'Control' && (e.key === 'Control' || !e.ctrlKey));
  if (released) { e.preventDefault(); commitSwitcher(); }
}, true);

window.addEventListener('beforeunload', () => { for (const p of panes.values()) { p.dispose = true; try { p.ws?.close(); } catch { /* */ } } });

// Offer a reload when a new build is deployed.
let appVersion = null;
let pendingWorker = null;
function showUpdateToast(worker) {
  if (worker) pendingWorker = worker;
  if (document.getElementById('update-toast')) return;
  const t = document.createElement('div');
  t.id = 'update-toast'; t.className = 'toast';
  t.innerHTML = 'New version available <button class="primary" style="margin-left:8px;padding:5px 12px">Reload</button>';
  t.querySelector('button').addEventListener('click', () => applyUpdate(pendingWorker));
  document.body.appendChild(t);
}
async function checkVersion() {
  try {
    const { v } = await api('/api/version');
    if (appVersion === null) appVersion = v;
    else if (v && v !== appVersion) showUpdateToast();
  } catch { /* */ }
}
registerServiceWorker((w) => showUpdateToast(w));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  checkVersion();
  // A pane that dropped while the tab was hidden waits on a reconnect timer the browser
  // throttled. Reconnect it now so coming back never shows "connecting…".
  for (const p of panes.values()) if (p.ws?.readyState === WebSocket.CLOSED) { clearTimeout(p.rc); reconnectWhenUp(p); }
});

// ---- boot ----
if (!currentSession) {
  location.replace('/'); // nothing to attach to: back to the dashboard
} else {
  gateAtStart(api); // Sign in with publik, over the terminal, while the server's start-up gate is up
  paintTerms();
  renderLayout();
  applySidebar();
  refreshSessions().then(reconcileWarm); // preload the recent sessions
  setInterval(refreshSessions, 3000);
  refreshRemote(); // remote tmux sessions (if any hosts configured) — slower cadence
  setInterval(refreshRemote, 10000);
  checkVersion();
  setInterval(checkVersion, 30000);
}
