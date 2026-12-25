import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { statfsSync } from 'node:fs';
import { stat, readdir, mkdir, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { getProvider, providerAvailable, DEFAULT_KIND, runsClaude } from './providers/index.js';
import { ensureSlot } from './slots.js'; // slots.js imports this file back; both only call each other at run time

const exec = promisify(execFile);

// All tmux commands target Polymux's dedicated socket (`-L <socket>`), so its
// sessions live on their own server — isolated from your personal tmux, and
// safe from "server exits when the last session closes" wiping everything.
export const TMUX_ARGS = ['-L', config.tmuxSocket];

// Run tmux with an argv array (never a shell string — no injection surface).
async function tmux(args) {
  try {
    const { stdout } = await exec('tmux', [...TMUX_ARGS, ...args], { maxBuffer: 4 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    // tmux exits non-zero with "no server running" when there are no sessions.
    const msg = (err.stderr || err.message || '').toString();
    // No tmux server yet (no sessions) surfaces in several phrasings.
    if (/no server running|no sessions|can.?t find|error connecting|no such file/i.test(msg)) return '';
    throw err;
  }
}

// Keep the dedicated server alive even with zero sessions, so removing the last
// session never tears the server (and everyone's sessions) down. Also advertise
// truecolor so Claude's 24-bit colors (diff backgrounds, highlights) pass through
// to xterm.js instead of being downsampled to 256. Server options reset when the
// server restarts, so this is (re)applied on startup and on create.
export async function initServer() {
  await tmux(['set-option', '-s', 'exit-empty', 'off']).catch(() => {});
  // Tell tmux the xterm-256color client supports RGB (24-bit) + OSC52 clipboard.
  await tmux(['set-option', '-as', 'terminal-features', ',xterm-256color:RGB:clipboard']).catch(() => {});
  await tmux(['set-option', '-g', 'default-terminal', 'tmux-256color']).catch(() => {});
  await tmux(['set-environment', '-g', 'COLORTERM', 'truecolor']).catch(() => {});
  // Copying in copy-mode emits an OSC52 sequence; the browser terminal turns that
  // into a system-clipboard write, so tmux selections sync to the device clipboard.
  await tmux(['set-option', '-g', 'set-clipboard', 'on']).catch(() => {});
  // Pass the browser tab's focus/blur through, so Neovim's autoread and gitsigns refresh on return.
  await tmux(['set-option', '-g', 'focus-events', 'on']).catch(() => {});
  // tmux's own right-click menus (Kill, Respawn, Split, Swap, switch session) change sessions behind
  // Polymux's back (2026-12-09: Respawn, next to Kill, wiped a session's CLI). Right-click on a pane
  // only goes to the app now, like left-click; the status line's menus go away.
  for (const k of ['MouseDown3Pane', 'M-MouseDown3Pane']) {
    await tmux(['bind-key', '-T', 'root', k, 'select-pane', '-t', '=', '\\;', 'send-keys', '-M']).catch(() => {});
  }
  for (const k of ['MouseDown3Status', 'MouseDown3StatusLeft', 'MouseDown3StatusRight']) {
    for (const m of ['', 'M-']) await tmux(['unbind-key', '-T', 'root', m + k]).catch(() => {});
  }
  await tmux(['unbind-key', '-T', 'root', 'MouseDown1Control9']).catch(() => {}); // tmux 3.7's border "Kill pane?" button
}

// Polymux color palette (kept in sync with src/client/styles.css).
const C = {
  barBg: '#000000', dim: '#a3a3a3', faint: '#5c5c5c', text: '#ffffff',
  accent: '#ffffff', accentInk: '#000000', border: '#262626', borderHi: '#5c5c5c',
};

// Theme a session's tmux status bar / selection to match the webapp.
async function styleSession(name) {
  const set = (k, v) => tmux(['set-option', '-t', name, k, v]).catch(() => {});
  const setw = (k, v) => tmux(['set-option', '-w', '-t', name, k, v]).catch(() => {});
  await set('status-style', `bg=${C.barBg},fg=${C.dim}`);
  await set('status-left', `#[fg=${C.accentInk},bg=${C.accent},bold] #{@ccdeck_title} #[fg=${C.faint},bg=${C.barBg}] `);
  await set('status-left-length', '40');
  await set('status-right', `#[fg=${C.faint}]%H:%M `);
  await set('message-style', `bg=${C.accent},fg=${C.accentInk}`);
  await set('mode-style', 'bg=#333333,fg=#ffffff'); // copy-mode selection
  await setw('window-status-current-style', `fg=${C.text},bg=${C.border},bold`);
  await setw('window-status-style', `fg=${C.dim},bg=${C.barBg}`);
  await setw('pane-active-border-style', `fg=${C.borderHi}`);
  await setw('pane-border-style', `fg=${C.border}`);
}

export function isManagedName(name) {
  return typeof name === 'string' && new RegExp(`^${config.prefix}[A-Za-z0-9]+$`).test(name);
}

function assertManaged(name) {
  if (!isManagedName(name)) {
    const e = new Error('Invalid or unmanaged session name');
    e.statusCode = 400;
    throw e;
  }
}

// Resolve a requested directory and ensure it lives under an allowed root.
export async function resolveAllowedDir(dir) {
  const abs = resolve(dir);
  const ok = config.roots.some((root) => abs === root || abs.startsWith(root + '/'));
  if (!ok) {
    const e = new Error(`Directory must be under: ${config.roots.join(', ')}`);
    e.statusCode = 400;
    throw e;
  }
  const s = await stat(abs).catch(() => null);
  if (!s || !s.isDirectory()) {
    const e = new Error('Directory does not exist');
    e.statusCode = 400;
    throw e;
  }
  return abs;
}

// tmux 3.7 prints a tab in -F output as "_", so fields are split on a printable marker.
const SEP = '|~|';
const FIELDS = [
  '#{session_name}',
  '#{session_attached}',
  '#{session_activity}',
  '#{session_created}',
  '#{@ccdeck_title}',
  '#{@ccdeck_dir}',
  '#{pane_current_command}',
  '#{@ccdeck_resume}',
  '#{pane_pid}',
  '#{@ccdeck_kind}',
  '#{@ccdeck_origin}',
  '#{pane_title}',
  '#{window_activity}', // last pane OUTPUT (session_activity only moves on client input)
  '#{@ccdeck_swap}', // on a stand-in CLI while its own plan is spent (swap.js)
  '#{@ccdeck_last}', // the conversation it last ran (rememberLive), kept past the CLI's exit
  '#{@ccdeck_exit}', // set by the launch line once the CLI quits (sendLaunch)
].join(SEP);

// The pane is back at its login shell: no CLI (or anything else) runs in it.
const isShell = (cmd) => /^-?(ba|z|da|fi)?sh$/.test(cmd);

export async function listSessions() {
  const out = await tmux(['list-sessions', '-F', FIELDS]);
  const sessions = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const [name, attached, activity, created, title, dir, paneCmd, resume, panePid, kind, origin, paneTitle, outAct, swap, last, exitMark] = line.split(SEP);
    if (!isManagedName(name)) continue;
    sessions.push({
      name,
      attached: Number(attached) - (offScreen.get(name)?.size || 0) > 0, // someone has it on screen
      // tmux activity/created are epoch seconds.
      lastActivity: Number(activity) * 1000 || null,
      created: Number(created) * 1000 || null,
      title: title || name.slice(config.prefix.length),
      dir: dir || '',
      paneCommand: paneCmd || '',
      resumedFrom: resume || null,
      panePid: Number(panePid) || null,
      kind: kind || DEFAULT_KIND, // which CLI (claude|codex); older sessions default to claude
      origin: origin || 'user',   // 'proactive' = Friday-created; older sessions default to user
      paneTitle: paneTitle || '', // Claude sets it to "<status glyph> <session name>"
      outputAt: Number(outAct) * 1000 || null, // the dashboard refetches a preview only when this moves
      swap: parseSwap(swap), // { from, main, at, until } while a stand-in CLI runs here
      lastLive: last || null,
      // Its CLI quit and the pane sits at the shell (the UI offers Relaunch). A session launched
      // before the exit mark existed counts once it's past its boot.
      exited: !getProvider(kind).plain && isShell(paneCmd) && (!!exitMark || Date.now() - Number(created) * 1000 > 30_000),
    });
  }
  sessions.sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
  return sessions;
}

function parseSwap(v) { try { return v ? JSON.parse(v) : null; } catch { return null; } }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A pane left scrolled up is in tmux copy-mode, where send-keys is read as scroll commands
// and never reaches the CLI. Leave the mode before typing (tmux errors when not in one).
const leaveCopyMode = (name) => tmux(['send-keys', '-t', name, '-X', 'cancel']).catch(() => {});

// Paste literal text into a managed pane and SUBMIT it. The settle delay is load-bearing:
// the CLI coalesces a fast multi-char burst into a "[Pasted text]" block, and an Enter that
// arrives inside that same burst is swallowed into the paste (becomes a trailing newline)
// instead of submitting — the symptom being a seeded brief that sits in the prompt, never
// kicked off. So wait for the coalescing window to close, THEN send Enter.
// ponytail: fixed 500ms > the CLI's ~100ms paste window; bump if a very large paste still
// lands unsubmitted.
async function pasteSubmit(name, text) {
  await leaveCopyMode(name);
  await tmux(['send-keys', '-l', '-t', name, String(text)]).catch(() => {});
  await sleep(500);
  await leaveCopyMode(name); // scrolled during the wait: the Enter must still reach the CLI
  await tmux(['send-keys', '-t', name, 'Enter']).catch(() => {});
}

// The one key that walks a trust menu's highlight (❯ / › / >) to its "Yes" row: Up or Down,
// then Enter only once the screen shows the highlight there; null if the menu can't be read.
// Claude defaults the cursor to "No, exit", and a Down sent as the menu draws can be lost:
// a Down+Enter burst then confirmed No and the session exited (2026-10-14). Bottom-most rows
// win, since the menu sits under the echoed launch command, whose brief may say "yes" too.
export function trustKey(pane, yesRe) {
  const lines = String(pane || '').split('\n');
  const cur = lines.findLastIndex((l) => /^\s*[>›❯]\s/.test(l));
  const yes = lines.findLastIndex((l) => yesRe.test(l));
  if (cur < 0 || yes < 0) return null;
  return cur === yes ? 'Enter' : yes > cur ? 'Down' : 'Up';
}

// The pane's tty is in raw mode, i.e. the CLI reads keys itself. A CLI paints its prompt
// before it switches the tty to raw, and until then the tty turns Enter (CR) into a newline
// (LF), which the CLI reads as "new line", not "submit": under load the `/rename` Enter landed
// in that window, the seed joined the same prompt, and a Deep Session's whole brief became its
// title instead of its first message (2026-10-24). Unknown (no tty, no stty) counts as ready.
async function rawMode(name) {
  const tty = (await tmux(['display-message', '-p', '-t', name, '#{pane_tty}']).catch(() => '')).trim();
  if (!tty) return true;
  const out = await exec('stty', ['-F', tty, '-a']).then((r) => r.stdout, () => '');
  return !out || /(^|\s)-icanon\b/.test(out);
}

// The CLI's prompt row (its last ❯ line) shows the start of `text`, i.e. it has read the keys.
export function onPrompt(pane, text) {
  const row = String(pane || '').split('\n').findLast((l) => /^\s*❯/.test(l)) || '';
  return row.includes(String(text).slice(0, 30));
}

// Poll the visible pane until `test(pane)` holds; false after `ms`.
async function waitPane(name, test, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(300)) {
    if (test(await tmux(['capture-pane', '-p', '-t', name]).catch(() => ''))) return true;
  }
  return false;
}

// Did the CLI take a typed seed? 'taken' (working, or the text sits above the prompt),
// 'typed' (seen at or below the prompt, or the prompt can't be found: Enter is safe there, as
// an Enter on an empty prompt does nothing), 'menu' (no trace, a menu is up: never type or Enter
// into it; a live one, so a startup screen's numbered tips don't count) or 'lost' (no trace
// anywhere: only then retype).
// A menu alone is not 'taken': on 2026-12-24 Codex 0.180's "GPT-5.6 Terra retires…" notice covered
// the whole screen, the brief went nowhere and was marked delivered; the stand-in sat idle 8 hours.
// `pane` is the visible screen only (-J): a CLI that wipes its screen must not count as having the brief.
export function seedState(pane, text) {
  if (/esc to (interrupt|cancel)/i.test(pane)) return 'taken';
  const lines = String(pane || '').split('\n');
  const head = String(text).split('\n').find((l) => l.trim())?.trim().slice(0, 30) || '';
  const seen = (l) => (head && l.includes(head)) || /\[Pasted/i.test(l);
  const at = Math.max(lines.findLastIndex((l) => /^\s*[│┃]?\s*[❯›>]\s/.test(l)), 0); // the input row: ❯ Claude, › Codex, > agy
  if (lines.slice(0, at).some(seen)) return 'taken';
  return lines.slice(at).some(seen) ? 'typed' : liveMenu(pane).length ? 'menu' : 'lost';
}

// Type the seed and make sure the CLI took it: Enter again if it sits unsent, type it again if
// it is gone. On 2026-12-12 a Deep Session's brief, typed just after its /rename, left no trace
// in the pane or transcript; the session sat at an empty prompt and Friday said it had started.
// Marks the session @ccdeck_seed ok|failed for create_session to report.
// A menu with no trace of the brief (a startup notice) is waited out for the user to answer, then
// the brief goes in, sent or retyped as the screen then shows.
// ponytail: an 8s look per try; a CLI that draws buffered keys later than that gets the brief twice.
// A menu nobody answers for 30 minutes gives up as failed.
async function deliverSeed(name, text) {
  let state = 'lost';
  const until = Date.now() + 30 * 60_000;
  for (let i = 0; i < 3 && state !== 'taken'; i++) {
    if (state === 'lost') await pasteSubmit(name, text);
    else { await leaveCopyMode(name); await tmux(['send-keys', '-t', name, 'Enter']).catch(() => {}); }
    for (let end = Date.now() + 8000; Date.now() < end; await sleep(400)) {
      state = seedState(await tmux(['capture-pane', '-p', '-J', '-t', name]).catch(() => ''), text);
      if (state === 'taken') break;
      if (state === 'menu' && Date.now() < until) end = Date.now() + 2000;
    }
  }
  if (state !== 'taken') console.warn(`[polymux] ${name}: the CLI never took its first message (${state})`);
  await tmux(['set-option', '-t', name, '@ccdeck_seed', state === 'taken' ? 'ok' : 'failed']).catch(() => {});
}

// What became of a new session's seed: 'ok', 'failed', or '' while it is still booting (`ms`).
export async function seedResult(name, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) {
    const v = (await tmux(['show-options', '-t', name, '-qv', '@ccdeck_seed']).catch(() => '')).trim();
    if (v) return v;
  }
  return '';
}

// Until the screen shows `re`, press Enter again (an Enter on an empty prompt does nothing),
// but never into a menu, where Enter picks the highlighted option.
async function confirmSubmit(name, re, tries = 5) {
  for (let i = 0; i < tries; i++) {
    await sleep(1000);
    const pane = await tmux(['capture-pane', '-p', '-t', name]).catch(() => '');
    if (re.test(pane) || menuOptions(pane).length) return;
    await tmux(['send-keys', '-t', name, 'Enter']).catch(() => {});
  }
}

// Some setup can only happen once the CLI has booted to its prompt: `/rename` (the
// persisted title comes from the slash command, not `--name`) and seeding an initial
// prompt (e.g. a context handoff). But first we must clear the CLI's "trust this
// folder?" gate — its menu also renders a ❯, so typing rename/seed there would land
// on "No" and the session would exit. Poll the VISIBLE pane (so dismissed trust text
// in scrollback isn't misread); auto-accept trust (the dir is under POLYMUX_ROOTS);
// then, on the real prompt, type rename/seed. Fire-and-forget.
// `line`: the launch, typed again if the CLI quits before its UI comes up (twice at most).
// On 2026-12-09 three sessions restored at boot read the shared MCP config half-written and
// sat at the shell; a network blip, a CLI update mid-swap or a lapsed login can do the same.
async function scheduleBoot(name, { rename, seed, provider, line }) {
  const trust = provider && provider.trust;
  let trustTries = 0, up = false, tries = 0;
  const until = Date.now() + 30 * 60_000;
  for (let i = 0; i < 40; i++) {
    await sleep(700);
    if (!up && line && (await tmux(['show-options', '-t', name, '-qv', '@ccdeck_exit']).catch(() => '')).trim()) {
      if (++tries > 2) { console.warn(`[polymux] ${name}: the CLI quit at launch 3 times; left at the shell`); return; }
      await sleep(2000 * tries);
      await tmux(['set-option', '-t', name, '-u', '@ccdeck_exit']).catch(() => {});
      await tmux(['send-keys', '-t', name, line, 'Enter']).catch(() => {});
      i = 0;
      continue;
    }
    let pane;
    try { pane = await tmux(['capture-pane', '-p', '-t', name]); } catch { return; }
    if (!pane) continue;
    if (trust && trust.re.test(pane)) { // the trust gate is up
      up = true; // the CLI started: quitting from here (e.g. "No, exit") is the user's call
      const key = config.autoTrust && trustTries < 3 ? trustKey(pane, trust.yes) : null;
      if (key === 'Enter') trustTries++;
      if (key) await tmux(['send-keys', '-t', name, key]).catch(() => {});
      continue; // never type rename/seed into the trust menu; wait for the real prompt
    }
    if (/\? for shortcuts|❯|esc to interrupt/.test(pane) && await rawMode(name)) { // the CLI's UI is up
      // pasteSubmit, not send-keys+Enter: an Enter inside the typing burst became a newline,
      // so the seed landed on the same prompt and the whole brief was submitted as the title.
      // And the seed waits for the rename to show: a newline'd Enter is retried, not built on.
      // A CLI still booting (Claude 2.1.334's "/rc connecting…") buffers keys without drawing
      // them, and the line plus its Enter(s) then arrive as one burst the CLI reads as a paste:
      // the Enter was dropped and the brief joined the `/rename` line again (2026-12-01/02).
      // So Enter only once the line is drawn, and clear an unsent one before seeding.
      if (rename) {
        const line = `/rename ${rename}`;
        await leaveCopyMode(name);
        await tmux(['send-keys', '-l', '-t', name, line]).catch(() => {});
        if (await waitPane(name, (p) => onPrompt(p, line), 20000)) {
          await tmux(['send-keys', '-t', name, 'Enter']).catch(() => {});
          await confirmSubmit(name, /Session renamed to/);
        }
        if (!(await waitPane(name, (p) => /Session renamed to/.test(p), 1000))) {
          await tmux(['send-keys', '-t', name, 'C-u']).catch(() => {});
        }
      }
      if (seed) {
        // seed may be a Promise (a handoff summary still building in the background) —
        // resolve it here, after Claude is up, so a slow `claude -p` never blocks the
        // HTTP request. On failure, drop a note instead of leaving the session silent.
        let seedText;
        try { seedText = seed && typeof seed.then === 'function' ? await seed : seed; }
        catch (e) { seedText = `Polymux could not build the context handoff: ${e && e.message ? e.message : e}`; }
        if (seedText) await deliverSeed(name, seedText);
      }
      return;
    }
    // Some other menu before the prompt (Codex's model notice drew first on 2026-12-24): the CLI is
    // up, so wait for the user to answer it, up to 30 minutes, rather than give up after 28s.
    if ((seed || rename) && liveMenu(pane).length && Date.now() < until) { up = true; i--; }
  }
  console.warn(`[polymux] ${name}: the CLI's prompt never came up${seed ? '; its first message was not sent' : ''}`);
  if (seed) await tmux(['set-option', '-t', name, '@ccdeck_seed', 'failed']).catch(() => {});
}

// Our text still sits in the CLI's input row (its last prompt row), so its Enter was lost.
// Never true while a menu is up: there an Enter would pick the highlighted option.
export function unsent(pane, text) {
  if (menuOptions(pane).length) return false;
  const row = String(pane || '').split('\n').findLast((l) => /^\s*[│┃]?\s*[❯›>]\s/.test(l)) || '';
  const typed = row.replace(/^\s*[│┃]?\s*[❯›>]\s+/, '');
  return typed.startsWith('[Pasted') || typed.startsWith(String(text).trim().slice(0, 30));
}

// Type a single line into a managed session's prompt and submit it. Used to
// inject a context handoff into a running session. Keep `text` single-line —
// embedded newlines would submit early. False: it is typed but the CLI never took the Enter.
// Only the Enter is ever repeated, never the text, so a message can't go in twice.
export async function sendText(name, text) {
  assertManaged(name);
  const line = (text || '').toString().replace(/[\r\n]+/g, ' ').trim();
  if (!line) return true;
  await pasteSubmit(name, line);
  for (let i = 0; ; i++) {
    await sleep(500);
    if (!unsent(await tmux(['capture-pane', '-p', '-J', '-t', name]).catch(() => ''), line)) return true;
    if (i === 3) return false;
    await leaveCopyMode(name);
    await tmux(['send-keys', '-t', name, 'Enter']).catch(() => {});
  }
}

// The numbered choices of the prompt on screen (permission dialog, question picker):
// the run that starts at the LAST "1." line, so a numbered list higher up in the
// conversation doesn't count. [{ n: '1', label: 'Yes', sel: true }, ...] — `sel` is the
// highlighted row (❯ Claude, › Codex, > agy).
export function menuOptions(screen) {
  const rows = String(screen || '').split('\n')
    .map((l) => l.match(/^\s*([❯›>]\s*)?(\d)\.\s+(.+?)\s*$/)).filter(Boolean);
  const start = rows.map((m) => m[2]).lastIndexOf('1');
  if (start < 0) return [];
  const out = [];
  for (const m of rows.slice(start)) if (m[2] === String(out.length + 1)) out.push({ n: m[2], label: m[3], sel: !!m[1] });
  return out;
}

// The menu a Codex or agy session is showing right now, [] if none. For "needs you" (agents.js
// screenWaits), where a wrong yes is a push to the phone, so it is stricter than openMenu: one
// highlighted row, and the menu is the bottom of the screen: at most four lines under its last
// option, one of them the CLI's own key hint ("enter to …"), none a composer row. An echoed
// "› 1. …" message has the working line and the composer under it; a quoted list marks every row.
// ponytail: the hint wording is from the Codex 0.151 and agy 1.2.17 screens in test/relay.test.js.
// A CLI that rewords it reads as running again, as it did before. Upgrade: an approval event in
// their logs, which neither writes today.
export function liveMenu(screen) {
  const opts = menuOptions(screen);
  if (opts.length < 2 || opts.filter((o) => o.sel).length !== 1) return [];
  const lines = String(screen).split('\n');
  const last = lines.findLastIndex((l) => new RegExp(`^\\s*([❯›>]\\s*)?${opts.length}\\.\\s`).test(l));
  const below = lines.slice(last + 1).map((l) => l.trim()).filter(Boolean);
  return below.length <= 4 && below.some((l) => /\benter\b/i.test(l)) && !below.some((l) => /^[❯›>]/.test(l)) ? opts : [];
}

// The prompt a menu belongs to, for Friday's "needs your input" notice: up to 8 lines above
// the options (back to the dialog's top rule: the command, the question), then the options.
// '' when no menu is up.
export function promptText(screen) {
  const opts = menuOptions(screen);
  if (!opts.length) return '';
  const lines = String(screen).split('\n').map((l) => l.trim());
  const at = lines.findLastIndex((l) => /^([❯›>]\s*)?1\.\s/.test(l));
  let top = at;
  while (top > 0 && at - top < 8 && !/^[─━═╌┄╭╰-]{8}/.test(lines[top - 1])) top--;
  return [...lines.slice(top, at).filter(Boolean), ...opts.map((o) => `${o.n}. ${o.label}`)].join('\n');
}

// Claude says whether it's waiting on the user; Codex and agy say nothing (null). Their waitingFor
// is a label read off this same screen (agents.js screenWaits), so here the screen stays the judge.
export const waitState = (s) => (runsClaude(s.kind) ? !!s.waitingFor : null);

// The menu a session is showing, [] if none. With no waiting state (Codex, agy) a numbered
// run with a highlighted row counts — their approvals highlight "Yes", so Enter approves.
// ponytail: a past prompt echoed as "› 1. …" reads as a menu too; that fails safe (nothing typed).
export async function openMenu(name, waiting) {
  if (waiting === false) return [];
  const opts = menuOptions(await capturePane(name, 0));
  return waiting || opts.some((o) => o.sel) ? opts : [];
}

// A question picker's free-text row: Claude "Type something", agy "Write-in...", Codex "None of the above".
const FREE_ROW = /^(type something|write-in|none of the above)/i;

// Which key answers a menu: a number, "esc", or the start of an option's label
// ("yes" → "1. Yes", "no" → "3. No, and tell Claude…"). Any other text goes to the
// picker's free-text row if it has one. Null = no safe key (never just press
// Enter: that picks whatever is highlighted).
export function pickOption(opts, answer) {
  const a = String(answer || '').trim().toLowerCase();
  if (/^(esc|escape|cancel)$/.test(a)) return { key: 'Escape' };
  const hit = opts.find((o) => o.n === a)
    || opts.find((o) => o.label.toLowerCase() === a)
    || (a && opts.find((o) => o.label.toLowerCase().startsWith(a) && /^\W|^$/.test(o.label.slice(a.length))));
  if (hit) return { key: hit.n, label: hit.label };
  const other = opts.find((o) => FREE_ROW.test(o.label));
  if (!other) return null;
  // Codex submits "None of the above" on its number key; the text goes in as notes (Tab) once
  // the highlight is on that row. Claude's and agy's number keys open a text field.
  if (/^none/i.test(other.label)) {
    const d = opts.indexOf(other) - Math.max(0, opts.findIndex((o) => o.sel));
    return { key: other.n, keys: [...Array(Math.abs(d)).fill(d < 0 ? 'Up' : 'Down'), 'Tab'], label: other.label, type: true };
  }
  return { key: other.n, label: other.label, type: true };
}

// Answer a managed session's prompt with the user's own words: a key press when a
// menu is up (`waiting`), else typed in and submitted like sendText. `expect` = the label of
// the option the user tapped: a multi-question picker moves on to the next question (same
// numbers) the moment one is answered, so a stale or second tap would answer one they never saw.
export async function answerPrompt(name, answer, waiting, expect) {
  assertManaged(name);
  await leaveCopyMode(name);
  const opts = await openMenu(name, waiting);
  if (!opts.length) return { typed: true, ...(!(await sendText(name, answer)) && { unsent: true }) };
  const pick = pickOption(opts, answer);
  if (!pick || (expect && pick.label !== expect)) return { opts, changed: !!pick };
  await tmux(['send-keys', '-t', name, ...(pick.keys || [pick.key])]);
  if (pick.type) { await sleep(400); await sendText(name, answer); }
  return pick;
}

// A relayed message (send_to_session) into a session that may be showing a menu. Enter on a
// question picker picks its highlighted option and the text is lost, so a picker (it has a
// free-text row) is dismissed with Esc first, and the text arrives as the user's reply. Any
// other menu (a permission dialog) is the user's to answer: nothing is sent and its options come back.
const isPicker = (opts) => opts.some((o) => FREE_ROW.test(o.label));
// Claude and Codex close the whole picker on one Esc; agy skips one question per Esc.
async function closePicker(name) {
  for (let i = 0, last; i < 8; i++) {
    await tmux(['send-keys', '-t', name, 'Escape']);
    await sleep(500);
    const now = await capturePane(name, 0);
    if (!isPicker(menuOptions(now))) return true;
    if (now === last) return false; // Esc changed nothing
    last = now;
  }
  return false;
}
export async function relayText(name, text, waiting) {
  assertManaged(name);
  await leaveCopyMode(name);
  const opts = await openMenu(name, waiting);
  if (opts.length && !isPicker(opts)) return { opts };
  if (opts.length && !(await closePicker(name))) return { opts, stuck: true };
  const sent = await sendText(name, text);
  return { dismissed: opts.length > 0, ...(!sent && { unsent: true }) };
}

export const newSessionName = () => `${config.prefix}${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;

// `name`: start under a name reserved earlier (a start that waited in the slot queue).
// model: a provider's tier from the picker (Publik: fast|balanced|smart); others ignore it.
export async function createSession({ dir, title, resume, fork, seed, browser, kind, model, origin, name = newSessionName() }) {
  const abs = await resolveAllowedDir(dir);
  const provider = getProvider(kind); // claude | codex | … (defaults to claude)
  // Fail clean if the chosen CLI isn't installed here (e.g. a tenant that never
  // installed agy) — otherwise the shell just prints "command not found" and the
  // pane sits as an empty shell.
  if (!(await providerAvailable(provider.kind))) {
    const e = new Error(`The ${provider.label} CLI isn't installed on this Polymux instance.`);
    e.statusCode = 400; throw e;
  }
  if (!provider.plain) await ensureSlot(); // at the session cap: makes room, or throws 429 DECK_FULL. A shell is cheap.
  const cleanTitle = (title || '').toString().slice(0, 120).replace(/[\r\n\t]/g, ' ').trim();

  // The provider builds the CLI-specific launch command: the binary + resume/fork
  // args + its permission/approval flag. It validates the resume id and throws 400
  // on a bad one.
  let launch = provider.command() + provider.launchArgs({ resume, fork, model });

  await tmux(['new-session', '-d', '-s', name, '-c', abs, '-x', '220', '-y', '50']);
  await initServer(); // server is up now — make sure it won't exit when emptied
  await tmux(['set-option', '-t', name, '@ccdeck_title', cleanTitle || abs.split('/').pop() || name]);
  await tmux(['set-option', '-t', name, '@ccdeck_dir', abs]);
  await tmux(['set-option', '-t', name, '@ccdeck_kind', provider.kind]); // which CLI this session runs
  if (origin && origin !== 'user') await tmux(['set-option', '-t', name, '@ccdeck_origin', origin]); // Friday-created ⇒ 'proactive'
  // Tag the source id only for a plain resume (so we can dedup/Open it). A fork
  // is a new, independent session — matched by PID — so we don't tag it as a
  // resume of the original (that would hijack the original's Open/Resume logic).
  if (resume && !fork) await tmux(['set-option', '-t', name, '@ccdeck_resume', resume]);
  await setMouse(name, true);
  await styleSession(name);
  if (provider.plain) { // the pane's login shell is the session; Neovim is typed into it
    if (provider.kind !== 'shell') await tmux(['send-keys', '-t', name, launch, 'Enter']);
    return name;
  }
  const line = await sendLaunch(name, provider, launch, browser);
  // Once Claude has booted: name a fresh titled session (so the name shows in
  // Claude and `claude --resume`) and/or type a seed prompt. Background.
  // /rename is a Claude slash command — only send it for providers that have it.
  const doRename = !resume && cleanTitle && provider.supportsRename;
  // Always run: even with no rename/seed it clears the CLI's trust gate (auto-accept)
  // so a clean session doesn't stall or close on it.
  scheduleBoot(name, { rename: doRename ? cleanTitle : null, seed, provider, line }).catch(() => {});
  return name;
}

