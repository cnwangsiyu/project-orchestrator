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
    [{ wdaWidth: 400 }, 'WDA_UNAVAILABLE'],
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
  for (const option of ['--element-text', '--element-desc']) {
    assert.equal(pass('tap', id, ...base, option, 'Start Recording').tapped, true);
  }
  update({ wdaLabel: 'It\'s "recording"' });
  assert.equal(pass('tap', id, ...base, '--element-text', 'It\'s "recording"').tapped, true);
  assert.equal(clicks().length, 4);
  update({ wdaLabel: null, wdaClickFailed: true });
  blocked('TAP_UNVERIFIED', 'tap', id, ...args);
  assert.equal(clicks().length, 5);
  update({ wdaClickFailed: false, wdaAlert: 'Allow once?', wdaAlertAt: 4 });
  assert.equal(JSON.parse(blocked('ALERT_PRESENT', 'tap', id, ...args).stdout).details.tapped, true);
  assert.equal(clicks().length, 6);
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

// T430: the M-Staff feed never becomes idle. A live /status is not proof
// that app-frame queries (or a tap with normal idle waits) will return.
withDeviceFixture(({ lease, register, update, pass, blocked, calls, registryPath, bundle, read }) => {
  const id = 'iphone11', runner = 'org.example.shared.wda';
  lease(id); register(id, 'lynx-view', '48.1.0/481000');
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'shared', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  const original = { waitForIdleTimeout: 7.5, animationCoolOffTimeout: 3 };
  const disabled = { waitForIdleTimeout: 0, animationCoolOffTimeout: 0 };
  update({ coreVersion: '48.1.0/481000', wdaBundle: runner, wdaTap: true, wdaRunnerPid: 201, iosPID: 200,
    wdaCreated: true, wdaNeverIdle: true, wdaIdleSettings: original });
  const probe = ['wda-status', id, '--calibrate', '--bundle', bundle];
  const tap = ['tap', id, '--bundle', bundle, '--x', '373', '--y', '833', '--no-auto-alerts'];
  const checkTrace = (from, pointCount) => {
    const trace = calls().slice(from);
    const requests = trace.filter(({ tool }) => tool === 'wda');
    assert.ok(!requests.some(({ args }) => ['/window/size', '/wda/screen', '/screenshot'].includes(args[1])));
    assert.ok(!trace.some(({ args }) => args.includes('xcuitest') || args.includes('terminate') || args.includes('launch')));
    assert.equal(read().wdaRunnerPid, 201);
    const points = requests.filter(({ args }) => args[0] === 'POST' && args[1] === '/wda/tap');
    assert.equal(points.length, pointCount);
    if (pointCount) assert.deepEqual(points[0].body, { x: 373, y: 833 });
    return { trace, requests };
  };

  for (const [command, sendsPoint] of [[probe, false], [tap, true]]) {
    const from = calls().length;
    const result = pass(...command);
    const { trace, requests } = checkTrace(from, Number(sendsPoint));
    assert.equal(result.tapped, sendsPoint);
    assert.equal(result.pid, 200);
    assert.equal(result.foreground, true);
    assert.equal(result.readiness.calibrationSource, 'dvt-display');
    assert.deepEqual(result.readiness.nativePixels, [828, 1792]);
    assert.deepEqual(result.readiness.viewport, [414, 896]);
    assert.equal(result.readiness.rotation, 'upright-portrait');
    const screenshots = trace.filter(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('screenshot'));
    assert.equal(screenshots.length, 1);
    assert.deepEqual(screenshots[0].args.slice(3, 7), ['--udid', 'FAKEIOS11', '--no-mobdev2', '--userspace']);
    const [bind, ...posts] = requests.filter(({ args }) => args[0] === 'POST');
    assert.deepEqual(bind.body.settings, { defaultActiveApplication: 'auto', autoClickAlertSelector: '', defaultAlertAction: '' });
    assert.deepEqual(posts.map(({ args }) => args[1]), sendsPoint
      ? ['/appium/settings', '/wda/tap', '/appium/settings'] : ['/appium/settings', '/appium/settings']);
    assert.deepEqual(posts[0].body.settings, disabled);
    assert.deepEqual(posts.at(-1).body.settings, original);
    assert.deepEqual(requests.at(-1).args, ['GET', '/appium/settings']);
    assert.equal(requests.filter(({ args }) => args[1] === '/rotation').length, 2);
    assert.deepEqual(read().wdaIdleSettings, original);
  }

  for (const [state, kind, reason] of [
    [{ dvtTruncated: true }, 'WDA_UNAVAILABLE', 'WDA_NATIVE_DISPLAY_UNVERIFIED'],
    [{ dvtPixels: { width: 1792, height: 828 } }, 'WDA_UNAVAILABLE', 'WDA_VIEWPORT_MISMATCH'],
    [{ wdaRotation: { x: 0, y: 0 } }, 'WDA_UNAVAILABLE', 'WDA_ROTATION_UNVERIFIED'],
    [{ wdaRotateAt: 2 }, 'WDA_UNAVAILABLE', 'WDA_VIEWPORT_MISMATCH'],
    [{ wdaMissingIdleSettings: true }, 'WDA_UNAVAILABLE', 'WDA_IDLE_SETTINGS_UNVERIFIED'],
    [{ wdaRejectIdleEnable: true }, 'WDA_UNAVAILABLE', 'WDA_IDLE_SETTINGS_UNVERIFIED'],
    [{ wdaLocked: true }, 'FOREGROUND_MISMATCH'],
    [{ wdaSwitchAt: 2 }, 'FOREGROUND_MISMATCH'],
  ]) {
    update(state);
    const from = calls().length;
    const { details } = JSON.parse(blocked(kind, ...tap).stdout);
    assert.equal(details.tapped, false);
    assert.equal(details.reasonCode, reason);
    checkTrace(from, 0);
    assert.deepEqual(read().wdaIdleSettings, original);
    update(Object.fromEntries(Object.keys(state).map(key => [key, undefined])));
  }

  update({ wdaIgnoreIdleRestore: true });
  const failedRestoreAt = calls().length;
  const { details } = JSON.parse(blocked('TAP_UNVERIFIED', ...tap).stdout);
  assert.equal(details.tapped, true, 'input acknowledged before settings restoration failed');
  assert.equal(details.reasonCode, 'WDA_IDLE_RESTORE_UNVERIFIED');
  assert.equal(details.stage, 'session-settings-restore');
  checkTrace(failedRestoreAt, 1);
}, { project: 'lynx-view', bundle: 'com.zhiliaoapp.musically.ep', label: 'TikTok M-Staff' });

console.log('device-kit ios-tap scenarios passed');
