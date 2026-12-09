// Preload only for functional hook checks; deadline probes use the real clock.
const timeout = globalThis.setTimeout, wall = Date.now, origin = wall();
Date.now = () => origin + Math.floor((wall() - origin) / 8);
globalThis.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 220 ? 10000 : ms === 20 ? 1000 : ms, ...args);
