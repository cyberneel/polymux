// Friday drawing over Polymux (task-830). In the FridayOS hub a Friday chat floats over this page; on each
// turn the hub asks for the visible controls ({hub:'screen?'} -> {hub:'screen', items:[{id,label}]}) and
// relays Friday's marks back ({hub:'draw', steps}). Steps are data, never code: captions are text.
// ponytail: a JS copy of indrajaal's src/friday/drawLayer.ts (itself a copy of the Friday PWA's dl*);
// share one file if a fourth client needs it.

const SEL = 'button,a[href],input:not([type=hidden]),select,textarea,[role=button],[role=tab],[data-fid]';
const LAYER = 'pm-drawlayer';
const st = { marks: [], seq: 0, timer: 0, wait: null, n: 0 };

const label = (e) => (e.getAttribute('aria-label') || e.title || e.placeholder || e.textContent || e.value || '')
  .trim().replace(/\s+/g, ' ').slice(0, 40);

function shown(e) {
  const r = e.getBoundingClientRect();
  if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) return false;
  const cs = getComputedStyle(e);
  return cs.visibility !== 'hidden' && +cs.opacity > 0.05;
}

/** The visible controls, [{id, label}]; ones with no id get a data-fid for this page's life. Also clears old marks. */
export function screenList() {
  clearDraw();
  const out = [], seen = new Set();
  for (const e of document.querySelectorAll(SEL)) {
    if (out.length >= 40) break;
    if (e.closest('#' + LAYER) || !shown(e)) continue;
    const l = label(e);
    if (!l && !e.id) continue;
    let id = e.id || e.dataset.fid;
    if (!id) { id = 'e' + ++st.n; e.dataset.fid = id; }
    if (!seen.has(id)) { seen.add(id); out.push({ id, label: l }); }
  }
  return out;
}

function find(at) {
  if (typeof at !== 'string' || !at.trim()) return null;
  const a = at.trim();
  const byId = document.getElementById(a) || document.querySelector('[data-fid="' + CSS.escape(a) + '"]');
  if (byId && shown(byId)) return byId;
  const want = a.toLowerCase();
  const vis = [...document.querySelectorAll(SEL)].filter((e) => !e.closest('#' + LAYER) && shown(e));
  return vis.find((e) => label(e).toLowerCase() === want) || vis.find((e) => label(e).toLowerCase().includes(want)) || null;
}

function rect(at) {
  if (Array.isArray(at) && at.length >= 2) return { x: +at[0] * innerWidth || 0, y: +at[1] * innerHeight || 0, w: 0, h: 0 };
  const e = find(at);
  if (!e) return null;
  const r = e.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
}

function layer() {
  let L = document.getElementById(LAYER);
  if (L) return L;
  L = document.createElement('div');
  L.id = LAYER;
  L.style.cssText = 'position:fixed;inset:0;z-index:2147483000;pointer-events:none';
  const P = '#' + LAYER;
  L.innerHTML = '<style>' + P + ' .ink{fill:none;stroke:var(--accent,var(--fg));stroke-width:3;stroke-linecap:round;stroke-linejoin:round}' +
    P + ' .new{stroke-dasharray:1;stroke-dashoffset:1;animation:pmInk .55s ease-out forwards}@keyframes pmInk{to{stroke-dashoffset:0}}' +
    '@media (prefers-reduced-motion:reduce){' + P + ' .new{animation:none;stroke-dashoffset:0}}' +
    P + ' .cap{position:absolute;max-width:min(260px,72vw);background:var(--surface,var(--bg));color:var(--fg);border:1.5px solid var(--accent,var(--fg));border-radius:10px;padding:7px 10px;font:500 13px/1.35 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.25)}</style>' +
    '<svg aria-hidden="true" style="position:absolute;inset:0;width:100%;height:100%;overflow:visible"></svg><div class="caps" role="status"></div>';
  document.body.appendChild(L);
  return L;
}

const f1 = (v) => v.toFixed(1);

