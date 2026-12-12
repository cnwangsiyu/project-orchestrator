const tool = String.raw`((?:(?:clang(?:\+\+)?|gcc|g\+\+|cc|c\+\+)(?:-\d{1,3}(?:\.\d{1,2}){0,2})?|cmake|ninja(?:-build)?|(?:g?make|meson|pkg-config|ld|ar|as)))`;
const spawnMissing = new RegExp(String.raw`^\s*(?:#\s*)?(?:Error:\s*|error:\s*['"])?spawn(?:Sync)?\s+${tool}\s+ENOENT(?:['"]|\s*$)`);
const shellMissing = new RegExp(String.raw`^(?:[^:]+: )?(?:line \d+: )?${tool}: command not found$`);

// Command output is arbitrary. Require a failed exit and a concrete spawn
// diagnostic; for TAP, every failed record must have its own such diagnostic.
export function toolchainFailure() {
  const tools = new Set();
  let tapFailure, unrelated = false, sawSpawn = false;
  const finishTapFailure = () => {
    if (tapFailure === false) unrelated = true;
    tapFailure = undefined;
  };
  return {
    observe(line) {
      const text = line.trim();
      if (/^(?:not ok|ok)\b|^\d+\.\.\d+\b/.test(text)) {
        finishTapFailure();
        if (/^not ok\b/.test(text)) tapFailure = false;
      }
      if (/\b(?:AssertionError|ERR_ASSERTION)\b/.test(text)) unrelated = true;
      const spawn = spawnMissing.exec(line)?.[1];
      const shell = shellMissing.exec(text)?.[1];
      if (spawn || shell) {
        tools.add(spawn || shell);
        if (tapFailure !== undefined && spawn) tapFailure = true;
      }
      if (spawn) sawSpawn = true;
    },
    reason(exit) {
      finishTapFailure();
      if (!exit || unrelated || !tools.size || (!sawSpawn && exit !== 127)) return undefined;
      return { reason: 'missing-toolchain', toolchain: { code: 'ENOENT', tools: [...tools].sort() } };
    },
  };
}
