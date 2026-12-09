// ⌘K / ⌥K palette (task-797), the same keys as indrajaal's: jump to a Deep Session or run a command.
// Each page passes its own item list; dialogs.js gives the modal its focus trap and Esc.
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** items(): [{ label, meta?, keys?, run }] — sessions first, then commands. */
export function installPalette(items) {
  // Capture phase on window, so the terminal never types it. ⌥K by physical key: a Mac's ⌥K is "˚".
  // ponytail: Ctrl+K too, so the terminal loses kill-line (Ctrl+U still clears the line); people expect Ctrl+K here.
  addEventListener('keydown', (e) => {
    const mods = [e.metaKey, e.ctrlKey, e.altKey].filter(Boolean).length;
    const k = e.code === 'KeyK' && !e.shiftKey && mods === 1;
    if (!k || document.querySelector('.palette')) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (hubAt) parent.postMessage({ hub: 'palette' }, hubAt); else open(items);
  }, true);
  // In the FridayOS hub ⌘K is the hub's palette, one search over every app (task-799): it asks each app for its
  // hits ({hub:'find'}) and a pick runs one here ({hub:'pick'}, same n).
  let found = { n: -1, items: [] };
  addEventListener('message', async (e) => {
    if (e.source !== parent || parent === window) return;
    const d = e.data || {};
    if (d.hub === 'hello') hubAt = e.origin;
    if (e.origin !== hubAt) return;
    if (d.hub === 'find' && typeof d.q === 'string') {
      const q = d.q.trim().toLowerCase().slice(0, 200), all = await items();
      found = { n: d.n, items: all.filter((i) => `${i.label} ${i.meta || ''}`.toLowerCase().includes(q)).slice(0, 8) };
      parent.postMessage({ hub: 'found', n: d.n, items: found.items.map((i) => ({ label: i.label, sub: i.meta || '' })) }, hubAt);
    }
    if (d.hub === 'pick' && found.n === d.n) found.items[d.i]?.run();
  });
}
let hubAt = '';

async function open(items) {
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal palette" style="max-width:520px">
    <h2 hidden>Go to</h2>
    <input aria-label="Search Deep Sessions and commands" placeholder="Go to a Deep Session or run a command…" spellcheck="false" autocomplete="off" />
    <div class="seed-list" role="listbox"></div>
  </div>`;
  document.body.appendChild(bg);
  const input = bg.querySelector('input'), list = bg.querySelector('.seed-list');
  const close = () => bg.remove();
  bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
  input.focus();
  const all = await items();
  let shown = [], at = 0;
  const draw = () => {
    const q = input.value.trim().toLowerCase();
    shown = all.filter((i) => `${i.label} ${i.meta || ''}`.toLowerCase().includes(q));
    at = Math.min(at, Math.max(shown.length - 1, 0));
    list.innerHTML = shown.map((i, n) => `<div class="seed-item${n === at ? ' on' : ''}" role="option" aria-selected="${n === at}" data-n="${n}">
      <span class="seed-item-main"><span class="seed-item-title">${esc(i.label)}</span>${i.meta ? `<span class="seed-item-meta faint">${esc(i.meta)}</span>` : ''}</span>
      ${i.keys ? `<kbd style="margin-left:auto">${esc(i.keys)}</kbd>` : ''}</div>`).join('')
      || '<div class="faint" style="padding:8px">Nothing matches.</div>';
    list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  };
  const pick = (i) => { if (!i) return; close(); i.run(); };
  input.addEventListener('input', () => { at = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); at = (at + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % (shown.length || 1); draw(); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(shown[at]); }
  });
  list.addEventListener('click', (e) => pick(shown[e.target.closest('[data-n]')?.dataset.n]));
  draw();
}