function paint(anim) {
  const L = layer(), W = innerWidth, H = innerHeight, caps = L.querySelector('.caps');
  let ink = '', holes = '';
  caps.replaceChildren();
  for (const m of st.marks) {
    const s = m.s;
    let r = null;
    const pth = (d) => '<path pathLength="1" class="ink' + (anim && m.fresh ? ' new' : '') + '" d="' + d + '"/>';
    if (s.mark === 'line') {
      const p = (Array.isArray(s.points) ? s.points : []).filter(Array.isArray).map((q) => [(+q[0] || 0) * W, (+q[1] || 0) * H]);
      if (p.length < 2) continue;
      ink += pth('M' + p.map((q) => f1(q[0]) + ',' + f1(q[1])).join('L'));
      r = { x: p[p.length - 1][0], y: p[p.length - 1][1], w: 0, h: 0 };
    } else {
      r = rect(s.at);
      if (!r) continue;
      const rx = Math.max(r.w / 2 + 10, 18), ry = Math.max(r.h / 2 + 8, 16);
      if (s.mark === 'ring')
        ink += pth('M' + f1(r.x + rx) + ',' + f1(r.y) + 'A' + f1(rx) + ',' + f1(ry) + ' 0 1 1 ' + f1(r.x - rx) + ',' + f1(r.y) + 'A' + f1(rx) + ',' + f1(ry) + ' 0 1 1 ' + f1(r.x + rx) + ',' + f1(r.y - 0.1));
      else if (s.mark === 'spot') {
        const box = 'x="' + f1(r.x - rx) + '" y="' + f1(r.y - ry) + '" width="' + f1(2 * rx) + '" height="' + f1(2 * ry) + '" rx="12"';
        holes += '<rect ' + box + ' fill="#000"/>';
        ink += '<rect ' + box + ' class="ink" opacity=".6"/>';
      } else if (s.mark === 'arrow') {
        const sx = r.x + (r.x > W / 2 ? -1 : 1) * Math.min(150, W * 0.3), sy = r.y + (r.y > H / 2 ? -1 : 1) * Math.min(110, H * 0.2);
        const dx = r.x - sx, dy = r.y - sy, len = Math.hypot(dx, dy) || 1, ux = dx / len, uy = dy / len;
        const ex = r.x - ux * (Math.min(rx, ry) + 4), ey = r.y - uy * (Math.min(rx, ry) + 4);
        const cx = (sx + ex) / 2 - uy * len * 0.22, cy = (sy + ey) / 2 + ux * len * 0.22, a = Math.atan2(ey - cy, ex - cx);
        const h = (t) => f1(ex - 12 * Math.cos(a + t)) + ',' + f1(ey - 12 * Math.sin(a + t));
        ink += pth('M' + f1(sx) + ',' + f1(sy) + 'Q' + f1(cx) + ',' + f1(cy) + ' ' + f1(ex) + ',' + f1(ey) + 'M' + h(0.5) + 'L' + f1(ex) + ',' + f1(ey) + 'L' + h(-0.5));
      }
    }
    if (s.text) {
      const below = r.y + r.h / 2 + 70 < H, x = Math.max(8, Math.min(W - 268, r.x - 120));
      const y = below ? r.y + Math.max(r.h / 2 + 12, 22) : r.y - Math.max(r.h / 2 + 12, 22) - 44;
      const c = document.createElement('div');
      c.className = 'cap';
      c.style.left = f1(x) + 'px';
      c.style.top = f1(Math.max(8, y)) + 'px';
      c.textContent = String(s.text).slice(0, 200);
      caps.appendChild(c);
    }
  }
  const dim = holes ? '<mask id="pmdm"><rect width="100%" height="100%" fill="#fff"/>' + holes + '</mask><rect width="100%" height="100%" fill="#000" opacity=".42" mask="url(#pmdm)"/>' : '';
  L.querySelector('svg').innerHTML = dim + ink;
  const put = []; // captions on nearby controls stack instead of covering each other
  for (const c of caps.children) {
    let r = c.getBoundingClientRect(), p;
    while ((p = put.find((q) => r.left < q.right && q.left < r.right && r.top < q.bottom && q.top < r.bottom))) {
      c.style.top = f1(p.bottom + 6) + 'px';
      r = c.getBoundingClientRect();
    }
    put.push(r);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tap(at) {
  return new Promise((res) => {
    const done = () => { document.removeEventListener('click', on, true); clearTimeout(t); if (st.wait === done) st.wait = null; res(); };
    const on = (e) => { const x = find(at); if (x && x.contains(e.target)) setTimeout(done, 350); }; // let the app react first
    document.addEventListener('click', on, true);
    const t = setTimeout(done, 120000);
    st.wait = done;
  });
}

/** Plays a `draw` event's steps in order; a `tap` step waits for the user's tap on it. */
export async function drawSteps(ev) {
  const seq = ++st.seq;
  st.wait?.();
  clearTimeout(st.timer);
  layer();
  let afterTap = false;
  for (const s of (Array.isArray(ev.steps) ? ev.steps : []).slice(0, 24)) {
    if (seq !== st.seq) return;
    if (!s || typeof s !== 'object') continue;
    if (s.mark === 'clear') { st.marks = []; paint(false); continue; }
    if (typeof s.at === 'string' && s.mark !== 'line') for (let i = 0; i < (afterTap ? 40 : 12) && !find(s.at) && seq === st.seq; i++) await sleep(250); // the page may still be changing
    if (seq !== st.seq) return;
    st.marks.forEach((m) => (m.fresh = false));
    st.marks.push({ s, fresh: true });
    paint(true);
    if (s.tap && typeof s.at === 'string' && find(s.at)) {
      await tap(s.at);
      if (seq !== st.seq) return;
      st.marks = [];
      paint(false);
      afterTap = true;
    } else {
      await sleep(650);
      afterTap = false;
    }
  }
  if (seq === st.seq) st.timer = setTimeout(clearDraw, st.marks.length ? 12000 : 2000);
}

export function clearDraw() {
  st.seq++;
  clearTimeout(st.timer);
  st.wait?.();
  st.marks = [];
  document.getElementById(LAYER)?.remove();
}

let raf = 0;
const redraw = () => { if (!st.marks.length || raf) return; raf = requestAnimationFrame(() => { raf = 0; paint(false); }); };
addEventListener('scroll', redraw, true);
addEventListener('resize', redraw);
addEventListener('keydown', (e) => { if (e.key === 'Escape' && st.marks.length) clearDraw(); });

// Only the hub that said hello (frame-ancestors decides who can frame us) may ask or draw.
let hubAt = '', ctx = {};
// To the hub that said hello; false when there's none (not framed, or not yet).
export function toHub(msg) { if (!hubAt) return false; parent.postMessage(msg, hubAt); return true; }
// task-842: the Friday thread this page is about ({conv}, the open session's; {} for none), so the hub's ⌥A opens it.
export function hubCtx(c) { if (JSON.stringify(c) === JSON.stringify(ctx)) return; ctx = c; toHub({ hub: 'ctx', ...ctx }); }
// ux-audit-2 W08: the page this tab is on, so the workspace's tab title and reload follow the open session.
export function hubWhere() { toHub({ hub: 'where', title: document.title, url: location.href }); }
if (parent !== window) addEventListener('message', (e) => {
  const d = e.source === parent && e.data;
  if (!d) return;
  if (d.hub === 'hello') {
    hubAt = e.origin; toHub({ hub: 'ctx', ...ctx }); hubWhere();
    document.documentElement.setAttribute('data-inhub', ''); // the workspace owns sign-out and light/dark (styles.css)
  }
  if (e.origin !== hubAt) return;
  if (d.hub === 'screen?') parent.postMessage({ hub: 'screen', items: screenList() }, hubAt);
  else if (d.hub === 'draw') drawSteps(d);
});
