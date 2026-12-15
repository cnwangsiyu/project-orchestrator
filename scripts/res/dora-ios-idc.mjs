import fs from 'node:fs';
import path from 'node:path';
import { need } from './dora-common.mjs';
import { snapshot, replaceJournal } from './dora-journal.mjs';

export const iosIdcTtlMs = 24 * 60 * 60 * 1000;
export const iosIdc = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,36}$/.test(value) ? value : null;
export const forbiddenIosIdc = body => body?.operation === 'bdc' && body.message === 'Forbidden Device IDC';

export function checkIosIdcOptions(opts, platform = 'ios') {
  const preferred = opts['prefer-idc'];
  need(platform === 'ios' || opts.idc === undefined && preferred === undefined, 'Dora IDC selectors are iOS only');
  need(opts.idc === undefined || iosIdc(opts.idc), 'invalid Dora iOS --idc');
  need(preferred === undefined || iosIdc(preferred), 'invalid Dora iOS --prefer-idc');
  need(opts.idc === undefined || preferred === undefined, 'use either --idc or --prefer-idc for Dora iOS');
}

// Independent atomic files let concurrent controllers update different IDCs and
// keep an active denial even if an already-in-flight controller reaches READY.
// The cache contains only validated IDC labels, signal kinds and timestamps.
export function iosIdcHistory(root, now = Date.now) {
  const file = (idc, kind) => path.join(root, 'locks', `.dora-ios-idc-${kind}-${idc}.json`);
  const recent = (idc, kind) => {
    if (!iosIdc(idc)) return 0;
    try {
      const at = JSON.parse(snapshot(file(idc, kind)).text);
      const age = now() - at;
      return Number.isSafeInteger(at) && age >= 0 && age < iosIdcTtlMs ? at : 0;
    } catch { return 0; }
  };
  const record = (idc, kind) => {
    if (!iosIdc(idc)) return;
    // Hints are best effort: a cache write must never interrupt cleanup.
    try { replaceJournal(file(idc, kind), now(), () => {}); } catch { /* No cache update. */ }
  };
  return {
    denied: idc => !!recent(idc, 'forbidden'),
    readyAt: idc => recent(idc, 'ready'),
    recordForbidden: idc => record(idc, 'forbidden'),
    recordReady: idc => record(idc, 'ready'),
  };
}
