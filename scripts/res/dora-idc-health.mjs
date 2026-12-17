import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { snapshot } from './dora-journal.mjs';
import { writeNew } from './dora-lease-common.mjs';

export const installHealthWindowMs = 6 * 60 * 60 * 1000;
export const installSizeBucket = bytes => !Number.isSafeInteger(bytes) || bytes <= 0 ? null
  : bytes >= 512 * 2 ** 20 ? 'large' : bytes >= 128 * 2 ** 20 ? 'medium' : 'small';
export const deviceIdc = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,36}$/.test(value) ? value : null;
const transports = ['bdc-local', 'bdc-url', 'edge', 'adb-install', 'parallel-adb-push'];
const eventName = /^\d{13,16}-[a-f0-9-]{36}\.json$/;

// Only our dispatched installs feed this cache. No device, app or URL identity
// is retained. Immutable private events avoid concurrent read/modify/write loss.
export function idcInstallHistory(root, platform, now = Date.now) {
  const directory = idc => path.join(root, 'locks', `.dora-${platform}-install-health-${idc}`);
  const entries = idc => {
    if (!['ios', 'android'].includes(platform) || !deviceIdc(idc)) return [];
    try {
      const dir = directory(idc), stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077) return [];
      return fs.readdirSync(dir).filter(name => eventName.test(name)).flatMap(name => {
        try {
          const row = JSON.parse(snapshot(path.join(dir, name)).text);
          if (!Number.isSafeInteger(row.at) || row.at <= 0 || !['success', 'timeout'].includes(row.outcome)
            || !['small', 'medium', 'large'].includes(row.bucket) || !transports.includes(row.transport)
            || !Number.isSafeInteger(row.durationMs) || row.durationMs < 0) return [];
          return [{ name, ...Object.fromEntries(['at', 'outcome', 'bucket', 'transport', 'durationMs'].map(key => [key, row[key]])) }];
        } catch { return []; }
      });
    } catch { return []; }
  };
  const recent = row => now() >= row.at && now() - row.at < installHealthWindowMs;
  const summary = idc => {
    const large = entries(idc).filter(row => recent(row) && row.bucket === 'large');
    const timeouts = large.filter(row => row.outcome === 'timeout').length;
    return { largeTimeouts: timeouts, largeSuccessAt: Math.max(0, ...large.filter(row => row.outcome === 'success').map(row => row.at)),
      poor: timeouts >= 2 };
  };
  const record = (idc, { outcome, bytes, transport, durationMs, at: observedAt }, source) => {
    const bucket = installSizeBucket(bytes), at = source ? observedAt : now();
    if (source && (!/^[a-z0-9.-]{1,160}$/.test(source) || !Number.isSafeInteger(at) || at > now() || now() - at >= installHealthWindowMs)) return null;
    if (!['ios', 'android'].includes(platform) || !deviceIdc(idc) || !bucket
      || !['success', 'timeout'].includes(outcome) || !transports.includes(transport)
      || !Number.isSafeInteger(at) || at <= 0 || !Number.isFinite(durationMs) || durationMs < 0) return null;
    const event = { at, outcome, bucket, transport, durationMs: Math.round(durationMs) };
    try {
      const dir = directory(idc);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077) return null;
      const digest = source && createHash('sha256').update(source).digest('hex').slice(0, 32);
      const id = digest ? digest.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') : randomUUID();
      const file = path.join(dir, `${at}-${id}.json`), text = JSON.stringify(event) + '\n';
      try { writeNew(file, text); } catch (error) {
        if (!source || error.code !== 'EEXIST' || snapshot(file).text !== text) throw error;
      }
      // Two newest events per outcome/size/transport preserve the skip threshold
      // even after many successes. At most 60 recent records remain per IDC.
      const counts = new Map();
      for (const row of entries(idc).sort((a, b) => b.at - a.at || b.name.localeCompare(a.name))) {
        if (!recent(row)) { fs.rmSync(path.join(dir, row.name), { force: true }); continue; }
        const key = `${row.outcome}/${row.bucket}/${row.transport}`, count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        if (count > 2) fs.rmSync(path.join(dir, row.name), { force: true });
      }
      return event;
    } catch { return null; } // Health hints must never interrupt device cleanup.
  };
  return { record, summary, recordHistorical: (idc, event, source) => record(idc, event, source) };
}

export function idcSelection(idc, health, opts = {}) {
  const state = health.summary(idc);
  const pinned = opts.idc !== undefined;
  return { idc: deviceIdc(idc), ...state,
    reason: pinned ? 'caller pinned IDC' : state.largeSuccessAt ? 'recent large-artifact install success'
      : idc === opts['prefer-idc'] ? 'caller preferred IDC' : 'no recent large-artifact install success',
    ...(pinned && state.poor && { warning: 'pinned IDC has at least two large-install timeouts in the last 6 h; honoring --idc' }) };
}

export function compareIdcSelection(a, b, preferred) {
  return b.largeSuccessAt - a.largeSuccessAt || Number(b.idc === preferred) - Number(a.idc === preferred);
}
