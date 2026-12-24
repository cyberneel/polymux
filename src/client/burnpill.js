// Shared ccburn quick-view pill (top bar) for the dashboard and terminal pages.
// Each page owns its own fetch loop; this module owns the rendering + popover so
// the two can't drift.
import { scale } from './look.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pctOf = (l) => (l ? Math.round((l.utilization || 0) * 100) : null);
// ccburn status strings are e.g. "behind_pace" / "on_pace" / "ahead_of_pace" —
// match by keyword so a wording change doesn't break it.
const paceRank = (st) => (/ahead/.test(st || '') ? 2 : /behind/.test(st || '') ? 0 : 1);
const burnCls = (l) => { if (!l) return ''; const p = (l.utilization || 0) * 100; return p >= 90 ? 'burn-crit' : /ahead/.test(l.status || '') ? 'burn-warn' : 'burn-ok'; };

export async function fetchBurn() {
  try { const r = await fetch('/api/burn'); if (r.ok) return await r.json(); } catch { /* */ }
  return null;
}

const usd = (micros) => `$${(Number(micros) / 1e6).toFixed(2)}`;
// Publik wallet balance as one more pill segment (alone when there's no Claude plan to show).
const publikSeg = (b) => (b?.publik?.balance_micros != null ? `<span class="bp-seg" title="Publik balance">${usd(b.publik.balance_micros)}</span>` : '');

export function renderBurnPill(btn, burn) {
  if (!btn) return;
  const pk = publikSeg(burn);
  if (!burn || (!burn.available && !pk)) { btn.style.display = 'none'; return; }
  if (!burn.available) { btn.innerHTML = pk; btn.title = 'Publik balance. Tap for detail.'; btn.style.display = ''; return; }
  const s = burn.limits?.session, w = burn.limits?.weekly;
  const scoped = burn.scopedWeekly || []; // model-scoped weeklies (e.g. Fable, cap = ½ overall)
  // Wrapped in .bp-scoped so the face can drop these on narrow screens (they'd
  // overflow the top bar); the popover still lists them. display:contents keeps
  // the inner spans as flex items on desktop.
  const scSegs = scoped.map((x) => `<span class="bp-scoped"><span class="bp-sep">/</span><span class="bp-seg ${burnCls(x)}" title="${esc(x.model)} weekly">${pctOf(x) ?? '–'}%</span></span>`).join('');
  btn.innerHTML = `${paceEmoji(overallPace(burn))}<span class="bp-seg ${burnCls(s)}">${pctOf(s) ?? '–'}%</span><span class="bp-sep">/</span><span class="bp-seg ${burnCls(w)}">${pctOf(w) ?? '–'}%</span>${scSegs}${pk && `<span class="bp-sep">/</span>${pk}`}`;
  btn.title = `Session ${pctOf(s)}%, weekly ${pctOf(w)}%${scoped.map((x) => `, ${x.model} ${pctOf(x)}%`).join('')} used${pk ? `, Publik ${usd(burn.publik.balance_micros)} left` : ''}. Tap for detail.`;
  btn.style.display = '';
}

// Pace marker: an amber dot only when burning ahead of pace (a heads-up); nothing otherwise.
export const paceEmoji = (st) => paceRank(st) === 2 ? '<span class="pace-dot"></span>' : '';
// Pill marker = the 5h SESSION pace (what ccburn headlines and what the popover's
// session row shows), but escalate if ANY window is actually ahead of pace
// so a real over-burn still surfaces. (Avoids a barely-started weekly at "on_pace"
// flipping the pill while your session is chill.)
export function overallPace(burn) {
  const L = burn?.limits || {};
  const all = [L.session?.status, L.weekly?.status, L.monthly?.status, ...(burn?.scopedWeekly || []).map((s) => s.status)].filter(Boolean);
  return all.find((s) => /ahead/.test(s)) || L.session?.status || all[0] || 'behind_pace';
}

