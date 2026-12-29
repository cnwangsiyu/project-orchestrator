import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const budgets = spawnSync('python3', ['-B', fileURLToPath(new URL('./fixtures/device-wda-budget.py', import.meta.url))],
  { encoding: 'utf8', timeout: 10_000 });
assert.equal(budgets.status, 0, budgets.stderr || budgets.error?.message);

function withWdaFixture(run, options) {
  withDeviceFixture(fixture => {
    fixture.env.PYTHONPATH = fileURLToPath(new URL('./fixtures/wda-start-clock/', import.meta.url));
    fixture.env.PYTHONDONTWRITEBYTECODE = '1';
    run(fixture);
  }, options);
}

function withPreparedWdaFixture(run, options, runner = 'com.example.T44WDA.xctrunner') {
  withWdaFixture(fixture => {
    const { dir, env } = fixture;
    const pmdPackage = path.join(dir, 'pmd');
    const pmdModule = fileURLToPath(new URL('./fixtures/wda-prepared-xctest.py', import.meta.url));
    const stub = fs.readFileSync(pmdModule, 'utf8');
    const expectedBundle = "bundle = 'com.example.T44WDA.xctrunner'";
    assert.ok(stub.includes(expectedBundle));
    for (const module of ['remote/userspace_tunnel.py', 'services/dvt/testmanaged/xcuitest.py']) {
      const file = path.join(pmdPackage, 'pymobiledevice3', module);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Keep the stub's runner-identity assertion independent of the kit request.
      fs.writeFileSync(file, stub.replace(expectedBundle, `bundle = ${JSON.stringify(runner)}`));
    }
    env.PYTHONPATH += path.delimiter + pmdPackage;
    env.FIXTURE_PMD_DISPATCH = path.join(dir, 'pymobiledevice3');
    const pmd = path.join(dir, 'bin/pymobiledevice3');
    fs.symlinkSync(path.join(dir, 'bin/fixture'), env.FIXTURE_PMD_DISPATCH);
    fs.unlinkSync(pmd);
    fs.writeFileSync(pmd, '#!/usr/bin/env python3\nimport os, sys\ntool = os.environ["FIXTURE_PMD_DISPATCH"]\nos.execv(tool, [tool, *sys.argv[1:]])\n', { mode: 0o700 });
    run(fixture);
  }, options);
}

