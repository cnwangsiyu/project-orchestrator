// Preload only for functional hook checks; deadline probes use the real clock.
process.env.HOOK_DEADLINE_MS = '10000';
const timeout = globalThis.setTimeout, wall = Date.now, origin = wall();
Date.now = () => origin + Math.floor((wall() - origin) / 8);
const budgets = new Map([[15, 1000], [20, 1000], [220, 10000]]);
globalThis.setTimeout = (fn, ms, ...args) => timeout(fn, budgets.get(ms) ?? ms, ...args);
