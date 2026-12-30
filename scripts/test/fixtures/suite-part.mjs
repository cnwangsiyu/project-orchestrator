// A long suite of independent parts can run as several gate entries side by side.
// suite-registry.mjs lists how many parts a suite has and sets SUITE_PART=k/n for
// each. Without it the suite runs every part, so the parts together are the suite.
const wanted = process.env.SUITE_PART;

function selection() {
  const [, part, parts] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(wanted) ?? [];
  if (!part || Number(part) > Number(parts)) throw Error(`invalid SUITE_PART: ${wanted}`);
  return [Number(part), Number(parts)];
}

// Tell whether to run part `index` (from 0) of `count`.
export function suitePart(count) {
  if (wanted === undefined) return () => true;
  const [part, parts] = selection();
  if (parts !== count) throw Error(`SUITE_PART=${wanted}, but this suite has ${count} parts; update suite-registry.mjs`);
  return index => index === part - 1;
}

// For a suite that is a row of independent blocks: tell whether to run the next
// one. The parts take the blocks in turn, so a new block always has a part.
let blocks = 0, ran = 0;
export function nextBlock() {
  if (wanted === undefined) return true;
  const [part, parts] = selection();
  if (!blocks) process.on('exit', code => {
    if (!code && !ran) { console.error(`SUITE_PART=${wanted} has no block; update suite-registry.mjs`); process.exitCode = 1; }
  });
  if (blocks++ % parts !== part - 1) return false;
  ran++;
  return true;
}
