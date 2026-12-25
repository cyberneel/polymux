import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { getProvider } from '../src/providers/index.js';

test('Codex runs without its shared server only when the installed codex knows --no-daemon', () => {
  const d = mkdtempSync(join(tmpdir(), 'codex-'));
  process.env.CODEX_HOME = d; // no models cache: no -m
  const fake = (help) => { const f = join(d, 'codex'); writeFileSync(f, `#!/bin/sh\necho '${help}'\n`); chmodSync(f, 0o755); return f; };
  const was = config.codexCommand;
  try {
    config.codexCommand = fake('      --no-daemon  Run without the shared background server');
    assert.equal(getProvider('codex').launchArgs({}), ' --no-daemon');
    config.codexCommand = fake('      --remote <ADDR>');
    assert.equal(getProvider('codex').launchArgs({}), ''); // an older codex would reject the flag
  } finally { config.codexCommand = was; }
});
