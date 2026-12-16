const tag = 'TTK_REGION';
export const regionOptions = ['expect-region', 'out'];
const unknown = 'UNVERIFIED';
const country = value => typeof value === 'string' && /^[A-Za-z]{2}$/.test(value) && !/^(?:XX|ZZ)$/i.test(value)
  ? value.toUpperCase() : undefined;

export function expectedRegion(value) {
  if (value === undefined) return;
  const expected = country(value);
  if (!expected) throw Error('--expect-region requires a two-letter country/territory code (for example SG)');
  return expected;
}

function locale(value) {
  if (typeof value !== 'string' || !/^[a-z]{2,3}(?:[-_][A-Za-z]{4})?(?:[-_](?:[A-Za-z]{2}|\d{3}))?$/i.test(value)) return;
  try { return new Intl.Locale(value.replaceAll('_', '-')).baseName; } catch { /* Unsupported locale. */ }
}

function timezone(value) {
  if (typeof value !== 'string' || value.length > 80 || !/^(?:UTC|GMT|[A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)+)$/.test(value)) return;
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return value; } catch { /* Unknown IANA zone. */ }
}

const fields = {
  loggedIn: value => typeof value === 'boolean' ? value : undefined,
  accountRegion: country, storeRegion: country, priorityRegion: country, sysRegion: country, carrierRegion: country,
  locale, ipRegion: country,
  appBuild: value => (typeof value === 'string' || Number.isSafeInteger(value))
    && /^\d{1,9}(?:\.\d{1,6}){0,3}(?: \(\d{1,9}\))?$/.test(String(value)) ? String(value) : undefined,
  timezone,
};

// Only exact marker records are considered. A malformed last marker supersedes
// older state rather than reporting a potentially stale account as verified.
export function regionMarker(message) {
  if (typeof message !== 'string') return;
  const match = /^TTK_REGION(?:\s*:\s*|\s+)(.*)$/.exec(message.trim());
  if (!match) return;
  return markerPayload(match[1]);
}

function markerPayload(text) {
  let object;
  try { if (text.length <= 2048) object = JSON.parse(text); } catch { /* Discard the raw payload. */ }
  if (!object || typeof object !== 'object' || Array.isArray(object)) return {};
  return Object.fromEntries(Object.entries(fields).filter(([key]) => key !== 'timezone' && Object.hasOwn(object, key))
    .flatMap(([key, parse]) => {
      const value = parse(object[key]);
      return value === undefined ? [] : [[key, value]];
    }));
}

export function lastIosRegionLog(output, pid, format = 'json') {
  let marker;
  // Live captures terminated by a watchdog may end mid-line.
  for (const line of output.toString().split(/\r?\n/).slice(0, -1)) {
    if (line.length > 8192 || !line.includes(tag)) continue;
    if (format === 'bdc') {
      // BDC already verified the provider header's executable and exact PID.
      const message = /\[\d+\]\s+<[^>\r\n]+>:\s*(.*)$/.exec(line)?.[1];
      marker = regionMarker(message) ?? marker;
    } else {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.pid === pid) marker = regionMarker(row.message) ?? marker;
    }
  }
  return marker;
}

const read = async (operation, available = () => {}) => {
  try { return await operation(); }
  catch { await available(); } // Never treat a revoked lease or guard as missing evidence.
};

export function commandText(result) {
  if (result?.code === 0 && !result.timedOut && !result.truncated) return result.stdout.toString().trim();
}

const androidRecord = /^\s*(\d{10}\.\d{3,9})\s+(\d+)\s+\d+\s+[VDIWEFA]\s+TTK_REGION\s*:\s*(.*)$/;
const epochClock = /^\d{10}\.\d{3,9}$/;

export async function androidRegionLog(adb, currentPid, available, since) {
  return read(async () => {
    const pid = await currentPid();
    if (!Number.isSafeInteger(pid) || pid <= 0) return;
    if (!epochClock.test(since ?? '')) return;
    const reply = await adb(['logcat', '-d', `--pid=${pid}`, '-T', since, '-v', 'threadtime', '-v', 'epoch', '-v', 'usec', `${tag}:V`, '*:S'], 5000);
    if (reply?.code !== 0 || reply.timedOut || reply.truncated || await currentPid() !== pid) return;
    let marker;
    for (const line of reply.stdout.toString().split(/\r?\n/).slice(0, -1)) {
      if (line.length > 4096) continue;
      const row = androidRecord.exec(line);
      if (row && Number(row[2]) === pid && row[1].padEnd(20, '0') >= since.padEnd(20, '0')) {
        marker = regionMarker(row[3]) ?? markerPayload(row[3]);
      }
    }
    return marker;
  }, available);
}

