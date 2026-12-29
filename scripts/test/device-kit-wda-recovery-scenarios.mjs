import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withWdaFixture } from './fixtures/device-kit-wda-start.mjs';

withWdaFixture(({ lease, register, update, pass, blocked, calls, read, registryPath, bundle, dir }) => {
  const id = 'iphone11', runner = 'org.example.shared.wda';
  lease(id); register(id);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'runner-owner', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ wdaBundle: runner, wdaTap: true, wdaRunnerPid: 201, iosPID: 200, wdaUnhealthy: true });
  const start = calls().length;
  const recovered = pass('wda-status', id);
  assert.equal(recovered.sessionBound, true);
  assert.equal(recovered.recovery.attempts, 1);
  const recoveryCalls = calls().slice(start);
  assert.equal(recoveryCalls.filter(row => row.tool === 'pymobiledevice3' && row.args[2] === 'xcuitest').length, 1);
  const stopped = recoveryCalls.filter(row => row.tool === 'xcrun' && row.args[3] === 'terminate');
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0].args[stopped[0].args.indexOf('--pid') + 1], '201');
  assert.equal(read().iosPID, 200, 'recovery leaves target app untouched');
  assert.equal(read().wdaRunnerPid, 0, 'recovered runner cleanup read back');

  update({ wdaRunnerPid: 201, wdaUnhealthy: true, wdaRecoveryFails: true });
  const failedStart = calls().length;
  const failed = JSON.parse(blocked('WDA_START_FAILED', 'wda-status', id).stdout);
  assert.equal(failed.details.reasonCode, 'RUNNER_NOT_READY');
  assert.equal(failed.details.stage, 'runner-status');
  // The last probe may hit the startup deadline before it reads the fixture's 503.
  assert.match(failed.details.lastReadback.reasonCode, /^(WDA_INVALID_RESPONSE|ENDPOINT_TIMEOUT)$/);
  assert.match(failed.details.nextCommand, /res device wda-status iphone11/);
  assert.equal(calls().slice(failedStart).filter(row => row.tool === 'pymobiledevice3' && row.args[2] === 'xcuitest').length, 1);
  assert.equal(read().wdaRunnerPid, 0);

  update({ wdaUnhealthy: false, wdaRecoveryFails: false, wdaRunnerPid: 201, wdaStaleSession: true });
  assert.equal(pass('wda-status', id).sessionBound, true, 'stale session is recreated and configured');
  const tapArgs = ['tap', id, '--bundle', bundle, '--no-auto-alerts'];
  update({ wdaRunnerPid: 201, wdaUnhealthy: true });
  assert.equal(pass(...tapArgs, '--x', '20', '--y', '40').recovery.attempts, 1);

  update({ wdaMatches: 0, ocrMatches: [{ x: 0.1, y: 0.2, width: 0.1, height: 0.05 }], ocrReads: 0 });
  const ocrStart = calls().length;
  const hit = pass(...tapArgs, '--target', 'text:60s');
  assert.equal(hit.resolution, 'screenshot-vision');
  assert.ok(Math.abs(hit.point.x - 62.1) < 0.0001);
  assert.ok(Math.abs(hit.point.y - 201.6) < 0.0001);
  assert.equal(read().ocrReads, 2);
  assert.equal(calls().slice(ocrStart).filter(row => row.tool === 'wda' && row.args[1] === '/screenshot').length, 2);
  const taps = () => calls().filter(row => row.tool === 'wda' && row.args[0] === 'POST' && /tap|click/.test(row.args[1]));
  for (const [state, reason] of [
    [{ ocrMatches: [] }, 'OCR_NO_MATCH'],
    [{ ocrMatches: [{ x: 0.1, y: 0.2, width: 0.1, height: 0.05 }, { x: 0.2, y: 0.3, width: 0.1, height: 0.05 }] }, 'OCR_AMBIGUOUS'],
    [{ ocrMatches: [{ x: 2, y: 0.2, width: 0.1, height: 0.05 }] }, 'OCR_INVALID_BOUNDS'],
    [{ ocrUnavailable: true }, 'OCR_UNAVAILABLE'],
  ]) {
    update({ ocrUnavailable: false, ...state });
    const before = taps().length;
    const failure = JSON.parse(blocked('UI_TARGET_UNRESOLVED', ...tapArgs, '--element-text', '60s').stdout);
    assert.equal(failure.details.reasonCode, reason);
    assert.match(failure.details.nextCommand, /--x X --y Y/);
    assert.equal(taps().length, before);
  }
  update({ ocrUnavailable: false, ocrMoved: true, ocrReads: 0, ocrMatches: [{ x: 0.1, y: 0.2, width: 0.1, height: 0.05 }] });
  const beforeMoved = taps().length;
  blocked('UI_TARGET_CHANGED', ...tapArgs, '--element-text', '60s');
  assert.equal(taps().length, beforeMoved);
  update({ ocrMoved: false, ocrReads: 0, wdaMatches: 2 });
  blocked('UI_TARGET_UNRESOLVED', ...tapArgs, '--element-text', '60s');
  assert.equal(read().ocrReads, 0, 'ambiguity does not trigger OCR');
  update({ wdaMatches: 0 });
  blocked('UI_TARGET_UNRESOLVED', ...tapArgs, '--element-id', '60s');
  assert.equal(read().ocrReads, 0, 'identifier does not trigger OCR');
  blocked('USAGE', ...tapArgs, '--target', 'point:20,40', '--x', '20', '--y', '40');
  blocked('USAGE', ...tapArgs, '--target', 'point:bad');
  const coordinates = pass(...tapArgs, '--target', 'point:20,40');
  assert.equal(coordinates.resolution, 'coordinates');
  assert.deepEqual(coordinates.point, { x: 20, y: 40 });
  blocked('UI_TARGET_UNRESOLVED', ...tapArgs, '--target', 'point:414,40');
  update({ wdaLocked: true, ocrReads: 0 });
  const locked = JSON.parse(blocked('FOREGROUND_MISMATCH', ...tapArgs, '--target', 'text:60s').stdout);
  assert.equal(locked.details.foregroundReadback.locked, true);
  assert.equal(locked.details.foregroundReadback.frontmost.kind, 'target');
  assert.equal(locked.details.elapsedSinceLaunchMs, 'UNVERIFIED', 'a standalone tap has no launch timestamp');
  assert.equal(read().ocrReads, 0, 'locked screen prevents OCR and input');
  update({ wdaLocked: false, wdaMatches: 1, wdaLabel: '60s' });
  assert.equal(pass(...tapArgs, '--target', 'text:60s').resolution, 'accessibility');
  assert.equal(read().ocrReads, 0);

  // Reproduce the live host lookup defect without changing any real tool:
  // iproxy exists under the fixture home, but is absent from its PATH.
  fs.mkdirSync(dir + '/.local/bin', { recursive: true });
  fs.symlinkSync(dir + '/bin/fixture', dir + '/.local/bin/iproxy');
  fs.unlinkSync(dir + '/bin/iproxy');
  assert.equal(pass('wda-status', id).sessionBound, true);
});

