import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withPreparedProfileFixture } from './fixtures/device-kit-wda-start.mjs';

// Real CLI sequence: verify the shared runner while M is stopped, then start
// XCTest, bind a session and calibrate by the launch PID without inventory.
withPreparedProfileFixture(({ update, pass, blocked, calls, read, registryPath, bundle, dir, id, runner, registry, row,
  snapshotRoutes, prepare, calibrate, inventory, missing, makePlan, rawTap, rawGet, rawProof, noProof, input, alertPredicate, inAppModal }) => {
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
  assert.deepEqual(rawProof(tap.readiness.foregroundReadbacks), { ...noProof, received: true, type: 'dict', fields: [
    { name: 'height', type: 'float', value: 896 },
    { name: 'protocol', type: 'int', value: 1 },
    { name: 'width', type: 'float', value: 414 },
  ] });
  assert.deepEqual(foreground.filter(input).map(({ args }) => args), [['POST', rawTap]]);
  assert.deepEqual(wdaPost(rawTap), { x: 373, y: 833, width: 414, height: 896 });
  assert.deepEqual(tap.readiness.tapDispatch.runner, { outcome: 'ACKNOWLEDGED', setupMs: 2, synthesizeMs: 3, ackMs: 61 });
  assert.equal(tap.readiness.tapDispatch.endpoint, `POST ${rawTap}`);
  assert.ok(tap.readiness.tapDispatch.durationMs >= 0);
  assert.ok(!foreground.some(({ tool, args }) => tool === 'wda' && snapshotRoutes.includes(args[1])));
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
});

console.log('device kit prepared WDA runner scenarios passed');
