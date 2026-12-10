const { basename } = require('node:path');

// Only the fixture's device controller sees this clock. Lease timestamps and
// subprocess timeouts stay real, as do the fake ADB and other child processes.
// Policy-only fixtures may budget host tool startup independently of app time.
if (process.env.FIXTURE_STATE && basename(process.argv[1] ?? '') === 'device.mjs') {
  const { performance } = require('node:perf_hooks');
  const callbacks = require('node:timers');
  const toolTimeoutMs = Number(process.env.FIXTURE_FOREGROUND_TOOL_TIMEOUT_MS);
  if (Number.isSafeInteger(toolTimeoutMs) && toolTimeoutMs > 2500 && toolTimeoutMs <= 60000) {
    const realTimeout = callbacks.setTimeout;
    global.setTimeout = callbacks.setTimeout = (fn, ms, ...args) =>
      realTimeout(fn, ms === 2500 ? toolTimeoutMs : ms, ...args);
  }
  const timers = require('node:timers/promises');
  const delay = timers.setTimeout;
  let now = 0;
  Object.defineProperty(performance, 'now', { value: () => now });
  timers.setTimeout = (ms, ...args) => {
    if (ms !== 500) return delay(ms, ...args);
    // Model a foreground poll waking 2 s later, without sleeping in real time.
    now += process.env.FIXTURE_FOREGROUND_TICK === '500' ? 500 : 2000;
    return delay(1, ...args);
  };
  require('node:module').syncBuiltinESMExports();
}
