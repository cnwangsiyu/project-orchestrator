// Accelerate only opted-in install/inspection watchdogs, not lease timing.
const original = globalThis.setTimeout;
const clock = new Map([[240_000, 2_000], [480_000, 4_000], [1_080_000, 9_000]]);
globalThis.setTimeout = (callback, ms, ...args) => original(callback,
  process.env.FIXTURE_FAST_APK_INSPECTION ? ms >= 265_000 && ms <= 270_000 ? 1800 : ms : clock.get(ms) ?? ms,
  ...args);
