import { randomUUID } from 'node:crypto';

const tagPattern = 'TTK_(?:REGION|AUTOLOGIN)';
const message = new RegExp(`^(${tagPattern})(?:[ \\t]*:[ \\t]*|[ \\t]+)(.*)$`);
const android = new RegExp(`^(\\s*(?:\\d{10}\\.\\d{3,9}|(?:\\d{4}-)?\\d{2}-\\d{2}[ \\t]+\\d\\d:\\d\\d:\\d\\d\\.\\d{3,9})[ \\t]+(\\d+)[ \\t]+\\d+[ \\t]+[VDIWEFA][ \\t]+)(${tagPattern})[ \\t]*:[ \\t]*(.*)$`);
const ios = /^(?:(?:[A-Z][a-z]{2} +\d{1,2}|(?:\d{4}-)?\d{2}-\d{2})[ T]+\d\d:\d\d:\d\d)(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)? +[^\r\n]+?\[([1-9]\d{0,9})\] +<[^>\r\n]+>:[ \t]*(.*)$/;
const legacyResults = new Set(['success', 'skipped_already_signed_in', 'failure_send_code', 'failure_sign_in',
  'failure_no_foreground_activity', 'failure_attempt_marker']);

export const country = value => typeof value === 'string' && /^[A-Za-z]{2}$/.test(value) && !/^(?:XX|ZZ)$/i.test(value)
  ? value.toUpperCase() : undefined;

export function locale(value) {
  if (typeof value !== 'string' || !/^[a-z]{2,3}(?:[-_][A-Za-z]{4})?(?:[-_](?:[A-Za-z]{2}|\d{3}))?$/i.test(value)) return;
  try { return new Intl.Locale(value.replaceAll('_', '-')).baseName; } catch { /* Unsupported locale. */ }
}

export const appBuild = value => (typeof value === 'string' || Number.isSafeInteger(value))
  && /^\d{1,9}(?:\.\d{1,6}){0,3}(?: \(\d{1,9}\))?$/.test(String(value)) ? String(value) : undefined;

// Code-shaped scalars only, never arbitrary debug strings, objects or arrays.
const symbol = value => typeof value === 'string' && /^[A-Za-z][A-Za-z_-]{0,47}$/.test(value) ? value : undefined;
const errorCode = value => (typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= 999999
  || typeof value === 'string' && /^(?:-?\d{1,6}|[A-Za-z][A-Za-z_-]{0,31}\d{1,6})$/.test(value)) ? value : symbol(value);
const markerFields = {
  loggedIn: value => typeof value === 'boolean' ? value : undefined,
  accountRegion: country, storeRegion: country, priorityRegion: country, sysRegion: country, carrierRegion: country,
  locale, ipRegion: country, appBuild, result: symbol, stage: symbol, errorCode,
};

export function safeTestMarker(tag, payload) {
  if (tag !== 'TTK_REGION' && tag !== 'TTK_AUTOLOGIN' || payload.length > 2048) return;
  // The pinned v4 emitters use plain, hard-coded categories for autologin.
  // There is no passthrough for any other non-JSON message.
  if (tag === 'TTK_AUTOLOGIN' && legacyResults.has(payload)) return { result: payload };
  let raw;
  try { raw = JSON.parse(payload); } catch { return; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const fields = Object.entries(markerFields).flatMap(([key, check]) => {
    if (!Object.hasOwn(raw, key)) return [];
    const value = raw[key] === null ? null : check(raw[key]);
    return value === undefined ? [] : [[key, value]];
  });
  if (fields.length) return Object.fromEntries(fields);
}

function projectLine(line, platform, pid) {
  if (platform === 'android') {
    const match = android.exec(line);
    if (!match) return;
    const [, header, sender, tag, payload] = match;
    const value = Number(sender) === Number(pid) && safeTestMarker(tag, payload.trim());
    return value ? `${header}${tag}: ${JSON.stringify(value)}` : '[MASKED LINE: invalid or unbound test marker]';
  }
  const plain = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const framed = ios.exec(plain);
  const match = message.exec((framed?.[2] ?? plain).trim());
  if (!match) return;
  const [, tag, payload] = match;
  const value = framed && Number(framed[1]) === Number(pid) && safeTestMarker(tag, payload.trim());
  // Do not copy a raw provider host/executable/subsystem prefix into the bypass.
  return value ? `${tag} ${JSON.stringify(value)}` : '[MASKED LINE: invalid or unbound test marker]';
}

export function maskDeviceTestLog(text, platform, pid, mask) {
  if (!text.includes('TTK_REGION') && !text.includes('TTK_AUTOLOGIN')) return mask(text);
  const markers = [];
  // Preserve the masker’s whole-stream behavior (including multiline blocks).
  // Only placeholders we inserted on exact, complete records can be restored.
  const prefix = `__RES_DEVICE_MARKER_${randomUUID().replaceAll('-', '')}_`;
  const lines = text.split(/\r?\n/);
  const input = lines.map((line, i) => {
    if (!line.includes('TTK_REGION') && !line.includes('TTK_AUTOLOGIN')) return line;
    const projected = projectLine(line, platform, pid);
    if (projected === undefined) return line;
    const key = markers.length;
    markers.push(i === lines.length - 1 ? '[MASKED LINE: incomplete test marker]' : projected);
    return `${prefix}${key}__`;
  }).join('\n');
  if (!markers.length) return mask(text);
  return mask(input).replace(new RegExp(`^${prefix}(\\d+)__$`, 'gm'), (_, index) => markers[Number(index)]);
}
