import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ lease, update, register, bundle, label, project, task, app, pass, blocked,
  packageDir, appPin, approval, addCard, appendCards, card, plan, registryPath, calls, dir }) => {
  const id = 'iphone11', runner = 'org.example.fixture.wda', cardId = 'C-fixture-ios-tap';
  const runnerArgs = ['--wda-bundle', runner, '--wda-name', 'Fixture WDA', '--wda-session', 'FWDA'];
  const selection = ['--element-id', 'fixture.record'];
  const base = [...app, ...runnerArgs];
  const args = [...base, ...selection, '--no-auto-alerts'];
  const rows = () => calls().filter(row => row.tool === 'wda');
  const clicks = () => rows().filter(row => row.args[1].endsWith('/click'));
  const notTapped = (kind, ...args) => {
    const before = clicks().length;
    const got = blocked(kind, 'tap', id, ...args);
    assert.equal(clicks().length, before);
    return got;
  };

  blocked('LEASE_REQUIRED', 'tap', id, ...args);
  lease(id);
  update({ wdaTap: true, wdaBundle: runner, wdaRunnerPid: 201, iosPID: 200 });
  const at = Math.floor(Date.now() / 1000);
  const registry = (appRow = {}, runnerRow = {}) => fs.writeFileSync(registryPath, JSON.stringify({
    schema: 1, devices: { [id]: {
      [bundle]: { project, task: 'previous-task', name: label, version: '1.0/1', at, ...appRow },
      [runner]: { project: 'runner-owner', task: 'runner-task', name: 'Fixture WDA', version: '1.0/1', at, ...runnerRow },
    } },
  }));
  register(id);
  notTapped('OWNER_UNVERIFIED', ...args);
  registry({}, { replacement: { phase: 'active' } });
  notTapped('OWNER_UNVERIFIED', ...args);
  registry({}, { name: 'Other WDA' });
  notTapped('OWNER_UNVERIFIED', ...args);
  registry({ project: 'wrong-project' });
  notTapped('WRONG_OWNER', ...args);
  registry();
  notTapped('USAGE', ...base, '--x', '20');
  notTapped('USAGE', ...args, '--element-text', 'Start Recording');
  notTapped('USAGE', ...args, '--row-text', 'row');
  update({ coreMissing: true });
  notTapped('APP_GUARD_REFUSED', ...args);
  update({ coreMissing: false, iosPID: 0 });
  notTapped('FOREGROUND_MISMATCH', ...args);
  update({ iosPID: 200 });
  assert.equal(rows().length, 0);

  for (const build of [
    { productBundleIdentifier: 'org.example.other.wda' },
    { bundleId: runner, productBundleIdentifier: 'org.example.other.wda' },
    {},
  ]) {
    const before = rows().length;
    update({ wdaStatusBuild: build });
    notTapped('WDA_UNAVAILABLE', ...args);
    assert.deepEqual(rows().slice(before).map(row => row.args), [['GET', '/status']]);
  }
  const beforeForward = rows().length;
  update({ wdaStatusBuild: undefined, wdaSeparateListener: true });
  assert.match(notTapped('WDA_UNAVAILABLE', ...args).stderr, /listener is not the owned iproxy process/);
  assert.equal(rows().length, beforeForward);
  update({ wdaSeparateListener: false });

  for (const [state, kind] of [
    [{ wdaDefault: 'auto', wdaDefaultAlert: 'accept' }, 'IOS_TAP_UNAVAILABLE'],
    [{ wdaAutoSelector: 'any' }, 'IOS_TAP_UNAVAILABLE'],
    [{ wdaWrongSession: true }, 'WDA_SESSION_UNAVAILABLE'],
    [{ dvtPixels: { width: 800, height: 1792 } }, 'WDA_UNAVAILABLE'],
    [{ wdaRotation: { x: 0, y: 0, z: 180 } }, 'WDA_UNAVAILABLE'],
    [{ wdaAlertUnknown: true }, 'WDA_UNAVAILABLE'],
    [{ wdaForeground: 'com.apple.Preferences' }, 'FOREGROUND_MISMATCH'],
    [{ wdaForeground: 'com.apple.springboard' }, 'FOREGROUND_MISMATCH'],
    [{ wdaForeground: 'org.example.other' }, 'FOREGROUND_MISMATCH'],
    [{ wdaForegroundPid: 999 }, 'FOREGROUND_MISMATCH'],
    [{ wdaAmbiguousForeground: true }, 'FOREGROUND_MISMATCH'],
    [{ wdaLocked: true }, 'FOREGROUND_MISMATCH'],
    [{ wdaSwitchAt: 3 }, 'FOREGROUND_MISMATCH'],
    [{ wdaMissingRoot: true }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaMatches: 0 }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaMatches: 2 }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaName: 'not-an-exact-match' }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaLabel: 'fixture.record' }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaHittable: false }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaX: 500 }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaMoved: true }, 'UI_TARGET_CHANGED'],
    [{ wdaNewHandle: true }, 'UI_TARGET_CHANGED'],
  ]) {
    update(state);
    notTapped(kind, ...args);
    update({ ...Object.fromEntries(Object.keys(state).map(name => [name, undefined])), wdaRunnerPid: 201 });
  }

  update({ wdaAlert: 'password=fixture-value\nsecond line', wdaAlertAt: 3, wdaSwitchAt: 3 });
  const alert = notTapped('ALERT_PRESENT', ...args);
  assert.doesNotMatch(alert.stdout + alert.stderr, /fixture-value|second line/);
  fs.writeFileSync(plan, JSON.stringify([['tap', ...args], ['tap', ...args]]));
  assert.equal(JSON.parse(blocked('ALERT_PRESENT', 'run', id, '--plan', plan).stdout).details.cancelled, 1);
  update({ wdaAlert: null, wdaAlertAt: null, wdaSwitchAt: null });

  const start = rows().length;
  update({ wdaStatusBuild: { bundleId: runner } });
  const result = pass('tap', id, ...args);
  assert.equal(result.tapped, true);
  assert.equal(result.bundle, bundle);
  const requests = rows().slice(start);
  assert.deepEqual(requests[0].args, ['GET', '/status']);
  const samples = requests.filter(row => row.args[1] === '/element/approved-root/elements');
  assert.equal(samples.length, 2);
  assert.ok(samples[1].at - samples[0].at >= 300);
  assert.ok(requests.filter(row => row.args[0] === 'POST').every(row =>
    ['/elements', '/element/approved-root/elements', '/element/approved-control/click'].includes(row.args[1])));
  assert.deepEqual(clicks()[0].body, {});
  assert.ok(!requests.some(row => row.args[1] === '/window/size'));
  assert.ok(samples.every(row => row.body.using === 'predicate string'));
  for (const option of ['--element-text', '--element-desc']) {
    assert.equal(pass('tap', id, ...base, option, 'Start Recording').tapped, true);
  }
  const modalStart = rows().length;
  update({ wdaCalibrationHang: true });
  assert.equal(pass('tap', id, ...base, '--element-text', 'Start Recording', '--no-auto-alerts').tapped, true);
  const modalRequests = rows().slice(modalStart);
  assert.ok(!modalRequests.some(row => ['/window/size', '/source'].includes(row.args[1])));
  assert.equal(modalRequests.filter(row => row.args[1].endsWith('/click')).length, 1);
  update({ wdaCalibrationHang: false });
  update({ wdaLabel: 'It\'s "recording"' });
  assert.equal(pass('tap', id, ...base, '--element-text', 'It\'s "recording"').tapped, true);
  assert.equal(clicks().length, 5);
  update({ wdaLabel: null, wdaClickFailed: true });
  blocked('TAP_UNVERIFIED', 'tap', id, ...args);
  assert.equal(clicks().length, 6);
  update({ wdaClickFailed: false, wdaAlert: 'Allow once?', wdaAlertAt: 4 });
  assert.equal(JSON.parse(blocked('ALERT_PRESENT', 'tap', id, ...args).stdout).details.tapped, true);
  assert.equal(clicks().length, 7);
  const journal = fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8');
  assert.match(journal, /action=tap .*lease-owned target="id:fixture.record" result=PASS/);
  assert.match(journal, /action=tap .*result=TAP_UNVERIFIED/);
  assert.match(journal, /action=tap .*result=ALERT_PRESENT_AFTER_TAP/);
  assert.ok(!calls().some(row => row.tool === 'xcrun' && row.args.includes('launch')));
  // No WDA flags, app name, card, selector registration or same-lease install.
  update({ wdaAlert: null, wdaAlertAt: null, wdaRunnerPid: 0 });
  assert.equal(pass('tap', id, '--bundle', bundle, '--x', '20', '--y', '40').tapped, true);
  assert.ok(calls().some(row => row.tool === 'pymobiledevice3' && row.args.includes('xcuitest')));
  assert.ok(rows().some(row => row.args.join(' ') === 'POST /session'));
  assert.equal(rows().filter(row => row.args[1] === '/wda/tap').length, 1);
  update({ wdaRunnerPid: 201, wdaStaleSession: true });
  const sessions = () => rows().filter(row => row.args.join(' ') === 'POST /session').length;
  const beforeRecovery = sessions();
  assert.equal(pass('text', id, '--bundle', bundle, '--value', 'fixture text').textSent, true);
  assert.equal(sessions(), beforeRecovery + 1, 'replace a stale discovered session only once');
  const textPosts = () => rows().filter(row => row.args.join(' ') === 'POST /element/field/value').length;
  const beforePrivateField = textPosts();
  update({ wdaFieldLabel: 'Verification code' });
  blocked('UI_TARGET_UNRESOLVED', 'text', id, '--bundle', bundle, '--value', 'fixture text');
  assert.equal(textPosts(), beforePrivateField);
});

