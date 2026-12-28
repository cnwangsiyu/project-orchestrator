import fs from 'node:fs';
import { writeJson } from './shared-file.mjs';

export const MODELHUB_LIMITS = Object.freeze({ qpm: 40, tpm: 2280000, pacedQpm: 36, pacedTpm: 2050000 });
const minute = 60000;
export const MODELHUB_WAIT_MS = 10000;
export const retryAfterMs = (value, now) => {
  if (!value) return 0;
  const seconds = Number(value);
  return Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now || 0);
};

export function modelhubRate(file, clock = Date.now) {
  let state = { requests: [], today: null, blockedUntil: 0, pauseUntil: 0, lastLimit: 0, streak: 0 };
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const save = () => writeJson(file, state);
  const requestsAt = now => state.requests.filter(row => now - row.at < minute);
  const used = rows => rows.reduce((sum, row) => sum + row.input, 0);
  const currentDay = now => new Date(now).toISOString().slice(0, 10);
  const emptyDay = date => ({ date, input: 0, cached: 0, output: 0 });
  const peaks = now => state.today?.date === currentDay(now) ? state.today.peaks ?? {} : {};
  return {
    reserve(input, worker) {
      const now = clock();
      if (input > MODELHUB_LIMITS.pacedTpm) return { oversized: true };
      const requests = requestsAt(now);
      const wait = Math.max(state.blockedUntil, state.pauseUntil) - now;
      if (wait > 0) return { wait };
      let sum = used(requests), index = 0;
      while (requests.length - index >= MODELHUB_LIMITS.pacedQpm || sum + input > MODELHUB_LIMITS.pacedTpm)
        sum -= requests[index++].input;
      if (index) return { wait: Math.max(1, requests[index - 1].at + minute - now) };
      const row = { at: now, input, worker, measured: false };
      state.requests = [...requests, row];
      save();
      return { row };
    },
    finish(row, usage) {
      if (row.measured || !Number.isSafeInteger(usage?.input_tokens) || usage.input_tokens < 0) return;
      row.input = usage.input_tokens;
      row.measured = true;
      const day = currentDay(clock());
      if (state.today?.date !== day) state.today = emptyDay(day);
      state.today.input += row.input;
      const counter = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
      state.today.cached += Math.min(row.input, counter(usage.input_tokens_details?.cached_tokens));
      state.today.output += counter(usage.output_tokens);
      if (row.worker) {
        const requests = state.requests.filter(r => r.worker === row.worker);
        const peak = (state.today.peaks ??= {})[row.worker] ?? { qpm: 0, tpm: 0 };
        for (const end of requests.filter(r => r.at >= row.at)) {
          const window = requests.filter(r => r.at <= end.at && end.at - r.at < minute);
          peak.qpm = Math.max(peak.qpm, window.length);
          peak.tpm = Math.max(peak.tpm, used(window.filter(r => r.measured)));
        }
        state.today.peaks[row.worker] = peak;
      }
      save();
    },
    limited(value) {
      const now = clock();
      state.streak = now - state.lastLimit < minute ? state.streak + 1 : 1;
      state.lastLimit = now;
      const delay = Math.max(retryAfterMs(value, now), Math.min(60000, 1000 * 2 ** (state.streak - 1)));
      state.blockedUntil = Math.max(state.blockedUntil, now + delay);
      if (state.streak >= 3) state.pauseUntil = Math.max(state.blockedUntil, now + minute);
      save();
      return Math.max(state.blockedUntil, state.pauseUntil) - now;
    },
    status() {
      const now = clock(), window = requestsAt(now), date = currentDay(now);
      const { input, cached, output } = state.today?.date === date ? state.today : emptyDay(date);
      return { limits: MODELHUB_LIMITS, pausedUntil: state.pauseUntil > now ? state.pauseUntil : null,
        lastMinute: { requests: window.length, input: used(window) }, today: { date, input, cached, output }, workerPeaks: peaks(now) };
    },
  };
}
