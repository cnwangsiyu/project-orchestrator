import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withPreparedWdaFixture } from './fixtures/device-kit-wda-start.mjs';

// A different Lynx task can explicitly use the qualified runner on an owned
// non-Profile surface, but cannot reuse it as an ordinary WDA session.
withPreparedWdaFixture(({ lease, register, update, pass, blocked, calls, read, registryPath, bundle, dir }) => {
  const id = 'iphone11', runner = 'com.example.T44WDA2.xctrunner', raw = '/wda/tapRaw';
  const scope = ['--bundle', bundle], runnerArgs = ['--wda-bundle', runner];
  const prepare = ['wda-prepare', id, ...scope, ...runnerArgs, '--prepared-raw'];
  lease(id); register(id);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  const row = { project: 'lynx-view', task: 'R-iphone11-wda-app-foreground', name: 'SpringBoard Readback Candidate', version: '1.0/3', at: 1 };
  registry.devices[id][runner] = row;
  const save = () => fs.writeFileSync(registryPath, JSON.stringify(registry));
  save();
  const snapshots = ['/wda/apps/list', '/wda/activeAppInfo', '/alert/text', '/elements', '/source', '/window/size', '/rotation'];
  update({ wdaBundle: runner, wdaRunnerName: row.name, wdaBuild: '4', wdaTap: true, wdaRequireLiveRunner: true,
    coreAppsHangWithApp: true, wdaLookupHangWithApp: true, wdaForegroundHangRoutes: snapshots, wdaAppState: 4,
    wdaSpringboardAlertV1: true, wdaRawTapV1: true, wdaCoordinateRequiresNoIdle: true });
  blocked('OWNER_UNVERIFIED', ...prepare);
  row.version = '1.0/4'; save();
  blocked('OWNER_UNVERIFIED', 'wda-status', id, ...runnerArgs, '--reuse-only');
  assert.equal(pass(...prepare).runner.version, '1.0/4');
  assert.deepEqual(pass('launch', id, ...scope, '--no-auto-alerts').pids, [200]);

  const makePlan = (name, target, runnerBundle = runner) => {
    const plan = path.join(dir, `${name}.json`), image = path.join(dir, `${name}.png`);
    fs.writeFileSync(plan, JSON.stringify([
      ['wda-status', ...scope, '--wda-bundle', runnerBundle, '--calibrate', '--require-prepared-runner'],
      ['tap', ...scope, '--target', target, '--no-auto-alerts', '--prepared-raw'],
      ['screenshot', ...scope, '--dvt', '--no-input', '--out', image],
    ]));
    return { command: ['run', id, '--plan', plan], image };
  };
  const input = ({ tool, args }) => tool === 'wda' && args[0] === 'POST' && /tap|click|actions|apps\/launch|alert\/accept/i.test(args[1]);
  const verifyDispatch = (trace, point) => {
    assert.deepEqual(trace.filter(input).map(({ args, body }) => [args[1], body]), [[raw, { ...point, width: 414, height: 896 }]]);
    const after = trace.slice(trace.findIndex(input) + 1);
    assert.equal(after.filter(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'screenshot').length, 1);
    assert.ok(!after.some(({ tool }) => tool === 'wda'), 'after raw input use only passive capture and cleanup');
  };
  blocked('USAGE', 'tap', id, ...scope, '--target', 'point:220,246', '--no-auto-alerts', '--prepared-raw');
  blocked('USAGE', ...makePlan('stock', 'point:220,246', 'com.example.T44WDA.xctrunner').command);
  const existing = makePlan('existing', 'point:220,246');
  fs.writeFileSync(existing.image, 'keep');
  const foregroundAt = calls().length;
  blocked('EVIDENCE_PATH', ...existing.command);
  assert.equal(fs.readFileSync(existing.image, 'utf8'), 'keep');
  assert.ok(!calls().slice(foregroundAt).some(({ tool }) => tool === 'wda'));

  const box = { x: 0.25, y: 0.25, width: 0.125, height: 0.125 };
  update({ ocrMatches: [box] });
  for (const [name, target, resolution, point, ocr] of [
    ['song-search', 'point:220,246', 'coordinates', { x: 220, y: 246 }, 0],
    ['webview-phase', 'ocr:Phase', 'passive-frame-ocr', { x: 129, y: 280 }, 1],
  ]) {
    const run = makePlan(name, target), at = calls().length, reads = read().ocrReads ?? 0;
    const receipt = pass(...run.command);
    const [calibrated, tap, capture] = receipt.completed.map(({ result }) => result);
    assert.equal(calibrated.pid, 200);
    assert.equal(calibrated.runnerIdentitySource, 'prepared-receipt');
    assert.equal(tap.tapped, true);
    assert.deepEqual([tap.resolution, tap.point], [resolution, point]);
    assert.deepEqual([capture.source, capture.noInput, capture.pids, capture.out], ['dvt', true, [200], run.image]);
    assert.equal(receipt.runnerCleanup, 'PASS');
    assert.deepEqual(receipt.runnerCleanupReadback.pids, []);
    assert.equal((read().ocrReads ?? 0) - reads, ocr, 'no Profile or accessibility-based target resolution');
    assert.ok(fs.statSync(run.image).size > 0);
    verifyDispatch(calls().slice(at), point);
  }

  for (const [name, target, state, status, reason] of [
    ['outside', 'point:414,895', {}, 'UI_TARGET_UNRESOLVED', 'WDA_POINT_OUT_OF_BOUNDS'],
    ['duplicate', 'ocr:Search', { ocrMatches: [box, box] }, 'UI_TARGET_UNRESOLVED', 'DVT_OCR_LABEL_NOT_UNIQUE'],
    ['background', 'point:220,246', { wdaAppState: 3 }, 'FOREGROUND_MISMATCH', 'WDA_APP_NOT_FOREGROUND'],
    ['alert', 'point:220,246', { wdaSystemAlerts: [{ title: 'Fixture', buttons: ['Allow'] }] }, 'ALERT_PRESENT', 'WDA_SPRINGBOARD_PREDICATE_MATCH'],
    // T492: a full system page is no alert or sheet, and the app still reads as foreground.
    ['contacts-page', 'point:207,824', { contactsPagePid: 61, alertClearanceLines: [
      { text: 'Share All 1 Contacts', x: 0.5, y: 0.92, height: 0.025 }] }, 'SYSTEM_PAGE_PRESENT', 'IOS_CONTACTS_PAGE_VISIBLE'],
    ['contacts-unreadable', 'point:207,824', { contactsPagePid: 61 }, 'IOS_TAP_UNAVAILABLE', 'SYSTEM_PAGE_UNVERIFIED'],
  ]) {
    update({ ocrMatches: [box], wdaAppState: 4, wdaSystemAlerts: [], contactsPagePid: 0, alertClearanceLines: [], ...state });
    const run = makePlan(name, target), at = calls().length;
    const { details } = JSON.parse(blocked(status, ...run.command).stdout);
    assert.equal(details.evidence.reasonCode, reason);
    assert.equal(details.evidence.tapped, false);
    assert.ok(!calls().slice(at).some(input));
    assert.ok(!fs.existsSync(run.image));
  }

  update({ wdaSystemAlerts: [], contactsPagePid: 0, wdaRawTapReceipt: { outcome: 'ACK_TIMEOUT', setupMs: 2, synthesizeMs: 3 } });
  const pending = makePlan('uncertain', 'point:220,246'), at = calls().length;
  const { details } = JSON.parse(blocked('TAP_UNVERIFIED', ...pending.command).stdout);
  assert.equal(details.evidence.tapped, 'UNVERIFIED');
  assert.equal(details.postDispatchCapture.status, 'PASS');
  assert.deepEqual(details.postDispatchCapture.capture.pids, [200]);
  assert.equal(details.postDispatchCapture.capture.out, pending.image);
  assert.equal(details.runnerCleanup, 'PASS');
  verifyDispatch(calls().slice(at), { x: 220, y: 246 });
  assert.ok(!calls().slice(foregroundAt).some(({ tool, args }) =>
    (tool === 'xcrun' && args[3] === 'apps') || (tool === 'pymobiledevice3' && args[0] === 'apps')
    || (tool === 'wda' && snapshots.includes(args[1]))));
}, { project: 'lynx-view', task: 'sticker-test' }, 'com.example.T44WDA2.xctrunner');

console.log('device kit prepared raw WDA tap scenarios passed');