// T430: every WDA route except the coordinate POST hangs on the never-idle
// feed. Launch and dry calibration must work without any foreground WDA calls.
withDeviceFixture(({ lease, register, update, commandFrom, blocked, calls, registryPath, bundle, read, dir }) => {
  const id = 'iphone11', runner = 'org.example.shared.wda';
  lease(id); register(id, 'lynx-view', '48.1.0/481000');
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'shared', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  const off = { waitForIdleTimeout: 0, animationCoolOffTimeout: 0 };
  update({ coreVersion: '48.1.0/481000', wdaBundle: runner, wdaTap: true, wdaNeverIdle: true, nativeFocusFixture: true, iosPID: 0, wdaRunnerPid: 0 });
  const launch = ['launch', '--bundle', bundle, '--no-auto-alerts', '--wda-idle-free'];
  const probe = ['wda-status', '--calibrate', '--bundle', bundle];
  const point = ['tap', '--bundle', bundle, '--x', '373', '--y', '833', '--no-auto-alerts'];
  const taskDir = path.join(dir, 'code/.claude-data/orchestrator/lynx-view/tasks/test-kit');
  const evidence = path.join(taskDir, 'results', 't430');
  fs.mkdirSync(evidence, { recursive: true });
  const plan = path.join(evidence, 'probe-plan.json');
  const destination = path.join(evidence, 'never-idle.png');
  const capture = ['screenshot', '--bundle', bundle, '--dvt', '--no-input', '--out', destination];
  const stop = ['terminate', '--bundle', bundle];
  const write = (...steps) => fs.writeFileSync(plan, JSON.stringify(steps));
  const run = ['run', id, '--plan', plan];
  const checkTrace = (from, pointCount) => {
    const trace = calls().slice(from);
    const launchAt = trace.findIndex(({ tool, args }) => tool === 'xcrun' && args[3] === 'launch');
    const wda = trace.filter(({ tool }) => tool === 'wda');
    if (launchAt < 0) {
      assert.equal(pointCount, 0);
      assert.ok(!wda.some(({ args }) => args[1] === '/wda/tap'));
      return;
    }
    const setup = trace.slice(0, launchAt).filter(({ tool }) => tool === 'wda');
    const posts = setup.filter(({ args }) => args[0] === 'POST');
    assert.deepEqual(posts.map(({ args }) => args[1]), ['/session', '/appium/settings']);
    assert.deepEqual(posts[0].body.capabilities.alwaysMatch, {
      shouldTerminateApp: false, forceAppLaunch: false, shouldWaitForQuiescence: false, ...off,
    });
    assert.deepEqual(posts[1].body.settings, { defaultActiveApplication: 'auto', autoClickAlertSelector: '', defaultAlertAction: '', ...off });
    assert.deepEqual(setup.at(-1).args, ['GET', '/appium/settings']);
    const foreground = trace.slice(launchAt + 1).filter(({ tool }) => tool === 'wda');
    assert.deepEqual(foreground.map(({ args }) => args), Array.from({ length: pointCount }, () => ['POST', '/wda/tap']));
    const armedAt = trace.findIndex(({ tool, args }) => tool === 'native-focus' && args[0] === 'StartActivity');
    assert.ok(armedAt >= 0 && armedAt < launchAt);
    assert.ok(trace.some(({ tool, args }) => tool === 'native-focus' && args[0] === 'closed'));
    const points = foreground;
    assert.equal(points.length, pointCount);
    if (pointCount) assert.deepEqual(points[0].body, { x: 373, y: 833 });
    assert.equal(trace.filter(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('xcuitest')).length, 1);
    assert.equal(read().wdaRunnerPid, 0, 'only the plan-owned runner is cleaned up');
  };

  blocked('USAGE', 'launch', id, ...launch.slice(1));
  write(launch, point.slice(0, -1));
  blocked('USAGE', ...run);
  write(launch, capture, probe, point, stop);
  const from = calls().length;
  const result = commandFrom(path.join(dir, 'bin'), ...run);
  const receipt = JSON.parse(result.stdout);
  assert.equal(result.status, 0, JSON.stringify({ status: receipt.status, action: receipt.details?.action,
    reasonCode: receipt.details?.evidence?.reasonCode, stage: receipt.details?.evidence?.stage,
    runnerProcessCount: receipt.details?.evidence?.runnerProcessCount,
    calls: calls().slice(from).filter(({ tool, args }) => tool === 'wda' || args[3] === 'launch' || args[3] === 'terminate'
      || tool === 'pymobiledevice3' && args.includes('xcuitest')).map(({ tool, args }) => [tool, tool === 'wda' ? args : args[3]]),
  }));
  assert.equal(receipt.runnerCleanup, 'PASS');
  const { completed } = receipt;
  checkTrace(from, 1);
  const [started, shot, dry, tapped, stopped] = completed.map(({ result }) => result);
  assert.equal(started.wdaPrelaunchReadiness.idleFree, true);
  assert.equal(shot.source, 'dvt');
  assert.equal(shot.out, fs.realpathSync(destination));
  assert.equal(started.alertReadback, 'UNVERIFIED');
  assert.equal(dry.tapped, false);
  assert.equal(tapped.tapped, true);
  assert.equal(tapped.pid, started.pids[0]);
  assert.deepEqual(stopped.pids, []);
  assert.equal(dry.readiness.calibrationSource, 'dvt-display');
  assert.deepEqual(dry.readiness.nativePixels, [828, 1792]);
  assert.deepEqual(dry.readiness.viewport, [414, 896]);
  assert.equal(dry.readiness.rotation, 'upright-portrait');
  assert.equal(dry.readiness.foregroundSource, 'lockdown-backboard-input-focus');
  assert.equal(dry.readiness.orientationSource, 'lockdown-springboard');

  write(launch, probe, stop);
  update({ nativeFocusMode: 'redacted' });
  const dryStart = calls().length;
  const noTap = commandFrom(path.join(dir, 'bin'), ...run);
  assert.equal(noTap.status, 0, noTap.stdout || noTap.stderr);
  assert.equal(JSON.parse(noTap.stdout).completed[1].result.tapped, false);
  checkTrace(dryStart, 0);
  update({ nativeFocusMode: undefined, iosPID: 200 });

  // Once the prepared plan has proven the launch, neither calibration nor
  // coordinate tap should depend on the installed app lookup.
  write(launch, probe, point, stop);
  update({ iosPID: 0, iosLookupHang: bundle });
  const proofStart = calls().length;
  const proven = commandFrom(path.join(dir, 'bin'), ...run);
  assert.equal(proven.status, 0, proven.stdout || proven.stderr);
  assert.deepEqual(JSON.parse(proven.stdout).completed.slice(1, 3).map(({ result }) => result.tapped), [false, true]);
  const proofTrace = calls().slice(proofStart);
  const launchAt = proofTrace.findIndex(({ tool, args }) => tool === 'xcrun' && args[3] === 'launch');
  assert.ok(launchAt >= 0);
  assert.ok(!proofTrace.slice(launchAt + 1).some(({ tool, args }) => tool === 'pymobiledevice3' && args[0] === 'apps'
    && args[1] === 'query' && args[2] === bundle));
  checkTrace(proofStart, 1);
  update({ iosLookupHang: undefined, iosPID: 200 });

  const recovery = path.join(evidence, 'recovery.png');
  const snap = ['screenshot', id, ...capture.slice(1, -1), recovery];
  const outsideCwd = path.join(dir, 'bin');
  assert.equal(JSON.parse(commandFrom(outsideCwd, ...snap).stdout).status, 'EVIDENCE_PATH');
  const recovered = commandFrom(outsideCwd, ...snap, '--task-dir', taskDir);
  assert.equal(recovered.status, 0, recovered.stdout || recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).out, fs.realpathSync(recovery));
  assert.equal(JSON.parse(commandFrom(outsideCwd, ...snap, '--task-dir', taskDir).stdout).status, 'EVIDENCE_PATH');
  fs.symlinkSync(dir, path.join(evidence, 'escape'));
  const escaped = [...snap.slice(0, -1), path.join(evidence, 'escape', 'out.png'), '--task-dir', taskDir];
  assert.equal(JSON.parse(commandFrom(outsideCwd, ...escaped).stdout).status, 'EVIDENCE_PATH');
  assert.equal(fs.existsSync(path.join(dir, 'out.png')), false);

  write(launch, point);
  for (const [state, kind, reason, count = 0] of [
    [{ iosPID: 200 }, 'WDA_SESSION_UNAVAILABLE', 'WDA_IDLE_FREE_APP_RUNNING'],
    [{ wdaRunnerPid: 201 }, 'WDA_SESSION_UNAVAILABLE', 'WDA_IDLE_FREE_REQUIRES_FRESH_RUNNER'],
    [{ wdaIgnoreIdleSettings: true }, 'WDA_SESSION_UNAVAILABLE', 'WDA_IDLE_SETTINGS_UNVERIFIED'],
    [{ dvtTruncated: true }, 'WDA_UNAVAILABLE', 'WDA_NATIVE_DISPLAY_UNVERIFIED'],
    [{ dvtPixels: { width: 1792, height: 828 } }, 'WDA_UNAVAILABLE', 'WDA_VIEWPORT_MISMATCH'],
    [{ nativeOrientation: '2' }, 'WDA_UNAVAILABLE', 'WDA_VIEWPORT_MISMATCH'],
    [{ nativeOrientation: 'Unknown' }, 'WDA_UNAVAILABLE', 'IOS_NATIVE_ORIENTATION_UNVERIFIED'],
    [{ nativeLockUnknown: true }, 'FOREGROUND_MISMATCH', 'IOS_NATIVE_LOCK_UNVERIFIED'],
    [{ rebootLocked: true }, 'FOREGROUND_MISMATCH', 'SCREEN_LOCKED'],
    [{ nativeFocusMode: 'lost-on-display', nativeDisplayRead: false }, 'FOREGROUND_MISMATCH', 'IOS_NATIVE_FOREGROUND_CHANGED'],
    [{ nativeFocusMode: 'different-bundle' }, 'FOREGROUND_MISMATCH', 'IOS_NATIVE_FOREGROUND_MISMATCH'],
    [{ nativeFocusMode: 'disconnected' }, 'FOREGROUND_MISMATCH', 'IOS_NATIVE_FOREGROUND_UNVERIFIED'],
    [{ nativeFocusMode: 'refused' }, 'FOREGROUND_MISMATCH', 'IOS_NATIVE_FOREGROUND_UNVERIFIED'],
    [{ wdaWrongSessionAfterLaunch: true }, 'TAP_UNVERIFIED', 'SESSION_STALE', 1],
    [{ wdaPointReset: true }, 'TAP_UNVERIFIED', 'ENDPOINT_UNREACHABLE', 1],
  ]) {
    update({ iosPID: 0, wdaRunnerPid: 0, ...state });
    const start = calls().length;
    const { details } = JSON.parse(blocked(kind, ...run).stdout);
    assert.equal(details.evidence?.reasonCode ?? details.evidence?.lastReadback?.reasonCode, reason);
    if (count) {
      assert.equal(details.evidence.lastReadback.stage, 'tap-dispatch');
      assert.equal(details.evidence.tapped, 'UNVERIFIED');
    } else assert.equal(details.evidence?.tapped, false, reason);
    checkTrace(start, count);
    update(Object.fromEntries(Object.keys(state).map(key => [key, undefined])));
  }
}, { project: 'lynx-view', nativeFocus: true, bundle: 'com.zhiliaoapp.musically.ep', label: 'TikTok M-Staff' });

console.log('device-kit ios-tap scenarios passed');
