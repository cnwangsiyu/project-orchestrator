// Use a Los Angeles daytime well away from the night-mode boundaries.
export const DAYTIME = Date.parse('2026-12-09T20:00:00Z');

export const realTime = () => Math.floor(performance.timeOrigin + performance.now());

export function setFixtureClock(at, startedAt = null) {
  const NativeDate = Date;
  const anchor = startedAt === 'process' ? realTime() : startedAt;
  const now = anchor === null ? () => at : () => at + realTime() - anchor;
  globalThis.Date = new Proxy(NativeDate, {
    get: (target, property, receiver) => property === 'now' ? now : Reflect.get(target, property, receiver),
    apply: () => new NativeDate(now()).toString(),
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
  });
}

export function clockSource(at = DAYTIME, startedAt = null) {
  return `import { setFixtureClock } from ${JSON.stringify(import.meta.url)}; setFixtureClock(${at}, ${JSON.stringify(startedAt)});`;
}

export const clockArgs = (...args) => ['--import', `data:text/javascript,${encodeURIComponent(clockSource(...args))}`];
