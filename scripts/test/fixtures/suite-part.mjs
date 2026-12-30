// A long suite of independent parts can run as several gate entries side by side.
// suite-registry.mjs lists how many parts a suite has and sets SUITE_PART=k/n for
// each. Without it the suite runs every part, so the parts together are the suite.
const wanted = process.env.SUITE_PART;

// Tell whether to run part `index` (from 0) of `count`.
export function suitePart(count) {
  if (wanted === undefined) return () => true;
  const [, part, parts] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(wanted) ?? [];
  if (!part || Number(part) > Number(parts)) throw Error(`invalid SUITE_PART: ${wanted}`);
  if (Number(parts) !== count) throw Error(`SUITE_PART=${wanted}, but this suite has ${count} parts; update suite-registry.mjs`);
  return index => index === Number(part) - 1;
}
