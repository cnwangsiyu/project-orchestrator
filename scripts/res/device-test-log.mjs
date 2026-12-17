import { randomUUID } from 'node:crypto';
import { cleanupMarker } from './device-unattended-cleanup.mjs';

const tagPattern = 'TTK_(?:REGION|AUTOLOGIN)';
const androidTags = 'TTK_(?:REGION|AUTOLOGIN|CLEANUP|EFFECT_CHANNEL|LNXTEST_[A-Z0-9_]{1,32})';
const androidMessage = new RegExp(`^(${androidTags})(?:[ \t]*:[ \t]*|[ \t]+)(.*)$`);
const message = new RegExp(`^(${tagPattern})(?:[ \\t]*:[ \\t]*|[ \\t]+)(.*)$`);
const android = new RegExp(`^(\\s*(?:\\d{10}\\.\\d{3,9}|(?:\\d{4}-)?\\d{2}-\\d{2}[ \\t]+\\d\\d:\\d\\d:\\d\\d\\.\\d{3,9})[ \\t]+(\\d+)[ \\t]+\\d+[ \\t]+[VDIWEFA][ \\t]+)(${androidTags}|System\\.out)[ \\t]*:[ \\t]*(.*)$`);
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

const channel = value => ['local_test', 'inhouse'].includes(value) ? value : undefined;
const boolean = value => typeof value === 'boolean' ? value : undefined;
const effectFields = { requestChannel: channel, channel, region: country, showFiltered: boolean };
const previewFields = { result: value => ['accepted', 'rejected'].includes(value) ? value : undefined,
  asset_available: value => value === '0' || value === '1' || value === 0 || value === 1 ? Number(value) : undefined,
  sticker: value => /^[1-9]\d{0,9}$/.test(String(value)) ? String(value) : undefined };

export function safeTestMarker(tag, payload) {
  if (payload.length > 2048) return;
  if (tag === 'TTK_CLEANUP') return cleanupMarker(`${tag} ${payload}`);
  const preview = /^TTK_LNXTEST_[A-Z0-9_]{1,32}$/.test(tag);
  const spec = tag === 'TTK_EFFECT_CHANNEL' ? effectFields : preview ? previewFields
    : tag === 'TTK_REGION' || tag === 'TTK_AUTOLOGIN' ? markerFields : undefined;
  if (!spec) return;
  if (tag === 'TTK_AUTOLOGIN' && legacyResults.has(payload)) return { result: payload };
  let raw;
  try { raw = JSON.parse(payload); } catch {
    if (tag === 'TTK_AUTOLOGIN' || preview) {
      const fields = payload.split(/[ \t]+/);
      raw = {};
      if (preview && ['accepted', 'rejected'].includes(fields[0])) raw.result = fields.shift();
      for (const field of fields) {
        const pair = /^([a-zA-Z_]+)=([A-Za-z0-9_-]+)$/.exec(field);
        if (!pair) return;
        if (Object.hasOwn(spec, pair[1]) && !Object.hasOwn(raw, pair[1])) raw[pair[1]] = pair[2];
      }
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const fields = Object.entries(spec).flatMap(([key, check]) => {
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
    const [, header, sender, label, body] = match;
    const wrapped = androidMessage.exec(body.trim());
    if (label === 'System.out' && !wrapped) return;
    const tag = label === 'System.out' ? wrapped[1] : label;
    const payload = wrapped?.[1] === tag ? wrapped[2] : body.trim();
    const bound = pid instanceof Set ? pid.has(sender) : Number(sender) === Number(pid);
    const value = bound && safeTestMarker(tag, payload);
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
  const marker = platform === 'android' ? /TTK_(?:REGION|AUTOLOGIN|CLEANUP|EFFECT_CHANNEL|LNXTEST_)/ : /TTK_(?:REGION|AUTOLOGIN)/;
  if (!marker.test(text)) return mask(text);
  const markers = [];
  // Preserve the masker’s whole-stream behavior (including multiline blocks).
  // Only placeholders we inserted on exact, complete records can be restored.
  const prefix = `__RES_DEVICE_MARKER_${randomUUID().replaceAll('-', '')}_`;
  const lines = text.split(/\r?\n/);
  const input = lines.map((line, i) => {
    if (!marker.test(line)) return line;
    const projected = projectLine(line, platform, pid);
    if (projected === undefined) return line;
    const key = markers.length;
    markers.push(i === lines.length - 1 ? '[MASKED LINE: incomplete test marker]' : projected);
    return `${prefix}${key}__`;
  }).join('\n');
  if (!markers.length) return mask(text);
  return mask(input).replace(new RegExp(`^${prefix}(\\d+)__$`, 'gm'), (_, index) => markers[Number(index)]);
}
