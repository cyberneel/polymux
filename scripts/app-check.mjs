// Drives the installed Windows app the way a person would, through its own window (WebView2's debugging port):
// choose a place, reach the dashboard, start a session, type in its terminal, close the window, quit, come back.
//   node scripts/app-check.mjs <Polymux exe> windows|<WSL distribution> <folder for screenshots>
// It needs a stand-in command called `standin`, a plain shell, where sessions run. The workflow makes one.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [exe, place, shots] = process.argv.slice(2);
const wsl = place !== 'windows', DEBUG = 9333, PORT = 18787;
mkdirSync(shots, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(ok ? `PASS  ${name}` : `FAIL  ${name}  ->  ${detail}`); return ok; };
async function until(fn, secs = 30) {
  for (const end = Date.now() + secs * 1000; Date.now() < end; await sleep(300)) { const v = await Promise.resolve().then(fn).catch(() => null); if (v) return v; }
  return null;
}

// One command to the page over the DevTools protocol.
async function page(method, params = {}) {
  const tabs = await (await fetch(`http://127.0.0.1:${DEBUG}/json/list`)).json();
  const ws = new WebSocket(tabs.find((t) => t.type === 'page').webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error(`${method}: no answer`)), 10_000).unref();
      ws.onerror = () => reject(new Error(`${method}: no connection`));
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
      ws.onmessage = (m) => { const r = JSON.parse(m.data); if (r.id === 1) r.error ? reject(new Error(r.error.message)) : resolve(r.result); };
    });
  } finally { ws.close(); }
}
async function run(expression) {
  const r = await page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
const shot = async (name) => writeFileSync(join(shots, `${wsl ? 'wsl' : 'windows'}-${name}.png`), Buffer.from((await page('Page.captureScreenshot')).data, 'base64'));
const desktop = (name) => execFileSync('powershell.exe', ['-NoProfile', '-Command', `
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $i = New-Object Drawing.Bitmap $b.Width, $b.Height
  [Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size); $i.Save('${join(shots, `${wsl ? 'wsl' : 'windows'}-${name}.png`)}')`], { stdio: 'inherit' });
const api = (path, method = 'GET', body) => run(`fetch(${JSON.stringify(path)}, { method: '${method}', ${body ? `headers: { 'content-type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))}` : ''} }).then((r) => r.json())`);
const healthy = () => fetch(`http://127.0.0.1:${PORT}/healthz`).then((r) => r.ok, () => false);
const text = () => run('document.body.innerText');
const click = (label) => run(`(() => { const b = [...document.querySelectorAll('button')].find((b) => b.innerText.startsWith(${JSON.stringify(label)}) && b.checkVisibility()); b?.click(); return !!b; })()`);

const launch = (...args) => spawn(exe, args, { stdio: 'ignore', env: { ...process.env, POLYMUX_LAUNCH: 'standin', WSLENV: 'POLYMUX_LAUNCH/u', WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEBUG}` } });
const dashboard = () => until(() => run(`location.pathname === '/' && location.port === '${PORT}' && document.readyState === 'complete'`), 150);
const gone = (app) => until(() => app.exitCode !== null || app.signalCode !== null, 20);

let app = launch();
try {
  if (!check('the first start asks where sessions should run', await until(async () => /Where should your sessions run/.test(await text()), 60), await text().catch(String))) throw new Error('no first page');
  await shot('1-choose');
  desktop('1-desktop');
  check(`and offers ${place}`, await click(wsl ? `${place} (WSL)` : 'Windows'), await text());
  if (wsl && await until(async () => /needs tmux/.test(await text()), 40)) {
    await shot('2-needs-tmux');
    check('it offers to install tmux', await click('Install tmux'), await text());
  }
  if (!check('the dashboard opens, already logged in', await dashboard(), await text().catch(String))) throw new Error('no dashboard');

  const home = (await api('/api/files')).path;
  const { name, error } = await api('/api/sessions', 'POST', { dir: home, title: 'My first session' });
  const find = async () => (await api('/api/sessions')).sessions.find((s) => s.name === name);
  check('a session starts', name, error);
  await run(`location.href = '/terminal.html?session=${name}'`).catch(() => {});
  await until(() => run(`!!document.querySelector('.xterm-helper-textarea')`));
  await sleep(4000);
  await run(`document.querySelector('.xterm-helper-textarea').focus()`);
  await page('Input.insertText', { text: wsl ? 'echo polymux-$((6*7))' : 'set /a 6*7+1000 & echo polymux-%OS%' });
  await page('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  const preview = async () => (await api(`/api/sessions/${name}/preview`)).text ?? '';
  check('typing in its terminal runs a command', await until(async () => (wsl ? /polymux-42/ : /1042polymux-Windows_NT/).test(await preview())), await preview());
  await shot('3-terminal');
  desktop('3-desktop');
  await run(`location.href = '/'`).catch(() => {});
  await dashboard(); await sleep(2500);
  await shot('4-dashboard');

  const { panePid } = await find();
  check('the page has no way to start programs', await run(`window.__TAURI__ ? window.__TAURI__.core.invoke('start', { place: 'windows' }).then(() => false, () => true) : true`));

  // By its title: the app has a hidden window of its own too, which is what Get-Process finds.
  const win32 = (call) => execFileSync('powershell.exe', ['-NoProfile', '-Command', `
    $u = Add-Type -PassThru -Name U -Namespace W -MemberDefinition '
      [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t);
      [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
      [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);'
    $h = $u::FindWindow([NullString]::Value, 'Polymux'); ${call}`]).toString().trim();
  const visible = () => win32('$u::IsWindowVisible($h)') === 'True';
  check('its window is showing', visible());
  win32('$u::PostMessage($h, 0x10, 0, 0)'); // WM_CLOSE, what its X does
  check('closing the window hides it', await until(() => !visible(), 10));
  check('and Polymux keeps running', app.exitCode === null && await healthy());
  launch(); // a second start only shows the first one
  check('opening it again shows the same window', await until(visible, 15));

  // No way to click the tray from here, so this is the hard way out: the app is killed, and its server has to notice.
  app.kill();
  await gone(app);
  check('the server stops with the app', await until(async () => !(await healthy()), 20));

  app = launch();
  check('the next start goes straight to the dashboard', await dashboard(), await text().catch(String));
  const back = await find();
  check('and the session is still running', back && !back.exited && back.panePid === panePid, `was ${panePid}, now ${JSON.stringify(back)}`);
  check('with what was on its screen', /polymux-/.test(await preview()), await preview());
  await shot('5-back');
} catch (e) {
  failed++;
  console.log(`FAIL  stopped early  ->  ${e.stack}`);
  try { await shot('failed'); } catch {}
  try { desktop('failed-desktop'); } catch {}
  try { console.log(readFileSync(join(process.env.LOCALAPPDATA, 'com.cyberneel.polymux', 'server.log'), 'utf8').slice(-4000)); } catch {}
}
app.kill();
await gone(app);
await until(async () => !(await healthy()), 20);
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