// Where /tmp is a RAM disk (tmpfs, the systemd default), everything a session leaves there holds
// RAM or swap until it's deleted: 25 sessions had parked 13 GB. Point them at /var/tmp, which is on
// disk (systemd clears what's unused for 30 days). Claude Code has its own variable for its
// scratchpads; the other CLIs, and what sessions run, follow TMPDIR. One already set wins.
export function scratchEnv(env = process.env, fsType = (dir) => statfsSync(dir).type) {
  const TMPFS = 0x01021994;
  try { if (fsType('/tmp') !== TMPFS || fsType('/var/tmp') === TMPFS) return ''; } catch { return ''; }
  return ['CLAUDE_CODE_TMPDIR', 'TMPDIR'].filter((k) => !env[k]).map((k) => `${k}=/var/tmp `).join('');
}

// Launch the CLI inside the pane's login shell so the session survives if it exits.
// Prefix COLORTERM=truecolor so it emits 24-bit color (diffs, highlights).
async function sendLaunch(name, provider, launch, browser) {
  launch += await provider.wireFlags({ browser }); // Polymux MCP + shared browser
  // Export the read-only MCP bearer so Codex's `-c bearer_token_env_var=POLYMUX_RO`
  // can read it (Codex's HTTP MCP only takes an env-var bearer). Harmless for the
  // other CLIs, which don't reference it. Single-quote-escaped for the shell.
  const roEnv = config.sessionMcp && config.mcpTokenReadonly
    ? `POLYMUX_RO='${config.mcpTokenReadonly.replace(/'/g, "'\\''")}' ` : '';
  // Its own name, sent as a header by the session's MCP config (providers/claude.js).
  // launchEnv: provider env (Publik points the CLI at the deck's /publik route).
  // MCP_TIMEOUT: Claude Code gives a tool server 30 s to connect and never retries; a boot that
  // restores every session at once needs longer. The other CLIs ignore it.
  // Once the CLI quits, the pane's own tmux client marks the session (@ccdeck_exit): the boot
  // retries a launch that failed, and the UI offers Relaunch. `;` works in bash, zsh and fish.
  const line = `${roEnv}${scratchEnv()}${provider.launchEnv?.(name) || ''}POLYMUX_SESSION='${name}' COLORTERM=truecolor MCP_TIMEOUT=120000 ${launch}; tmux set-option @ccdeck_exit 1`;
  await tmux(['set-option', '-t', name, '-u', '@ccdeck_exit']).catch(() => {});
  await tmux(['send-keys', '-t', name, line, 'Enter']);
  return line;
}

