// ⌘K / ⌥K palette (task-797), the same keys as indrajaal's: jump to a Deep Session or run a command.
// Each page passes its own item list; dialogs.js gives the modal its focus trap and Esc.
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** items(): [{ label, meta?, keys?, run }] — sessions first, then commands. */
export function installPalette(items) {
  // Capture phase on window, so the terminal never types it. ⌥K by physical key: a Mac's ⌥K is "˚".
  addEventListener('keydown', (e) => {
    const k = e.code === 'KeyK' && !e.shiftKey && ((e.metaKey && !e.ctrlKey && !e.altKey) || (e.altKey && !e.ctrlKey && !e.metaKey));
    if (!k || document.querySelector('.palette')) return;
    e.preventDefault(); e.stopImmediatePropagation();
    open(items);
  }, true);
}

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
