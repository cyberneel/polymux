// CLI provider registry. Polymux is CLI-agnostic: each session records its `kind`
// (claude | codex | …) and the matching provider owns everything CLI-specific
// (launch/resume/fork args, auto-wire, and — later — live status + history). Add a
// new CLI by dropping in one provider file and registering it here.
import { access, constants } from 'node:fs/promises';
import { join } from 'node:path';
import { claude } from './claude.js';
import { codex } from './codex.js';
import { agy } from './agy.js';
import { publik } from './publik.js';
import { shell, nvim } from './shell.js';

const PROVIDERS = { claude, codex, agy, publik, shell, nvim };

// Default to Claude so sessions created before `kind` existed keep working.
export const DEFAULT_KIND = 'claude';
// Plain kinds (Shell, Neovim) run no AI: not engines, so they stay out of the picker's engine list,
// swaps, Friday's create_session and liveSessions, and don't count toward the session cap.
export const isPlain = (kind) => !!PROVIDERS[kind]?.plain;
export const PROVIDER_KINDS = Object.keys(PROVIDERS).filter((k) => !isPlain(k));
export function getProvider(kind) { return PROVIDERS[kind] || PROVIDERS[DEFAULT_KIND]; }
export function providerList() { return PROVIDER_KINDS.map((k) => ({ kind: k, label: PROVIDERS[k].label })); }
// Sessions that run the Claude Code CLI itself (Publik is Claude Code on another API): `claude
// agents` reports them, their transcripts live in ~/.claude/projects, and History resumes them.
export const runsClaude = (kind) => !kind || kind === 'claude' || kind === 'publik';

// Is a provider's launch binary actually installed? An absolute/relative path is
// checked directly; a bare name is looked up on PATH. Used so Polymux only OFFERS
// CLIs that exist here (a tenant that never installed agy shouldn't see it in the
// picker and crash on "command not found"), and so createSession fails cleanly.
export async function providerAvailable(kind) {
  const p = getProvider(kind);
  if (p.available && !(await p.available())) return false; // e.g. Publik without a key
  const cmd = (p.command() || '').split(/\s+/)[0]; // strip any args
  if (!cmd) return false;
  if (cmd.includes('/')) { try { await access(cmd, constants.X_OK); return true; } catch { return false; } }
  for (const dir of (process.env.PATH || '').split(':').filter(Boolean)) {
    try { await access(join(dir, cmd), constants.X_OK); return true; } catch { /* keep looking */ }
  }
  return false;
}

// Providers whose binary is present here — what the New Session picker should show.
// Never empty: if nothing resolves (a broken install) fall back to the default so
// the UI still works. Claude, Codex, agy all resolve on a normal owner box.
// A provider that can set itself up (Publik's offer) shows with gate 'setup' until it's usable,
// then 'own_key' while on its own key (the link switches back to yours), else 'change'.
export async function availableProviders() {
  const avail = [];
  for (const k of PROVIDER_KINDS) {
    const p = PROVIDERS[k], on = await providerAvailable(k), offer = p.offer?.();
    if (on || (offer && await providerAvailable(DEFAULT_KIND))) {
      avail.push({ kind: k, label: p.label, ...(p.models && { models: p.models }), ...(offer && { gate: !on ? 'setup' : p.picked?.() ? 'own_key' : 'change' }) });
    }
  }
  return avail.length ? avail : [{ kind: DEFAULT_KIND, label: PROVIDERS[DEFAULT_KIND].label }];
}
