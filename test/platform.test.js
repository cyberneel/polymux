import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { WIN, absPath, arg, cliArgs, launchLine, projectDir, slash, which } from '../src/platform.js';

// A folder with a space in its name, first on PATH, holding a stand-in `tmux` and CLI.
const dir = mkdtempSync(join(tmpdir(), 'polymux platform '));
process.env.PATH = `${dir}${delimiter}${process.env.PATH}`;
const program = (name, js) => {
  writeFileSync(join(dir, `${name}.cjs`), js);
  writeFileSync(join(dir, name), `#!/bin/sh\nexec '${process.execPath}' '${join(dir, name)}.cjs' "$@"\n`);
  chmodSync(join(dir, name), 0o755);
  writeFileSync(join(dir, `${name}.cmd`), `@"${process.execPath}" "${join(dir, name)}.cjs" %*\r\n`);
};
const note = (what) => `require('fs').appendFileSync(${JSON.stringify(join(dir, 'log'))}, JSON.stringify(${what}) + '\\n')`;
program('tmux', note('process.argv.slice(2)'));
program('fakecli', note("{ args: process.argv.slice(2), env: [process.env.T_NAME, process.env.T_TOKEN] }") + '; console.log(process.argv.length)');

test('a Windows path gets one spelling', () => {
  assert.equal(slash('c:\\Users\\me\\proj', true), 'C:/Users/me/proj');
  assert.equal(slash('/srv/odd\\name', false), '/srv/odd\\name');
  assert.equal(projectDir('C:/Users/me/my.proj_2'), 'C--Users-me-my-proj-2');
  assert.ok(!absPath(dir).includes('\\'));
});

test('which() skips the shims Windows cannot run, and finds nothing for a missing CLI', () => {
  assert.equal(which('fakecli'), join(dir, WIN ? 'fakecli.cmd' : 'fakecli'));
  assert.equal(which(join(dir, 'fakecli')), join(dir, WIN ? 'fakecli.cmd' : 'fakecli'));
  assert.equal(which('no-such-cli-here'), null);
  assert.equal(which(dir), null);
});

test('cliArgs() starts a CLI with its arguments intact', () => {
  const [bin, args, opts] = cliArgs('fakecli one', ['two & three', '<x>']);
  execFileSync(bin, args, opts);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'log'), 'utf8').trim().split('\n').at(-1)).args, ['one', 'two & three', '<x>']);
  if (WIN) assert.throws(() => cliArgs('fakecli', ['%PATH%']));
});

test('launchLine() on a POSIX shell', () => {
  assert.equal(launchLine({ A: 'x', B: { file: '/t/k' } }, 'claude --x', false),
    `A='x' B="$(cat '/t/k')" claude --x; tmux set-option @ccdeck_exit 1`);
});

test('the launch line runs in the real shell: quoting, environment, exit mark', () => {
  const token = join(dir, "tok'en");
  writeFileSync(token, 'sekret\n');
  // ponytail: no double quote here: npm's .cmd shims can't take one, and only an .exe CLI is ever given one.
  const tricky = ["it's — ‘curly’ $HOME `x`", 'a & b | c', '{x}', WIN ? 'plain' : 'say "hi"'];
  const line = launchLine({ T_NAME: "o'neil", T_TOKEN: { file: token } }, `fakecli ${tricky.map((s) => arg(s)).join(' ')}`);
  for (const sh of WIN ? ['powershell', 'pwsh'] : ['sh', 'bash']) {
    writeFileSync(join(dir, 'log'), '');
    const file = join(dir, 'launch.ps1');
    writeFileSync(file, `\ufeff${line}`);
    execFileSync(sh, WIN ? ['-NoProfile', '-Command', `iex (gc -Raw ${arg(file)}); if ($env:T_NAME) { exit 9 }`] : ['-c', line]);
    const [ran, mark] = readFileSync(join(dir, 'log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(ran, { args: tricky, env: ["o'neil", 'sekret'] }, sh);
    assert.deepEqual(mark, ['set-option', '@ccdeck_exit', '1'], sh);
  }
});

test('an .exe CLI gets double quotes too (codex and agy settings)', { skip: !WIN }, () => {
  const json = '{"toolPermission":"always-proceed"}';
  const js = join(dir, 'fakecli.cjs');
  const line = launchLine({ T_NAME: 'x' }, `node ${arg(js)} ${arg(json)}`);
  for (const sh of ['powershell', 'pwsh']) {
    writeFileSync(join(dir, 'log'), '');
    execFileSync(sh, ['-NoProfile', '-Command', line]);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'log'), 'utf8').split('\n')[0]).args, [json], sh);
  }
});
