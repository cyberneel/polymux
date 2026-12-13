// Puts together what the app ships, in desktop/payload. Run it on the system it is for, after `npm run build`:
//   Windows  polymux/ with this Node, the server and psmux (tmux.exe, found on PATH); PSMUX_LICENSE names its license file
//   Linux    polymux-linux.tar.gz with this Node and the server, which the app unpacks inside WSL
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { which } from '../src/platform.js';

const here = dirname(fileURLToPath(import.meta.url)), repo = join(here, '..');
const win = process.platform === 'win32';
const payload = join(here, 'payload'), out = join(payload, 'polymux'), server = join(out, 'server');
if (!existsSync(join(repo, 'public', 'dashboard.js'))) throw new Error('run `npm run build` first');
rmSync(out, { recursive: true, force: true });
mkdirSync(server, { recursive: true });
for (const f of ['src', 'public', 'package.json', 'package-lock.json', 'LICENSE']) cpSync(join(repo, f), join(server, f), { recursive: true });
rmSync(join(server, 'src', 'client'), { recursive: true }); // already built into public/
execFileSync('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: server, stdio: 'inherit', shell: win });

// node-pty carries every system's binaries, their debug symbols and its C++ source. Keep ours.
const pty = join(server, 'node_modules', 'node-pty');
const keep = `${process.platform}-${process.arch}`;
for (const d of ['deps', 'third_party', 'src', 'node-addon-api']) rmSync(join(pty, d), { recursive: true, force: true });
for (const d of readdirSync(join(pty, 'prebuilds'))) if (d !== keep) rmSync(join(pty, 'prebuilds', d), { recursive: true });
for (const f of readdirSync(server, { recursive: true })) if (/\.(pdb|map|obj|o|tlog)$/.test(f)) rmSync(join(server, f), { force: true });

const node = join(out, win ? 'node.exe' : 'node');
cpSync(process.execPath, node);
chmodSync(node, 0o755);
const licenses = join(out, 'licenses');
mkdirSync(licenses);
cpSync([join(process.execPath, '..', 'LICENSE'), join(process.execPath, '..', '..', 'LICENSE')].find((f) => existsSync(f)), join(licenses, 'node.txt'));
if (win) {
  mkdirSync(join(out, 'mux'));
  for (const f of ['tmux', 'psmux']) cpSync(which(f), join(out, 'mux', `${f}.exe`));
  cpSync(process.env.PSMUX_LICENSE, join(licenses, 'psmux.txt'));
} else {
  execFileSync('tar', ['-czf', join(payload, 'polymux-linux.tar.gz'), '-C', out, '.']);
}
cpSync(join(here, 'wsl.sh'), join(payload, 'wsl.sh'));
