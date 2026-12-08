// Accelerate only the legacy install watchdogs, not native readback or lease timing.
const original = globalThis.setTimeout;
const clock = new Map([[240_000, 2_000], [480_000, 4_000], [1_080_000, 9_000]]);
globalThis.setTimeout = (callback, ms, ...args) => original(callback, clock.get(ms) ?? ms, ...args);
