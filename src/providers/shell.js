// A plain shell: the pane's own login shell with no CLI typed in, for quick manual work on the
// host. Not an engine: it is never a stand-in (swap.js), Friday can't start one (mcp.js
// create_session) or see one (liveSessions), and nothing boots, renames or tracks a turn in it.
export const shell = {
  kind: 'shell',
  label: 'Shell',
  command: () => process.env.SHELL || '/bin/sh', // what tmux runs in the pane; checked by providerAvailable
  launchArgs: () => '',
};