// Real CLI sequence: verify the shared runner while M is stopped, then start
// XCTest, bind a session and calibrate by the launch PID without inventory.
withPreparedWdaFixture(({ lease, register, update, pass, blocked, calls, read, registryPath, bundle, dir }) => {
  const id = 'iphone11', runner = 'com.example.T44WDA.xctrunner', version = '48.1.0/481000';
  lease(id); register(id, 'lynx-view', version);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  const row = { project: 'webview-followup', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  registry.devices[id][runner] = row;
  fs.writeFileSync(registryPath, JSON.stringify(registry));

  const snapshotRoutes = ['/wda/apps/list', '/wda/activeAppInfo', '/alert/text', '/elements', '/source', '/window/size', '/rotation'];
  const frame = { anchors: [
    { label: 'home', x: 0.10, y: 0.93, width: 0.07, height: 0.01, luma: { ink: 246, background: 0 } },
    { label: 'profile', x: 0.90, y: 0.93, width: 0.08, height: 0.01, luma: { ink: 231, background: 0 } },
  ] };
  frame.rows = frame.anchors.map(({ label, x, y, height }) => ({ text: label, x, y, height }));
  update({ coreVersion: version, coreAppsHangWithApp: true, wdaLookupHangWithApp: true, wdaBundle: runner,
    wdaTap: true, wdaRequireLiveRunner: true, wdaAppState: 4, wdaForegroundHangRoutes: snapshotRoutes,
    wdaSpringboardAlertV1: true, wdaRawTapV1: true, wdaCoordinateRequiresNoIdle: true, profileClearanceFrame: frame });
  const prepare = ['wda-prepare', id, '--bundle', bundle, '--wda-bundle', runner];
  const calibrate = ['wda-status', id, '--bundle', bundle, '--wda-bundle', runner, '--calibrate', '--require-prepared-runner'];
  const inventory = ({ tool, args }) => tool === 'xcrun' && args[3] === 'apps' || tool === 'pymobiledevice3' && args[0] === 'apps';
  const missing = kind => JSON.parse(blocked('INFRA', ...calibrate).stdout).details.reasonCode === kind;
  assert.ok(missing('WDA_TARGET_LAUNCH_REQUIRED'));
  update({ wdaBuild: '2' });
  blocked('OWNER_UNVERIFIED', ...prepare);
  update({ wdaBuild: undefined, wdaExecutable: 'wrong' });
  assert.equal(JSON.parse(blocked('INFRA', ...prepare).stdout).details.reasonCode, 'WDA_XCTEST_METADATA_UNVERIFIED');
  update({ wdaExecutable: undefined });
  const preflightAt = calls().length;
  const prep = pass(...prepare);
  assert.equal(prep.targetStopped, true);
  assert.deepEqual(prep.runnerPids, []);
  assert.deepEqual(prep.runner, { bundle: runner, name: row.name, version: row.version,
    url: 'file:///private/var/containers/Bundle/Application/wda/Runner.app/' });
  const preflight = calls().slice(preflightAt);
  assert.deepEqual(preflight.filter(inventory).map(({ args }) => args.slice(0, 3)), [['apps', 'query', bundle], ['apps', 'query', runner]]);
  assert.ok(!preflight.some(({ tool, args }) => tool === 'wda' || args.includes('xcuitest')));

  assert.deepEqual(pass('launch', id, '--bundle', bundle, '--no-auto-alerts').pids, [200]);
  const foregroundAt = calls().length;
  const taskDir = path.join(dir, 'code/.claude-data/orchestrator/lynx-view/tasks/test-kit');
  fs.mkdirSync(taskDir, { recursive: true });
  const makePlan = name => {
    const plan = path.join(taskDir, `${name}-plan.json`), image = path.join(taskDir, `${name}.png`);
    fs.writeFileSync(plan, JSON.stringify([
      [calibrate[0], ...calibrate.slice(2)],
      ['tap', '--bundle', bundle, '--target', 'point:373,833', '--no-auto-alerts'],
      ['screenshot', '--bundle', bundle, '--dvt', '--no-input', '--out', image],
    ]));
    return { plan, image };
  };
  const { plan, image } = makePlan('profile');
  // JSON.stringify would round these to integer literals before WDA sees them.
  update({ wdaRawTapPreflightJson: '{"protocol":1,"width":414.0,"height":8.96e2}' });
  const proof = pass('run', id, '--plan', plan);
  update({ wdaRawTapPreflightJson: undefined });
  const [calibrated, tap, capture] = proof.completed.map(({ result }) => result);
  assert.equal(proof.runnerCleanup, 'PASS');
  assert.deepEqual(proof.runnerCleanupReadback, { status: 'PASS', pids: [], runnerPid: 201 });
  assert.equal(tap.tapped, true);
  assert.deepEqual(capture.pids, [200]);
  assert.equal(capture.noInput, true);
  assert.ok(fs.statSync(image).size > 0);
  assert.equal(calibrated.runnerPid, 201);
  assert.equal(calibrated.runnerIdentitySource, 'prepared-receipt');
  assert.equal(calibrated.sessionBound, true);
  assert.equal(calibrated.foreground, true);
  assert.equal(calibrated.pid, 200);
  assert.equal(calibrated.tapped, false);
  assert.equal(read().wdaRunnerPid, 0, 'managed runner exited without a signal to an on-device PID');
  const foreground = calls().slice(foregroundAt);
  assert.deepEqual(foreground.filter(inventory), []);
  assert.equal(foreground.filter(({ args }) => args.includes('--prepared-fixture')).length, 1);
  assert.ok(foreground.some(({ tool, args }) => tool === 'wda' && args[0] === 'GET' && args[1] === '/status'));
  const wdaPost = route => foreground.find(({ tool, args }) => tool === 'wda' && args[0] === 'POST' && args[1] === route)?.body;
  const idleSettings = { waitForIdleTimeout: 0, animationCoolOffTimeout: 0 };
  const capabilities = wdaPost('/session').capabilities.alwaysMatch;
  assert.equal(capabilities.shouldWaitForQuiescence, false);
  assert.equal(capabilities.waitForIdleTimeout, 0);
  assert.deepEqual(wdaPost('/appium/settings').settings, {
    defaultActiveApplication: 'auto', autoClickAlertSelector: '', defaultAlertAction: '', respectSystemAlerts: true, ...idleSettings,
  });
  const rawTap = '/wda/tapRaw', rawGet = `GET ${rawTap}`;
  const rawProof = reads => reads.find(row => row.endpoint === rawGet).rawTapProof;
  const noProof = { received: false, units: 'points', expected: { protocol: 1, width: 414, height: 896 }, fields: [] };
  assert.deepEqual(rawProof(tap.readiness.foregroundReadbacks), { ...noProof, received: true, type: 'dict', fields: [
    { name: 'height', type: 'float', value: 896 },
    { name: 'protocol', type: 'int', value: 1 },
    { name: 'width', type: 'float', value: 414 },
  ] });
  const input = ({ tool, args }) => tool === 'wda' && (args[1] === '/actions'
    || args[0] === 'POST' && /tap|click|apps\/launch|alert\/accept/.test(args[1]));
  assert.deepEqual(foreground.filter(input).map(({ args }) => args), [['POST', rawTap]]);
  assert.deepEqual(wdaPost(rawTap), { x: 373, y: 833, width: 414, height: 896 });
  assert.deepEqual(tap.readiness.tapDispatch.runner, { outcome: 'ACKNOWLEDGED', setupMs: 2, synthesizeMs: 3, ackMs: 61 });
  assert.equal(tap.readiness.tapDispatch.endpoint, `POST ${rawTap}`);
  assert.ok(tap.readiness.tapDispatch.durationMs >= 0);
  assert.ok(!foreground.some(({ tool, args }) => tool === 'wda' && snapshotRoutes.includes(args[1])));
  const alertPredicate = 'GET /wda/res/springboard-alert-v1';
  const inAppModal = 'DVT frame in-app modal and Profile target';
  for (const receipt of [calibrated, tap]) {
    const reads = receipt.readiness.foregroundReadbacks;
    for (const endpoint of ['CoreDevice target process', 'CoreDevice runner process', 'CoreDevice lock state',
      'DVT display geometry', 'SpringBoard interface orientation', 'GET /status', 'GET /appium/settings',
      'POST /wda/apps/state', alertPredicate, 'Passive DVT alert-clearance frame', inAppModal]) {
      assert.ok(reads.some(row => row.endpoint === endpoint && row.status === 'PASS'
        && row.durationMs >= 0 && row.timeoutMs > 0), endpoint);
    }
    assert.deepEqual(reads.find(row => row.endpoint === inAppModal).tabBar.map(({ ink, background, contrast, status }) =>
      [ink, background, contrast, status]), [[246, 0, 246, 'PASS'], [231, 0, 231, 'PASS']]);
  }
  assert.ok(tap.readiness.foregroundReadbacks.some(row => row.stage === 'tap-pre-dispatch' && row.endpoint === 'CoreDevice target process'));
  assert.deepEqual(tap.readiness.foregroundReadbacks.find(row => row.stage === 'tap-pre-dispatch'
    && row.endpoint === 'GET /appium/settings').idleSettings, idleSettings);

  for (const [name, reason, ack, changedPid] of [
    ['lost-http-response', 'ENDPOINT_TIMEOUT'],
    ['late-ack', 'WDA_RAW_TAP_ACK_TIMEOUT', { outcome: 'ACK_TIMEOUT', setupMs: 2, synthesizeMs: 3 }],
    ['failed-ack-changed-pid', 'WDA_RAW_TAP_ACK_FAILED', { outcome: 'ACK_FAILED', setupMs: 2, synthesizeMs: 3, ackMs: 61 }, 210],
  ]) {
    const pending = makePlan(name);
    update({ wdaPreparedTapTimeout: !ack, wdaRawTapReceipt: ack, wdaPreparedTapCapturePid: changedPid });
    const at = calls().length;
    const details = JSON.parse(blocked('TAP_UNVERIFIED', 'run', id, '--plan', pending.plan).stdout).details;
    assert.equal(details.evidence.tapped, 'UNVERIFIED');
    assert.equal(details.evidence.reasonCode, reason);
    assert.equal(details.evidence.endpoint, `POST ${rawTap}`);
    assert.deepEqual(details.evidence.tapDispatch.runner, ack);
    assert.ok(details.evidence.tapDispatch.durationMs >= 0);
    assert.equal(details.evidence.stage, 'tap-dispatch');
    assert.ok(rawProof(details.evidence.foregroundReadbacks).fields.every(field => field.type === 'int'));
    assert.deepEqual(details.completed.map(row => row.action), ['wda-status']);
    assert.equal(details.cancelled, 0);
    assert.equal(details.runnerCleanup, 'PASS');
    assert.deepEqual(details.runnerCleanupReadback.pids, []);
    const trace = calls().slice(at);
    assert.deepEqual(trace.filter(input).map(({ args }) => args), [['POST', rawTap]]);
    const afterTap = trace.slice(trace.findIndex(input) + 1);
    assert.equal(afterTap.filter(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'screenshot').length, 1);
    assert.ok(!afterTap.some(({ tool }) => tool === 'wda'), 'only passive DVT after ambiguous dispatch');
    assert.equal(fs.existsSync(pending.image), changedPid === undefined);
    if (changedPid !== undefined) assert.equal(details.postDispatchCapture.status, 'APP_NOT_RUNNING');
    else {
      assert.equal(details.postDispatchCapture.status, 'PASS');
      assert.equal(details.postDispatchCapture.capture.noInput, true);
      assert.equal(details.postDispatchCapture.capture.source, 'dvt');
      assert.deepEqual(details.postDispatchCapture.capture.pids, [200]);
    }
    update({ iosPID: 200, dvtPidAfterCapture: undefined });
  }
  update({ wdaPreparedTapTimeout: false, wdaRawTapReceipt: undefined, wdaPreparedTapCapturePid: undefined });

  const requireGuardRefusal = (status, code, endpoint) => {
    const from = calls().length;
    const details = JSON.parse(blocked(status, 'run', id, '--plan', plan).stdout).details;
    assert.equal(details.evidence.reasonCode, code);
    assert.equal(details.evidence.tapped, false);
    assert.equal(details.evidence.endpoint, endpoint);
    assert.equal(details.evidence.foregroundReadbacks.at(-1).reasonCode, code);
    assert.equal(details.postDispatchCapture, undefined);
    assert.ok(!calls().slice(from).some(input));
    assert.equal(read().wdaRunnerPid, 0);
    return details;
  };
  update({ wdaRawTapV1: false });
  const unsupported = requireGuardRefusal('IOS_TAP_UNAVAILABLE', 'WDA_RAW_TAP_UNSUPPORTED', rawGet);
  assert.equal(unsupported.action, 'tap');
  assert.deepEqual(rawProof(unsupported.evidence.foregroundReadbacks), noProof);
  update({ wdaRawTapV1: true, wdaRawTapPreflightHang: true });
  const rawTimeout = requireGuardRefusal('WDA_UNAVAILABLE', 'WDA_RAW_TAP_TIMEOUT', rawGet);
  assert.deepEqual(rawProof(rawTimeout.evidence.foregroundReadbacks), noProof);
  update({ wdaRawTapPreflightHang: false });
  for (const [body, field] of [
    ['{"protocol":1,"width":896,"height":414}', { name: 'width', type: 'int', value: 896 }],
    ['{"protocol":1,"width":828,"height":1792,"scale":2}', { name: 'scale', type: 'int', value: 2 }],
    ['{"protocol":true,"width":414,"height":896}', { name: 'protocol', type: 'bool', value: true }],
    ['{"protocol":1,"width":"414","height":896}', { name: 'width', type: 'str', value: '414' }],
    ['{"protocol":1,"width":414.01,"height":896}', { name: 'width', type: 'float', value: 414.01 }],
    ['{"protocol":1,"width":414,"height":1e999}', { name: 'height', type: 'float', value: 'inf' }],
  ]) {
    update({ wdaRawTapPreflightJson: body });
    const invalid = requireGuardRefusal('WDA_UNAVAILABLE', 'WDA_RAW_TAP_UNVERIFIED', rawGet);
    const evidence = rawProof(invalid.evidence.foregroundReadbacks);
    assert.equal(evidence.received, true);
    assert.deepEqual(evidence.expected, noProof.expected);
    assert.deepEqual(evidence.fields.find(row => row.name === field.name), field);
  }
  update({ wdaRawTapPreflightJson: undefined, wdaIgnoreIdleSettings: true });
  const ignored = requireGuardRefusal('IOS_TAP_UNAVAILABLE', 'WDA_IDLE_SETTINGS_UNVERIFIED', 'GET /appium/settings');
  assert.equal(ignored.action, 'wda-status');
  update({ wdaIgnoreIdleSettings: false, wdaIdleDriftAtAlertPredicate: 2 });
  const drift = requireGuardRefusal('IOS_TAP_UNAVAILABLE', 'WDA_IDLE_SETTINGS_UNVERIFIED', 'GET /appium/settings');
  assert.equal(drift.action, 'tap');
  assert.equal(drift.evidence.stage, 'tap-pre-dispatch');
  update({ wdaIdleDriftAtAlertPredicate: undefined, wdaAlertPredicateCount: 0, wdaSpringboardAlertV1: false });
  requireGuardRefusal('WDA_UNAVAILABLE', 'WDA_SPRINGBOARD_PREDICATE_UNSUPPORTED', alertPredicate);
  update({ wdaSpringboardAlertV1: true, wdaSpringboardPredicateHang: true });
  const hung = requireGuardRefusal('WDA_UNAVAILABLE', 'WDA_SPRINGBOARD_PREDICATE_TIMEOUT', alertPredicate);
  assert.equal(hung.cancelled, 2);
  assert.equal(hung.evidence.wdaSessionBound, true);
  assert.equal(hung.evidence.foregroundReadbacks.at(-1).timeoutMs, 2000);
  update({ wdaSpringboardPredicateHang: false, wdaSpringboardProofOverride: { bundleId: bundle } });
  requireGuardRefusal('WDA_UNAVAILABLE', 'WDA_SPRINGBOARD_PREDICATE_UNVERIFIED', alertPredicate);
  update({ wdaSpringboardProofOverride: undefined, wdaSystemAlerts: [{ title: 'Fixture permission', buttons: ['Allow'] }] });
  requireGuardRefusal('ALERT_PRESENT', 'WDA_SPRINGBOARD_PREDICATE_MATCH', alertPredicate);
  const modalFrame = { ...frame, rows: [...frame.rows, { text: 'Updates to our Terms', x: 0.5, y: 0.42, height: 0.02 },
    { text: 'OK', x: 0.5, y: 0.65, height: 0.02 }] };
  update({ wdaSystemAlerts: [], profileClearanceFrames: [frame, modalFrame] });
  const modal = requireGuardRefusal('ALERT_PRESENT', 'DVT_IN_APP_MODAL_VISIBLE', inAppModal);
  assert.equal(modal.action, 'tap', 'recheck the actual dispatch frame, not just calibration');
  const dimmed = { ...frame, anchors: frame.anchors.map(anchor => ({ ...anchor, luma: { ink: 120, background: 0 } })) };
  update({ profileClearanceFrames: [frame, dimmed] });
  const scrim = requireGuardRefusal('IOS_TAP_UNAVAILABLE', 'DVT_PROFILE_SCRIM_UNVERIFIED', inAppModal);
  assert.equal(scrim.action, 'tap');
  assert.deepEqual(scrim.evidence.foregroundReadbacks.at(-1).tabBar.map(({ label, contrast, status }) =>
    [label, contrast, status]), [['home', 120, 'FAIL'], ['profile', 120, 'FAIL']]);
  update({ profileClearanceFrame: frame, wdaIgnoreRespectSystemAlerts: true, wdaRespectSystemAlerts: undefined });
  requireGuardRefusal('IOS_TAP_UNAVAILABLE', 'WDA_ALERT_ROUTING_UNVERIFIED', 'GET /appium/settings');
  update({ wdaIgnoreRespectSystemAlerts: false, wdaAppState: 3 });
  requireGuardRefusal('FOREGROUND_MISMATCH', 'WDA_APP_NOT_FOREGROUND', 'POST /wda/apps/state');
  update({ wdaAppState: 4, wdaPidChangeAtAlertPredicate: 2 });
  const changed = requireGuardRefusal('FOREGROUND_MISMATCH', 'CALIBRATION_LAUNCH_PID_CHANGED', 'CoreDevice target process');
  assert.equal(changed.action, 'tap');
  assert.equal(changed.evidence.stage, 'tap-pre-dispatch');
  update({ iosPID: 200, wdaPidChangeAtAlertPredicate: undefined });

  const staleAt = calls().length;
  row.at++;
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  assert.ok(missing('WDA_RUNNER_PREPARATION_REQUIRED'));
  row.at--;
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  const cacheFile = path.join(dir, 'locks/.device-kit-iphone11-installed.json');
  const cached = JSON.parse(fs.readFileSync(cacheFile));
  fs.writeFileSync(cacheFile, JSON.stringify({ ...cached, lease: 'old-generation' }));
  assert.ok(missing('WDA_RUNNER_PREPARATION_REQUIRED'));
  assert.deepEqual(calls().slice(staleAt).filter(inventory), [], 'strict calibration never falls back to foreground inventory');
  blocked('FOREGROUND_MISMATCH', ...prepare);
  fs.writeFileSync(cacheFile, JSON.stringify(cached));

  const journal = path.join(dir, 'locks/.device-kit-iphone11-wda-' + runner + '.json');
  const signal = ({ tool, args }) => tool === 'xcrun' && args[3] === 'terminate' && args.includes('201');
  const requireStatusFailure = out => {
    const { details } = JSON.parse(out.stdout);
    assert.equal(details.phase, 'status');
    assert.equal(details.reasonCode, 'RUNNER_NOT_READY');
    assert.equal(details.runnerPid, 201);
    return details;
  };
  update({ wdaStatusHang: true, wdaCleanupUnverified: true, wdaLookupHangWithApp: false });
  const immediateAt = calls().length;
  const timeout = requireStatusFailure(blocked('WDA_START_FAILED', ...calibrate));
  assert.equal(timeout.runnerCleanup, 'PASS');
  assert.deepEqual(timeout.runnerCleanupReadback, { status: 'PASS', pids: [], runnerPid: 201, reaped: true });
  assert.equal(calls().slice(immediateAt).filter(signal).length, 1);
  assert.ok(!fs.existsSync(journal));

  update({ wdaLookupHangWithApp: true });
  const pendingAt = calls().length;
  const deferred = requireStatusFailure(blocked('WDA_START_FAILED', ...calibrate));
  assert.equal(deferred.runnerCleanup, 'DEFERRED');
  assert.equal(deferred.runnerCleanupIssue.reasonCode, 'IOS_APP_INVENTORY_TIMEOUT');
  assert.equal(calls().slice(pendingAt).filter(signal).length, 0);
  assert.equal(calls().slice(pendingAt).filter(inventory).length, 1, 'one exact cleanup lookup, no retries');
  assert.equal(JSON.parse(fs.readFileSync(journal)).pid, 201);
  assert.ok(missing('WDA_RUNNER_CLEANUP_PENDING'));
  const cleanup = ['wda-cleanup', id, '--bundle', bundle, '--wda-bundle', runner];
  blocked('FOREGROUND_MISMATCH', ...cleanup);
  assert.deepEqual(pass('terminate', id, '--bundle', bundle, '--yield-cleanup').pids, []);
  update({ wdaRunnerPid: 202 });
  const mismatchAt = calls().length;
  blocked('OWNER_UNVERIFIED', ...prepare);
  assert.equal(read().wdaRunnerPid, 202);
  assert.ok(!calls().slice(mismatchAt).some(({ args }) => args[3] === 'terminate'));
  update({ wdaRunnerPid: 201, wdaStatusHang: false });
  const leftoverAt = calls().length;
  assert.deepEqual(pass(...prepare).runnerCleanup, { status: 'PASS', pids: [], runnerPid: 201, reaped: true });
  assert.equal(calls().slice(leftoverAt).filter(signal).length, 1);
  assert.ok(!calls().slice(leftoverAt).some(({ args }) => args.includes('xcuitest')));
  assert.ok(!fs.existsSync(journal));
  assert.deepEqual(pass(...cleanup).runnerPids, []);
}, { project: 'lynx-view', bundle: 'com.zhiliaoapp.musically.ep', label: 'TikTok M-Staff' });

if (process.env.WDA_START_TEST_CASE === 'prepared') process.exit(0);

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

// T422 SMOKE-RECORD: the verified .ep IPA and warm WDA passed setup and
// launch dispatched, but the diagnostic only retained IOS_TAP_UNAVAILABLE.
// Simulate a bad WDA response after dispatch; the live endpoint cause is unknown.
withWdaFixture(({ lease, register, update, blocked, calls, registryPath, app, bundle, label, read }) => {
  const id = 'iphone11', runner = 'org.example.shared.wda', version = '48.1.0/481000';
  lease(id);
  register(id, 'lynx-view', version);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'shared', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ coreVersion: version, wdaBundle: runner, wdaTap: true, wdaRunnerPid: 201, iosPID: 200 });
  const permissionLines = [
    { text: `“${label}” would like to`, x: 0.49, y: 0.29, height: 0.04 },
    { text: 'find and connect to devices', x: 0.50, y: 0.35, height: 0.04 },
    { text: 'on your local network', x: 0.49, y: 0.41, height: 0.05 },
    { text: 'App-provided body stays private', x: 0.50, y: 0.47, height: 0.04 },
    { text: 'Don’t Allow', x: 0.26, y: 0.63, height: 0.04 },
    { text: 'Allow', x: 0.74, y: 0.63, height: 0.04 },
  ];
  const wrongTitle = [{ ...permissionLines[0], text: '“Another App” would like to' }, ...permissionLines.slice(1)];
  for (const [kind, flag, phase, route, state, capture] of [
    ['OWN_APP_ALERT_PENDING', '--auto-alerts', 'alert', '/alert/text', {}, true],
    ['ALERT_READBACK_UNVERIFIED', '--check-alerts-only', 'foreground', '/wda/apps/list', { permissionLines: wrongTitle }, true],
    ['APP_NOT_RUNNING', '--check-alerts-only', 'alert', '/alert/text', { dvtPidAfterCapture: 202 }, true],
    ['ALERT_READBACK_UNVERIFIED', '--auto-alerts', 'alert', '/alert/text', { rebootLocked: true }, false],
  ]) {
    update({ wdaNonJsonRoute: undefined, wdaNonJsonAfterLaunch: route, permissionLines, dvtPidAfterCapture: undefined,
      rebootLocked: false, ...state });
    const start = calls().length;
    const { stdout } = blocked(kind, 'launch', id, ...app, '--wda-session', 'FWDA', flag);
    const { details } = JSON.parse(stdout);
    if (flag === '--auto-alerts') {
      assert.equal(details.lastReadback, undefined);
      assert.equal(details.wdaPrelaunchReadiness, undefined);
      assert.deepEqual(details.clearance, { state: 'UNVERIFIED', reasonCode: 'PASSIVE_ONLY' });
    } else {
      assert.equal(details.lastReadback.stage, `${phase}-readback`);
      assert.equal(details.lastReadback.reasonCode, 'WDA_INVALID_RESPONSE');
      assert.ok(Number.isFinite(details.wdaPrelaunchReadiness.calibrationMs));
    }
    assert.deepEqual(details.pids, [200]);
    assert.equal(details.foreground, 'UNVERIFIED');
    assert.equal(details.noInput, true);
    if (kind === 'OWN_APP_ALERT_PENDING') {
      assert.equal(details.alertReadback, kind);
      assert.equal(details.alert.bundle, bundle);
      assert.equal(details.alert.kind, 'local-network');
      assert.equal(details.alert.source, 'dvt-frame-ocr');
    } else {
      assert.equal(details.alert, undefined);
      if (kind === 'ALERT_READBACK_UNVERIFIED') assert.equal(details.alertReadback, 'UNVERIFIED');
    }
    assert.doesNotMatch(stdout, /App-provided body|Another App/);
    const trace = calls().slice(start);
    assert.equal(trace.filter(({ tool, args }) => tool === 'xcrun' && args[3] === 'launch').length, 1);
    assert.ok(!trace.some(({ tool, args }) => tool === 'wda' && args[0] === 'POST'
      || tool === 'xcrun' && args[3] === 'terminate' || args.includes('xcuitest')));
    const shots = trace.filter(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('screenshot'));
    assert.equal(shots.length, capture ? 1 : 0);
    if (capture) assert.ok(shots[0].args.includes('--userspace'));
    assert.equal(read().wdaRunnerPid, 201);
  }
}, { project: 'lynx-view', bundle: 'com.zhiliaoapp.musically.ep', label: 'TikTok M-Staff' });

