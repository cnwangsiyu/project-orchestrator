import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ env, dir, bundle, label, project, task, app, lease, update, calls, read, register,
  registryPath, packageDir, plist, sha256, appPin, addCard, pass, blocked }) => {
  if (process.platform === 'linux') {
    // Reuse the fixture's real /proc listener check for the Darwin lsof probe.
    env.PYTHONPATH = fileURLToPath(new URL('./fixtures/linux-wda/', import.meta.url));
    env.PYTHONDONTWRITEBYTECODE = '1';
  }
  const id = 'iphone8', runner = 'org.example.fixture.wda.xctrunner', runnerName = 'Fixture WDA';
  const card = 'C-fixture-dvt-wda', selector = ['--element-id', 'fixture.record'];
  const runnerArgs = ['--wda-bundle', runner, '--wda-name', runnerName];
  const base = [...app, '--approved-card', card, ...runnerArgs];
  const tap = [...base, ...selector];
  const runnerDir = path.join(dir, 'runner.app');
  const runnerPlist = plist.replaceAll(bundle, runner).replaceAll(label, runnerName)
    .replaceAll('<string>2.0</string>', '<string>1.0</string>').replaceAll('<string>2</string>', '<string>1</string>');
  fs.mkdirSync(runnerDir);
  fs.writeFileSync(path.join(runnerDir, 'Info.plist'), runnerPlist);
  const runnerPin = sha256(JSON.stringify([['Info.plist', 'file', sha256(runnerPlist)]]));
  const profile = { viewport: [375, 667], launch: 'dvt', settings: false,
    runner: { bundle: runner, name: runnerName, sha256: runnerPin } };
  const leaseArgs = { by: 'different-holder' };
  const setProfile = value => { env.FIXTURE_WDA_DVT_PROFILE = JSON.stringify(value); };
  const dvtCalls = () => calls().filter(row => row.tool === 'pymobiledevice3' && row.args[2] === 'xcuitest');
  const clickCalls = () => calls().filter(row => row.tool === 'wda' && row.args[1].endsWith('/click'));
  const refusal = (status, ...args) => {
    const before = clickCalls().length;
    const result = blocked(status, 'tap', id, ...(args.length ? args : tap));
    assert.equal(clickCalls().length, before);
    return result;
  };
  const addRunner = (overrides = {}) => {
    const registry = JSON.parse(fs.readFileSync(registryPath));
    registry.devices[id][runner] = { project, task, name: runnerName, version: '1.0/1',
      at: Math.floor(Date.now() / 1000), ...overrides };
    fs.writeFileSync(registryPath, JSON.stringify(registry));
  };

  lease(id, leaseArgs);
  refusal('LEASE_REQUIRED');
  lease(id);
  env.NODE_OPTIONS = [env.NODE_OPTIONS, '--require ' + JSON.stringify(fileURLToPath(new URL('./fixtures/device-kit-wda-dvt-profile.cjs', import.meta.url)))].filter(Boolean).join(' ');
  setProfile(null);
  refusal('IOS_WDA_RUNNER_UNCONFIGURED');
  setProfile(profile);
  register(id);
  update({ wdaTap: true, wdaDvt: true, wdaBundle: runner, legacyPID: 120 });
  addCard(card, { devices: [id], deviceTestPackage: bundle, testArtifactSha256: appPin,
    deviceTestUiTargets: ['id:fixture.record'], deviceTestAlerts: ['camera'] });
  refusal('USAGE', ...base, '--x', '10');
  refusal('PROTECTED_APP', ...app, ...runnerArgs, ...selector);
  refusal('PROTECTED_APP', ...tap);
  pass('install', id, ...app, '--artifact', packageDir, '--sha256', appPin);
  update({ legacyPID: 120 }); // The current kit stops the old app before an in-place install.
  setProfile({ ...profile, viewport: [414, 896] });
  refusal('IOS_WDA_RUNNER_UNCONFIGURED');
  setProfile(profile);
  refusal('PROTECTED_APP', ...base, '--element-id', 'unlisted');
  refusal('IOS_WDA_RUNNER_MISMATCH', ...app, '--approved-card', card,
    '--wda-bundle', 'org.example.other.xctrunner', '--wda-name', runnerName, ...selector);
  refusal('IOS_WDA_RUNNER_NOT_REGISTERED');
  addRunner({ project: 'other-project' });
  refusal('WRONG_OWNER');
  addRunner();
  refusal('IOS_WDA_RUNNER_NOT_INSTALLED');
  update({ wdaRunnerInstalled: true });
  refusal('IOS_WDA_RUNNER_UNVERIFIED');
  update({ wdaRunnerInstalled: false });
  const registry = JSON.parse(fs.readFileSync(registryPath));
  delete registry.devices[id][runner];
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  Object.assign(env, { FIXTURE_BUNDLE: runner, FIXTURE_NAME: runnerName });
  pass('install', id, '--bundle', runner, '--name', runnerName, '--artifact', runnerDir, '--sha256', runnerPin);
  Object.assign(env, { FIXTURE_BUNDLE: bundle, FIXTURE_NAME: label });
  update({ wdaRunnerPath: '/DifferentInstall.app' });
  refusal('IOS_WDA_RUNNER_UNVERIFIED');
  update({ wdaRunnerPath: null, wdaDdiMissing: true });
  refusal('IOS_WDA_DVT_PREREQUISITE');
  update({ wdaDdiMissing: false, legacyPID: 0 });
  refusal('FOREGROUND_MISMATCH');
  update({ legacyPID: 120, wdaRunnerPid: 201 });
  refusal('IOS_WDA_SESSION_REQUIRED');
  refusal('IOS_TAP_UNAVAILABLE', ...tap, '--wda-session', 'invalid/session');
  assert.equal(dvtCalls().length, 0);
  assert.equal(pass('tap', id, ...tap, '--wda-session', 'FWDA').tapped, true);
  assert.equal(dvtCalls().length, 0);
  update({ wdaRunnerPid: 0 });
  refusal('IOS_TAP_UNAVAILABLE', ...tap, '--wda-session', 'FWDA');

  const noSession = () => calls().filter(row => row.tool === 'wda' && row.args[1] === '/session').length;
  const assertStopped = () => assert.equal(read().wdaRunnerPid ?? 0, 0);
  for (const state of ['wdaBootExit', 'wdaForeignEndpoint', 'wdaOccupied', 'wdaOs']) {
    const before = noSession();
    update({ [state]: state === 'wdaOs' ? '18.0' : true });
    refusal('IOS_WDA_DVT_START_FAILED');
    assert.equal(noSession(), before);
    assertStopped();
    update({ [state]: null });
  }
  for (const state of [{ wdaBadStartSession: true }, { wdaWidth: 414 }, { wdaHeight: 896 }]) {
    update(state);
    refusal('IOS_WDA_DVT_START_FAILED');
    assertStopped();
    update(Object.fromEntries(Object.keys(state).map(name => [name, null])));
  }
  for (const [state, status] of [
    [{ wdaWrongSession: true }, 'IOS_WDA_DVT_START_FAILED'],
    [{ wdaForeground: 'com.apple.Preferences' }, 'FOREGROUND_MISMATCH'],
    [{ wdaSelectedApp: { bundleId: 'com.apple.Preferences', pid: 900 } }, 'FOREGROUND_MISMATCH'],
    [{ wdaLocked: true }, 'FOREGROUND_MISMATCH'],
    [{ wdaMatches: 2 }, 'UI_TARGET_UNRESOLVED'],
    [{ wdaMoved: true }, 'UI_TARGET_CHANGED'],
    [{ wdaAlert: '"Device Fixture" Would Like to Access the Camera' }, 'ALERT_PRESENT'],
  ]) {
    update(state);
    refusal(status);
    assertStopped();
    update(Object.fromEntries(Object.keys(state).map(name => [name, null])));
  }

  const before = dvtCalls().length, clicks = clickCalls().length;
  Object.assign(env, { PYMOBILEDEVICE3_TUNNEL: 'fixture-unwanted', USBMUXD_SOCKET_ADDRESS: 'fixture-unwanted' });
  assert.equal(pass('tap', id, ...tap).tapped, true);
  assert.equal(dvtCalls().length, before + 1);
  assert.equal(clickCalls().length, clicks + 1);
  assertStopped();
  for (const row of calls().filter(row => row.tool === 'iproxy')) {
    assert.deepEqual(row.args.slice(0, -1), ['-u', 'FAKEIOS8', '-l', '-s', '127.0.0.1']);
    assert.match(row.args.at(-1), /^[0-9]+:8100$/);
  }
  update({ wdaStuck: true });
  const uncertain = blocked('IOS_WDA_CLEANUP_UNVERIFIED', 'tap', id, ...tap);
  assert.equal(JSON.parse(uncertain.stdout).details.tapped, true);
  assert.equal(read().wdaRunnerPid, 201);
  update({ wdaRunnerPid: 0, wdaStuck: false });
  blocked('WDA_UNAVAILABLE', 'safe-state', id, ...runnerArgs, '--wda-session', 'FWDA');
  pass('safe-state', id, '--manual-readback', 'airplane=off,wifi=on', '--reason', 'Fixture manual readback');
  assert.ok(!calls().some(row => row.tool === 'xcrun' && row.args.includes('devicectl')
    || row.tool === 'pymobiledevice3' && row.args[2] === 'launch'));

  const camera = { title: '"Device Fixture" Would Like to Access the Camera', buttons: ['Allow', "Don't Allow"],
    appAlsoForeground: true };
  const alertClicks = () => clickCalls().filter(row => row.args[1].includes('/system-alert-')).length;
  const noGrant = ['--bundle', bundle, '--name', label, '--approved-card', 'C-fixture-no-alert-grant', ...runnerArgs];
  addCard('C-fixture-no-alert-grant', { devices: [id], deviceTestPackage: bundle, testArtifactSha256: appPin });
  update({ wdaSystemAlerts: [camera] });
  blocked('ALERT_PRESENT', 'alert', id, ...noGrant, '--accept');
  assert.equal(alertClicks(), 0);
  assertStopped();
  update({ wdaSystemAlerts: [{ ...camera, title: 'Enter Device Passcode' }] });
  blocked('ALERT_PRESENT', 'alert', id, ...base, '--accept');
  assert.equal(alertClicks(), 0);
  assertStopped();
  update({ wdaSystemAlerts: [{ ...camera, appOwned: true }] });
  blocked('ALERT_PRESENT', 'alert', id, ...base, '--accept');
  assert.equal(alertClicks(), 0);
  assertStopped();
  for (const scene of [{ ...camera, message: 'Enter Device Passcode' }, { ...camera, sourceMessage: 'Different body' }]) {
    update({ wdaSystemAlerts: [scene] });
    blocked('ALERT_PRESENT', 'alert', id, ...base, '--accept');
    assert.equal(alertClicks(), 0);
    assertStopped();
  }
  update({ wdaSystemAlerts: [camera] });
  const beforeAlert = dvtCalls().length;
  assert.equal(pass('alert', id, ...base, '--accept').alerts[0].button, 'Allow');
  assert.equal(dvtCalls().length, beforeAlert + 1);
  assert.equal(alertClicks(), 1);
  assertStopped();
  update({ wdaSystemAlerts: [{ ...camera, appAlsoForeground: false }], wdaRunnerPid: 201 });
  assert.equal(pass('alert', id, ...base, '--wda-session', 'FWDA', '--dismiss').alerts[0].button, "Don't Allow");
  assert.equal(dvtCalls().length, beforeAlert + 1);
  assert.equal(read().wdaRunnerPid, 201);

  const uiClicks = () => clickCalls().filter(row => row.args[1].includes('/approved-control/')).length;
  const beforeAuto = dvtCalls().length, beforeUi = uiClicks();
  update({ wdaRunnerPid: 0, wdaAfterTap: [camera] });
  const auto = pass('tap', id, ...tap, '--auto-alerts');
  assert.equal(auto.tapped, true);
  assert.equal(auto.alerts[0].button, 'Allow');
  assert.equal(dvtCalls().length, beforeAuto + 1);
  assert.equal(uiClicks(), beforeUi + 1); // Readback after the alert, not a second app tap.
  assert.equal(alertClicks(), 3);
  assertStopped();
  assert.deepEqual(read().wdaSystemAlerts, []);
  update({ wdaSystemAlerts: [camera] });
  update({ wdaDefaultAlert: 'accept' });
  blocked('IOS_TAP_UNAVAILABLE', 'launch', id, ...base, '--auto-alerts');
  assert.ok(!calls().some(row => row.tool === 'pymobiledevice3' && row.args[2] === 'launch'));
  assert.equal(alertClicks(), 3);
  assertStopped();
  update({ wdaDefaultAlert: '' });
  const beforeLaunch = dvtCalls().length;
  assert.equal(pass('launch', id, ...base, '--auto-alerts').alerts[0].button, 'Allow');
  assert.equal(dvtCalls().length, beforeLaunch + 1);
  assert.equal(alertClicks(), 4);
  assertStopped();

  const registryAfterLaunch = JSON.parse(fs.readFileSync(registryPath));
  registryAfterLaunch.devices[id][bundle].project = 'another-project';
  fs.writeFileSync(registryPath, JSON.stringify(registryAfterLaunch));
  update({ wdaSystemAlerts: [{ ...camera, appAlsoForeground: false }], legacyPID: 0,
    wdaActiveAppInfo: { bundleId: 'com.apple.springboard', pid: 150 } });
  const approved = pass('alert', id, ...app, ...runnerArgs, '--transfer-approved-by', 'another-project',
    '--reason', 'Allow one camera permission', '--accept');
  assert.equal(approved.alerts[0].owner, 'another-project');
  assert.equal(approved.alerts[0].button, 'Allow');
  assert.equal(alertClicks(), 5);
  assertStopped();
  registryAfterLaunch.devices[id][bundle].project = project;
  fs.writeFileSync(registryPath, JSON.stringify(registryAfterLaunch));
  const localNetwork = { ...camera,
    title: '“Device Fixture” would like to find and connect to devices on your local network',
    buttons: ["Don't Allow", 'Allow'], appAlsoForeground: false };
  // Real iOS 16 capitalization differs from the canonical title casing.
  for (const prompt of [{ ...localNetwork, appOwned: true }, { ...localNetwork, title: localNetwork.title.replace(label, 'Foreign') },
    { ...localNetwork, buttons: [...localNetwork.buttons, 'Extra'] }]) {
    update({ wdaSystemAlerts: [prompt] });
    blocked('ALERT_PRESENT', 'alert', id, ...app, ...runnerArgs, '--button', 'Allow');
    assert.equal(alertClicks(), 5);
    assertStopped();
  }
  update({ wdaSystemAlerts: [localNetwork] });
  blocked('ALERT_PRESENT', 'alert', id, ...app, ...runnerArgs, '--button', "Don't Allow");
  assert.equal(alertClicks(), 5);
  assertStopped();
  const own = pass('alert', id, ...app, ...runnerArgs, '--button', 'Allow').alerts[0];
  assert.deepEqual({ kind: own.kind, button: own.button, scope: own.permissionScope },
    { kind: 'local-network', button: 'Allow', scope: 'own-test-app' });
  assert.equal(alertClicks(), 6);
  assertStopped();

  assert.ok(!calls().some(row => row.tool === 'wda' && row.args[0] === 'POST'
    && /\/alert\/(?:accept|dismiss)|\/wda\/tap/.test(row.args[1])));
  console.log('device-kit ios DVT WDA scenarios passed');
});