export async function androidRegionSince(shell, bundle, pid) {
  // Use the device clock and the current process age, never the host timezone
  // or unbounded PID-only history (Android can recycle the PID).
  const clock = commandText(await shell(['date', '+%s'], 2500));
  const process = commandText(await shell(['ps', '-p', String(pid), '-o', 'ELAPSED,NAME'], 2500));
  const row = process?.split('\n').at(-1)?.trim().split(/\s+/);
  if (!/^\d{10}$/.test(clock ?? '') || row?.length !== 2 || row[1] !== bundle) return;
  const elapsed = /^(?:(\d+)-)?(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/.exec(row[0]);
  if (!elapsed) return;
  const [, days = 0, hours = 0, minutes, seconds] = elapsed;
  return `${Number(clock) - Math.min(300, days * 86400 + hours * 3600 + minutes * 60 + Number(seconds) + 1)}.000`;
}

function oneCountry(value) {
  const countries = value?.split(',').map(part => country(part.trim())).filter(Boolean);
  if (countries?.length && new Set(countries).size === 1) return countries[0];
}

// Only the country leaves the phone: never retain the trace body or the public
// IP. No redirects, cookies, configured curl defaults, host-network guess,
// or user-supplied endpoint. Availability of curl and HTTPS varies by phone.
const egress = `command -v curl >/dev/null 2>&1 || exit 1
curl -qfsS --proto '=https' --connect-timeout 2 --max-time 4 --max-filesize 4096 https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | awk '/^loc=[A-Z][A-Z]$/ {print substr($0,5)}'`;

export function androidRegionFallbacks(shell) {
  const prop = async key => commandText(await shell(['getprop', key], 2500));
  return {
    locale: [['android:persist.sys.locale', () => prop('persist.sys.locale')], ['android:system_locales', async () => commandText(await shell(['settings', 'get', 'system', 'system_locales'], 2500))?.split(',')[0]]],
    carrierRegion: [['android:gsm.sim.operator.iso-country', async () => oneCountry(await prop('gsm.sim.operator.iso-country'))],
      ['android:gsm.operator.iso-country', async () => oneCountry(await prop('gsm.operator.iso-country'))]],
    timezone: [['android:persist.sys.timezone', () => prop('persist.sys.timezone')]],
    ipRegion: [['android:device-https-cloudflare-trace', async () => commandText(await shell(['sh', '-c', egress], 5500))]],
  };
}

export function iosRegionFallbacks(readKey, source) {
  return {
    locale: [[source + ':Locale', () => readKey('Locale', 'com.apple.international')]],
    carrierRegion: [[source + ':MobileSubscriberCountryCode', () => readKey('MobileSubscriberCountryCode')]],
    timezone: [[source + ':TimeZone', () => readKey('TimeZone')]],
  };
}

export async function regionSummary({ bundle, expected, app, appSource, fallbacks, available }) {
  const observations = {};
  for (const [key, parse] of Object.entries(fields)) {
    let value = app?.[key], source = appSource;
    for (const [from, probe] of value === undefined ? fallbacks[key] ?? [] : []) {
      value = parse(await read(probe, available));
      if (value !== undefined) { source = from; break; }
    }
    observations[key] = value === undefined ? { status: unknown, value: null, source: null }
      : { status: 'VERIFIED', value, source };
  }
  // sysRegion precedes locale in the shape; only a verified locale can fill it.
  const systemLocale = observations.locale;
  if (observations.sysRegion.status === unknown && systemLocale.value) {
    const value = country(new Intl.Locale(systemLocale.value).region);
    if (value) observations.sysRegion = { status: 'VERIFIED', value, source: systemLocale.source + ':locale-region' };
  }
  await available();
  const account = observations.loggedIn.value === true && observations.accountRegion.value;
  return { bundle, verdict: !account ? unknown : !expected ? 'VERIFIED' : account === expected ? 'MATCH' : 'MISMATCH',
    expectedRegion: expected ?? null, fields: observations };
}