// Keep each session's live conversation id (@ccdeck_last), so one whose CLI has quit can be
// relaunched on it, and the snapshot still resumes it, even if it never had a resume tag.
export async function rememberLive(sessions) {
  await Promise.all(sessions.filter((s) => s.liveSessionId && s.liveSessionId !== s.lastLive && isManagedName(s.name))
    .map((s) => tmux(['set-option', '-t', s.name, '@ccdeck_last', s.liveSessionId]).then(() => { s.lastLive = s.liveSessionId; }, () => {})));
}

// Swap the CLI in a session's pane and keep the session: its name, tile, title and the
// Friday threads linked to it (swap.js). `resume` is the conversation to launch on, `tag` the
// id the session answers to (@ccdeck_resume), `swap` the state to keep or null to clear it.
export async function relaunch(name, { kind, resume, tag, seed, swap }) {
  const dir = await sessionDir(name); // asserts managed + allowed
  const provider = getProvider(kind);
  const launch = provider.command() + provider.launchArgs({ resume }); // validates the id (400)
  await tmux(['respawn-pane', '-k', '-t', name, '-c', dir]);
  await tmux(['set-option', '-t', name, '@ccdeck_kind', provider.kind]);
  await tmux(['set-option', '-t', name, ...(tag ? ['@ccdeck_resume', tag] : ['-u', '@ccdeck_resume'])]);
  await tmux(['set-option', '-t', name, ...(swap ? ['@ccdeck_swap', JSON.stringify(swap)] : ['-u', '@ccdeck_swap'])]);
  const line = await sendLaunch(name, provider, launch);
  return { booted: scheduleBoot(name, { seed, provider, line }).catch(() => {}) }; // settles once the seed is in
}

