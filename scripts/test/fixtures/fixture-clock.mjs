// Fixture civil time is explicit. Do not change the host clock or use civil
// time for transport admission, sleeps, or runner deadlines.
const NativeDate = Date;
export const DAYTIME = Date.parse('2026-12-09T20:00:00Z');
export const FIXTURE_EPOCHS = Object.freeze({ night: Date.parse('2026-12-10T07:30:00Z'), noon: DAYTIME });

const elapsed = () => Number(process.hrtime.bigint() / 1_000_000n);

export function installFixtureClock(at, anchor = null) {
  const start = anchor === 'process' ? elapsed() : anchor;
  const now = start === null ? () => at : () => at + elapsed() - start;
  function FixtureDate(...args) {
    if (!new.target) return new NativeDate(now()).toString();
    return Reflect.construct(NativeDate, args.length ? args : [now()], new.target);
  }
  Object.setPrototypeOf(FixtureDate, NativeDate);
  FixtureDate.prototype = NativeDate.prototype;
  Object.defineProperty(FixtureDate, 'now', { value: now, writable: true, configurable: true });
  globalThis.Date = FixtureDate;
}

export function fixtureClock(at = DAYTIME, { advance = 'fixed' } = {}) {
  if (!Number.isSafeInteger(at) || Math.abs(at) > 8.64e15) throw Error('invalid fixture epoch');
  if (!['fixed', 'shared', 'process'].includes(advance)) throw Error('invalid fixture clock advance mode');
  const anchor = advance === 'shared' ? elapsed() : advance === 'process' ? 'process' : null;
  const source = `import { installFixtureClock } from ${JSON.stringify(import.meta.url)}; installFixtureClock(${at}, ${JSON.stringify(anchor)});`;
  const preload = `data:text/javascript,${encodeURIComponent(source)}`;
  return Object.freeze({
    at,
    source,
    args: Object.freeze(['--import', preload]),
    install: () => installFixtureClock(at, anchor),
    env: (env = {}) => ({ ...env, NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${preload}`].filter(Boolean).join(' ') }),
  });
}

export const clockArgs = at => fixtureClock(at).args;
