import { connect } from 'node:net';
import pkg from 'node-pty';
import { isRequestAuthed } from './auth.js';
import { isManagedName, setMouse, resizeWindow, sessionExists, nvimSocket, TMUX_ARGS, offScreen } from './tmux.js';
import { resolveRemote, isRemoteSessionName, SSH_OPTS } from './remote.js';

const { spawn } = pkg;

// Last window size we applied per session, to skip redundant resize-window calls.
const appliedSize = new Map();
// The device (socket) that last actively interacted with a session — it "owns"
// the shared tmux window size. Prevents two attached clients (e.g. desktop + the
// mobile PWA) from fighting over the window size on passive resizes, which makes
// tmux reflow repeatedly and duplicates/garbles the on-screen text.
const sessionOwner = new Map();

// Alternate-screen enable/disable sequences. In "fast" scroll mode we strip
// these so tmux renders on xterm's main buffer, which keeps a local scrollback
// the wheel can scroll instantly client-side (no per-notch round-trip).
const ALT_SCREEN_RE = /\x1b\[\?(?:1049|1047|47)[hl]/g;

// Handle a websocket that bridges the browser terminal to `tmux attach`.
export function attachHandler(socket, req) {
  const cookieHeader = req.headers.cookie;
  if (!isRequestAuthed(cookieHeader)) {
    socket.close(4401, 'unauthorized');
    return;
  }

  const url = new URL(req.url, 'http://localhost');
  const session = url.searchParams.get('session');

  // A remote session id is "remote:<hostLabel>:<tmuxName>" — attach to a tmux
  // session on another tailnet host over SSH. It reuses the whole data/resize
  // loop below; only the spawned command differs. Resize propagates to the remote
  // tmux via SSH's SIGWINCH forwarding, so we skip the local shared-window logic.
  const remote = typeof session === 'string' && session.startsWith('remote:');
  let spawnCmd, spawnArgs;
  if (remote) {
    const firstColon = session.indexOf(':', 7);
    const label = session.slice(7, firstColon);
    const tmuxName = session.slice(firstColon + 1);
    const h = resolveRemote(label);
    if (!h || !isRemoteSessionName(tmuxName)) { socket.close(4400, 'invalid remote session'); return; }
    spawnCmd = 'ssh';
    spawnArgs = ['-tt', ...SSH_OPTS, h.sshTarget, `tmux attach -t ${tmuxName}`];
  } else if (isManagedName(session)) {
    spawnCmd = 'tmux';
    spawnArgs = [...TMUX_ARGS, 'attach', '-t', session];
  } else {
    socket.close(4400, 'invalid session');
    return;
  }

  let curCols = clampInt(url.searchParams.get('cols'), 80, 20, 500);
  let curRows = clampInt(url.searchParams.get('rows'), 24, 5, 300);
  const cols = curCols, rows = curRows;
  const fast = url.searchParams.get('scroll') === 'fast';

  // Size the tmux window to THIS client (the device interacting), deduped. For a
  // remote session, pty.resize already reaches the remote tmux over SSH, so this
  // local-tmux call is a no-op there.
  const sizeWindowToClient = () => {
    if (remote) return;
    const key = `${curCols}x${curRows}`;
    if (appliedSize.get(session) === key) return;
    appliedSize.set(session, key);
    resizeWindow(session, curCols, curRows).catch(() => {});
  };

  // Disable Nagle's algorithm: terminal redraws are small and latency-sensitive,
  // so send them immediately instead of coalescing (smoother scroll + typing).
  try { socket._socket?.setNoDelay?.(true); } catch { /* */ }

  // tmux scroll: mouse ON (wheel → copy-mode). fast scroll: mouse OFF (wheel
  // scrolls xterm's local buffer instead). Applies to existing sessions too.
  // (Local only — we don't reconfigure a remote host's tmux.)
  if (!remote) setMouse(session, !fast).catch(() => {});

  let pty;
  try {
    pty = spawn(spawnCmd, spawnArgs, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: process.env.HOME,
      env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    });
  } catch (err) {
    socket.send(`\r\n[polymux] failed to attach: ${err.message}\r\n`);
    socket.close(1011, 'attach failed');
    return;
  }

  // In fast mode, strip alt-screen sequences (holding back a trailing partial
  // escape across chunk boundaries so we never split a sequence mid-strip).
  let carry = '';
  const send = (data) => {
    if (socket.readyState !== socket.OPEN) return;
    if (!fast) { socket.send(data); return; }
    let s = carry + data;
    carry = '';
    const partial = s.match(/\x1b(?:\[[0-9?;]*)?$/);
    if (partial) { carry = partial[0]; s = s.slice(0, s.length - carry.length); }
    socket.send(s.replace(ALT_SCREEN_RE, ''));
  };

  pty.onData(send);

  // A page says which of its panes are on screen (resize's `active`); a client that never says is.
  const onScreen = (yes) => {
    if (remote) return;
    const set = offScreen.get(session) || new Set();
    if (yes) set.delete(pty.pid); else set.add(pty.pid);
    if (set.size) offScreen.set(session, set); else offScreen.delete(session);
  };

  pty.onExit(async () => {
    // A tmux session that no longer exists gets its own code so the client stops reconnecting.
    const gone = !remote && !(await sessionExists(session));
    if (socket.readyState === socket.OPEN) socket.close(gone ? 4404 : 1000, gone ? 'session ended' : 'pty exited');
  });

  socket.on('message', (raw) => {
    const msg = raw.toString();
    // Control messages are JSON; everything else is raw keystrokes.
    if (msg.length && msg[0] === '{') {
      try {
        const obj = JSON.parse(msg);
        if (obj.type === 'resize') {
          curCols = clampInt(obj.cols, curCols, 20, 500);
          curRows = clampInt(obj.rows, curRows, 5, 300);
          pty.resize(curCols, curRows); // size THIS client's terminal (render correctly)
          if (typeof obj.active === 'boolean') onScreen(obj.active);
          // A passive resize only drives the SHARED window if this device already
          // owns it (or nobody does) — otherwise the non-active device would fight
          // the active one on every viewport twitch. Real interaction takes over
          // ownership below.
          const owner = sessionOwner.get(session);
          if (obj.active && (!owner || owner === socket)) { sessionOwner.set(session, socket); sizeWindowToClient(); }
          return;
        }
        if (obj.type === 'input' && typeof obj.data === 'string') {
          sessionOwner.set(session, socket); // typing = this is the device in use
          sizeWindowToClient();
          pty.write(obj.data);
          return;
        }
      } catch {
        // Not JSON — fall through and treat as input.
      }
    }
    sessionOwner.set(session, socket); // raw keystrokes/scroll = active interaction here
    sizeWindowToClient();
    pty.write(msg);
  });

  const stopBeat = heartbeat(socket);
  const cleanup = () => {
    stopBeat();
    onScreen(true); // forget it
    if (sessionOwner.get(session) === socket) sessionOwner.delete(session);
    try {
      pty.kill(); // Detaches the tmux client; the session keeps running.
    } catch {
      /* already gone */
    }
  };
  socket.on('close', cleanup);
  socket.on('error', cleanup);
}

// Heartbeat. An idle pane sends nothing, and the Cloudflare hop drops a silent
// websocket. The browser only reconnects on its next timer, which a background tab
// throttles to about a minute, so a pane came back as "connecting…". A ping keeps the
// hop busy. A missed pong means the peer is gone (sleep, network change), so terminate
// the socket and whatever it bridges goes with it. Returns the stop function.
function heartbeat(socket) {
  let alive = true;
  socket.on('pong', () => { alive = true; });
  const hb = setInterval(() => {
    if (!alive) { socket.terminate(); return; }
    alive = false;
    try { socket.ping(); } catch { /* closing */ }
  }, 30_000);
  return () => clearInterval(hb);
}

// Bridge a websocket to the Neovim in a session's pane over nvim's own RPC socket, for the
// browser's UI-protocol view (src/client/nvim.js). Binary frames are msgpack-RPC, passed through
// untouched. A text frame is a resize, applied to the tmux window too: nvim draws every attached
// UI at the smallest one's size, and the pane's own TUI is one of them. 4409 = no Neovim there
// (any more), and the browser falls back to the terminal.
export async function nvimHandler(socket, req) {
  if (!isRequestAuthed(req.headers.cookie)) { socket.close(4401, 'unauthorized'); return; }
  const session = new URL(req.url, 'http://localhost').searchParams.get('session');
  if (!isManagedName(session)) { socket.close(4400, 'invalid session'); return; }
  try { socket._socket?.setNoDelay?.(true); } catch { /* */ }
  let nv = null;
  const early = []; // the browser attaches its UI the moment the socket opens, before the lookup below ends
  socket.on('message', (raw, binary) => {
    if (binary) { if (nv) nv.write(raw); else early.push(raw); return; }
    try {
      const o = JSON.parse(raw.toString());
      if (o.type !== 'resize' || !o.active) return;
      appliedSize.delete(session); // the window no longer has the size the attach path last set
      // ponytail: +1 assumes tmux's one-line status bar; read #{window_height}-#{pane_height} if that ever varies.
      resizeWindow(session, clampInt(o.cols, 80, 20, 500), clampInt(o.rows, 24, 5, 300) + 1).catch(() => {});
    } catch { /* not a control frame */ }
  });
  const path = await nvimSocket(session).catch(() => null);
  if (socket.readyState !== socket.OPEN) return;
  if (!path) { socket.close(4409, 'no neovim'); return; }
  nv = connect(path);
  for (const b of early) nv.write(b);
  nv.on('data', (b) => { if (socket.readyState === socket.OPEN) socket.send(b); });
  const gone = () => { if (socket.readyState === socket.OPEN) socket.close(4409, 'neovim exited'); };
  nv.on('close', gone);
  nv.on('error', gone);
  const stopBeat = heartbeat(socket);
  const cleanup = () => { stopBeat(); nv.destroy(); }; // detaches this UI; nvim keeps running
  socket.on('close', cleanup);
  socket.on('error', cleanup);
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}