// Toggle tmux mouse mode + ensure a large scrollback. With mouse ON the browser
// wheel scrolls the pane's history via tmux copy-mode (native, full history);
// with mouse OFF the "fast" scroll path handles scrolling client-side instead.
// Idempotent; safe to call on attach.
export async function setMouse(name, on) {
  if (!isManagedName(name)) return;
  await tmux(['set-option', '-t', name, 'mouse', on ? 'on' : 'off']).catch(() => {});
  await tmux(['set-option', '-t', name, 'history-limit', '50000']).catch(() => {});
  // window-size manual: tmux never auto-sizes the window from attached clients.
  // Polymux drives the size explicitly (resizeWindow) to match whichever device
  // last interacted — so background preloads on another device can't reshape it.
  await tmux(['set-option', '-w', '-t', name, 'window-size', 'manual']).catch(() => {});
}

// Set the window to a specific size — called when a device the user is actively
// using interacts with the session, so it fits that device dynamically.
export async function resizeWindow(name, cols, rows) {
  if (!isManagedName(name)) return;
  const c = Math.max(20, Math.min(500, Math.round(Number(cols) || 0)));
  const r = Math.max(5, Math.min(300, Math.round(Number(rows) || 0)));
  if (!c || !r) return;
  await tmux(['resize-window', '-t', name, '-x', String(c), '-y', String(r)]).catch(() => {});
}

