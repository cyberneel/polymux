// Friday's look on a Polymux page, shared by the dashboard and the terminal page: colours, text size and motion.
// It is stored data a model may have written, so only #rrggbb colours and numbers in range get past the checks here.
// Each change fires a `look` event on the window, for what CSS can't reach (the terminals, terminal.js).
const LOOK_VARS = { bg: '--bg', surface: '--surface', text: '--fg', muted: '--muted', border: '--hair', accent: '--accent' };
const okPalette = (p) => !!p && Object.keys(LOOK_VARS).every((k) => typeof p[k] === 'string' && /^#[0-9a-f]{6}$/i.test(p[k]));
const root = globalThis.document?.documentElement; // none under node --test
const changed = () => dispatchEvent(new Event('look'));

export let scale = 1, still = false; // the text size and "no motion" now in force

// Inside the FridayOS hub: the hub passes on Friday's look (LookMsg v1, friday design 4.4). Its mode holds for this
// page only (the saved pick stays); its colours apply when the user has their own palette, over either look.
// Radius, font and density stay Polymux's own (Bold or Soft). Only the parent counts; frame-ancestors decides who.
if (root && parent !== window) addEventListener('message', (e) => {
  const d = e.data, c = d && d.colors, S = root.style;
  if (e.source !== parent || !d || d.hub !== 'look' || d.v !== 1 || (d.mode !== 'light' && d.mode !== 'dark')) return;
  root.dataset.theme = d.mode;
  root.toggleAttribute('data-clear', !!d.wallpaper); // the hub paints Friday's wallpaper behind every app (task-831)
  Object.values(LOOK_VARS).concat('--look-accent').forEach((v) => S.removeProperty(v));
  if (okPalette(c)) {
    for (const k in LOOK_VARS) S.setProperty(LOOK_VARS[k], c[k]);
    S.setProperty('--look-accent', c.accent); // Bold's black top bar too
  }
  // In the workspace Friday's style wins for this page (the saved pick stays), and its text size and motion follow (A04/A05).
  if (d.style === 'bold') delete root.dataset.look; else if (d.style === 'soft') root.dataset.look = 'soft';
  paintAccess(d.access);
  changed();
});
// The last size and motion, so the page starts at them (the palette's cache is read in the page heads).
else if (root) paintAccess(JSON.parse(localStorage.getItem('ccdeck.ownaccess') || 'null'));

// Friday's text size and motion (A04). Polymux sizes in px, so zoom scales the page (on the terminal page only what's
// around the terminal: styles.css); "none" stops movement.
function paintAccess(a) {
  const k = Number(a?.scale);
  scale = k >= 0.85 && k <= 2 ? k : 1;
  still = a?.motion === 'none';
  root.style.zoom = scale === 1 ? '' : String(scale);
  if (scale === 1) root.style.removeProperty('--zoom'); else root.style.setProperty('--zoom', String(scale));
  if (still) root.dataset.motion = 'none'; else delete root.dataset.motion;
}
// Outside the hub: the user's own Friday palette (task-832), pushed here with Friday's cred sync. Cached as CSS
// so the page heads paint it before the first frame; inside the hub its message does this instead.
function paintOwn(c) {
  const decl = (p) => Object.entries(LOOK_VARS).map(([k, v]) => `${v}:${p[k]}!important`).concat(`--look-accent:${c.dark.accent}!important`).join(';');
  const css = okPalette(c?.light) && okPalette(c?.dark)
    ? `:root{${decl(c.light)}}:root[data-theme=dark]{${decl(c.dark)}}@media (prefers-color-scheme:dark){:root:not([data-theme=light]){${decl(c.dark)}}}` : '';
  localStorage.setItem('ccdeck.owncss', css);
  let s = document.getElementById('own-look');
  if (!css) return s?.remove();
  s ??= document.head.appendChild(Object.assign(document.createElement('style'), { id: 'own-look' }));
  s.textContent = css;
}
// Friday's look for this page, from the config at load and from every session poll after.
let ownSeen;
export function followOwn(r) {
  if (parent !== window || !('ownLook' in r)) return; // in the hub, or a server from before it sent this
  const k = JSON.stringify([r.ownLook, r.ownAccess]);
  if (k === ownSeen) return;
  ownSeen = k;
  paintOwn(r.ownLook);
  paintAccess(r.ownAccess);
  localStorage.setItem('ccdeck.ownaccess', JSON.stringify(r.ownAccess ?? null));
  changed();
}

// ---- the terminal's own colours ----
// FridayOS dark palette: with no look of the user's own the terminal stays black, in light mode too.
export const TERM_THEME = {
  background: '#000000', foreground: '#ffffff', cursor: '#ffffff', selectionBackground: '#333333',
  black: '#000000', brightBlack: '#6a6a6a', red: '#e5243b', brightRed: '#e5243b',
  green: '#4cc276', brightGreen: '#4cc276', yellow: '#e0a32e', brightYellow: '#e0a32e',
  blue: '#6ea8fe', brightBlue: '#6ea8fe', magenta: '#c099ff', brightMagenta: '#c099ff',
  cyan: '#5fd3d3', brightCyan: '#5fd3d3', white: '#e6edf3', brightWhite: '#ffffff',
};
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => `#${rgb(a).map((v, i) => Math.round(v + (rgb(b)[i] - v) * t).toString(16).padStart(2, '0')).join('')}`;
const lum = (h) => { const [r, g, b] = rgb(h).map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

// The palette this page is painted in, when it is the user's own; else null.
export function pagePalette() {
  if (!document.getElementById('own-look') && !root.style.getPropertyValue('--bg')) return null;
  const cs = getComputedStyle(root);
  const p = Object.fromEntries(Object.entries(LOOK_VARS).map(([k, v]) => [k, cs.getPropertyValue(v).trim()]));
  return okPalette(p) ? p : null;
}
// Palette -> xterm options. Programs pick their colours for a black terminal, so on any other ground xterm keeps every
// colour, theirs included, readable against what's behind it (minimumContrastRatio).
// ponytail: high contrast has no field of its own, it arrives as muted text at 7:1; send one if a palette trips this by itself.
export function termLook(p) {
  if (!okPalette(p)) return { theme: TERM_THEME, minimumContrastRatio: 1 };
  return {
    theme: { ...TERM_THEME, background: p.bg, foreground: p.text, cursor: p.text, cursorAccent: p.bg, selectionBackground: mix(p.bg, p.text, 0.2) },
    minimumContrastRatio: ratio(p.muted, p.bg) >= 7 ? 7 : 4.5,
  };
}
