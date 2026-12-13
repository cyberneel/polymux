// Can this machine's `tmux` carry Polymux? Runs the commands src/tmux.js and src/pty.js send, the way
// they send them, on a private socket, and prints one line per check. Written for psmux on Windows
// (which has no tmux); real tmux must pass it too, so a failure there is a bug in this file.
//   node scripts/mux-check.mjs        exit 1 if any check fails
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import pkg from 'node-pty';

const win = process.platform === 'win32';
process.env.HISTFILE = '/dev/null'; // the panes run your real shell: keep these lines out of its history
const exec = promisify(execFile);
const SOCK = `muxcheck${process.pid}`;
const tmux = async (...a) => (await exec('tmux', ['-L', SOCK, ...a], { maxBuffer: 4 << 20, timeout: 20_000 })).stdout;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'muxcheck-'));
const sub = join(dir, 'my project'); // a space, as in most Windows home folders
mkdirSync(sub);

// Stands in for Claude Code: raw stdin, a ❯ prompt, and a log of every byte and size it gets.
const cli = join(dir, 'cli.cjs');
writeFileSync(cli, `
const fs = require('fs'), log = process.argv[2], put = (o) => fs.appendFileSync(log, JSON.stringify(o) + '\\n');
process.stdin.setRawMode(true); process.stdin.resume();
put({ start: process.pid, cwd: process.cwd(), env: process.env.POLYMUX_SESSION || null, size: [process.stdout.columns, process.stdout.rows] });
process.stdout.on('resize', () => put({ size: [process.stdout.columns, process.stdout.rows] }));
process.stdin.on('data', (d) => { put({ hex: d.toString('hex') }); if (d[0] === 4) process.exit(); process.stdout.write(d.length < 99 && d[0] > 31 ? d : ''); });
process.stdout.write('\\x1b]0;\\u2733 Title here\\x07\\x1b[38;2;10;200;30mready\\x1b[0m\\r\\n\\u276f ');
`);
const log = (n) => join(dir, `${n}.log`);
const read = (n) => (existsSync(log(n)) ? readFileSync(log(n), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const hex = (n) => read(n).map((o) => o.hex || '').join('');
async function until(f, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) { const v = await f(); if (v) return v; }
  return null;
}

let failed = 0;
async function check(name, f) {
  let r;
  try { r = await f(); } catch (e) { r = `threw: ${(e.stderr || e.message || e).toString().trim().slice(0, 300)}`; }
  const ok = r === true;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ->  ${typeof r === 'string' ? r : JSON.stringify(r)}`}`);
}
const info = (k, v) => console.log(`info  ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);

// The launch line differs by shell: PowerShell has no `VAR=x cmd` form.
const launch = (n) => (win
  ? `$env:POLYMUX_SESSION='${n}'; node '${cli}' '${log(n)}'; tmux set-option '@ccdeck_exit' 1`
  : `POLYMUX_SESSION='${n}' node '${cli}' '${log(n)}'; tmux set-option @ccdeck_exit 1`);
const opt = async (n, k) => (await tmux('show-options', '-t', n, '-qv', k)).trim();
const SEP = '|~|';
const KEYS = ['session_name', 'session_attached', 'session_activity', 'session_created', '@ccdeck_title', '@ccdeck_dir', 'pane_current_command', '@ccdeck_resume', 'pane_pid', '@ccdeck_kind', 'pane_title', 'window_activity', '@ccdeck_swap', '@ccdeck_exit'];
const list = async () => (await tmux('list-sessions', '-F', KEYS.map((k) => `#{${k}}`).join(SEP))).split('\n').filter((l) => l.trim())
  .map((l) => Object.fromEntries(l.replace(/\r$/, '').split(SEP).map((v, i) => [KEYS[i], v])));
const row = async (n) => (await list()).find((s) => s.session_name === n);

const A = 'ccdeck-a', B = 'ccdeck-b';
const title = 'Fix "login" & café 日本', swap = JSON.stringify({ from: 'claude', at: 1, why: "it's spent" });
try {
  info('mux', (await exec('tmux', ['-V'])).stdout.trim());
  info('system', `${process.platform} ${(await import('node:os')).release()} node ${process.version}`);

  await check('new-session in a folder with a space', async () => { await tmux('new-session', '-d', '-s', A, '-c', sub, '-x', '220', '-y', '50'); return !!(await row(A)); });
  for (const a of [
    ['set-option', '-s', 'exit-empty', 'off'], ['set-option', '-as', 'terminal-features', ',xterm-256color:RGB:clipboard'],
    ['set-option', '-g', 'default-terminal', 'tmux-256color'], ['set-environment', '-g', 'COLORTERM', 'truecolor'],
    ['set-option', '-g', 'set-clipboard', 'on'], ['set-option', '-g', 'focus-events', 'on'], ...(win ? [['set-option', '-g', 'allow-set-title', 'on']] : []),
    ['bind-key', '-T', 'root', 'MouseDown3Pane', 'select-pane', '-t', '=', '\\;', 'send-keys', '-M'],
    ['set-option', '-t', A, 'mouse', 'on'], ['set-option', '-t', A, 'history-limit', '50000'], ['set-option', '-w', '-t', A, 'window-size', 'manual'],
    ['set-option', '-t', A, 'status-left', '#[fg=#000000,bg=#ffffff,bold] #{@ccdeck_title} '],
  ]) await check(`accepts: ${a.slice(0, 6).join(' ')}`, async () => { await tmux(...a); return true; });

  await check('session options keep quotes, &, accents and JSON', async () => {
    await tmux('set-option', '-t', A, '@ccdeck_title', title); await tmux('set-option', '-t', A, '@ccdeck_swap', swap);
    await tmux('set-option', '-t', A, '@ccdeck_dir', sub); await tmux('set-option', '-t', A, '@ccdeck_kind', 'claude');
    const got = [await opt(A, '@ccdeck_title'), await opt(A, '@ccdeck_swap'), await opt(A, '@ccdeck_dir')];
    return (got[0] === title && got[1] === swap && got[2] === sub) || got;
  });
  await check('an option is per session, and an unset one reads empty', async () => {
    await tmux('new-session', '-d', '-s', B, '-c', dir, '-x', '100', '-y', '30');
    await tmux('set-option', '-t', B, '@ccdeck_title', 'b'); await tmux('set-option', '-t', B, '@ccdeck_resume', 'x'); await tmux('set-option', '-t', B, '-u', '@ccdeck_resume');
    const got = [await opt(A, '@ccdeck_title'), await opt(B, '@ccdeck_title'), await opt(B, '@ccdeck_resume')];
    return (got[0] === title && got[1] === 'b' && got[2] === '') || got;
  });
  await check('list-sessions gives every field Polymux reads', async () => {
    const s = await row(A), n = (k) => Number(s[k]) > 0;
    return (n('session_activity') && n('session_created') && n('window_activity') && n('pane_pid') && s['@ccdeck_title'] === title && s['@ccdeck_swap'] === swap && s.session_attached === '0' && s['@ccdeck_exit'] === '') || s;
  });
  const shellCmd = (await row(A))?.pane_current_command;
  info('pane_current_command at the shell', shellCmd);

  // The CLI, typed into the pane's shell like sendLaunch does.
  await sleep(win ? 4000 : 500); // PowerShell's first prompt
  await tmux('send-keys', '-t', A, launch(A), 'Enter');
  await check('the launch line starts the CLI, in the folder, with its env', async () => {
    const s = await until(() => read(A).find((o) => o.start));
    return (s && basename(s.cwd) === 'my project' && s.env === A) || s || `nothing ran; pane: ${(await tmux('capture-pane', '-p', '-t', A)).trim().slice(-400)}`;
  });
  await check('the running CLI tells apart from the shell', async () => { const c = (await row(A)).pane_current_command; info('pane_current_command in the CLI', c); return c !== shellCmd || `both "${c}"`; });
  await check('the pane title is the one the CLI set', async () => { const t = (await row(A)).pane_title; return t === '✳ Title here' || t; });
  await check('capture-pane shows the ❯ prompt', async () => /^❯/m.test(await until(async () => { const p = await tmux('capture-pane', '-p', '-J', '-t', A); return /❯/.test(p) && p; }, 8000) || '') || (await tmux('capture-pane', '-p', '-t', A)).trim().slice(-300));

  for (const [k, want] of [['Enter', '0d'], ['Escape', '1b'], ['Up', '1b5b41'], ['Down', '1b5b42'], ['Tab', '09'], ['C-u', '15'], ['2', '32']]) {
    await check(`send-keys ${k} reaches the CLI`, async () => { const at = hex(A).length; await tmux('send-keys', '-t', A, k); await until(() => hex(A).length > at, 4000); await sleep(150); const got = hex(A).slice(at); return got === want || got === want.replace('5b', '4f') || `got "${got}", want ${want}`; });
  }
  await check('a 6 KB message with quotes and accents arrives whole', async () => {
    const msg = `Say "hi" & 'bye' $HOME %PATH% \`x\` ; café — ${'0123456789'.repeat(600)} end`, at = hex(A).length, want = Buffer.from(msg).toString('hex');
    await tmux('send-keys', '-l', '-t', A, msg); await until(() => hex(A).length - at >= want.length, 10_000);
    const got = hex(A).slice(at); return got === want || `got ${got.length / 2} bytes of ${want.length / 2}: ${Buffer.from(got, 'hex').toString().slice(0, 90)}`;
  });
  await check('copy-mode cancel outside the mode is harmless', async () => { await tmux('send-keys', '-t', A, '-X', 'cancel').catch(() => {}); return true; });

  await check('resize-window reaches the CLI', async () => { await tmux('resize-window', '-t', A, '-x', '132', '-y', '41'); const s = await until(() => read(A).findLast((o) => o.size?.[0] === 132), 5000); return !!s || read(A).filter((o) => o.size).at(-1); });

  // The browser's terminal: a client on a pty, as in src/pty.js.
  const attach = () => { const p = pkg.spawn(win ? 'tmux.exe' : 'tmux', ['-L', SOCK, 'attach', '-t', A], { name: 'xterm-256color', cols: 120, rows: 40, cwd: dir, env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' } }); p.out = ''; p.onData((d) => { p.out += d; }); return p; };
  let p1, p2;
  await check('attach draws the session', async () => { p1 = attach(); return !!(await until(() => p1.out.length > 200 && /ready|❯/.test(p1.out), 8000)) || `${p1.out.length} bytes: ${JSON.stringify(p1.out.slice(0, 200))}`; });
  await check('24-bit colour comes through', async () => /38;2;10;200;30/.test(p1.out) || 'no 38;2;10;200;30 in the output');
  await check('typing in the browser reaches the CLI', async () => { const at = hex(A).length; p1.write('zq'); await until(() => hex(A).length - at >= 4, 5000); return hex(A).slice(at) === '7a71' || hex(A).slice(at); });
  await check('arrow keys in the browser reach the CLI', async () => { const at = hex(A).length; p1.write('\x1b[A'); await until(() => hex(A).length > at, 5000); await sleep(200); return /^1b(5b|4f)41$/.test(hex(A).slice(at)) || `got "${hex(A).slice(at)}"`; });
  await check('a pasted block reaches the CLI', async () => { const at = hex(A).length; p1.write('\x1b[200~two words\x1b[201~'); await until(() => Buffer.from(hex(A).slice(at), 'hex').toString().includes('two words'), 5000); const got = Buffer.from(hex(A).slice(at), 'hex').toString(); return got.includes('two words') || JSON.stringify(got); });
  // Phone and desktop on one session. psmux reports session_attached as 1 for any number; Polymux only asks if it is above 0.
  await check('a second browser draws the same session', async () => { p2 = attach(); return !!(await until(() => p2.out.length > 200 && /ready|❯/.test(p2.out), 8000)) || `${p2.out.length} bytes: ${JSON.stringify(p2.out.slice(0, 200))}`; });
  await check('both browsers can type, and both see it', async () => {
    const at = hex(A).length, o1 = p1.out.length, o2 = p2.out.length; p2.write('Q'); await until(() => hex(A).length - at >= 2, 5000); p1.write('W'); await until(() => hex(A).length - at >= 4, 5000);
    const seen = await until(() => /W/.test(p1.out.slice(o1)) && /W/.test(p2.out.slice(o2)) && /Q/.test(p1.out.slice(o1)), 5000);
    return (hex(A).slice(at) === '5157' && !!seen) || { keys: hex(A).slice(at), p1: p1.out.slice(o1).slice(-120), p2: p2.out.slice(o2).slice(-120) };
  });
  await check('one browser closing leaves the other working', async () => { p2.kill(); await sleep(1500); const at = hex(A).length; p1.write('E'); await until(() => hex(A).length > at, 5000); const n = Number((await row(A)).session_attached); return (hex(A).slice(at) === '45' && n > 0) || { key: hex(A).slice(at), attached: n }; });
  await check('client_activity is a time', async () => { const v = (await tmux('list-clients', '-t', A, '-F', '#{client_activity}')).trim().split(/\s+/).map(Number); return v.every((x) => x > 1e9) || v; });
  await check('closing the browser leaves the session running', async () => { p1?.kill(); const n = await until(async () => (await row(A))?.session_attached === '0', 8000); const at = hex(A).length; await tmux('send-keys', '-t', A, 'k'); await until(() => hex(A).length > at, 4000); return (!!n && hex(A).slice(at) === '6b') || { detached: !!n, key: hex(A).slice(at) }; });

  await check('the exit mark is set when the CLI quits', async () => { await tmux('send-keys', '-t', A, 'C-d'); const v = await until(() => opt(A, '@ccdeck_exit'), 10_000); return v === '1' || `"${v}"; pane: ${(await tmux('capture-pane', '-p', '-t', A)).trim().slice(-300)}`; });
  await check('and only on its own session', async () => (await opt(B, '@ccdeck_exit')) === '' || 'it landed on the other session');
  await check('respawn-pane -k gives a fresh shell and keeps the options', async () => {
    const pid = (await row(A)).pane_pid; await tmux('respawn-pane', '-k', '-t', A, '-c', sub); const s = await until(async () => { const r = await row(A); return r && r.pane_pid !== pid && r; }, 8000);
    return (!!s && s['@ccdeck_title'] === title) || s || 'same pid';
  });

  for (let i = 0; i < 6; i++) await tmux('new-session', '-d', '-s', `ccdeck-n${i}`, '-c', dir, '-x', '100', '-y', '30');
  const ms = []; for (let i = 0; i < 15; i++) { const t = performance.now(); await list(); ms.push(performance.now() - t); }
  info('list-sessions with 8 sessions', `median ${ms.sort((a, b) => a - b)[7].toFixed(0)} ms, worst ${ms.at(-1).toFixed(0)} ms`);
  await check('kill-session ends only that one', async () => { await tmux('kill-session', '-t', B); const n = (await list()).map((s) => s.session_name); return (!n.includes(B) && n.length === 7) || n; });
  await check('a new session starts after the last one closed', async () => {
    for (const s of await list()) await tmux('kill-session', '-t', s.session_name);
    await tmux('list-sessions', '-F', '#{session_name}').catch(() => {}); // may exit 1 with none left, as Polymux expects
    await tmux('new-session', '-d', '-s', A, '-c', dir, '-x', '100', '-y', '30'); return !!(await row(A));
  });
} finally {
  await tmux('kill-server').catch(() => {});
}
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
