// One rg starts up to 12 threads and can close the local admission gate alone. Orchestrator and worker
// sessions therefore read a kit config that limits rg to 4 threads; -j on a command still overrides it. The rg on
// PATH and the one built into Claude Code both read this variable.

// A --bg session does not keep the ID its launcher registered, so a worker shows by its launcher's marker or task folder.
export const workerSession = (input, env = process.env) => env.KIT_WORKER_CLAUDE === '1'
  || /\/\.claude(?:-data)?\/orchestrator\/[^/]+\/tasks\/[^/]+/.test(input.cwd ?? '');

// An existing value wins, also an empty one, which means no config.
export const rgThreadLimitLine = config =>
  `\n[ -n "\${RIPGREP_CONFIG_PATH+x}" ] || export RIPGREP_CONFIG_PATH='${config.replaceAll("'", "'\\''")}'\n`;
