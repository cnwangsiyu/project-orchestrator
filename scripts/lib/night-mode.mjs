import fs from 'node:fs';

let mode, clock;
// Quota helpers are also imported by the digest/autoupdate hook. Don't
// require the night-mode config on startup unless the caller uses the policy.
export const readNightMode = () => mode ??= Object.freeze(JSON.parse(fs.readFileSync(new URL('../../references/kit-config.json', import.meta.url), 'utf8')).nightMode);
const minutes = text => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
export const isNightMode = (now = Date.now()) => {
  const { enabled, start, end, tz } = readNightMode();
  if (!enabled || !Number.isFinite(+now)) return false;
  clock ??= new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const wall = minutes(clock.format(now)), from = minutes(start), until = minutes(end);
  return from > until ? wall >= from || wall < until : wall >= from && wall < until;
};

export function nightEndsAt(now) {
  if (!isNightMode(now)) return null;
  // Search UTC minutes, not a fixed offset or eight hours after start. This
  // preserves the local 07:00 boundary across both DST transitions.
  for (let at = Math.floor(+now / 60_000) * 60_000 + 60_000; at <= +now + 26 * 3_600_000; at += 60_000) {
    if (!isNightMode(at)) return at;
  }
  return null;
}
export const userCardDeadline = at => nightEndsAt(at) ?? at;
export function nightCardDenial() {
  const { start, end, tz } = readNightMode();
  return `Night mode ${start}–${end} ${tz}: orchestrators send no user cards and do not wait for cards. Decide routine items using the recommended or most reasonable option and log what/why/undo; park only must-ask items as night-deferred for one combined morning card per project. Worker-to-owner asks continue. Personal quota top-ups and reset-card proposals are daytime only. Use user-queue.mjs decide-night for routine decisions or defer-night for a must-ask item; continue independent work.`;
}
