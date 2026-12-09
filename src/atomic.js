import { writeFile, rename } from 'node:fs/promises';
import { writeFileSync, renameSync } from 'node:fs';

// State files are rewritten while other things read them, and a crash can land mid-write.
// writeFile truncates first, so either one could leave an empty or half-written file
// (2026-12-09: a session boot read the MCP config empty). Write beside it, then rename:
// rename is atomic, so a reader or a reboot sees the old file or the new one, never a torn one.
let n = 0;
const tmpOf = (path) => `${path}.${process.pid}.${++n}.tmp`;

export async function writeAtomic(path, data, opts) {
  const tmp = tmpOf(path);
  await writeFile(tmp, data, opts);
  await rename(tmp, path);
}

export function writeAtomicSync(path, data, opts) {
  const tmp = tmpOf(path);
  writeFileSync(tmp, data, opts);
  renameSync(tmp, path);
}