withWdaFixture(({ lease, register, update, pass, blocked, calls, registryPath, app, bundle }) => {
  const id = 'iphone11', runner = 'org.example.shared.wda';
  lease(id); register(id, 'orchestrator', '1');
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'shared', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ coreMissing: true, coreAllApps: [{ bundleIdentifier: bundle, name: 'Settings', version: '1', bundleVersion: '1308.4.4',
    url: 'file:///Applications/Preferences.app/', isDeveloperApp: false }], coreAppURL: 'file:///Applications/Preferences.app/',
    wdaBundle: runner, wdaTap: true, wdaRunnerPid: 201, wdaCreated: true, iosPID: 0 });
  blocked('PROTECTED_APP', 'launch', id, ...app, '--arg', 'fixture');
  blocked('PROTECTED_APP', 'tap', id, ...app, '--x', '20', '--y', '40');
  blocked('UNINSTALL_FORBIDDEN', 'uninstall', id, ...app);
  assert.equal(pass('launch', id, ...app).alertReadback, 'CLEAR');
  assert.ok(calls().some(({ tool, args }) => tool === 'xcrun' && args[3] === 'apps' && args.includes('--include-all-apps')));
  assert.ok(!calls().some(({ tool, args }) => tool === 'wda' && /tap|click|apps\/launch/.test(args[1])));
  assert.deepEqual(pass('terminate', id, ...app).pids, []);
}, { project: 'orchestrator', bundle: 'com.apple.Preferences', label: 'Settings' });