function detailHtml(b) {
  const lim = b.limits || {};
  const card = (name, l) => {
    if (!l) return '';
    const pct = (l.utilization || 0) * 100;
    const resets = l.resets_in_minutes != null ? `${l.resets_in_minutes}m` : l.resets_in_hours != null ? `${l.resets_in_hours.toFixed(0)}h` : '—';
    return `<div class="limit"><div class="limit-top"><span>${name}</span><span>${paceEmoji(l.status)} ${pct.toFixed(0)}%</span></div>
      <div class="limit-bar"><div class="limit-fill" style="width:${Math.min(100, pct)}%"></div></div>
      <div class="faint">resets in ${resets}, budget pace ${((l.budget_pace || 0) * 100).toFixed(0)}%</div></div>`;
  };
  const br = b.burn_rate;
  const pk = b.publik;
  const publik = !pk ? '' : pk.error ? `<div class="burn-pop-title">Publik</div><div class="faint">${esc(pk.error)}</div>`
    : `<div class="burn-pop-title">Publik</div><div class="limit"><div class="limit-top"><span>Balance</span><span>${usd(pk.balance_micros)}</span></div>
      <div class="faint">${pk.spent_today_micros != null ? `today ${usd(pk.spent_today_micros)}${pk.daily_cap_micros ? ` of ${usd(pk.daily_cap_micros)} cap` : ''}` : ''}${pk.week_used_micros != null ? `, this week ${usd(pk.week_used_micros)}` : ''}</div>
      ${pk.top_up_url ? `<a href="${esc(pk.top_up_url)}" target="_blank" rel="noopener">Top up</a>` : ''}
      ${b.auto?.auto ? `<label class="faint" title="Publik bills per turn, so sessions only move to it when this is on."><input type="checkbox" data-auto-publik${b.auto.publik ? ' checked' : ''}> Continue on Publik when a plan runs out</label>` : ''}</div>`;
  if (!b.available) return publik;
  return `${publik}<div class="burn-pop-title">Plan limits</div>
    ${card('Session (5h)', lim.session)}${card('Weekly', lim.weekly)}${(b.scopedWeekly || []).map((s) => card(`${esc(s.model)} weekly <span class="faint">(½ cap)</span>`, s)).join('')}${lim.monthly ? card('Monthly', lim.monthly) : ''}
    ${br ? `<div class="faint" style="margin-top:2px">${paceEmoji(b.limits?.[br.limit]?.status)} burn ${Number(br.percent_per_hour).toFixed(1)}%/h (${esc(br.trend || '')})${br.estimated_minutes_to_100 ? `, ~${Math.round(br.estimated_minutes_to_100 / 60 * 10) / 10}h to 100%` : ''}</div>` : ''}
    ${b.recommendation ? `<div class="faint">${esc(String(b.recommendation).replace(/_/g, ' '))}</div>` : ''}`;
}

// Toggle the detail popover under `btn`. `refresh` (optional) is an async fn that
// returns fresh burn data to re-render the open popover with.
export async function openBurnPopover(btn, burn, refresh) {
  const open = document.getElementById('burn-pop');
  if (open) { open.remove(); return; }
  const p = document.createElement('div');
  p.id = 'burn-pop'; p.className = 'burn-pop';
  p.innerHTML = burn && (burn.available || burn.publik) ? detailHtml(burn) : '<div class="faint">ccburn unavailable</div>';
  const r = btn.getBoundingClientRect();
  p.style.top = `${(r.bottom + 6) / scale}px`; // it is zoomed with the look's text size, its button's box is not
  if (window.matchMedia('(max-width: 700px)').matches) {
    // Narrow screens: center under the bar + clamp to viewport (anchoring to the
    // button's edge overflows off-screen).
    p.style.left = '50%';
    p.style.right = 'auto';
    p.style.transform = 'translateX(-50%)';
    p.style.width = 'min(340px, calc(100vw / var(--zoom, 1) - 16px))';
  } else {
    p.style.right = `${Math.max(8, window.innerWidth - r.right) / scale}px`;
  }
  document.body.appendChild(p);
  p.addEventListener('click', (e) => { if (e.target.closest('label')) e.stopPropagation(); }); // keep it open on the toggle
  p.addEventListener('change', (e) => {
    const box = e.target.closest('[data-auto-publik]');
    if (box) fetch('/api/auto-continue', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ publik: box.checked }) }).catch(() => { box.checked = !box.checked; });
  });
  setTimeout(() => document.addEventListener('click', function h() { p.remove(); document.removeEventListener('click', h); }, { once: true }), 0);
  if (refresh) {
    const fresh = await refresh();
    const still = document.getElementById('burn-pop');
    if (still && fresh && (fresh.available || fresh.publik)) still.innerHTML = detailHtml(fresh);
  }
}
