// Session scratch files. Claude Code keeps each conversation's scratchpad under a temp folder, by
// default in /tmp: often a RAM disk (25 sessions had parked 13 GB there, most of it in swap), and
// cleared by the system on a reboot or after ten idle days. Polymux points sessions at a folder on
// disk that nothing clears; the Storage window lists it, and only what's ticked there is deleted.
import { mkdirSync, statfsSync } from 'node:fs';
import { readdir, lstat, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import './config.js'; // loads .env before the env read below

export const SCRATCH_ROOT = process.env.CLAUDE_CODE_TMPDIR || join(homedir(), '.local', 'state', 'polymux', 'scratch');
const PADS = join(SCRATCH_ROOT, `claude-${process.getuid?.() ?? 0}`, 's'); // Claude Code's own layout below the root

// Env for a session's launch line. TMPDIR is for the throwaway files of what sessions run (and of
// the other CLIs): off the RAM disk, but still the system's to clear (/var/tmp, after 30 days).
export function scratchEnv(env = process.env, fsType = (dir) => statfsSync(dir).type) {
  let out = '';
  if (!env.CLAUDE_CODE_TMPDIR) {
    mkdirSync(SCRATCH_ROOT, { recursive: true, mode: 0o700 });
    out += `CLAUDE_CODE_TMPDIR='${SCRATCH_ROOT.replace(/'/g, "'\\''")}' `;
  }
  const TMPFS = 0x01021994;
  try { if (!env.TMPDIR && fsType('/tmp') === TMPFS && fsType('/var/tmp') !== TMPFS) out += 'TMPDIR=/var/tmp '; } catch { /* no such folder here */ }
  return out;
}

// The folder name Claude Code gives a conversation's scratch: 12 digits from a hash of its id.
export const scratchName = (sessionId) =>
  (BigInt('0x' + createHash('sha256').update(sessionId).digest('hex').slice(0, 16)) % 10n ** 12n).toString().padStart(12, '0');

async function measure(dir) {
  let bytes = 0, mtime = 0;
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => [])) {
    if (e.isDirectory()) continue;
    const s = await lstat(join(e.parentPath, e.name)).catch(() => null);
    if (s) { bytes += s.size; mtime = Math.max(mtime, s.mtimeMs); }
  }
  return { sizeKb: Math.ceil(bytes / 1024), mtime };
}

// Every scratch folder with files in it, biggest first.
export async function listScratch() {
  const out = [];
  for (const name of await readdir(PADS).catch(() => [])) {
    if (!/^\d{12}$/.test(name)) continue;
    const m = await measure(join(PADS, name));
    if (m.mtime) out.push({ name, ...m });
  }
  return out.sort((a, b) => b.sizeKb - a.sizeKb);
}

export async function deleteScratch(names, protectedIds, result) {
  const inUse = new Set([...protectedIds].map(scratchName));
  for (const name of names) {
    if (!/^\d{12}$/.test(name)) { result.errors.push(`${name}: invalid name`); continue; }
    if (inUse.has(name)) { result.errors.push(`${name}: session is running`); continue; }
    try {
      const { sizeKb } = await measure(join(PADS, name));
      await rm(join(PADS, name), { recursive: true });
      result.deleted += 1; result.freedKb += sizeKb;
    } catch (e) { result.errors.push(`${name}: ${e.code || e.message}`); }
  }
}