// CoreDevice inventory hangs once M is up. The launch receipt and fresh PID
// prove which app to calibrate; the WDA foreground check still has to pass.
withWdaFixture(({ lease, register, update, pass, blocked, calls, read, registryPath, bundle, dir }) => {
  const id = 'iphone11', runner = 'com.example.T44WDA.xctrunner', version = '48.1.0/481000';
  lease(id); register(id, 'lynx-view', version);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'webview-followup', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ coreVersion: version, coreAppsHangWithApp: true, wdaBundle: runner, wdaTap: true });
  assert.deepEqual(pass('launch', id, '--bundle', bundle, '--no-auto-alerts').pids, [200]);
  const fullInventory = ({ tool, args }) => tool === 'xcrun' && args[3] === 'apps';
  const lookups = trace => trace.filter(({ tool, args }) => tool === 'pymobiledevice3' && args[0] === 'apps' && args[1] === 'query');
  const mutations = trace => trace.filter(({ tool, args }) => tool === 'wda' && args[0] === 'POST' && /tap|click|apps\/launch/.test(args[1]));
  function runWithoutInventory(run) {
    const start = calls().length;
    const output = run();
    const trace = calls().slice(start);
    assert.ok(!trace.some(fullInventory));
    assert.deepEqual(mutations(trace), []);
    assert.equal(read().iosPID, 200, 'M stays running');
    return { output, trace };
  }
  update({ iosLookupHang: bundle });
  const calibration = ['wda-status', id, '--bundle', bundle, '--calibrate'];
  const calibrated = runWithoutInventory(() => pass(...calibration));
  assert.equal(calibrated.output.sessionBound, true);
  assert.equal(calibrated.output.foreground, true);
  assert.equal(calibrated.output.tapped, false);
  assert.equal(calibrated.output.readiness.calibrationSource, 'dvt-display');
  assert.deepEqual(lookups(calibrated.trace).map(({ args }) => args[2]), [runner]);

  update({ iosPID: 204 });
  const staleAt = calls().length;
  assert.equal(JSON.parse(blocked('FOREGROUND_MISMATCH', ...calibration).stdout).details.reasonCode, 'CALIBRATION_LAUNCH_PID_CHANGED');
  assert.deepEqual(lookups(calls().slice(staleAt)), []);
  assert.equal(read().wdaRunnerPid, 0);
  update({ iosPID: 200, iosLookupHang: undefined });

  // A missing receipt needs one exact lookup. A timeout isn't proof the runner
  // is uninstalled and must not trigger startup or a broader inventory retry.
  update({ iosLookupHang: runner });
  const unavailable = runWithoutInventory(() => JSON.parse(blocked('INFRA', 'wda-status', id).stdout));
  assert.equal(unavailable.output.details.phase, 'inventory');
  assert.equal(unavailable.output.details.reasonCode, 'IOS_APP_INVENTORY_TIMEOUT');
  assert.equal(unavailable.output.details.subject, 'runner');
  assert.equal(lookups(unavailable.trace).length, 1);
  assert.ok(!unavailable.trace.some(({ args }) => args.includes('xcuitest')));

  update({ iosLookupHang: undefined, wdaStartDiagnostic: 'Unable to connect to tunneld' });
  const start = runWithoutInventory(() => JSON.parse(blocked('WDA_START_FAILED', 'wda-status', id).stdout));
  assert.equal(start.output.details.phase, 'runner-launch');
  assert.equal(lookups(start.trace).length, 1);
  update({ wdaStartDiagnostic: undefined, wdaRunnerPid: 201, wdaStatusHang: true });
  const slow = runWithoutInventory(() => JSON.parse(blocked('WDA_UNAVAILABLE', 'wda-status', id, '--wda-session', 'FWDA').stdout));
  assert.equal(slow.output.details.phase, 'status');
  assert.equal(slow.output.details.runnerProcessCount, 1);
  assert.equal(lookups(slow.trace).length, 1);
  assert.equal(read().wdaRunnerPid, 201);

  // A live warm runner would require fresh installation proof before recovery
  // can signal it. If that lookup hangs, retain the original /status failure.
  update({ wdaStatusHang: false, wdaUnhealthy: true, wdaLookupHangAfterStatus: true });
  const recovery = runWithoutInventory(() => JSON.parse(blocked('WDA_START_FAILED', 'wda-status', id).stdout));
  assert.equal(recovery.output.details.phase, 'status');
  assert.deepEqual(recovery.output.details.recoveryIssue,
    { status: 'INFRA', phase: 'inventory', reasonCode: 'IOS_APP_INVENTORY_TIMEOUT', subject: 'runner-recovery' });
  assert.equal(lookups(recovery.trace).length, 2);
  assert.ok(!recovery.trace.some(({ args }) => args[3] === 'terminate'));

  update({ wdaUnhealthy: false, wdaRunnerPid: 0, wdaLookupHangAfterStatus: false, iosLookupHang: undefined, wdaSessionRejected: true });
  const bind = runWithoutInventory(() => JSON.parse(blocked('WDA_SESSION_UNAVAILABLE', 'wda-status', id).stdout));
  assert.equal(bind.output.details.phase, 'session');
  assert.equal(bind.output.details.lastReadback.stage, 'session');
  assert.equal(lookups(bind.trace).length, 1);
  update({ wdaSessionRejected: false, wdaCleanupUnverified: true, wdaLiveLookupHang: true });
  const cleanup = runWithoutInventory(() => JSON.parse(blocked('INFRA', ...calibration).stdout));
  assert.equal(cleanup.output.details.phase, 'inventory');
  assert.equal(cleanup.output.details.subject, 'runner-cleanup');
  assert.equal(cleanup.output.details.reasonCode, 'IOS_APP_INVENTORY_TIMEOUT');
  assert.equal(cleanup.output.details.wdaResult.sessionBound, true);
  assert.equal(cleanup.output.details.wdaResult.foreground, true);
  assert.equal(cleanup.output.details.wdaResult.tapped, false);
  assert.equal(lookups(cleanup.trace).length, 2);
  assert.ok(!cleanup.trace.some(({ args }) => args[3] === 'terminate'));

  // A kit-verified current-lease install receipt supplies the URL and
  // registered runner identity without even the exact-bundle lookup.
  const { lease: generation } = JSON.parse(fs.readFileSync(path.join(dir, 'locks/.device-kit-iphone11-last-launch.json')));
  const cached = { bundle: runner, name: 'Fixture WDA', version: '1.0/1', sha256: 'a'.repeat(64),
    url: 'file:///private/var/containers/Bundle/Application/wda/Runner.app/' };
  const fingerprint = JSON.stringify([cached.url, cached.name, cached.version]);
  fs.writeFileSync(path.join(dir, 'locks/.device-kit-iphone11-installed.json'),
    JSON.stringify({ lease: generation, entries: [[runner, { fingerprint, app: cached }]] }), { mode: 0o600 });
  update({ wdaCreated: true, wdaConfigured: true });
  const reused = runWithoutInventory(() => pass('wda-status', id, '--reuse-only'));
  assert.equal(reused.output.sessionBound, true);
  assert.equal(lookups(reused.trace).length, 0);
  assert.equal(read().wdaRunnerPid, 201, 'read-only status leaves the live runner untouched');
}, { project: 'lynx-view', bundle: 'com.zhiliaoapp.musically.ep', label: 'TikTok M-Staff' });

console.log('device kit WDA recovery scenarios passed');
