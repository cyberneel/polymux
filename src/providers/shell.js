import { WIN } from '../platform.js';

// A plain shell: the pane's own login shell with no CLI typed in, for quick manual work on the
// host. Not an engine: it is never a stand-in (swap.js), Friday can't start one (mcp.js
// create_session) or see one (liveSessions), and nothing boots, renames or tracks a turn in it.
export const shell = {
  kind: 'shell',
  label: 'Shell',
  plain: true, // no AI: see isPlain
  command: () => (WIN ? 'powershell.exe' : process.env.SHELL || '/bin/sh'), // what tmux runs in the pane; checked by providerAvailable
  launchArgs: () => '',
};

// Neovim in the folder, typed into a plain shell like the CLIs are, so :q leaves you in that shell.
// It runs as you on this host, so it has your ~/.config/nvim, plugins and saved sessions.
export const nvim = {
  kind: 'nvim',
  label: 'Neovim',
  plain: true,
  command: () => 'nvim',
  launchArgs: () => '',
};
