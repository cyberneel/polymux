// Shared "New Claude session" modal used by both the dashboard and the terminal
// sidebar, so the two can't drift. Caller supplies:
//   api      - fetch helper: api(path, opts) -> parsed JSON (throws on error)
//   cfg      - /api/config result ({ roots, home, launchCommand })
//   onCreated(name) - what to do once a session is launched (navigate / switch)
import { SEED_FIELD_HTML, wireSeedSection } from './seedpicker.js';
import { openPublikGate } from './publikgate.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function openNewModal({ api, cfg = {}, onCreated }) {
  let currentPath = (cfg.roots && cfg.roots[0]) || cfg.home || '/';
  const providers = (cfg.providers && cfg.providers.length) ? cfg.providers : [{ kind: 'claude', label: 'Claude' }];
  // The CLI picker lists the connected engines, then the plain kinds (Shell and Neovim on this host,
  // no AI); the line under it says which login that CLI will use (logins are managed on the account page).
  const PLAIN = [
    { kind: 'shell', label: 'Shell (no AI)', line: 'A plain shell in this folder, for quick manual work. No AI runs in it.', btn: 'Open shell' },
    { kind: 'nvim', label: 'Neovim (no AI)', line: 'Neovim in this folder with your config and plugins. :q drops you to a shell. No AI runs in it.', btn: 'Open Neovim' },
  ];
  const plain = (kind) => PLAIN.find((p) => p.kind === kind);
  const signinLine = (kind) => {
    if (plain(kind)) return plain(kind).line;
    const p = providers.find((x) => x.kind === kind) || providers[0];
    // Publik can set itself up ("Use Publik models"): no key to paste.
    if (p.gate === 'setup') return `${esc(p.label)}: no key needed. <a href="#" data-gate>Use Publik models</a>`;
    const change = p.gate === 'own_key' ? ` <a href="#" data-gate>Use my own key</a>` : p.gate === 'change' ? ` <a href="#" data-gate>Use Publik models</a>` : '';
    if (!('signin' in p)) return ''; // an older server that doesn't report logins
    if (p.signin === 'account') return `${esc(p.label)}: signed in through your account${change}`;
    if (p.signin === 'deck') return `${esc(p.label)}: signed in on this deck${change}`;
    return `${esc(p.label)}: no login found here` + (cfg.account_url
      ? `. <a href="${esc(cfg.account_url)}" target="_blank" rel="noopener">Connect it on your account page</a>` : '');
  };
  const cliField = `<div class="field"><label for="cli-mode">CLI</label><select id="cli-mode">${[...providers, ...PLAIN].map((p) => `<option value="${esc(p.kind)}">${esc(p.label)}</option>`).join('')}</select>
        <div class="faint" id="cli-signin" style="margin-top:6px">${signinLine(providers[0].kind)}</div></div>
      <div class="field" id="model-field" hidden><label for="cli-model">Model</label><select id="cli-model"></select></div>`;
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  bg.innerHTML = `
    <div class="modal">
      <h2>New Deep Session</h2>
      ${cliField}
      <div class="field">
        <label for="dir-input">Directory</label>
        <input id="dir-input" value="${esc(currentPath)}" spellcheck="false" />
        <div class="browser" id="browser"></div>
        <div class="mkdir-row">
          <input id="mkdir-name" aria-label="New folder name" placeholder="new-folder-name" spellcheck="false" autocapitalize="off" autocomplete="off" />
          <button type="button" id="mkdir-btn">Create folder here</button>
        </div>
      </div>
      <div class="field">
        <label for="title-input">Title <span class="faint">(optional)</span></label>
        <input id="title-input" placeholder="defaults to the folder name" spellcheck="false" />
      </div>
      <div class="field" data-ai>
        <label for="browser-mode">Browser access <span class="faint">(optional)</span></label>
        <select id="browser-mode">
          <option value="">None</option>
          <option value="1">Attach a logged-in Chrome (CDP)</option>
        </select>
      </div>
      <div data-ai>${SEED_FIELD_HTML}</div>
      <div class="error" id="modal-error"></div>
      <div class="modal-actions">
        <button id="cancel-btn">Cancel</button>
        <button class="primary" id="launch-btn">Launch ${esc(cfg.launchCommand || 'claude')}</button>
      </div>
    </div>`;
  document.body.appendChild(bg);

  const dirInput = bg.querySelector('#dir-input');
  const browser = bg.querySelector('#browser');
  const errEl = bg.querySelector('#modal-error');

  async function browse(path) {
    try {
      const { path: abs, dirs } = await api(`/api/fs?path=${encodeURIComponent(path)}`);
      currentPath = abs;
      dirInput.value = abs;
      const parent = abs.split('/').slice(0, -1).join('/') || '/';
      browser.innerHTML =
        `<div class="row up" data-path="${esc(parent)}">..</div>` +
        dirs.map((d) => `<div class="row" data-path="${esc(d.path)}">${esc(d.name)}/</div>`).join('');
      browser.querySelectorAll('.row').forEach((r) => r.addEventListener('click', () => browse(r.dataset.path)));
    } catch (e) {
      errEl.textContent = e.message;
    }
  }
  browse(currentPath);
  dirInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') browse(dirInput.value); });

  // Create a new subfolder under the current path, then navigate into it.
  const mkdirName = bg.querySelector('#mkdir-name');
  async function createFolder() {
    const name = mkdirName.value.trim();
    if (!name) { mkdirName.focus(); return; }
    errEl.textContent = '';
    try {
      const { created } = await api('/api/fs', { method: 'POST', body: JSON.stringify({ parent: currentPath, name }) });
      mkdirName.value = '';
      await browse(created);
      bg.querySelector('#title-input').focus();
    } catch (e) { errEl.textContent = e.message; }
  }
  bg.querySelector('#mkdir-btn').addEventListener('click', createFolder);
  mkdirName.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); createFolder(); } });

  // A provider with tiers (Publik: balanced/fast/smart, first = default) shows a Model select.
  const showModels = (kind) => {
    const models = providers.find((x) => x.kind === kind)?.models || [];
    bg.querySelector('#model-field').hidden = !models.length;
    bg.querySelector('#cli-model').innerHTML = models.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('');
  };
  // Shell/Neovim: no browser, seed or model; the button says what it opens.
  const launchBtn = bg.querySelector('#launch-btn');
  const onKind = (kind) => {
    bg.querySelector('#cli-signin').innerHTML = signinLine(kind);
    showModels(kind);
    bg.querySelectorAll('[data-ai]').forEach((el) => { el.hidden = !!plain(kind); });
    launchBtn.textContent = plain(kind)?.btn || `Launch ${kind === providers[0].kind ? cfg.launchCommand || 'claude' : kind}`;
  };
  showModels(providers[0].kind);
  bg.querySelector('#cli-mode').addEventListener('change', (e) => onKind(e.target.value));
  // Publik's gate, then the line again from fresh /api/config.
  const setUpPublik = () => openPublikGate({ api, onDone: async () => {
    const fresh = await api('/api/config').catch(() => null);
    if (fresh?.providers?.length) providers.splice(0, providers.length, ...fresh.providers);
    bg.querySelector('#cli-signin').innerHTML = signinLine(bg.querySelector('#cli-mode').value);
  } });
  bg.querySelector('#cli-signin')?.addEventListener('click', (e) => { if (e.target.closest('[data-gate]')) { e.preventDefault(); setUpPublik(); } });

  const getSeed = wireSeedSection(bg);
  const close = () => bg.remove();
  bg.querySelector('#cancel-btn').addEventListener('click', close);
  bg.addEventListener('click', (e) => { if (e.target === bg) close(); });

  bg.querySelector('#launch-btn').addEventListener('click', async () => {
    errEl.textContent = '';
    const kind = bg.querySelector('#cli-mode').value;
    if (providers.find((p) => p.kind === kind)?.gate === 'setup') return setUpPublik();
    const btn = bg.querySelector('#launch-btn');
    const seed = plain(kind) ? null : getSeed();
    const orig = btn.textContent;
    btn.disabled = true;
    try {
      const title = bg.querySelector('#title-input').value;
      const browser = !plain(kind) && bg.querySelector('#browser-mode').value === '1';
      const model = bg.querySelector('#model-field:not([hidden]) select')?.value || undefined;
      let name;
      if (seed) {
        btn.textContent = seed.scope === 'summary' ? 'Generating context…' : 'Preparing…';
        ({ name } = await api('/api/handoff', {
          method: 'POST',
          body: JSON.stringify({ sources: seed.sources, scope: seed.scope, dest: 'new', targetDir: dirInput.value, title, browser }),
        }));
      } else {
        ({ name } = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ dir: dirInput.value, title, browser, kind, model }) }));
      }
      close();
      onCreated(name);
    } catch (e) {
      btn.disabled = false; btn.textContent = orig;
      errEl.textContent = e.message;
    }
  });
}

// Engines a session that ran out can continue on: the other connected ones (none while it moves on its own).
export const continueTargets = (s, providers) => (s?.outOfUsage && !s.switching && providers || []).filter((p) => p.kind !== (s.kind || 'claude') && p.gate !== 'setup');
// A session carried by another CLI while its own plan is out (swap.js): "On Codex until 3:00 pm".
const kindLabel = (k, providers) => (providers || []).find((p) => p.kind === k)?.label || k;
export const swapText = (s, providers) => (s?.swap ? `On ${kindLabel(s.kind, providers)}${s.swap.until ? ` until ${new Date(s.swap.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}` : '');
export const backText = (s, providers) => `Back to ${kindLabel(s.swap.from, providers)}`;