// The RPC socket of the Neovim running in a session's pane, or null. nvim listens at
// $XDG_RUNTIME_DIR/nvim.<pid>.0 by default, pid being its server process (the TUI forks an
// `nvim --embed`), so walk the pane's process tree for the first one that has it.
// ponytail: assumes XDG_RUNTIME_DIR (systemd sets it); match /proc/net/unix inodes if a box lacks it.
export async function nvimSocket(name) {
  if (!isManagedName(name)) return null;
  const dir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
  const todo = [(await tmux(['display-message', '-p', '-t', name, '#{pane_pid}'])).trim()];
  while (todo.length) {
    const pid = todo.shift();
    if (!/^\d+$/.test(pid)) continue;
    const path = join(dir, `nvim.${pid}.0`);
    if (await stat(path).then((s) => s.isSocket(), () => false)) return path;
    todo.push(...(await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8').catch(() => '')).split(/\s+/).filter(Boolean));
  }
  return null;
}

export async function killSession(name) {
  assertManaged(name);
  await tmux(['kill-session', '-t', name]);
}

export async function renameSession(name, title) {
  assertManaged(name);
  const cleanTitle = (title || '').toString().slice(0, 120).replace(/[\r\n\t]/g, ' ').trim();
  // Polymux's own display label (works for every CLI — this is what the UI shows).
  await tmux(['set-option', '-t', name, '@ccdeck_title', cleanTitle]);
  // Also rename the underlying session via its `/rename` slash command so the new
  // name shows in the CLI itself and in `--resume` — but ONLY for providers that
  // have that command (Claude); typing it into Codex/agy would send it as a prompt.
  const kind = (await tmux(['show-options', '-t', name, '-qv', '@ccdeck_kind']).catch(() => '')).trim();
  if (cleanTitle && getProvider(kind).supportsRename) {
    const cmd = (await tmux(['display-message', '-p', '-t', name, '#{pane_current_command}']).catch(() => '')).trim();
    if (/claude|node/i.test(cmd)) {
      // pasteSubmit waits out the paste window before Enter (see its comment).
      await pasteSubmit(name, `/rename ${cleanTitle}`);
    }
  }
}

// The validated working directory of a managed session (for file uploads). Reads
// the @ccdeck_dir option and confirms it still lives under an allowed root.
export async function sessionDir(name) {
  assertManaged(name);
  const dir = (await tmux(['show-options', '-t', name, '-v', '@ccdeck_dir']).catch(() => '')).trim();
  if (!dir) { const e = new Error('Session directory unknown'); e.statusCode = 400; throw e; }
  return resolveAllowedDir(dir);
}

export async function sessionExists(name) {
  if (!isManagedName(name)) return false;
  // Not has-session: tmux() turns its "can't find session" into '', so that said yes to every name.
  return (await tmux(['list-sessions', '-F', '#{session_name}'])).split('\n').includes(name);
}

// Last N lines of the active pane, for a card preview.
export async function capturePane(name, lines = 24) {
  assertManaged(name);
  const out = await tmux(['capture-pane', '-p', '-t', name, '-S', `-${lines}`]);
  return out;
}

// When someone last typed into this session (ms; 0 = never). Web and iOS terminals are tmux
// clients, and tmux bumps client_activity on their keys and attach, not on output.
export async function lastTyped(name) {
  assertManaged(name);
  const out = await tmux(['list-clients', '-t', name, '-F', '#{client_pid} #{client_activity}']).catch(() => '');
  const off = offScreen.get(name);
  return Math.max(0, ...out.split('\n').map((l) => l.split(' ').map(Number)).filter(([pid, at]) => at && !off?.has(pid)).map(([, at]) => at)) * 1000;
}

// The tmux clients (by pid) a terminal page keeps attached off screen: its warm panes, there so a
// switch is instant. Nobody is looking at those, so `attached` and lastTyped leave them out; counted
// as watched, a session waiting on you stayed quiet in Friday and on the phone (ux-audit-3 S10).
export const offScreen = new Map(); // session name -> Set of client pids (pty.js keeps it)

// Create a new subdirectory `name` under `parent` (for the new-session picker).
// `parent` must already exist under an allowed root; `name` must be a single,
// safe path segment. Returns the absolute path of the (new or existing) folder.
export async function createDir(parent, name) {
  const absParent = await resolveAllowedDir(parent);
  const clean = (name || '').toString().trim();
  if (!clean || clean.length > 80 || clean.startsWith('.') || /[/\\\0]/.test(clean) || clean === '..') {
    const e = new Error('Invalid folder name (no slashes, leading dots, or empty)');
    e.statusCode = 400;
    throw e;
  }
  const abs = join(absParent, clean);
  // Defensive: the result must still resolve under an allowed root.
  const ok = config.roots.some((root) => abs === root || abs.startsWith(root + '/'));
  if (!ok) {
    const e = new Error('Folder must be under an allowed root');
    e.statusCode = 400;
    throw e;
  }
  try {
    await mkdir(abs); // throws EEXIST if it already exists — that's fine to surface
  } catch (err) {
    if (err.code !== 'EEXIST') {
      const e = new Error(`Could not create folder: ${err.message}`);
      e.statusCode = 400;
      throw e;
    }
  }
  return abs;
}

// List immediate subdirectories of a path (for the new-session directory picker).
export async function listDirs(dir) {
  const abs = await resolveAllowedDir(dir);
  const entries = await readdir(abs, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => ({ name: e.name, path: join(abs, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { path: abs, dirs };
}
