// What Windows does differently, in one place: how a path is spelled, how a program is found and
// started, and the line typed into a pane (PowerShell there, a POSIX shell everywhere else).
// Every function takes `win` so the tests can check both answers on any system.
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

export const WIN = process.platform === 'win32';

// One spelling per folder (C:/Users/me/proj), so paths compare, split on "/" and reach the browser
// the same way on every system. Windows itself takes either slash.
// ponytail: case is kept, so `c:\users\ME` isn't seen as under C:/Users/me (refused, never let in),
// and a whole drive (D:/) can't be a root; use a folder on it.
export const slash = (p, win = WIN) => (win && p ? p.replace(/\\/g, '/').replace(/^[a-z]:/, (d) => d.toUpperCase()) : p);
export const absPath = (...parts) => slash(resolve(...parts));

// The name Claude Code gives a folder's transcript directory under ~/.claude/projects.
export const projectDir = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

// Where `cmd` is installed, or null. On Windows npm leaves three shims: a bare one for Git Bash and
// a .ps1, which the default execution policy blocks, so only what cmd.exe can run counts.
export function which(cmd, win = WIN) {
  if (!cmd) return null;
  const names = win && !/\.(exe|cmd|bat)$/i.test(cmd) ? ['.exe', '.cmd', '.bat'].map((x) => cmd + x) : [cmd];
  const dirs = /[/\\]/.test(cmd) ? [''] : (process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const d of dirs) {
    for (const n of names) {
      const f = d ? join(d, n) : n;
      try { accessSync(f, constants.X_OK); if (statSync(f).isFile()) return f; } catch { /* keep looking */ }
    }
  }
  return null;
}

// [file, args, options] for execFile/spawn of a CLI (`command` may carry its own arguments). Node
// won't start a .cmd itself, so npm's shims go through cmd.exe, which expands %x% even inside quotes.
export function cliArgs(command, args = [], win = WIN) {
  const [name, ...rest] = command.split(/\s+/);
  const all = [...rest, ...args];
  if (!win) return [name, all, {}];
  const file = which(name, win) || name;
  if (!/\.(cmd|bat)$/i.test(file)) return [file, all, {}];
  if (all.some((a) => /["%\r\n]/.test(a))) throw new Error(`can't pass that to ${name} on Windows`);
  return [`"${file}"`, all.map((a) => `"${a}"`), { shell: true }];
}

// A string in the pane's shell. PowerShell reads curly quotes as quotes too.
const quote = (s, win) => (win ? `'${s.replace(/['\u2018-\u201b]/g, '$&$&')}'` : `'${s.replace(/'/g, "'\\''")}'`);
// One argument of the launch command. A double quote needs its own escape to survive Windows
// PowerShell, and launchLine makes PowerShell 7 read it the same way.
export const arg = (s, win = WIN) => quote(win ? s.replace(/"/g, '\\"') : s, win);

// The line that runs `command` in a pane with `env` set for it alone, then marks the session once it
// quits (@ccdeck_exit). An env value is text, or { file } to read there, which keeps it off the screen.
export function launchLine(env, command, win = WIN) {
  const entries = Object.entries(env);
  if (!win) {
    return `${entries.map(([k, v]) => `${k}=${v.file ? `"$(cat ${quote(v.file, win)})"` : quote(v, win)} `).join('')}${command}; tmux set-option @ccdeck_exit 1`;
  }
  const [name] = command.split(/\s+/, 1);
  return `& {
$PSNativeCommandArgumentPassing = 'Legacy'
${entries.map(([k, v]) => `$env:${k} = ${v.file ? `(Get-Content -Raw ${quote(v.file, win)}).Trim()` : quote(v, win)}`).join('\n')}
try { & ${quote(slash(which(name, win) || name, win), win)}${command.slice(name.length)} }
finally { Remove-Item ${entries.map(([k]) => `Env:${k}`).join(', ')} -ErrorAction Ignore; tmux set-option '@ccdeck_exit' 1 }
}
`;
}
