const shellQuote = s => "'" + s.replaceAll("'", "'\\''") + "'";

// Git accepts any nonzero exit as denial. Only treat an explicit guard block as one.
export function prePushHook(adapter, { shared } = {}) {
  const state = shared ? `RULES_SHARED=${shellQuote(shared)} ` : '';
  return `#!/bin/sh\n# project-orchestrator tool-guard H2\n${state}${shellQuote(process.execPath)} ${shellQuote(adapter)} --pre-push "$1"\n[ "$?" != 2 ]\n`;
}
