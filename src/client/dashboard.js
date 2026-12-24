import './dialogs.js';
import './friday-face.js'; // Wisp, Friday's character: a straight copy of friday/web/friday-face.js
import './drawLayer.js'; // task-830: Friday's marks over this page when it sits in the FridayOS hub
import css from './styles.css';
import { registerServiceWorker, applyUpdate } from './swreg.js';
import { openGraph } from './graph.js';
import { openNewModal as openNewModalShared, continueTargets, swapText, backText } from './newsession.js';
import { openStorage } from './storage.js';
import { renderFiles } from './files.js';
import { toast } from './upload.js';
import { loadingHtml, loadSteps } from './loading.js';
import { openNotes } from './notes.js';
import { fetchBurn, renderBurnPill, openBurnPopover } from './burnpill.js';
import { openHelp, maybeShowIntro } from './help.js';
import { gateAtStart } from './publikgate.js';
import { installPalette } from './palette.js';

// Inject shared styles.
const styleEl = document.createElement('style');
styleEl.textContent = css;
document.head.appendChild(styleEl);

const app = document.getElementById('app');
// Inside the FridayOS hub: the hub passes on Friday's look (LookMsg v1, friday design 4.4). Its mode holds for this
// page only (the saved pick stays); its colours apply when the user has their own palette, over either look.
// Radius, font and density stay Polymux's own (Bold or Soft). Only the parent counts; frame-ancestors decides who.
let hubAt = '', hubNavWas = ''; // the hub that said hello, and the rail list it last got
const LOOK_VARS = { bg: '--bg', surface: '--surface', text: '--fg', muted: '--muted', border: '--hair', accent: '--accent' };
if (parent !== window) addEventListener('message', (e) => {
  const d = e.data, c = d && d.colors, el = document.documentElement, S = el.style;
  if (e.source === parent && d && d.hub === 'hello') {
    hubAt = e.origin;
    el.toggleAttribute('data-hubnav', !!d.nav);
    hubNavWas = '';
    hubNav();
    return hubBadge(true);
  }
  if (e.source === parent && d && d.hub === 'go' && e.origin === hubAt)
    return app.querySelector(d.id === 'new' ? '#new-btn' : `.tabs button[data-tab="${CSS.escape(String(d.id))}"]`)?.click();
  if (e.source !== parent || !d || d.hub !== 'look' || d.v !== 1 || (d.mode !== 'light' && d.mode !== 'dark')) return;
  const M = LOOK_VARS;
  el.dataset.theme = d.mode;
  el.toggleAttribute('data-clear', !!d.wallpaper); // the hub paints Friday's wallpaper behind every app (task-831)
  Object.values(M).concat('--look-accent').forEach((v) => S.removeProperty(v));
  if (c && Object.keys(M).every((k) => /^#[0-9a-f]{6}$/i.test(c[k]))) for (const k in M) S.setProperty(M[k], c[k]);
  if (S.getPropertyValue('--accent')) S.setProperty('--look-accent', c.accent); // Bold's black top bar too
  // In the workspace Friday's style wins for this page (the saved pick stays), and its text size and motion follow (A04/A05).
  if (d.style === 'bold') delete el.dataset.look; else if (d.style === 'soft') el.dataset.look = 'soft';
  paintAccess(d.access);
});
// Friday's text size and motion (A04). Polymux sizes in px, so zoom scales the page; "none" stops movement.
function paintAccess(a) {
  const el = document.documentElement, k = Number(a?.scale);
  el.style.zoom = k >= 0.85 && k <= 2 && k !== 1 ? String(k) : '';
  if (a?.motion === 'none') el.dataset.motion = 'none'; else delete el.dataset.motion;
}
// Bold or Soft (FridayOS theme pack): the server keeps the pick so it follows the user across devices, and
// ccdeck.look mirrors it for the page heads, which set data-look before paint.
// ponytail: only the dashboard syncs from the server; a terminal page opened first on a new device shows
// that device's last look until the dashboard loads once.
function applyLook(look) {
  const el = document.documentElement;
  if (look === 'bold') delete el.dataset.look; else el.dataset.look = 'soft';
  localStorage.setItem('ccdeck.look', look === 'bold' ? 'bold' : 'soft');
}
// Outside the hub: the user's own Friday palette (task-832), pushed here with Friday's cred sync. Cached as CSS
// so the page heads paint it before the first frame; inside the hub its message does this instead.
function paintOwn(c) {
  if (parent !== window) return;
  const ok = (p) => p && Object.keys(LOOK_VARS).every((k) => /^#[0-9a-f]{6}$/i.test(p[k]));
  const decl = (p) => Object.entries(LOOK_VARS).map(([k, v]) => `${v}:${p[k]}!important`).concat(`--look-accent:${c.dark.accent}!important`).join(';');
  const css = ok(c?.light) && ok(c?.dark)
    ? `:root{${decl(c.light)}}:root[data-theme=dark]{${decl(c.dark)}}@media (prefers-color-scheme:dark){:root:not([data-theme=light]){${decl(c.dark)}}}` : '';
  localStorage.setItem('ccdeck.owncss', css);
  let s = document.getElementById('own-look');
  if (!css) return s?.remove();
  s ??= document.head.appendChild(Object.assign(document.createElement('style'), { id: 'own-look' }));
  s.textContent = css;
}
// Friday's look for this page, from the config at load and from every session poll after.
let ownSeen;
function followOwn(r) {
  if (!('ownLook' in r)) return; // a server from before it sent this
  const k = JSON.stringify([r.ownLook, r.ownAccess]);
  if (k === ownSeen) return;
  ownSeen = k;
  paintOwn(r.ownLook);
  if (parent === window) paintAccess(r.ownAccess);
}
let view = localStorage.getItem('ccdeck.view') || 'grid'; // grid | list | group
let tab = localStorage.getItem('ccdeck.tab') || 'active'; // active | history | usage
let query = '';
let sessions = [];
const bootAt = Date.now();
let sessionsLoaded = false;
let sessionsFail = null; // { since, msg } while /api/sessions keeps failing
let waiting = { queued: [], max: 0 }; // Friday's starts waiting for a slot (session cap)
let history = [];
let historyTotal = 0;
let historyLoaded = false;
let historyAt = Date.now(); // when the current history load started
let historyErr = null;
let usageErr = null;
let cfg = { roots: [], launchCommand: 'claude' };

// Collapsed directory groups (collapsed by default in grouped view).
const expandedGroups = new Set();

// Usage / ROI state.
const PLANS = [
  { id: 'pro', label: 'Pro, $20/mo', price: 20 },
  { id: 'max5', label: 'Max 5×, $100/mo', price: 100 },
  { id: 'max20', label: 'Max 20×, $200/mo', price: 200 },
  { id: 'custom', label: 'Custom…', price: null },
];
let planId = localStorage.getItem('ccdeck.plan') || 'max5';
let customPrice = Number(localStorage.getItem('ccdeck.customPrice') || '100');
let billingDay = Math.min(31, Math.max(1, Number(localStorage.getItem('ccdeck.billingDay') || '1')));
function planPrice() {
  if (planId === 'custom') return customPrice || 1;
  return PLANS.find((p) => p.id === planId)?.price ?? 100;
}
let usageData = null;
let burnData = null;
let usageFetchedAt = 0;

// Offer a reload when a new build is deployed (the bundle's version changed).
let appVersion = null;
let pendingWorker = null;
async function checkVersion() {
  try {
    const { v, behind, dir } = await api('/api/version');
    upstream = behind ? { behind, dir } : null;
    renderUpdatePill();
    if (appVersion === null) appVersion = v;
    else if (v && v !== appVersion) showUpdateToast();
  } catch { /* */ }
}
function showUpdateToast(worker) {
  if (worker) pendingWorker = worker;
  if (document.getElementById('update-toast')) return;
  const t = document.createElement('div');
  t.id = 'update-toast'; t.className = 'toast';
  t.innerHTML = 'New version available <button class="primary" style="margin-left:8px;padding:5px 12px">Reload</button>';
  t.querySelector('button').addEventListener('click', () => applyUpdate(pendingWorker));
  document.body.appendChild(t);
}
// Self-host: upstream commits this git checkout doesn't have yet (never set on hosted/Docker).
let upstream = null; // { behind, dir }
function renderUpdatePill() {
  const b = document.getElementById('update-btn');
  if (!b) return;
  b.style.display = upstream ? '' : 'none';
  if (upstream) b.title = `${upstream.behind} new commit${upstream.behind === 1 ? '' : 's'} upstream. Click for how to update.`;
}
// Sessions on an older CLI than the one installed (Claude shows its new models only after a
// restart). The pill restarts the idle ones, one by one, on their conversations.
const stale = () => sessions.filter((s) => s.outdated);
function renderRestartPill() {
  const b = document.getElementById('restart-btn');
  if (!b) return;
  const n = stale().length;
  b.style.display = n ? '' : 'none';
  b.textContent = `Restart ${n} for update`;
  b.title = `${n} Deep Session${n === 1 ? ' runs' : 's run'} an older CLI than the one installed. Restart the idle ones on their conversations; working ones wait.`;
}
async function restartStale(e) {
  const b = e.currentTarget, idle = stale().filter((s) => s.claudeStatus === 'idle' && !s.waitingFor);
  if (!idle.length) return toast('They are all working. Try again once they are idle.');
  if (!confirm(`Restart ${idle.length} idle Deep Session${idle.length === 1 ? '' : 's'} on the newer CLI? Each reopens its conversation. Text typed but not sent may be lost.`)) return;
  b.disabled = true;
  let done = 0;
  for (const s of idle) {
    try { await api(`/api/sessions/${s.name}/relaunch`, { method: 'POST' }); done++; } catch { /* it started working meanwhile */ }
    await new Promise((r) => setTimeout(r, 1000)); // ponytail: 1 s apart so they don't all boot at once
  }
  b.disabled = false;
  toast(`Restarted ${done} of ${idle.length} Deep Session${idle.length === 1 ? '' : 's'}.`);
  refresh();
}
function showUpdateHowTo() {
  document.getElementById('update-howto')?.remove();
  if (!upstream) return;
  const cmd = `cd ${/\s/.test(upstream.dir) ? JSON.stringify(upstream.dir) : upstream.dir} && ./update.sh`;
  const t = document.createElement('div');
  t.id = 'update-howto'; t.className = 'toast';
  t.innerHTML = `Polymux is ${upstream.behind} commit${upstream.behind === 1 ? '' : 's'} behind. Run this in any terminal. Deep Sessions keep running.<br>
    <code>${esc(cmd)}</code> <button data-a="copy">Copy</button> <button data-a="close">Dismiss</button>`;
  t.addEventListener('click', async (e) => {
    const a = e.target.dataset?.a;
    if (a === 'copy') { try { await navigator.clipboard.writeText(cmd); e.target.textContent = 'Copied'; } catch { /* select it by hand */ } }
    if (a === 'close') t.remove();
  });
  document.body.appendChild(t);
}
registerServiceWorker((w) => showUpdateToast(w));
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });

async function api(path, opts = {}) {
  // Only declare a JSON content-type when we actually send a body — otherwise
  // Fastify rejects bodyless requests (DELETE/logout) with 400 "body cannot be empty".
  const headers = opts.body ? { 'Content-Type': 'application/json' } : {};
  const res = await fetch(path, { headers, ...opts });
  if (res.status === 401) {
    location.href = '/login.html';
    throw new Error('unauthorized');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---- helpers ----
function fmtTime(ms) {
  if (!ms) return '';
  const s = Math.floor((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
function fmtAbsTime(ms) {
  return new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function isLive(s) {
  const cmd = s.paneCommand || '';
  return !!s.liveSessionId || /node|claude/i.test(cmd) || (s.lastActivity && Date.now() - s.lastActivity < 15000);
}
// Inside the FridayOS hub: the rail shows how many sessions need you. Posted when it changes, and again when the
// hub says hello (it may have loaded after us).
let hubSent = -1;
function hubBadge(force) {
  if (parent === window || (!sessionsLoaded && !force)) return;
  // Only sessions waiting on you. The server decides which those are (deckStatus in agents.js), so this
  // count, the phone's and the push agree; the terminal page sends the same number while it is framed.
  const n = sessions.filter((s) => s.waitingFor).length;
  if (n !== hubSent || force) parent.postMessage({ hub: 'badge', n, what: 'waiting for you' }, '*');
  hubSent = n;
}
// ...and on a wide screen the hub's rail takes the tabs and New (task-819); the topbar drops its own (styles.css).
const HUB_ICON = {
  active: 'M4 6l5 6-5 6M12 18h8',
  history: 'M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5M3.5 3.5v5h5M12 7.5V12l3 2',
  usage: 'M5 20v-8M12 20V4M19 20v-5',
  files: 'M3 7.5A1.5 1.5 0 0 1 4.5 6H9l2 2h8.5a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z',
  new: 'M12 5v14M5 12h14',
};
function hubNav() {
  if (!hubAt || !document.documentElement.hasAttribute('data-hubnav')) return;
  const items = [...app.querySelectorAll('.tabs button[data-tab]')]
    .map((b) => ({ id: b.dataset.tab, label: b.textContent, on: b.dataset.tab === tab, more: b.dataset.tab === 'usage' || b.dataset.tab === 'files' })) // phone: in the hub's More
    .concat({ id: 'new', label: 'New Deep Session', on: false })
    .map((it) => ({ ...it, icon: `<svg viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${HUB_ICON[it.id]}"/></svg>` }));
  const s = JSON.stringify(items);
  if (s !== hubNavWas) { hubNavWas = s; parent.postMessage({ hub: 'nav', items }, hubAt); }
}
// Derive a friendly status from Claude's reported state (claude agents --json).
function statusOf(s) {
  if (s.switching) return { text: 'switching CLI', cls: 'live' };
  if (s.exited) return { text: 'CLI exited', cls: 'attn' };
  if (s.outOfUsage) return { text: s.outOfUsage === 'login' ? 'signed out' : 'out of usage', cls: 'attn' };
  if (s.waitingFor) return { text: /perm/i.test(s.waitingFor) ? 'needs permission' : 'needs you', cls: 'attn' };
  if (s.claudeStatus === 'busy') return { text: 'working', cls: 'live' };
  if (s.claudeStatus === 'idle') return { text: 'ready', cls: 'ready' };
  if (/node|claude/i.test(s.paneCommand || '')) return { text: 'running', cls: 'live' };
  return { text: 'stopped', cls: 'idle' };
}
function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
const MODE_LABEL = { auto: 'auto', plan: 'plan', acceptEdits: 'edits', default: 'normal', bypassPermissions: 'bypass' };
function modeChip(s) {
  if (!s.mode) return '';
  return `<span class="mode mode-${esc(s.mode)}" title="Permission mode">${esc(MODE_LABEL[s.mode] || s.mode)}</span>`;
}
function shortDir(d) {
  if (!d) return 'unknown';
  return cfg.home && d.startsWith(cfg.home) ? '~' + d.slice(cfg.home.length) : d;
}

// Subsequence fuzzy match. Returns a score (higher = better) or -1 if no match.
function fuzzyScore(q, text) {
  if (!q) return 0;
  q = q.toLowerCase();
  text = (text || '').toLowerCase();
  let qi = 0, score = 0, run = 0;
  for (let ti = 0; ti < text.length && qi < q.length; ti++) {
    if (text[ti] === q[qi]) {
      qi++;
      run++;
      score += run; // reward consecutive runs
      if (ti === 0 || /[\s/_.\-]/.test(text[ti - 1])) score += 6; // word-boundary bonus
    } else {
      run = 0;
    }
  }
  return qi === q.length ? score : -1;
}

// Filter+rank a list by the search query over the given searchable-text fn.
function search(items, textOf) {
  if (!query.trim()) return items;
  return items
    .map((it) => ({ it, score: fuzzyScore(query.trim(), textOf(it)) }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.it);
}

function groupByDir(items, dirOf) {
  const map = new Map();
  for (const it of items) {
    const d = dirOf(it) || 'unknown';
    if (!map.has(d)) map.set(d, []);
    map.get(d).push(it);
  }
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

// Collapsible directory group — collapsed unless the user has expanded it.
function groupHtml(dir, items, cardFn, gridClass) {
  const key = dir || 'unknown';
  const open = expandedGroups.has(key);
  return `<div class="group ${open ? 'open' : ''}">
    <button class="group-head" data-dir="${esc(key)}" aria-expanded="${open}">
      <span class="chev"><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg></span>
      <span class="group-dir">${esc(shortDir(dir))}</span>
      <span class="group-count">${items.length}</span>
    </button>
    ${open ? `<div class="${gridClass}">${items.map(cardFn).join('')}</div>` : ''}
  </div>`;
}
function wireGroupToggles(container) {
  container.querySelectorAll('.group-head').forEach((h) =>
    h.addEventListener('click', () => {
      const key = h.dataset.dir;
      if (expandedGroups.has(key)) expandedGroups.delete(key);
      else expandedGroups.add(key);
      renderBody();
    }),
  );
}

// ---- shell ----
function render() {
  document.title = tab === 'active' ? 'Polymux' : `Polymux ${tab}`;
  app.innerHTML = `
    <div class="topbar">
      <h1 class="brand"><span class="dot"></span> Polymux</h1>
      <button id="menu-btn" class="icon menu-btn" title="Menu" aria-haspopup="true" aria-expanded="false">Menu</button>
      <div class="toggle tabs" id="tabs">
        <button data-tab="active" class="${tab === 'active' ? 'active' : ''}">Active</button>
        <button data-tab="history" class="${tab === 'history' ? 'active' : ''}">History</button>
        <button data-tab="usage" class="${tab === 'usage' ? 'active' : ''}">Usage</button>
        <button data-tab="files" class="${tab === 'files' ? 'active' : ''}">Files</button>
      </div>
      <div class="spacer"></div>
      <button id="burn-btn" class="burn-pill" title="Usage limits (ccburn)" style="display:none"></button>
      <button id="update-btn" class="burn-pill" style="display:none">Update</button>
      <button id="restart-btn" class="burn-pill" style="display:none"></button>
      <button class="primary" id="new-btn" title="New Deep Session">${matchMedia('(max-width: 700px)').matches ? 'New' : 'New Deep Session'}</button>
      <button id="snapshot-btn" class="icon" title="Snapshot Deep Sessions (restore after a reboot)">Snapshot<span class="snap-age" id="snap-age"></span></button>
      <button id="storage-btn" class="icon" title="Storage &amp; cleanup">Storage</button>
      <button id="theme-btn" class="icon" title="Switch light or dark mode" aria-label="Switch light or dark mode"><svg data-wiggle="tilt" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.5a6.5 6.5 0 0 1 0 13z" fill="currentColor"/></svg></button>
      <button id="look-btn" class="icon" title="Switch between the Bold and Soft look">Look</button>
      <button id="help-btn" class="icon help-btn">Help</button>
      <button id="reload-btn" class="icon" title="Reload app">Reload</button>
      ${cfg.account_url ? `<a id="account-link" class="icon" href="${esc(cfg.account_url)}" target="_blank" rel="noopener" title="Account">Account</a>` : ''}
      <button id="logout-btn" title="Log out">Log out</button>
      <button id="opts-btn" class="icon opts-btn" title="More options" aria-haspopup="true" aria-expanded="false">More</button>
      <div class="opts-menu" id="opts-menu">
        <button data-target="theme-btn">Light or dark mode</button>
        <button data-target="look-btn">Bold or Soft look</button>
        <button data-target="help-btn">Help</button>
        <button data-target="snapshot-btn">Snapshot Deep Sessions</button>
        <button data-target="storage-btn">Storage &amp; cleanup</button>
        <button data-target="reload-btn">Reload app</button>
        ${cfg.account_url ? '<button data-target="account-link">Account</button>' : ''}
        <button data-target="logout-btn">Log out</button>
      </div>
    </div>
    <main class="wrap">
      <div class="stats" id="stats" style="${tab === 'usage' || tab === 'files' ? 'display:none' : ''}"></div>
      <div class="subbar" style="${tab === 'usage' || tab === 'files' ? 'display:none' : ''}">
        <div class="search">
          <input id="search" type="search" aria-label="Search Deep Sessions" spellcheck="false" autocomplete="off"
            placeholder="Fuzzy search by title, directory, branch…" value="${esc(query)}" />
          <button class="search-clear" id="search-clear" style="${query ? '' : 'display:none'}">Clear</button>
        </div>
        <div class="toggle" id="view-toggle">
          <button data-view="grid" class="${view === 'grid' ? 'active' : ''}">Grid</button>
          <button data-view="list" class="${view === 'list' ? 'active' : ''}">List</button>
          <button data-view="group" class="${view === 'group' ? 'active' : ''}">Group</button>
        </div>
      </div>
      <div id="cards"></div>
    </main>`;

  app.querySelectorAll('.tabs button[data-tab]').forEach((b) =>
    b.addEventListener('click', () => {
      tab = b.dataset.tab;
      localStorage.setItem('ccdeck.tab', tab);
      render(); // rebuilds the topbar, so the mobile dropdown closes on its own
      if (tab === 'history' && !historyLoaded) refreshHistory();
      if (tab === 'usage') loadUsage();
    }),
  );
  // Mobile: the tabs collapse into a hamburger dropdown. Toggle it, and close on
  // an outside tap (listener is added per-open and removed on close, so no stacking).
  const menuBtn = document.getElementById('menu-btn');
  menuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const tabsEl = document.getElementById('tabs');
    const open = tabsEl.classList.toggle('open');
    menuBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      const close = (ev) => {
        if (tabsEl.contains(ev.target) || ev.target === menuBtn) return;
        tabsEl.classList.remove('open');
        menuBtn.setAttribute('aria-expanded', 'false');
        document.removeEventListener('click', close);
      };
      setTimeout(() => document.addEventListener('click', close), 0);
    }
  });
  app.querySelectorAll('#view-toggle button').forEach((b) =>
    b.addEventListener('click', () => {
      view = b.dataset.view;
      localStorage.setItem('ccdeck.view', view);
      render();
    }),
  );
  const searchEl = document.getElementById('search');
  searchEl.addEventListener('input', () => {
    query = searchEl.value;
    document.getElementById('search-clear').style.display = query ? '' : 'none';
    renderBody();
  });
  document.getElementById('search-clear').addEventListener('click', () => {
    query = '';
    searchEl.value = '';
    searchEl.focus();
    document.getElementById('search-clear').style.display = 'none';
    renderBody();
  });
  const burnBtn = document.getElementById('burn-btn');
  renderBurnPill(burnBtn, burnData);
  burnBtn.addEventListener('click', (e) => { e.stopPropagation(); openBurnPopover(burnBtn, burnData, async () => { await loadBurn(); return burnData; }); });
  renderUpdatePill();
  document.getElementById('update-btn').addEventListener('click', showUpdateHowTo);
  renderRestartPill();
  document.getElementById('restart-btn').addEventListener('click', restartStale);
  document.getElementById('new-btn').addEventListener('click', openNewModal);
  document.getElementById('storage-btn').addEventListener('click', openStorage);
  renderSnapAge();
  document.getElementById('snapshot-btn').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    try {
      const r = await api('/api/restore/snapshot', { method: 'POST' });
      const safe = !r.busy;
      toast(`Snapshot saved: ${r.count} Deep Session${r.count === 1 ? '' : 's'}. ${safe ? 'All idle, safe to reboot.' : `${r.busy} still working, let them finish first.`}`);
      loadSnap();
    } catch (err) { toast('Snapshot failed: ' + err.message, { kind: 'error', action: 'Retry', onAction: () => b.click() }); }
    finally { b.disabled = false; }
  });
  document.getElementById('help-btn').addEventListener('click', openHelp);
  // Flip light/dark over the OS setting; the page heads re-apply the pick before paint.
  document.getElementById('theme-btn').addEventListener('click', () => {
    const el = document.documentElement;
    const dark = el.dataset.theme ? el.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    el.dataset.theme = dark ? 'light' : 'dark';
    localStorage.setItem('ccdeck.theme', el.dataset.theme);
  });
  document.getElementById('look-btn').addEventListener('click', () => {
    const look = document.documentElement.dataset.look === 'soft' ? 'bold' : 'soft';
    applyLook(look);
    api('/api/look', { method: 'POST', body: JSON.stringify({ look }) })
      .catch((err) => toast("Couldn't save the look for your other devices: " + err.message, { kind: 'error' }));
  });
  document.getElementById('reload-btn').addEventListener('click', () => applyUpdate(pendingWorker));
  // Mobile "⋯" options menu: its items just trigger the (mobile-hidden) top-bar
  // buttons, so there's one set of handlers. Toggle + close on outside tap.
  const optsBtn = document.getElementById('opts-btn');
  const optsMenu = document.getElementById('opts-menu');
  optsMenu.querySelectorAll('button[data-target]').forEach((b) =>
    b.addEventListener('click', () => { optsMenu.classList.remove('open'); document.getElementById(b.dataset.target)?.click(); }));
  optsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = optsMenu.classList.toggle('open');
    optsBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      const close = (ev) => { if (optsMenu.contains(ev.target) || ev.target === optsBtn) return; optsMenu.classList.remove('open'); optsBtn.setAttribute('aria-expanded', 'false'); document.removeEventListener('click', close); };
      setTimeout(() => document.addEventListener('click', close), 0);
    }
  });
  document.getElementById('logout-btn').addEventListener('click', async function logout() {
    try { await api('/api/logout', { method: 'POST' }); } catch (err) { toast('Sign out failed: ' + err.message, { kind: 'error', action: 'Retry', onAction: logout }); return; }
    location.href = '/login.html';
  });

  renderBody();
  hubNav();
}

const click = (sel) => () => document.querySelector(sel)?.click();
installPalette(async () => [
  ...sessions.map((s) => ({ label: s.title, meta: s.dir, run: () => { location.href = `/terminal.html?session=${encodeURIComponent(s.name)}`; } })),
  { label: 'New Deep Session', run: click('#new-btn') },
  ...['active', 'history', 'usage', 'files'].map((t) => ({ label: `Go to ${t[0].toUpperCase()}${t.slice(1)}`, run: click(`.tabs button[data-tab="${t}"]`) })),
  { label: 'Switch light or dark mode', run: click('#theme-btn') },
  { label: 'Help', run: openHelp },
]);

function renderStats() {
  const el = document.getElementById('stats');
  if (!el) return;
  const running = sessions.filter(isLive).length;
  const attached = sessions.filter((s) => s.attached).length;
  const dirs = new Set(sessions.map((s) => s.dir).filter(Boolean)).size;
  const tile = (label, value, opts = {}) =>
    `<div class="tile ${opts.accent ? 'accent' : ''} ${opts.tab ? 'clickable' : ''}" ${opts.tab ? `data-go="${opts.tab}"` : ''}>
      <div class="tile-val">${value}</div><div class="tile-label">${label}</div></div>`;
  const n = (v) => (sessionsLoaded ? v : '…'); // no false zeros before the first load
  el.innerHTML =
    tile('Active', n(sessions.length), { tab: 'active', accent: tab === 'active' }) +
    tile('Running', n(running)) +
    tile('Attached', n(attached)) +
    tile('Directories', n(dirs)) +
    tile('Past Deep Sessions', historyLoaded ? historyTotal : historyErr ? '—' : '…', { tab: 'history', accent: tab === 'history' });
  el.querySelectorAll('.tile.clickable').forEach((t) =>
    t.addEventListener('click', () => {
      tab = t.dataset.go;
      localStorage.setItem('ccdeck.tab', tab);
      render();
      if (tab === 'history' && !historyLoaded) refreshHistory();
    }),
  );
}

// ---- body dispatch ----
// The 4s poll rebuilds the cards; put keyboard focus back on the same control.
function renderBody() {
  const a = document.activeElement, card = a?.closest('#cards [data-name], #cards [data-id], #cards [data-dir]');
  renderTab();
  if (!card || a.isConnected) return;
  const k = ['name', 'id', 'dir'].find((x) => card.dataset[x] != null);
  const c = document.querySelector(`#cards [data-${k}="${CSS.escape(card.dataset[k])}"]`);
  (a === card ? c : [...(c?.querySelectorAll(a.tagName) || [])].find((x) => x.className === a.className))?.focus();
}
function renderTab() {
  if (tab === 'usage') return renderUsage();
  if (tab === 'files') return renderFiles(document.getElementById('cards'));
  renderStats();
  if (tab === 'history') renderHistory();
  else { renderActive(); renderWaiting(); renderStale(); }
}

// The 4s poll failing for 10s+ means the Active list is going stale — say so.
function renderStale() {
  const cards = document.getElementById('cards');
  if (!cards || !sessionsLoaded || !sessionsFail || Date.now() - sessionsFail.since < 10_000) return;
  cards.insertAdjacentHTML('afterbegin', `<p class="load-msg" role="alert">Can't reach Polymux. Showing the last known Deep Sessions.<button data-retry>Retry</button></p>`);
  cards.querySelector('[data-retry]').addEventListener('click', refresh);
}

// Wisp marks Friday's own work: the Deep Sessions it started and its starts waiting for a slot.
const wisp = (label) => `<span class="by-friday" role="img" aria-label="${label}" title="${label}"><friday-face size="16" aria-hidden="true"></friday-face></span>`;

// Friday's starts waiting for a slot, each with a cancel.
function renderWaiting() {
  const n = waiting.queued.length;
  const cards = document.getElementById('cards');
  if (!n || !cards) return;
  cards.insertAdjacentHTML('afterbegin',
    `<p class="muted" id="waiting">${wisp('Queued by Friday')}${n} waiting for a slot: ${waiting.queued.map((q) => {
      const t = esc(q.title || q.dir);
      return `${t} <button type="button" class="icon danger" data-cancel="${esc(q.name)}" aria-label="Cancel ${t}">Cancel</button>`;
    }).join(', ')}. This deck runs ${waiting.max} Deep Session${waiting.max === 1 ? '' : 's'} at once. Close one to start the next.</p>`);
  cards.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/api/sessions/${b.dataset.cancel}`, { method: 'DELETE' }); } catch (err) { toast('Cancel failed: ' + err.message, { kind: 'error' }); }
    await refresh();
  }));
}

// ---- active sessions ----
function renderActive() {
  const container = document.getElementById('cards');
  if (!container) return;
  if (!sessionsLoaded) {
    container.innerHTML = loadingHtml(bootAt, sessionsFail?.msg, 'Deep Sessions');
    container.querySelector('[data-retry]')?.addEventListener('click', refresh);
    return;
  }
  if (!sessions.length) {
    container.innerHTML = `<div class="empty">
      <p style="font-size:18px">No Deep Sessions running.</p>
      <p class="muted">Launch one with <strong>New Deep Session</strong>. It starts <code>${esc(cfg.launchCommand)}</code> in the directory you choose.</p>
    </div>`;
    return;
  }
  const filtered = search(sessions, (s) => `${s.title} ${s.dir}`);
  if (!filtered.length) return emptySearch(container);

  if (view === 'group') {
    const groups = groupByDir(filtered, (s) => s.dir);
    container.innerHTML = groups.map(([dir, items]) => groupHtml(dir, items, cardHtml, 'grid')).join('');
    wireGroupToggles(container);
  } else {
    container.innerHTML = `<div class="grid ${view === 'list' ? 'list' : ''}">${filtered.map(cardHtml).join('')}</div>`;
  }
  wireActiveCards(container);
  loadPreviews(view === 'group' ? filtered.filter((s) => expandedGroups.has(s.dir || 'unknown')) : filtered);
}

function wireActiveCards(container) {
  container.querySelectorAll('.card').forEach((el) => {
    const name = el.dataset.name;
    el.addEventListener('click', (e) => {
      if (e.target.closest('button, a')) return;
      location.href = `/terminal.html?session=${encodeURIComponent(name)}`;
    });
    el.querySelector('.kill-btn')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const s = sessions.find((x) => x.name === name);
      if (!confirm(`Kill Deep Session "${s.title}"? Its CLI and tmux session will be stopped.`)) return;
      const kill = async () => {
        try { await api(`/api/sessions/${name}`, { method: 'DELETE' }); } catch (err) { toast('Kill failed: ' + err.message, { kind: 'error', action: 'Retry', onAction: kill }); }
        await refresh();
      };
      kill();
    });
    el.querySelector('.main-btn')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        const r = await api(`/api/sessions/${name}/main`, { method: 'POST' });
        location.href = `/terminal.html?session=${encodeURIComponent(r.name)}`;
      } catch (err) { toast(err.message, { kind: 'error' }); }
    });
    el.querySelectorAll('.cont-btn, .back-btn, .relaunch-btn').forEach((b) => b.addEventListener('click', async (e) => {
      e.stopPropagation();
      b.disabled = true;
      try {
        const r = b.classList.contains('relaunch-btn') ? await api(`/api/sessions/${name}/relaunch`, { method: 'POST' })
          : b.dataset.kind
          ? await api(`/api/sessions/${name}/continue`, { method: 'POST', body: JSON.stringify({ kind: b.dataset.kind }) })
          : await api(`/api/sessions/${name}/back`, { method: 'POST' });
        location.href = `/terminal.html?session=${encodeURIComponent(r.name)}`;
      } catch (err) { b.disabled = false; toast(err.message, { kind: 'error' }); }
    }));
    el.querySelector('.graph-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const b = e.currentTarget;
      openGraph(b.dataset.graph, b.dataset.gtitle, b.dataset.cwd);
    });
    el.querySelector('.note-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const b = e.currentTarget;
      openNotes(b.dataset.live, b.dataset.note, refresh); // view, then Apply from the modal
    });
    el.querySelector('.rename-btn')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const s = sessions.find((x) => x.name === name);
      const title = prompt('Rename Deep Session', s.title);
      if (title == null) return;
      const rename = async () => {
        try { await api(`/api/sessions/${name}`, { method: 'PATCH', body: JSON.stringify({ title }) }); } catch (err) { toast('Rename failed: ' + err.message, { kind: 'error', action: 'Retry', onAction: rename }); }
        await refresh();
      };
      rename();
    });
  });
}

// A parked pane shows a background job, seeded from a summary — not the full conversation.
const parkedTip = (s) => `On background job${s.parked.jobName ? ` “${s.parked.jobName}”` : ''} (summary-only context). Reopen your full-context main conversation.`;

function cardHtml(s) {
  const st = statusOf(s);
  return `<div class="card" data-name="${esc(s.name)}">
    <div class="card-head"><div class="card-title" title="${esc(s.title)}">${s.origin === 'proactive' ? wisp('Started by Friday') : ''}${s.kind && s.kind !== 'claude' ? `<span class="card-cli" title="${{ shell: 'A plain shell, no AI', nvim: 'Neovim, no AI' }[s.kind] || `${esc(s.kind)} CLI`}">${esc(s.kind)}</span>` : ''}<a class="card-open" href="/terminal.html?session=${encodeURIComponent(s.name)}">${esc(s.title)}</a></div></div>
    <div class="card-dir" title="${esc(s.dir)}">${esc(shortDir(s.dir))}</div>
    <pre class="preview" data-preview="${esc(s.name)}">${esc(previews.get(s.name)?.text ?? '…')}</pre>
    <div class="card-foot">
      <span class="badge ${st.cls}"><span class="pulse"></span>${st.text}</span>
      ${modeChip(s)}
      <span class="faint">${s.attached ? 'attached, ' : ''}${fmtTime(s.lastActivity)}</span>
      <div class="spacer"></div>
      ${s.exited ? `<button class="burn-pill relaunch-btn" title="Its CLI quit. Start it again here, on the conversation it last ran.">Relaunch</button>` : ''}
      ${s.outdated ? `<button class="burn-pill relaunch-btn" title="A newer version of its CLI is installed. Restart it here, on the same conversation, to use it.">Restart</button>` : ''}
      ${s.parked ? `<button class="burn-pill main-btn" title="${esc(parkedTip(s))}">Back to main</button>` : ''}
      ${continueTargets(s, cfg.providers).map((p) => `<button class="burn-pill cont-btn" data-kind="${esc(p.kind)}">Continue on ${esc(p.label)}</button>`).join('')}
      ${s.swap ? `<span class="faint" title="Its own plan ran out. It goes back with what was done once the plan resets.">${esc(swapText(s, cfg.providers))}</span><button class="burn-pill back-btn">${esc(backText(s, cfg.providers))}</button>` : ''}
      ${s.noteCount ? `<button class="icon note-btn" title="${s.noteCount} update(s) from outside chats. View or apply them." data-note="${esc(s.name)}" data-live="${esc(s.liveSessionId || '')}">${s.noteCount} note${s.noteCount === 1 ? '' : 's'}</button>` : ''}
      ${s.liveSessionId ? `<button class="icon graph-btn" title="Deep Session graph" data-graph="${esc(s.liveSessionId)}" data-cwd="${esc(s.dir || '')}" data-gtitle="${esc(s.title)}">Graph</button>` : ''}
      <button class="icon rename-btn" title="Rename Deep Session">Rename</button>
      <button class="icon danger kill-btn" title="Kill Deep Session">Kill</button>
    </div>
  </div>`;
}

// Last preview per session. The 4s refresh rebuilds every card, so without this each one
// blanked to "…" and ALL panes were re-captured at once (~30 tmux execs, ~0.65s each under
// that contention). Now a card keeps its text and only refetches once its pane has printed.
// ponytail: entries for killed sessions linger until reload; prune if that ever matters.
const previews = new Map(); // name -> { at: outputAt when fetched, text }

function loadPreviews(list) {
  if (view === 'list') return;
  for (const s of list) {
    const prev = previews.get(s.name);
    if (prev && prev.at === s.outputAt) continue;
    previews.set(s.name, { at: s.outputAt, text: prev?.text }); // claim it: no refetch while in flight
    api(`/api/sessions/${s.name}/preview`)
      .then(({ text }) => {
        const t = (text || '').replace(/\s+$/, '') || '(empty)';
        previews.set(s.name, { at: s.outputAt, text: t });
        const el = document.querySelector(`[data-preview="${CSS.escape(s.name)}"]`);
        if (el) el.textContent = t;
      })
      .catch(() => previews.delete(s.name)); // retry on the next refresh
  }
}

async function refresh() {
  try {
    const got = await api('/api/sessions');
    const { sessions: list, queued = [], max = 0 } = got;
    followOwn(got);
    sessions = list;
    waiting = { queued, max };
    sessionsLoaded = true;
    sessionsFail = null;
    hubBadge();
    renderRestartPill();
  } catch (e) {
    sessionsFail = { since: sessionsFail?.since || Date.now(), msg: e.message };
  }
  if (tab === 'active') renderBody();
  else if (tab === 'usage') {
    if (Date.now() - usageFetchedAt > 60_000) loadUsageData();
    loadBurn(); // server-cached ~15s
  } else renderStats();
}

// ---- history ----
async function refreshHistory() {
  historyAt = Date.now();
  historyErr = null;
  const rerender = () => { if (tab === 'history' && !historyLoaded) renderHistory(); };
  rerender();
  loadSteps(rerender);
  try {
    const data = await api('/api/history');
    history = data.sessions;
    historyTotal = data.total ?? data.sessions.length;
    historyLoaded = true;
  } catch (e) {
    historyErr = e.message;
  }
  renderStats();
  if (tab === 'history') renderHistory();
}

function renderHistory() {
  const container = document.getElementById('cards');
  if (!container) return;
  if (!historyLoaded) {
    container.innerHTML = loadingHtml(historyAt, historyErr, 'past Deep Sessions');
    container.querySelector('[data-retry]')?.addEventListener('click', refreshHistory);
    return;
  }
  if (!history.length) {
    container.innerHTML = `<div class="empty"><p style="font-size:18px">No past Deep Sessions found.</p>
      <p class="muted">Claude transcripts live in <code>~/.claude/projects</code>.</p></div>`;
    return;
  }
  rebuildLiveMap(); // which past sessions are currently running (so we Open, not Resume)
  const filtered = search(history, (s) => `${s.title} ${s.cwd} ${s.gitBranch}`);
  if (!filtered.length) return emptySearch(container);

  if (view === 'group') {
    const groups = groupByDir(filtered, (s) => s.cwd);
    container.innerHTML = groups.map(([dir, items]) => groupHtml(dir, items, historyCardHtml, 'grid list')).join('');
    wireGroupToggles(container);
  } else {
    container.innerHTML = `<div class="grid ${view === 'grid' ? '' : 'list'}">${filtered.map(historyCardHtml).join('')}</div>`;
  }
  wireHistoryCards(container);
}

// Map each running session's Claude id -> the active Polymux session showing it.
let liveClaudeMap = new Map();
function rebuildLiveMap() {
  liveClaudeMap = new Map();
  for (const s of sessions) {
    if (s.liveSessionId) liveClaudeMap.set(s.liveSessionId, s.name);
    if (s.resumedFrom) liveClaudeMap.set(s.resumedFrom, s.name);
  }
}

function wireHistoryCards(container) {
  container.querySelectorAll('.card').forEach((el) => {
    const id = el.dataset.id;
    const s = history.find((x) => x.sessionId === id);
    const openName = el.dataset.open || null; // already running -> open that session
    const go = async () => {
      if (openName) { location.href = `/terminal.html?session=${encodeURIComponent(openName)}`; return; }
      if (!s.cwd) return;
      const btn = el.querySelector('.resume-btn');
      btn.disabled = true; btn.textContent = 'Resuming…';
      try {
        const { name } = await api('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({ dir: s.cwd, title: s.title, resume: s.sessionId, kind: s.kind }),
        });
        location.href = `/terminal.html?session=${encodeURIComponent(name)}`;
      } catch (e) {
        btn.disabled = false; btn.textContent = 'Resume';
        toast('Could not resume: ' + e.message, { kind: 'error', action: 'Retry', onAction: go });
      }
    };
    el.addEventListener('click', (e) => { if (!e.target.closest('button')) go(); });
    el.querySelector('.resume-btn, .open-btn')?.addEventListener('click', (e) => { e.stopPropagation(); go(); });
    el.querySelector('.graph-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const b = e.currentTarget;
      openGraph(b.dataset.graph, b.dataset.gtitle, b.dataset.cwd);
    });
    el.querySelector('.fork-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const b = e.currentTarget;
      forkFrom(b.dataset.fork, b.dataset.cwd, b.dataset.gtitle, b);
    });
    el.querySelector('.note-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openNotes(e.currentTarget.dataset.noteId, null); // past session: view only (applied on resume)
    });
  });
}

// git-branch glyph (inline SVG so it renders identically everywhere).
const FORK_ICON = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="4" cy="3" r="1.5"/><circle cx="4" cy="13" r="1.5"/><circle cx="12" cy="5" r="1.5"/><path d="M4 4.5v7M4 8h4a2 2 0 0 0 2-2V6.5"/></svg>';

// Fork a session into a NEW one that copies its context (claude --fork-session),
// then jump into it. Used from history cards and the graph viewer.
async function forkFrom(resume, dir, title, btn) {
  if (!dir) { toast('Can’t fork: this Deep Session has no recorded directory.', { kind: 'error' }); return; }
  if (btn) btn.disabled = true;
  try {
    const { name } = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ dir, resume, fork: true, title: `${title || 'session'} (fork)` }),
    });
    location.href = `/terminal.html?session=${encodeURIComponent(name)}`;
  } catch (e) {
    if (btn) btn.disabled = false;
    toast('Fork failed: ' + e.message, { kind: 'error', action: 'Retry', onAction: () => forkFrom(resume, dir, title, btn) });
  }
}

function historyCardHtml(s) {
  const noCwd = !s.cwd, cli = s.kind; // Codex/agy: no graph or fork, those read Claude transcripts
  const runningName = liveClaudeMap.get(s.sessionId) || null;
  const noteBadge = s.noteCount ? `<button class="icon note-btn" title="${s.noteCount} update(s) from outside chats. They apply on resume." data-note-id="${esc(s.sessionId)}">${s.noteCount} note${s.noteCount === 1 ? '' : 's'}</button>` : '';
  const graphBtn = cli ? '' : `<button class="icon graph-btn" title="Deep Session graph" data-graph="${esc(s.sessionId)}" data-cwd="${esc(s.cwd || '')}" data-gtitle="${esc(s.title)}">Graph</button>`;
  const forkBtn = noCwd || cli ? '' : `<button class="icon fork-btn" title="Fork into a new Deep Session (copies this Deep Session's context)" data-fork="${esc(s.sessionId)}" data-cwd="${esc(s.cwd || '')}" data-gtitle="${esc(s.title)}">${FORK_ICON}</button>`;
  const foot = runningName
    ? `<span class="badge live"><span class="pulse"></span>running</span><div class="spacer"></div>
       ${noteBadge}${graphBtn}${forkBtn}<button class="primary open-btn">Open</button>`
    : `${modeChip(s)}<span class="faint">${fmtAbsTime(s.lastModified)}, ${cli ? ({ agy: 'Agy', codex: 'Codex' })[cli] || cli : `${s.sizeKb} KB`}</span><div class="spacer"></div>
       ${noteBadge}${graphBtn}${forkBtn}<button class="primary resume-btn" ${noCwd ? 'disabled title="No recorded directory"' : ''}>Resume</button>`;
  return `<div class="card hist ${runningName ? 'isrunning' : ''}" data-id="${esc(s.sessionId)}" ${runningName ? `data-open="${esc(runningName)}"` : ''}>
    <div class="card-head">
      <div style="flex:1;min-width:0">
        <div class="card-title" title="${esc(s.title)}">${esc(s.title)}</div>
        <div class="hist-dir">${esc(shortDir(s.cwd))}${s.gitBranch ? `, ${esc(s.gitBranch)}` : ''}</div>
      </div>
    </div>
    <div class="card-foot">${foot}</div>
  </div>`;
}

function emptySearch(container) {
  container.innerHTML = `<div class="empty"><p class="muted">No matches for “${esc(query)}”.</p></div>`;
}

// ---- usage / ROI ----
function money(n) {
  if (!isFinite(n)) return '$0';
  if (n >= 1000) return '$' + (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k';
  return '$' + n.toFixed(2);
}
function tokensFmt(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}
function paceEmoji(s) {
  // ccburn's strings are e.g. "ahead_of_pace"; only ahead of pace gets the amber heads-up dot.
  return /ahead/.test(s || '') ? '<span class="pace-dot"></span>' : '';
}

async function loadUsage() {
  await Promise.all([loadUsageData(), loadBurn()]);
}
async function loadUsageData() {
  usageErr = null;
  try { usageData = await api(`/api/usage?billingDay=${billingDay}`); usageFetchedAt = Date.now(); } catch (e) { usageErr = e.message; }
  if (tab === 'usage') renderUsage();
}
async function loadBurn() {
  try { burnData = await api('/api/burn'); } catch { /* */ }
  renderBurnPill(document.getElementById('burn-btn'), burnData); // top-bar quick view
  if (tab === 'usage') renderUsage();
}

// ---- last-snapshot age indicator (next to the Snapshot button) ----
let lastSnap = null;
function ageShort(ms) {
  if (ms < 45_000) return 'now';
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h`;
  return `${Math.round(ms / 86_400_000)}d`;
}
function renderSnapAge() {
  const el = document.getElementById('snap-age');
  const btn = document.getElementById('snapshot-btn');
  if (!el || !btn) return;
  if (!lastSnap || !lastSnap.at) { el.textContent = ''; btn.title = 'Snapshot Deep Sessions (restore after a reboot)'; return; }
  const age = ageShort(Date.now() - lastSnap.at);
  el.textContent = age;
  btn.title = `Last snapshot: ${lastSnap.count} Deep Session${lastSnap.count === 1 ? '' : 's'}, ${age} ago. Click to snapshot now.`;
}
async function loadSnap() { try { lastSnap = await api('/api/restore'); } catch { /* */ } renderSnapAge(); }

function renderUsage() {
  const c = document.getElementById('cards');
  if (!c) return;
  const u = usageData;
  const price = planPrice();
  const planOpts = PLANS.map((p) => `<option value="${p.id}" ${p.id === planId ? 'selected' : ''}>${p.label}</option>`).join('');

  let html = `<div class="usage">
    <div class="usage-head">
      <div class="plan-pick">
        <label class="faint" for="plan-select">Plan</label>
        <select id="plan-select">${planOpts}</select>
        ${planId === 'custom' ? `<input id="custom-price" type="number" min="1" aria-label="Custom price in dollars per month" value="${customPrice}" /> <span class="faint">$/mo</span>` : ''}
        <label class="faint" for="billing-day" style="margin-left:8px">Renews on day</label>
        <input id="billing-day" type="number" min="1" max="31" value="${billingDay}" title="Day of month your plan renews" />
      </div>
      <button id="usage-refresh" class="icon">Refresh</button>
    </div>`;

  if (!u) {
    html += usageErr
      ? `<div class="load-msg" role="alert">Couldn't load usage: ${esc(usageErr)}<button data-retry>Retry</button></div></div>`
      : `<div class="empty" aria-busy="true"><p class="muted">Crunching your transcripts…</p></div></div>`;
    c.innerHTML = html;
    c.querySelector('[data-retry]')?.addEventListener('click', () => { usageErr = null; renderUsage(); loadUsageData(); });
    wireUsage();
    return;
  }

  const cyc = u.windows.cycle.cost;
  const multiple = cyc / price;
  const pct = Math.min(100, multiple * 100);
  const broke = multiple >= 1;
  const dfmt = (ms) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const cycStart = dfmt(u.cycle.start);
  const cycEnd = dfmt(u.cycle.end);

  html += `<div class="roi ${broke ? 'good' : ''}">
    <div class="roi-label">API-equivalent value used this billing cycle <span class="faint">(since ${cycStart})</span></div>
    <div class="roi-value">${money(cyc)} <span class="roi-of">/ ${money(price)} plan</span></div>
    <div class="roi-bar"><div class="roi-fill ${broke ? 'good' : ''}" style="width:${pct}%"></div></div>
    <div class="roi-verdict ${broke ? 'good' : ''}">${broke
      ? `Broken even: you've returned <strong>${multiple.toFixed(1)}×</strong> the subscription this cycle`
      : `<strong>${pct.toFixed(0)}%</strong> to break-even. ${money(price - cyc)} more value needed`}</div>
    <div class="faint">On pace for ${money(u.cycle.projectedCost)} this cycle, day ${u.cycle.daysElapsed}/${u.cycle.daysInCycle}, renews ${cycEnd}</div>
  </div>`;

  html += `<div class="usage-tiles">
    ${usageTile('Last 24h', money(u.windows.last24h.cost))}
    ${usageTile('Last 7 days', money(u.windows.last7d.cost))}
    ${usageTile('Last 30 days', money(u.windows.last30d.cost))}
    ${usageTile('Messages this cycle', u.windows.cycle.messages.toLocaleString())}
  </div>`;

  html += renderBurnCards();
  html += renderDailyBars(u.daily);

  const tot = u.byModel.reduce((a, m) => {
    a.messages += m.messages; a.input += m.input; a.output += m.output;
    a.cache += m.cacheWrite + m.cacheRead; a.total += m.totalTokens; a.cost += m.cost;
    return a;
  }, { messages: 0, input: 0, output: 0, cache: 0, total: 0, cost: 0 });

  html += `<div class="panel"><h3>By model <span class="faint">(this billing cycle)</span></h3>
    <table class="mtable"><thead><tr><th>Model</th><th>Messages</th><th>Input</th><th>Output</th><th>Cache</th><th>Total</th><th>API value</th></tr></thead>
    <tbody>${u.byModel.map((m) =>
      `<tr><td>${esc(m.model)}</td><td>${m.messages.toLocaleString()}</td><td>${tokensFmt(m.input)}</td><td>${tokensFmt(m.output)}</td><td>${tokensFmt(m.cacheWrite + m.cacheRead)}</td><td>${tokensFmt(m.totalTokens)}</td><td>${money(m.cost)}</td></tr>`).join('')}</tbody>
    <tfoot><tr><td>Total</td><td>${tot.messages.toLocaleString()}</td><td>${tokensFmt(tot.input)}</td><td>${tokensFmt(tot.output)}</td><td>${tokensFmt(tot.cache)}</td><td>${tokensFmt(tot.total)}</td><td>${money(tot.cost)}</td></tr></tfoot></table>
    <p class="faint">Covers all Claude Code CLI usage on this machine (Deep Sessions, direct <code>claude</code> runs, and headless <code>claude -p</code>), <strong>not</strong> claude.ai web/mobile. For account-wide plan usage, see the ccburn pill.<br>
    Estimated by applying Anthropic API list prices (including cache read/write rates) to your actual token usage. Your subscription isn't billed per token; this is what the same usage would cost on the pay-as-you-go API.<br>${pricingNote(u.pricing)}</p>
  </div></div>`;

  c.innerHTML = html;
  wireUsage();
}

function usageTile(label, val) {
  return `<div class="tile"><div class="tile-val">${val}</div><div class="tile-label">${label}</div></div>`;
}

function pricingNote(p) {
  if (!p) return '';
  const isLive = p.source && p.source.startsWith('http');
  const when = p.fetchedAt ? new Date(p.fetchedAt).toLocaleDateString() : 'n/a';
  if (!isLive) return `Prices: built-in fallback${p.error ? ` (live fetch failed: ${esc(p.error)})` : ''}.`;
  const host = (() => { try { return new URL(p.source).host; } catch { return p.source; } })();
  return `Prices: live from ${esc(host)}, updated ${when}${p.stale ? ' (stale, using cached)' : ''}.`;
}

function renderBurnCards() {
  const b = burnData;
  if (!b) return `<div class="panel"><h3>Plan limits</h3><p class="muted">Loading ccburn…</p></div>`;
  if (!b.available) {
    return `<div class="panel"><h3>Plan limits <span class="faint">(ccburn)</span></h3>
      <p class="muted">ccburn unavailable: ${esc(b.error || 'unknown')}</p></div>`;
  }
  const lim = b.limits || {};
  const card = (name, l) => {
    if (!l) return '';
    const pct = (l.utilization || 0) * 100;
    const resets = l.resets_in_minutes != null ? `${l.resets_in_minutes}m`
      : l.resets_in_hours != null ? `${l.resets_in_hours.toFixed(0)}h` : '—';
    return `<div class="limit">
      <div class="limit-top"><span>${name}</span><span>${paceEmoji(l.status)} ${pct.toFixed(0)}%</span></div>
      <div class="limit-bar"><div class="limit-fill" style="width:${Math.min(100, pct)}%"></div></div>
      <div class="faint">resets in ${resets}, budget pace ${((l.budget_pace || 0) * 100).toFixed(0)}%</div>
    </div>`;
  };
  return `<div class="panel"><h3>Plan limits <span class="faint">(ccburn)</span></h3>
    <div class="limits">${card('Session (5h)', lim.session)}${card('Weekly', lim.weekly)}${lim.monthly ? card('Monthly', lim.monthly) : ''}</div>
    ${b.recommendation ? `<p class="faint">recommendation: ${esc(b.recommendation)}</p>` : ''}</div>`;
}

function renderDailyBars(daily) {
  const max = Math.max(0.01, ...daily.map((d) => d.cost));
  const bars = daily.map((d) => {
    const h = Math.max(2, Math.round((d.cost / max) * 100));
    return `<div class="bar" title="${d.date}: ${money(d.cost)}"><div class="bar-fill" style="height:${h}%"></div></div>`;
  }).join('');
  return `<div class="panel"><h3>Daily API value <span class="faint">(last 30 days)</span></h3><div class="bars">${bars}</div></div>`;
}

function wireUsage() {
  const sel = document.getElementById('plan-select');
  sel?.addEventListener('change', () => {
    planId = sel.value;
    localStorage.setItem('ccdeck.plan', planId);
    renderUsage();
  });
  const cp = document.getElementById('custom-price');
  cp?.addEventListener('change', () => {
    customPrice = Number(cp.value) || 1;
    localStorage.setItem('ccdeck.customPrice', String(customPrice));
    renderUsage();
  });
  const bdEl = document.getElementById('billing-day');
  bdEl?.addEventListener('change', () => {
    billingDay = Math.min(31, Math.max(1, Number(bdEl.value) || 1));
    localStorage.setItem('ccdeck.billingDay', String(billingDay));
    loadUsageData(); // recompute the cycle window server-side
  });
  document.getElementById('usage-refresh')?.addEventListener('click', () => {
    usageData = null; burnData = null;
    renderUsage();
    loadUsageData();
    loadBurn();
  });
}

// ---- new session modal (shared with the terminal sidebar) ----
function openNewModal() {
  openNewModalShared({ api, cfg, onCreated: (name) => { location.href = `/terminal.html?session=${encodeURIComponent(name)}`; } });
}

// ---- boot ----
const signedIn = gateAtStart(api); // Sign in with publik, over the deck, while the server's start-up gate is up
(async () => {
  try { cfg = await api('/api/config'); } catch { /* defaults */ }
  if (cfg.look) applyLook(cfg.look);
  followOwn(cfg);
  render(); // Active shows a skeleton until the first refresh lands
  loadSteps(() => { if (!sessionsLoaded && tab === 'active') renderBody(); });
  refreshHistory(); // populate the "Past sessions" stat + history tab data
  await refresh();
  if (tab === 'usage') loadUsage();
  loadBurn(); // top-bar ccburn pill (all tabs)
  loadSnap(); // last-snapshot age indicator
  checkVersion();
  signedIn.then(() => maybeShowIntro({ cfg, api })); // first-run walkthrough (once), after Sign in with publik
  setInterval(refresh, 4000);
  setInterval(loadBurn, 60_000);
  setInterval(loadSnap, 60_000);
  setInterval(checkVersion, 30000);
})();
