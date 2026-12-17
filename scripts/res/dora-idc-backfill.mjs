import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { need } from './dora-common.mjs';
import { snapshot, replaceJournal } from './dora-journal.mjs';
import { idcInstallHistory } from './dora-idc-health.mjs';

// Explicit one-time migration of the owner-named T426 comparisons. Never scan
// other tasks, renew observation times, or infer install success from cleanup.
export const t426Receipts = ['round19-old2-release.json', 'round19-old3-release.json',
  'round19c-iphone13-release.json', 'round19-beijing-a-release.json'];

export function backfillT426(root, source, now = Date.now) {
  const marker = path.join(root, 'locks', '.dora-ios-install-backfill-t426-v1.json');
  const health = idcInstallHistory(root, 'ios', now);
  if (fs.existsSync(marker)) {
    const saved = JSON.parse(snapshot(marker).text);
    need(saved.version === 1, 'unexpected T426 install backfill marker');
    return { ...saved, idcs: Object.fromEntries(Object.keys(saved.idcs).map(idc => [idc, health.summary(idc)])), alreadyCompleted: true };
  }
  const signals = [], skipped = [];
  for (const name of t426Receipts) {
    const file = path.join(source, name);
    if (!fs.existsSync(file)) { skipped.push(name); continue; }
    const receipt = JSON.parse(snapshot(file).text);
    const bytes = receipt.urlVerification?.bytes;
    const visit = (app, depth = 0) => {
      if (!app || depth > 2) return;
      if (app.previousAttempt) visit(app.previousAttempt, depth + 1);
      const outcome = app.edgeStatus === 'timeout' || app.evidence?.categories?.includes('timeout') ? 'timeout'
        : app.verified === true ? 'success' : null;
      const transport = { 'dora-url-resign': 'bdc-url', 'dora-edge-resign': 'edge', 'dora-resign': 'bdc-local' }[app.transport];
      const at = Date.parse(app.dispatchedAt), durationMs = app.installElapsedMs;
      if (outcome && transport && Number.isSafeInteger(at) && Number.isSafeInteger(durationMs)) {
        signals.push({ idc: receipt.idc, source: `${name}.${transport}.${at}`, event: { at, outcome, bytes, transport, durationMs } });
      }
    };
    for (const app of (receipt.installs ?? []).slice(0, 4)) visit(app);
  }
  const result = { version: 1, observations: 0, skipped, idcs: {} };
  for (const signal of signals) {
    if (health.recordHistorical(signal.idc, signal.event, signal.source)) result.observations++;
    result.idcs[signal.idc] = health.summary(signal.idc);
  }
  need(result.observations > 0, 'T426 backfill found no recent measured install observations');
  // Re-read after retention so the receipt reports the actual current state.
  for (const idc of Object.keys(result.idcs)) result.idcs[idc] = health.summary(idc);
  replaceJournal(marker, result, () => {});
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [rootFlag, root, sourceFlag, source] = process.argv.slice(2);
  need(process.argv.length === 6 && rootFlag === '--root' && sourceFlag === '--source'
    && path.isAbsolute(root ?? '') && path.isAbsolute(source ?? ''), 'usage: dora-idc-backfill.mjs --root /shared --source /T426');
  console.log(JSON.stringify(backfillT426(root, source)));
}