function transportArgs(calls) {
  const start = calls.find(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'xcuitest');
  assert.ok(start, 'expected an XCTest startup');
  return start.args.slice(3, start.args.indexOf('--env'));
}

withWdaFixture(({ dir, lease, register, update, pass, blocked, blockedAfterForegroundWait, calls, read, registryPath, bundle, env }) => {
  const id = 'iphone11', runner = 'org.example.shared.wda';
  blocked('LEASE_REQUIRED', 'wda-status', id);
  lease(id);
  register(id);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'vesdk-mainline', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ wdaBundle: runner, wdaTap: true, wdaRunnerPid: 0, wdaRequireUserspace: true, iosPID: 200 });
  const idleStart = calls().length;
  const idle = JSON.parse(blocked('WDA_UNAVAILABLE', 'wda-status', id, '--reuse-only').stdout);
  assert.equal(idle.details.stage, 'runner-status');
  assert.equal(idle.details.runnerProcessCount, 0);
  assert.ok(!calls().slice(idleStart).some(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('xcuitest')
    || tool === 'wda' && args[0] === 'POST'), 'idle diagnostics do not start a runner or write WDA state');
  const result = pass('wda-status', id);
  assert.equal(result.sessionBound, true);
  assert.deepEqual(transportArgs(calls()), ['--udid', 'FAKEIOS11', '--no-mobdev2', '--userspace']);
  assert.equal(read().wdaRunnerPid, 0, 'cold runner is stopped and read back');
  assert.ok(!calls().some(({ tool, args }) => tool === 'xcrun' && args.includes('launch')));
  assert.ok(!calls().some(({ tool, args }) => tool === 'wda' && /tap|click|apps\/launch/.test(args[1])));
  const reapStart = calls().length;
  update({ wdaCleanupUnverified: true });
  assert.equal(pass('wda-status', id).sessionBound, true);
  assert.equal(read().wdaRunnerPid, 0, 'the verified orphan is reaped');
  const reaped = calls().slice(reapStart).filter(({ tool, args }) => tool === 'xcrun' && args[3] === 'terminate');
  assert.equal(reaped.length, 1);
  assert.equal(reaped[0].args[reaped[0].args.indexOf('--pid') + 1], '201');

  update({ wdaCleanupUnverified: false, wdaReplacementPid: 202 });
  const changedPidStart = calls().length;
  const changedPid = JSON.parse(blocked('WDA_UNAVAILABLE', 'wda-status', id).stdout);
  assert.equal(changedPid.details.reasonCode, 'RUNNER_CLEANUP_UNVERIFIED');
  assert.equal(read().wdaRunnerPid, 202, 'cleanup does not stop a replacement PID');
  assert.ok(!calls().slice(changedPidStart).some(({ tool, args }) => tool === 'xcrun' && args[3] === 'terminate'));

  update({ wdaReplacementPid: undefined, wdaRunnerPid: 0, wdaResetAfterLaunch: true });
  const launchStart = calls().length;
  const launched = pass('launch', id, '--bundle', bundle, '--check-alerts-only');
  assert.equal(launched.alertReadback, 'CLEAR');
  assert.equal(launched.foreground, true);
  assert.equal(launched.alertRecovery.lastReadback.reasonCode, 'WDA_RUNNER_STATUS_UNREACHABLE');
  assert.equal(launched.alertRecovery.lastReadback.lastReadback.reasonCode, 'ENDPOINT_UNREACHABLE');
  const launchTrace = calls().slice(launchStart);
  assert.equal(launchTrace.filter(({ tool, args }) => tool === 'xcrun' && args[3] === 'launch').length, 1);
  assert.equal(launchTrace.filter(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'xcuitest').length, 2);
  assert.ok(!launchTrace.some(({ tool, args }) => tool === 'wda' && /tap|click|apps\/launch/.test(args[1])));
  assert.equal(read().wdaRunnerPid, 0);

  // T505 Dec 12: prelaunch binding succeeds, then the post-launch /status
  // budget expires. Verify both possible native PID observations.
  update({ wdaResetAfterLaunch: false, wdaStatusTimeoutAfterLaunch: true });
  for (const loseRunner of [false, true]) {
    update({ wdaLoseRunnerOnTimeout: loseRunner });
    const from = calls().length;
    const recovered = pass('launch', id, '--bundle', bundle, '--check-alerts-only');
    assert.equal(recovered.foreground, true);
    assert.equal(recovered.alertReadback, 'CLEAR');
    assert.equal(recovered.alertRecovery.lastReadback.reasonCode, 'WDA_RUNNER_STATUS_TIMEOUT');
    assert.equal(recovered.alertRecovery.strategy, loseRunner ? 'rebind-absent-runner' : 'reuse-bound-session');
    const process = recovered.alertRecovery.runnerProcess;
    assert.equal(process.bundle, runner);
    assert.equal(process.boundPid, 201);
    assert.deepEqual(process.pids, loseRunner ? [] : [201]);
    const trace = calls().slice(from);
    const dispatch = trace.findIndex(({ tool, args }) => tool === 'xcrun' && args[3] === 'launch');
    assert.ok(dispatch > 0);
    assert.equal(trace.filter(({ tool, args }) => tool === 'xcrun' && args[3] === 'launch').length, 1);
    assert.equal(trace.filter(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'xcuitest').length, loseRunner ? 2 : 1);
    assert.ok(!trace.some(({ tool, args }) => tool === 'xcrun' && args[3] === 'terminate'));
    if (!loseRunner) assert.ok(!trace.slice(dispatch + 1).some(({ tool, args }) => tool === 'wda' && args[0] === 'POST'));
    assert.equal(read().wdaRunnerPid, 0);
  }
  // T505 v8: /status still answers after native launch, but /window/size
  // hangs under app load. A replacement runner would then lose /status too.
  update({ wdaStatusTimeoutAfterLaunch: false, wdaLoseRunnerOnTimeout: false, wdaCalibrationHangAfterLaunch: true });
  const loadStart = calls().length;
  const underLoad = pass('launch', id, '--bundle', bundle, '--check-alerts-only');
  assert.equal(underLoad.foreground, true);
  assert.equal(underLoad.alertReadback, 'CLEAR');
  assert.ok(Number.isFinite(underLoad.wdaPrelaunchReadiness.calibrationMs));
  assert.equal(underLoad.alertRecovery, undefined);
  const loadTrace = calls().slice(loadStart);
  const launchAt = loadTrace.findIndex(({ tool, args }) => tool === 'xcrun' && args[3] === 'launch');
  assert.ok(launchAt > 0);
  assert.equal(loadTrace.filter(({ tool, args }) => tool === 'xcrun' && args[3] === 'launch').length, 1);
  assert.equal(loadTrace.filter(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'xcuitest').length, 1);
  assert.equal(loadTrace.slice(0, launchAt).filter(({ tool, args }) => tool === 'wda' && args[1] === '/window/size').length, 1);
  const postLaunchReads = loadTrace.slice(launchAt + 1).filter(({ tool }) => tool === 'wda').map(({ args }) => args[1]);
  assert.deepEqual(postLaunchReads, ['/status', '/appium/settings', '/wda/apps/list', '/wda/locked',
    '/status', '/appium/settings', '/alert/text', '/wda/apps/list', '/wda/locked']);
  assert.equal(read().wdaCalibrationHang, true);
  assert.equal(read().wdaRunnerPid, 0, 'the original managed runner is stopped only during cleanup');

  const timeoutStart = calls().length;
  update({ wdaRunnerPid: 201, wdaCalibrationHangAfterLaunch: false });
  // The legacy window calibration still times out with a live runner.
  // The diagnostic must not replace that runner or dispatch input.
  const calibrationTimeout = JSON.parse(blocked('WDA_UNAVAILABLE', 'wda-status', id, '--wda-session', 'FWDA').stdout);
  assert.equal(calibrationTimeout.details.reasonCode, 'WDA_CALIBRATION_TIMEOUT');
  assert.equal(calibrationTimeout.details.stage, 'display-calibration');
  assert.equal(calibrationTimeout.details.lastReadback.stage, 'display-calibration');
  assert.equal(calibrationTimeout.details.lastReadback.reasonCode, 'ENDPOINT_TIMEOUT');
  assert.deepEqual(calibrationTimeout.details.lastReadback.calibrationAttemptsMs, [12000]);
  assert.equal(calibrationTimeout.details.runnerProcessCount, 1);
  assert.equal(calibrationTimeout.details.recovery, undefined);
  assert.equal(read().wdaRunnerPid, 201, 'a warm runner stays live after a calibration timeout');
  const timeoutTrace = calls().slice(timeoutStart);
  assert.equal(timeoutTrace.filter(({ tool, args }) => tool === 'wda' && args[1] === '/window/size').length, 1);
  assert.ok(!timeoutTrace.some(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'xcuitest'
    || tool === 'xcrun' && args[3] === 'terminate' || tool === 'wda' && args[0] === 'POST'));

  // T505 panel pilot: status answered in 8 ms but display calibration
  // timed out. Standalone screenshot binding doesn't need display geometry.
  update({ wdaObservation: true });
  const shotStart = calls().length;
  const shot = pass('screenshot', id, '--bundle', bundle, '--wda', '--out', path.join(dir, 'under-load.png'));
  assert.equal(shot.source, 'wda');
  const shotReads = calls().slice(shotStart).filter(({ tool }) => tool === 'wda');
  assert.ok(shotReads.some(({ args }) => args[1] === '/screenshot'));
  assert.ok(!shotReads.some(({ args }) => args[1] === '/window/size' || /tap|click|apps\/launch/.test(args[1])));
  assert.equal(shotReads.filter(({ args }) => args[1] === '/wda/apps/list').length, 2);
  assert.equal(read().wdaRunnerPid, 201);

  update({ wdaCalibrationHang: false });
  const passiveStart = calls().length;
  const passive = pass('wda-status', id, '--reuse-only', '--calibrate', '--wda-session', 'FWDA');
  assert.ok(Number.isFinite(passive.readiness.calibrationMs));
  assert.deepEqual(calls().slice(passiveStart).filter(({ tool }) => tool === 'wda').map(({ args }) => args),
    [['GET', '/status'], ['GET', '/appium/settings'], ['GET', '/window/size']]);

  const restartStart = calls().length;
  update({ wdaCalibrationResets: 3 });
  const recoveredCalibration = pass('wda-status', id, '--wda-session', 'FWDA');
  assert.equal(recoveredCalibration.sessionBound, true);
  assert.equal(recoveredCalibration.recovery.attempts, 1);
  assert.equal(recoveredCalibration.recovery.cause, 'WDA_CALIBRATION_UNREACHABLE');
  assert.equal(recoveredCalibration.recovery.stage, 'display-calibration');
  const restartTrace = calls().slice(restartStart);
  assert.equal(restartTrace.filter(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'xcuitest').length, 1);
  assert.ok(!restartTrace.some(({ tool, args }) => tool === 'wda' && args[1] === '/wda/tap'));
  assert.ok(!restartTrace.some(({ tool, args }) => tool === 'xcrun' && args[3] === 'terminate'));
  assert.equal(read().wdaRunnerPid, 0);

  update({ wdaRunnerPid: 0, wdaObservation: false, wdaAlert: 'Unrecognized alert', wdaAlertAt: 0 });
  const blockedStart = calls().length;
  blocked('ALERT_PRESENT', 'launch', id, '--bundle', bundle, '--check-alerts-only');
  assert.ok(!calls().slice(blockedStart).some(({ tool, args }) => tool === 'wda' && /tap|click/.test(args[1])));
  for (const flags of [[], ['--check-alerts-only']]) {
    update({ wdaAlert: undefined, wdaSpringboardSamples: 1 });
    const settleStart = calls().length;
    const settled = pass('launch', id, '--bundle', bundle, ...flags);
    assert.equal(settled.foreground, true);
    assert.equal(settled.foregroundReadback.source, 'wda-apps-list');
    const settleTrace = calls().slice(settleStart);
    assert.equal(settleTrace.filter(({ tool, args }) => tool === 'xcrun' && args[3] === 'launch').length, 1);
    const probes = settleTrace.filter(({ tool, args }) => tool === 'wda' && ['/wda/apps/list', '/alert/text'].includes(args[1]));
    assert.deepEqual(probes.map(({ args }) => args[1]), ['/wda/apps/list', '/alert/text', '/wda/apps/list', '/alert/text', '/wda/apps/list'],
      'foreground first, one mismatch diagnostic, then alert readback after the foreground gate');
    assert.ok(!settleTrace.some(({ tool, args }) => tool === 'wda' && /tap|click|apps\/launch/.test(args[1])));
  }
  const previous = { bundleId: 'com.apple.Preferences', pid: 444 };
  const selected = { bundleId: bundle, pid: 200 };
  update({ wdaBackgroundApps: [previous], wdaActiveAppInfo: { ...selected, name: 'Not needed for identity' } });
  for (const flags of [[], ['--check-alerts-only']]) {
    const from = calls().length;
    const mixed = pass('launch', id, '--bundle', bundle, ...flags);
    assert.equal(mixed.foreground, true);
    assert.equal(mixed.foregroundReadback.source, 'wda-active-app-info');
    assert.deepEqual(mixed.foregroundReadback.activeAppInfo, selected);
    assert.deepEqual(mixed.foregroundReadback.frontmost, { bundle, pid: 200, kind: 'target' });
    assert.deepEqual(mixed.foregroundReadback.activeApps.map(({ bundle }) => bundle), [previous.bundleId, bundle]);
    const trace = calls().slice(from);
    assert.equal(trace.filter(({ tool, args }) => tool === 'xcrun' && args[3] === 'launch').length, 1);
    assert.ok(!trace.some(({ tool, args }) => tool === 'wda' && /source|elements|tap|click/.test(args[1])));
  }
  update({ wdaBackgroundApps: undefined, wdaActiveAppInfo: undefined, wdaForeground: 'com.example.other', wdaForegroundPid: 444 });
  const expiryStart = calls().length;
  env.FIXTURE_FOREGROUND_TICK = '5000';
  const expired = JSON.parse(blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'launch', id, '--bundle', bundle).stdout);
  delete env.FIXTURE_FOREGROUND_TICK;
  assert.deepEqual(expired.details.foregroundReadback.frontmost, { bundle: 'com.example.other', pid: 444, kind: 'other-app' });
  assert.deepEqual(expired.details.foregroundReadback.alert, { present: false });
  assert.ok(Number.isFinite(expired.details.elapsedSinceLaunchMs));
  const expiryTrace = calls().slice(expiryStart);
  const checks = expiryTrace.filter(({ tool, args }) => tool === 'wda' && args[1] === '/wda/apps/list').length;
  assert.ok(checks >= 6 && checks <= 8, `40s foreground window with a 5s fixture tick: ${checks} probes`);
  assert.equal(expiryTrace.filter(({ tool, args }) => tool === 'xcrun' && args[3] === 'launch').length, 1);
  update({ wdaForeground: undefined, wdaForegroundPid: undefined, wdaLocked: true, wdaSystemAlerts: [{
    title: 'Fixture alert', buttons: ['OK'], activeApps: [{ bundleId: 'com.apple.springboard', pid: 150 }],
  }] });
  const foreignAlertStart = calls().length;
  const foreignAlert = JSON.parse(blocked('FOREGROUND_MISMATCH', 'launch', id, '--bundle', bundle).stdout);
  assert.deepEqual(foreignAlert.details.foregroundReadback.frontmost, { bundle: 'com.apple.springboard', pid: 150, kind: 'springboard' });
  assert.deepEqual(foreignAlert.details.foregroundReadback.alert, { present: true, kind: 'unrecognized', buttons: ['OK'] });
  assert.ok(Number.isFinite(foreignAlert.details.elapsedSinceLaunchMs));
  assert.ok(!calls().slice(foreignAlertStart).some(({ tool, args }) => tool === 'wda' && /source|elements|tap|click/.test(args[1])));
  update({ wdaLocked: false, wdaSystemAlerts: undefined });
  const warmStart = calls().length;
  update({ wdaRunnerPid: 201 });
  assert.equal(pass('wda-status', id).sessionBound, true);
  assert.ok(calls().slice(warmStart).some(({ tool, args }) => tool === 'wda' && args[1] === '/window/size'),
    'warm status calibrates the same display as guarded taps');
  const busyStart = calls().length;
  update({ wdaStatusDelayMs: 5250 });
  const busy = pass('wda-status', id, '--wda-session', 'FWDA');
  assert.equal(busy.recovery, undefined);
  for (const ready of [busy.bindingReadiness, busy.readiness]) {
    assert.equal(ready.runnerStatusMs.length, 2, 'the second /status request can finish after four seconds');
    assert.ok(ready.runnerStatusMs[1] >= 5000);
    assert.ok(Number.isFinite(ready.calibrationMs) && Number.isFinite(ready.sessionSettingsMs));
  }
  update({ wdaStatusDelayMs: undefined, wdaStatusHang: true });
  const stillRunning = JSON.parse(blocked('WDA_UNAVAILABLE', 'wda-status', id, '--wda-session', 'FWDA').stdout);
  assert.equal(stillRunning.details.reasonCode, 'WDA_RUNNER_STATUS_TIMEOUT');
  assert.equal(stillRunning.details.runnerProcessCount, 1);
  assert.equal(read().wdaRunnerPid, 201, 'timeout alone must not replace an owned live runner');
  assert.ok(!calls().slice(busyStart).some(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('xcuitest')
    || tool === 'xcrun' && args[3] === 'terminate' || tool === 'wda' && args[0] === 'POST'));
  update({ wdaStatusHang: undefined, wdaRunnerPid: 201, wdaWidth: 320 });
  const uncalibrated = JSON.parse(blocked('WDA_UNAVAILABLE', 'wda-status', id).stdout);
  assert.equal(uncalibrated.details.stage, 'display-calibration');
  assert.equal(uncalibrated.details.reasonCode, 'WDA_VIEWPORT_MISMATCH');
  assert.equal(uncalibrated.details.recovery, undefined);
  assert.equal(read().wdaRunnerPid, 201);
  assert.match(uncalibrated.details.reason, /display differs/);
  update({ wdaWidth: undefined, wdaRunnerPid: 0 });
  assert.equal(pass('tap', id, '--bundle', bundle, '--x', '20', '--y', '40', '--no-auto-alerts').tapped, true);

  update({ wdaStartDiagnostic: 'Unable to connect to tunneld' });
  const failure = blocked('WDA_START_FAILED', 'wda-status', id);
  assert.match(failure.stderr, /tunnel unavailable/);
  assert.equal(JSON.parse(failure.stdout).details.stage, 'xctest');
  assert.equal(JSON.parse(failure.stdout).details.storageCause, 'UNVERIFIED');
  assert.equal(read().wdaRunnerPid, 0);
  const diskStart = calls().length;
  update({ wdaStartDiagnostic: 'NSPOSIXErrorDomain Code=28 (No space left on device)', freeBytes: 1439207424 });
  const disk = JSON.parse(blocked('WDA_START_FAILED', 'wda-status', id).stdout).details;
  assert.equal(disk.stage, 'xctest');
  assert.equal(disk.reasonCode, 'XCTEST_NO_SPACE');
  assert.equal(disk.storageCause, 'NO_SPACE_REPORTED');
  assert.equal(disk.storage.freeBytes, 1439207424);
  assert.equal(disk.runnerProcessCount, 0);
  assert.equal(calls().slice(diskStart).filter(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'xcuitest').length, 1);
  update({ wdaStartDiagnostic: undefined, freeBytes: undefined });
  update({ wdaCreated: false, wdaSessionRejected: true });
  const rejected = blocked('WDA_SESSION_UNAVAILABLE', 'wda-status', id);
  assert.equal(JSON.parse(rejected.stdout).details.stage, 'session');
  assert.equal(read().wdaRunnerPid, 0);
  update({ wdaSessionRejected: undefined });
  const beforeMissing = calls().length;
  update({ wdaMissing: true });
  const missing = blocked('RUNNER_MISSING', 'wda-status', id);
  assert.match(missing.stderr, /report to the rules owner: the shared runner must be rebuilt and re-registered/);
  assert.equal(JSON.parse(missing.stdout).details.bundle, runner);
  assert.ok(!calls().slice(beforeMissing).some(({ tool, args }) => ['wda', 'iproxy'].includes(tool)
    || tool === 'pymobiledevice3' && args.includes('xcuitest')));
});

withWdaFixture(({ lease, register, update, blocked, registryPath, calls }) => {
  const id = 'iphone8', runner = 'org.example.legacy.wda';
  lease(id); register(id);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'other-owner', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ wdaLegacy: true, wdaBundle: runner, wdaMissing: true });
  blocked('RUNNER_MISSING', 'wda-status', id);
  assert.ok(!calls().some(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('xcuitest')));

  // Force a simulated exit after command dispatch so this case tests the
  // classic DVT arguments without relying on a compatible installed runner.
  update({ wdaMissing: false, wdaTap: true, wdaXCTestUnavailable: true });
  blocked('WDA_START_FAILED', 'wda-status', id);
  assert.deepEqual(transportArgs(calls()), ['--udid', 'FAKEIOS8', '--no-mobdev2']);
});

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

console.log('device kit WDA startup scenarios passed');
