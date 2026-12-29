import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const en = (title, yes = 'Allow', no = "Don't Allow") => ({ title, buttons: [yes, no] });
const zh = (title, yes = '\u5141\u8bb8', no = '\u4e0d\u5141\u8bb8') => ({ title, buttons: [yes, no] });
const appName = 'Device Fixture';
const camera = en('"Device Fixture" Would Like to Access the Camera');
const cameraZh = zh('“Device Fixture”想访问你的相机');
const cases = [
  ['microphone', en('"Device Fixture" Would Like to Access the Microphone'), zh('\u201cDevice Fixture\u201d\u60f3\u8981\u8bbf\u95ee\u9ea6\u514b\u98ce')],
  ['camera', camera, cameraZh, zh('\u201cDevice Fixture\u201d\u60f3\u8981\u8bbf\u95ee\u76f8\u673a')],
  ['photos', en('"Device Fixture" Would Like to Access Your Photos', 'Select Photos'),
    zh('\u201cDevice Fixture\u201d\u60f3\u8981\u8bbf\u95ee\u4f60\u7684\u7167\u7247', '\u9009\u62e9\u7167\u7247')],
  ['local-network', en('"Device Fixture" Would Like to Find and Connect to Devices on Your Local Network'),
    zh('\u201cDevice Fixture\u201d\u60f3\u8981\u67e5\u627e\u5e76\u8fde\u63a5\u5230\u672c\u5730\u7f51\u7edc\u4e0a\u7684\u8bbe\u5907')],
  ['notifications', en('"Device Fixture" Would Like to Send You Notifications'), zh('\u201cDevice Fixture\u201d\u60f3\u8981\u7ed9\u4f60\u53d1\u9001\u901a\u77e5')],
  ['bluetooth', en('"Device Fixture" Would Like to Use Bluetooth'), zh('\u201cDevice Fixture\u201d\u60f3\u8981\u4f7f\u7528\u84dd\u7259')],
  ['motion', en('"Device Fixture" Would Like to Access Your Motion & Fitness Activity'), zh('\u201cDevice Fixture\u201d\u60f3\u8981\u8bbf\u95ee\u4f60\u7684\u8fd0\u52a8\u4e0e\u5065\u8eab\u6d3b\u52a8')],
  ['speech-recognition', en('"Device Fixture" Would Like to Access Speech Recognition'), zh('\u201cDevice Fixture\u201d\u60f3\u8981\u8bbf\u95ee\u8bed\u97f3\u8bc6\u522b')],
  ['contacts', en('"Device Fixture" Would Like to Access Your Contacts'), zh('\u201cDevice Fixture\u201d\u60f3\u8981\u8bbf\u95ee\u4f60\u7684\u901a\u8baf\u5f55')],
  ['calendar', en('"Device Fixture" Would Like to Access Your Calendar'), zh('\u201cDevice Fixture\u201d\u60f3\u8981\u8bbf\u95ee\u4f60\u7684\u65e5\u5386')],
  ['tracking', en('Allow "Device Fixture" to track your activity across other companies\u2019 apps and websites?', 'Ask App Not to Track', 'Allow'),
    zh('\u5141\u8bb8\u201cDevice Fixture\u201d\u8ddf\u8e2a\u4f60\u5728\u5176\u4ed6\u516c\u53f8\u7684App\u548c\u7f51\u7ad9\u4e0a\u7684\u6d3b\u52a8\u5417\uff1f', '\u8981\u6c42App\u4e0d\u8ddf\u8e2a', '\u5141\u8bb8')],
  ['open-in', en('Open in "Device Fixture"?', 'Open', 'Cancel'), zh('\u5728\u201cDevice Fixture\u201d\u4e2d\u6253\u5f00\uff1f', '\u6253\u5f00', '\u53d6\u6d88')],
  ['paste', en('"Device Fixture" Would Like to Paste', 'Allow Paste', "Don't Allow Paste"),
    zh('\u201cDevice Fixture\u201d\u60f3\u8981\u7c98\u8d34', '\u5141\u8bb8\u7c98\u8d34', '\u4e0d\u5141\u8bb8\u7c98\u8d34')],
];
const samples = cases.flatMap(([kind, ...scenes]) => scenes.map(scene => {
  const buttons = kind === 'photos' ? ['Allow Full Access', ...scene.buttons] : scene.buttons;
  const yes = kind === 'tracking' ? buttons[1] : buttons[0];
  return [scene.title, buttons, appName, false, [], null, [kind, yes]];
}));
for (const [title, labels, kind, expected] of [
  ['Allow "Device Fixture" to use your location?', ['Allow Once', 'Allow While Using App', 'Always Allow'], 'location', 'Always Allow'],
  ['Allow "Device Fixture" to use your location?', ['Allow Once', 'Allow While Using App'], 'location', 'Allow While Using App'],
  ['Change location access for "Device Fixture"?', ['Keep While Using', 'Change to Always Allow'], 'location', 'Change to Always Allow'],
  ['"Device Fixture" Would Like to Access Your Contacts', ['Limit Access', 'Allow Full Access'], 'contacts', 'Allow Full Access'],
  ['"Device Fixture" Would Like to Send Critical Alerts', ['Allow', "Don't Allow"], 'notifications', 'Allow'],
  ['"Device Fixture" Would Like to Access Your Home Data', ['OK'], 'homekit', 'OK'],
  ['"Device Fixture" Would Like to Access Health Data', ['Allow', 'Turn On All'], 'health', 'Turn On All'],
  ['"Device Fixture" Would Like to Use Face ID', ['OK'], 'face-id', 'OK'],
  ['Information', ['OK'], 'acknowledgement', 'OK'], ['Unknown', ['Done', 'Cancel'], 'unrecognized', null],
  ['Enter Device Passcode', ['OK'], 'passcode', null], ['Apple ID Password', ['OK'], 'passcode', null],
  ['Confirm Payment', ['OK'], 'payment', null], ['Trust This Computer?', ['Trust'], 'trust-computer', null],
  ['Erase This iPhone?', ['OK'], 'erase-reset', null], ['Install Configuration Profile', ['Install'], 'profile-install', null],
  ['Software Update Available', ['OK'], 'software-update', null],
]) samples.push([title, labels, appName, false, [], null, [kind, expected]]);
samples.push([camera.title, ['Allow', 'Allow'], appName, false, [], null, ['camera', null]]);
samples.push([camera.title, camera.buttons, appName, true, [], null, ['camera', "Don't Allow"]]);
const scoped = [
  [cameraZh.title, ['不允许', '允许'], 'camera', '允许'],
  ['「Device Fixture」想访问你的麦克风', ['好', '拒绝'], 'microphone', '好'],
  ['“Device Fixture”想访问您的本地网络', ['拒绝', '好'], 'local-network', '好'],
  ['“Other”想访问你的相机', ['不允许', '允许'], 'unrecognized', null],
  [cameraZh.title, ['确定', '允许'], 'camera', null],
  [cameraZh.title, ['不允许', '允许', '设置'], 'camera', null],
  [cameraZh.title, ['不允许', '允许'], 'camera', null, ['Confirm Payment']],
];
const policy = fs.readFileSync(new URL('../res/device-wda-alerts.py', import.meta.url), 'utf8');
const checked = spawnSync('python3', ['-B', '-c', policy + '\n' + [
  'import json, sys',
  'ordinary, scoped, app = json.load(sys.stdin)',
  'for *args, expected in ordinary:',
  '    actual = classify_alert(*args)',
  '    if list(actual) != expected:',
  '        raise SystemExit(f"unexpected alert classification {actual!r}; expected {expected!r}")',
  'for title, labels, kind, expected, *body in scoped:',
  '    for borrowed in (False, True):',
  '        actual = classify_scoped_permission(title, labels, app, body[0] if body else [], None, borrowed=borrowed, pair_only=True)',
  '        if actual != (kind, expected):',
  '            raise SystemExit(f"unexpected scoped alert classification {actual!r}; expected {(kind, expected)!r}")',
].join('\n')], { input: JSON.stringify([samples, scoped, appName]), encoding: 'utf8' });
assert.equal(checked.status, 0, checked.stderr || checked.error?.message);

withDeviceFixture(({ lease, update, register, bundle, app, pass, blocked, registryPath, calls, dir }) => {
  const id = 'iphone11', runner = 'org.example.fixture.wda';
  lease('iphone8'); register('iphone8');
  const noChannel = blocked('ALERT_CHANNEL_UNAVAILABLE', 'alert', 'iphone8', ...app, '--button', 'Allow');
  assert.equal(JSON.parse(noChannel.stdout).details.reasonCode, 'NO_REGISTERED_WDA_RUNNER');
  assert.equal(JSON.parse(noChannel.stdout).details.nextCommand, 'res device-app list --device iphone8');
  assert.match(JSON.parse(noChannel.stdout).details.remedy, /Do not retry/);
  assert.ok(calls().every(row => row.tool !== 'wda' && row.args[2] !== 'xcuitest'));
  register('iphone8', 'another-project');
  blocked('WRONG_OWNER', 'alert', 'iphone8', ...app, '--button', 'Allow');
  lease(id); register(id);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'shared', task: 'other-task', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  const base = ['--bundle', bundle, '--wda-session', 'FWDA'];
  update({ wdaTap: true, iosPID: 200, wdaBundle: runner, wdaRunnerPid: 201 });
  blocked('OWNER_UNVERIFIED', 'alert', id, ...app, '--button', 'Allow', '--wda-bundle', 'org.example.unregistered');
  const evidence = (kind, ...args) => JSON.parse(blocked(kind, ...args).stdout).details;
  const clicks = () => calls().filter(row => row.tool === 'wda' && row.args[1].endsWith('/click'));
  blocked('USAGE', 'alert', id, ...base);
  blocked('USAGE', 'alert', id, ...base, '--accept', '--button', 'Allow');
  for (const scene of [{ ...camera, activeApps: [{ bundleId: 'com.apple.springboard', pid: 150 }] },
    { ...camera, appOwned: true }, { ...camera, secure: true }, { ...camera, sourceMessage: 'Different' },
    { ...camera, buttons: ['Allow', 'Allow'] }, { ...camera, message: 'Enter Device Passcode' }]) {
    update({ wdaSystemAlerts: [scene] });
    blocked('ALERT_PRESENT', 'alert', id, ...base, '--button', 'Allow');
  }
  for (const [kind, scene] of [
    ['profile-install', { ...zh('Safari'), message: '此网站正尝试下载一个配置描述文件' }],
    ['profile-install', { ...en('Safari'), message: 'This website is trying to download a configuration profile' }],
    ['apple-id', zh('登录 Apple 账户', '继续', '取消')],
  ]) {
    update({ wdaSystemAlerts: [scene] });
    for (const args of [['alert', id, ...base, '--button', scene.buttons[0]], ['launch', id, ...base]]) {
      const prompt = evidence('ALERT_PRESENT', ...args);
      assert.equal(prompt.alertKind, kind);
      assert.equal(prompt.alertText, '[MASKED]');
      assert.deepEqual(prompt.buttons, scene.buttons);
    }
  }
  assert.equal(clicks().length, 0);
  update({ wdaSystemAlerts: [en('Choose a layout', 'Large', 'Compact')] });
  const unknown = evidence('ALERT_PRESENT', 'launch', id, ...base, '--arg', 'fixture');
  assert.match(unknown.alertText, /Choose a layout/);
  assert.deepEqual(unknown.buttons, ['Large', 'Compact']);
  assert.equal(pass('alert', id, ...base, '--button', 'Large').alerts[0].button, 'Large');
  update({ wdaSystemAlerts: [{ ...cases[11][1], message: '' }], coreAllApps: [{ bundleIdentifier: 'com.other', name: 'Device Fixture' }] });
  blocked('ALERT_PRESENT', 'alert', id, ...base, '--accept');
  update({ coreAllApps: [] });
  assert.equal(pass('alert', id, ...base, '--accept').alerts[0].button, 'Open');
  // Nothing to handle passes only with the app itself in front, for any choice.
  update({ wdaSystemAlerts: [] });
  assert.deepEqual(pass('alert', id, ...base, '--accept').alerts, []);
  for (const choice of [['--accept'], ['--dismiss'], ['--button', 'Allow']]) {
    update({ wdaSpringboardSamples: 5 });
    assert.match(evidence('FOREGROUND_MISMATCH', 'alert', id, ...base, ...choice).nextStep, /screenshot/i);
  }
  update({ wdaSpringboardSamples: 0 });
  update({ wdaSystemAlerts: [camera] });
  pass('launch', id, ...app, '--no-auto-alerts');
  assert.equal(pass('verify-developer', id, ...base).alerts[0].button, 'Allow');
  const out = path.join(dir, 'capture');
  update({ wdaAfterTap: [camera] });
  const tapped = pass('tap', id, ...base, '--element-id', 'fixture.record', '--out', out);
  assert.equal(tapped.alerts[0].screenshot, out + '.alert-1.png');
  assert.equal(fs.statSync(tapped.alerts[0].screenshot).mode & 0o777, 0o600);
  assert.equal(clicks().filter(row => row.args[1].includes('/approved-control/')).length, 1);
  update({ wdaSystemAlerts: Array.from({ length: 11 }, () => camera) });
  const before = clicks().length;
  assert.equal(evidence('ALERT_PRESENT', 'launch', id, ...base).handled.length, 10);
  assert.equal(clicks().length, before + 10);
  lease(id, { start: Math.floor(Date.now()/1000) - 100 });
  assert.equal(pass('alert', id, ...base, '--dismiss').alerts[0].button, "Don't Allow");

  const approval = ['--transfer-approved-by', 'another-project', '--reason', 'Unblock the fixture acceptance run'];
  registry.devices[id][bundle].project = 'another-project';
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  const ownerBefore = fs.readFileSync(registryPath, 'utf8');
  const localNetwork = { ...en('Allow “Device Fixture” to find devices on local networks?', 'Allow', 'Don’t Allow'),
    message: 'The app will be able to discover and connect with devices for camera and screen sharing.' };
  const transfer = (...args) => ['alert', id, ...base, ...approval, ...args];
  const springboard = { bundleId: 'com.apple.springboard', pid: 150 };
  update({ wdaDefault: 'auto', wdaForeground: 'com.example.lease-project', wdaForegroundPid: 300, iosPID: 0,
    wdaActiveAppInfo: springboard, wdaSystemAlerts: [localNetwork] });
  const beforeTransfer = clicks().length;
  blocked('WRONG_OWNER', 'alert', id, ...base, '--button', 'Allow');
  blocked('WRONG_OWNER', 'alert', id, ...base, '--accept', '--transfer-approved-by', 'wrong-project', '--reason', 'Mismatch');
  blocked('USAGE', 'alert', id, ...base, '--accept', ...approval.slice(0, 2));
  blocked('USAGE', ...transfer('--dismiss'));
  blocked('USAGE', 'tap', id, ...app, '--x', '20', '--y', '30', ...approval);
  lease(id, { task: 'wrong-task' });
  blocked('LEASE_REQUIRED', ...transfer('--accept'));
  lease(id);
  for (const scene of [
    { ...localNetwork, appOwned: true }, en('Sign in to your Apple Account'),
    en('Allow “A Different App” to find devices on local networks?'),
    en('“Device Fixture” Would Like to Use Bluetooth'),
    en(localNetwork.title, 'Open'),
  ]) {
    update({ wdaSystemAlerts: [scene] });
    blocked('ALERT_PRESENT', ...transfer('--button', scene.buttons[0]));
  }
  update({ wdaSystemAlerts: [localNetwork], wdaActiveAppInfo: { bundleId: 'com.example.lease-project', pid: 200 } });
  assert.match(evidence('ALERT_PRESENT', ...transfer('--accept')).reason, /display selection/);
  update({ wdaActiveAppInfo: springboard });
  update({ wdaSystemAlerts: [localNetwork], coreAllApps: [{ bundleIdentifier: 'com.other', name: 'Device Fixture' }] });
  assert.match(evidence('ALERT_PRESENT', ...transfer('--accept')).reason, /unique/);
  assert.equal(clicks().length, beforeTransfer);
  update({ coreAllApps: [], wdaSystemAlerts: [localNetwork] });
  const [handled] = pass(...transfer('--button', 'Allow')).alerts;
  const { owner, approvedBy, reason, title, button } = handled;
  assert.deepEqual({ owner, approvedBy, reason, title, button }, {
    owner: approval[1], approvedBy: approval[1], reason: approval[3], title: localNetwork.title, button: 'Allow',
  });
  const log = fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8');
  assert.ok(log.includes(' alert=' + JSON.stringify(handled) + ' result=HANDLED'));
  blocked('ALERT_NOT_FOUND', ...transfer('--accept'));
  update({ wdaSystemAlerts: [localNetwork, camera] });
  assert.equal(evidence('ALERT_PRESENT', ...transfer('--button', 'Don’t Allow')).handled[0].button, 'Don’t Allow');
  assert.equal(clicks().length, beforeTransfer + 2);
  assert.equal(fs.readFileSync(registryPath, 'utf8'), ownerBefore);

  const version = '48.1.0/481000';
  const versionedName = `Device Fixture ${version}`;
  Object.assign(registry.devices[id][bundle], { name: versionedName, version });
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  const versionedOwnerBefore = fs.readFileSync(registryPath, 'utf8');
  update({ coreName: versionedName, coreVersion: version, wdaSystemAlerts: [{ ...localNetwork,
    activeApps: [springboard, { bundleId: 'com.example.lease-project', pid: 300 }, { bundleId: bundle, pid: 201 }],
  }], coreAllApps: [{ bundleIdentifier: 'com.other', name: 'Device Fixture 2.1/25', version: '2.1', bundleVersion: '25' }] });
  assert.match(evidence('ALERT_PRESENT', ...transfer('--accept')).reason, /unique/);
  assert.equal(clicks().length, beforeTransfer + 2);
  update({ coreAllApps: [], coreVersion: '48.1.0/481001' });
  blocked('APP_GUARD_REFUSED', ...transfer('--name', 'Device Fixture', '--accept'));
  update({ coreVersion: version });
  assert.equal(pass(...transfer('--name', 'Device Fixture', '--button', 'Allow')).alerts[0].title, localNetwork.title);
  assert.equal(clicks().length, beforeTransfer + 3);
  assert.equal(fs.readFileSync(registryPath, 'utf8'), versionedOwnerBefore);
});
// T505 alert-f2ac-render/transfer-alert-0.log recorded the exact system
// text/buttons and a non-SpringBoard source after system-PID verification.
withDeviceFixture(({ lease, register, registryPath, update, pass, blocked, calls, app, bundle }) => {
  const id = 'iphone11', runner = 'org.example.fixture.wda';
  const target = 'com.zhiliaoapp.musically.ep';
  const springboard = { bundleId: 'com.apple.springboard', pid: 150 };
  const foreground = { bundleId: target, pid: 300 };
  lease(id);
  register(id, 'video-agent', '48.1.0/481000');
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'shared', task: 'other-task', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  const scene = {
    title: 'Allow “TikTok T-Staff” to find devices on local networks?',
    message: 'The TikTok app will be able to discover and connect with devices that have the TikTok app installed for camera and screen sharing.\n' +
      'Information from networks can be used to determine your location and create a profile of you.',
    buttons: ['Don’t Allow', 'Allow'], sourceApp: 'TikTok M-Staff', activeApps: [springboard, foreground],
  };
  const alert = ['alert', id, ...app, '--wda-session', 'FWDA', '--transfer-approved-by', 'video-agent',
    '--reason', 'T505 permission prompt approved by owner', '--button', 'Allow'];
  const clicks = () => calls().filter(row => row.tool === 'wda' && row.args[1].endsWith('/click')).length;
  update({ wdaTap: true, wdaDefault: 'auto', wdaBundle: runner, wdaRunnerPid: 201, wdaForeground: target,
    wdaForegroundPid: foreground.pid, coreVersion: '48.1.0/481000', wdaActiveAppInfo: foreground, wdaSystemAlerts: [scene] });
  blocked('ALERT_PRESENT', ...alert); // Even a bit-for-bit in-app imitation is not system-selected.
  update({ wdaActiveAppInfo: springboard });
  for (const bad of [{ ...scene, title: 'Sign in to your Apple Account' }, { ...scene, secure: true },
    { ...scene, reportedButtons: ['Continue', 'Allow'] }, { ...scene, buttons: ['Don’t Allow', 'Allow', 'Continue'] },
    { ...scene, title: scene.title.replace('TikTok T-Staff', 'TikTok M-Staff') }]) {
    update({ wdaSystemAlerts: [bad] });
    blocked('ALERT_PRESENT', ...alert);
  }
  assert.equal(clicks(), 0);
  update({ wdaSystemAlerts: [scene] });
  assert.equal(pass(...alert).alerts[0].title, scene.title);
  update({ wdaSystemAlerts: [{ ...scene, sourceApp: 'Local Network Permission UI' }] });
  assert.equal(pass(...alert).alerts[0].button, 'Allow');
  assert.equal(clicks(), 2);
  assert.equal(JSON.parse(fs.readFileSync(registryPath)).devices[id][bundle].project, 'video-agent');
}, { bundle: 'com.ss.iphone.ugc.TrillInhouse1', label: 'TikTok T-Staff' });
console.log('device-kit ios-alert scenarios passed');


withDeviceFixture(({ dir, env, lease, register, update, registryPath, bundle, label, app, blocked }) => {
  const runner = 'org.example.fixture.wda';
  lease('iphone11'); register('iphone11');
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices.iphone11[runner] = { project: 'shared', task: 'fixture', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ wdaTap: true, wdaBundle: runner, iosPID: 200, wdaForeground: 'com.apple.springboard',
    wdaSystemAlerts: [camera] });
  const helper = fileURLToPath(new URL('../res/device-wda.py', import.meta.url));
  const request = { bundle, name: label, pid: 200, runnerBundle: runner, dismiss: false, verifyForeground: true };
  const direct = () => spawnSync('python3', ['-B', helper, 'FAKEIOS11', 'FWDA', JSON.stringify(request), '414', '896', 'alert'],
    { env, cwd: dir, encoding: 'utf8', timeout: 20000 });
  request.foregroundOnly = true;
  const first = direct();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).status, 'FOREGROUND_MISMATCH', first.stdout);
  assert.doesNotMatch(first.stderr, /NameError|JSONDecodeError/);
  delete request.foregroundOnly;
  update({ wdaForeground: bundle });
  const retry = direct();
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(JSON.parse(retry.stdout).status, 'READY');
  assert.equal(JSON.parse(retry.stdout).kind, 'camera');
  update({ wdaSystemAlerts: [], wdaObservation: true, interactionXml:
    '<AppiumAUT><XCUIElementTypeApplication name="Device Fixture" width="414" height="896">' +
    '<XCUIElementTypeWindow name="fixture.window" width="414" height="896"/>' +
    '</XCUIElementTypeApplication></AppiumAUT>' });
  for (const op of ['tree', 'screenshot']) {
    const observed = spawnSync('python3', ['-B', helper, 'FAKEIOS11', 'FWDA',
      JSON.stringify({ ...request, op }), '414', '896', 'observe'], { env, cwd: dir, encoding: 'utf8', timeout: 20000 });
    assert.equal(observed.status, 0, observed.stderr);
    const view = JSON.parse(observed.stdout);
    assert.equal(view.status, 'PASS', observed.stdout);
    if (op === 'tree') assert.equal(view.hierarchy.length, 2);
    else assert.ok(view.png);
  }
  update({ wdaNonJsonAlert: true });
  const badReply = direct();
  const typed = JSON.parse(badReply.stdout);
  assert.equal(typed.status, 'IOS_TAP_UNAVAILABLE');
  assert.equal(typed.lastReadback.reasonCode, 'WDA_INVALID_RESPONSE');
  assert.doesNotMatch(badReply.stderr, /NameError|JSONDecodeError/);
  const kit = blocked('IOS_TAP_UNAVAILABLE', 'alert', 'iphone11', ...app, '--button', 'Allow',
    '--wda-bundle', runner, '--wda-session', 'FWDA');
  assert.doesNotMatch(kit.stderr, /JSONDecodeError|SyntaxError/);
  console.log('PASS direct WDA policy loading, foreground retry and typed non-JSON reply');
});

// T430 round13.GoF9S7: the only active app was SpringBoard (PID 35),
// while the freshly launched M-Staff process was still live (PID 9729).
withDeviceFixture(({ dir, lease, register, registryPath, update, pass, blocked, calls, bundle, app }) => {
  const id = 'iphone11', runner = 'org.example.fixture.wda', version = '48.1.0/481000';
  lease(id); register(id, undefined, version);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'shared', task: 'fixture', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  const springboard = { bundleId: 'com.apple.springboard', pid: 35 };
  const scene = {
    title: 'Allow “TikTok M-Staff” to find devices on local networks?',
    message: 'The TikTok app will be able to discover and connect with devices that have the TikTok app installed for camera and screen sharing.\n' +
      'Information from networks can be used to determine your location and create a profile of you.',
    buttons: ['Don’t Allow', 'Allow'], activeApps: [springboard],
  };
  const base = [id, ...app, '--wda-session', 'FWDA'];
  const post = () => calls().filter(row => row.tool === 'wda' && row.args[1] === '/alert/accept');
  update({ coreVersion: version, wdaTap: true, iosPID: 9729, coreLaunchReadback: 9729, wdaBundle: runner, wdaRunnerPid: 201,
    wdaDefault: 'auto', wdaActiveAppInfo: springboard, wdaSystemAlerts: [scene] });
  blocked('ALERT_PRESENT', 'alert', ...base, '--accept'); // No launch journal in this lease.
  pass('launch', ...base, '--no-auto-alerts');
  for (const title of ['Allow “A Different App” to find devices on local networks?', 'Confirm Subscription',
    'Delete this account?', 'Enter your verification code']) {
    update({ wdaSystemAlerts: [{ ...scene, title, buttons: ['Continue', 'Allow'] }] });
    blocked('ALERT_PRESENT', 'alert', ...base, '--accept');
  }
  update({ wdaSystemAlerts: [scene], iosPID: 9999 });
  blocked('ALERT_PRESENT', 'alert', ...base, '--accept');
  assert.equal(post().length, 0);
  update({ iosPID: 9729 });
  pass('launch', ...base, '--no-auto-alerts');
  const before = calls().length;
  const receipt = pass('alert', ...base, '--accept', '--out', path.join(dir, 'granted'));
  assert.equal(receipt.alerts[0].kind, 'local-network');
  assert.equal(receipt.alerts[0].title, scene.title);
  assert.deepEqual(receipt.alerts[0].clearance, { state: 'CLEAR', source: 'wda-apps-list' });
  assert.deepEqual(post().map(row => row.body), [{ name: 'Allow' }]);
  assert.ok(calls().slice(before).every(row => row.tool !== 'wda' || !['/source', '/elements', '/window/size'].includes(row.args[1])));
  update({ wdaSystemAlerts: [{ ...scene, title: 'Confirm privacy choices', buttons: ['Agree', 'Continue'] }] });
  const consent = pass('alert', ...base, '--accept');
  assert.equal(consent.alerts[0].kind, 'test-prompt');
  assert.equal(consent.alerts[0].button, 'Continue');
  update({ wdaSystemAlerts: [{ ...scene, title: 'Update available', buttons: ['Continue', 'Not Now'], sticky: true }] });
  blocked('ALERT_PRESENT', 'alert', ...base, '--accept');
  assert.equal(post().at(-1).body.name, 'Not Now');
  assert.equal(post().length, 3); // Sticky readback never clicks twice.

  // Round 14: named action succeeded for PID 9788 but the never-idle app's
  // WDA read hung. The DVT frame showed the For You and bottom-tab chrome.
  // The kit asks for alert text after a click only while SpringBoard stays listed.
  const pid = 9788;
  const row = (text, x, y) => ({ text, x, y, height: 0.025 });
  const clear = [row('For You', 0.77, 0.079), row('Home', 0.10, 0.95), row('Inbox', 0.70, 0.95)];
  const prepare = fields => update({ iosPID: pid, coreLaunchReadback: pid, nativeFocusFixture: true, nativeFocusMode: 'alert-transition',
    wdaSystemAlerts: [scene], wdaNamedAlertClicked: false, wdaPostNamedAlert: 'timeout', wdaSpringboardLag: true, alertClearanceLines: clear,
    permissionLines: [], permissionOcrUnavailable: false, ...fields });
  const assertCleared = result => {
    assert.deepEqual(result.alerts[0].clearance, { state: 'CLEAR', source: 'dvt-frame-and-backboard-focus', pid,
      wdaReason: result.alerts[0].clearance?.wdaReason });
    assert.match(result.alerts[0].clearance.wdaReason, /TIMEOUT|UNREACHABLE/);
  };
  prepare();
  pass('launch', ...base, '--no-auto-alerts');
  const start = calls().length;
  assertCleared(pass('alert', ...base, '--button', 'Allow', '--out', path.join(dir, 'granted-r14')));
  const trace = calls().slice(start);
  const opened = trace.findIndex(call => call.tool === 'native-focus' && call.args[0] === 'StartActivity');
  const accepted = trace.findIndex(call => call.tool === 'wda' && call.args[1] === '/alert/accept');
  const focused = trace.findIndex(call => call.tool === 'native-focus' && call.args.join(' ') === 'focus 9788');
  assert.ok(opened >= 0 && opened < accepted && accepted < focused);
  assert.ok(trace.every(call => call.tool !== 'wda' || !['/source', '/elements', '/window/size'].includes(call.args[1])));
  const refused = (fields, reason) => {
    prepare(fields);
    const clicks = post().length;
    const failure = blocked('ALERT_UNVERIFIED', 'alert', ...base, '--button', 'Allow');
    assert.equal(JSON.parse(failure.stdout).details.clearance.nativeReason, reason);
    assert.equal(post().length, clicks + 1);
  };
  refused({ alertClearanceLines: [...clear, row('devices on local networks?', 0.50, 0.30)] }, 'DVT_CLEAR_SURFACE_UNVERIFIED');
  refused({ alertClearanceLines: [] }, 'DVT_CLEAR_SURFACE_UNVERIFIED');
  refused({ nativeFocusMode: 'different-bundle' }, 'NATIVE_FOCUS_UNVERIFIED');

  // Preserve the exact cold/console launch path; the only extra work is
  // passive DVT/OCR and the identity readbacks after launch.
  const launchCase = (flag, nextPid, fields, run, out) => {
    prepare({ coreLaunchReadback: nextPid, coreStopStaleReads: 1, wdaSystemAlerts: [], ...fields });
    const startAt = calls().length;
    const proof = run('launch', ...base, flag, '--terminate-existing', '--env', 'OS_ACTIVITY_DT_MODE=1',
      '--arg', 'fixture-case', '--out', out, '--seconds', '50');
    const trace = calls().slice(startAt);
    const isCore = (call, verb) => call.tool === 'xcrun' && call.args.slice(0, 4).join(' ') === 'devicectl device process ' + verb;
    const dispatch = trace.filter(call => isCore(call, 'launch'));
    const stops = trace.filter(call => isCore(call, 'terminate'));
    const capture = trace.findIndex(call => call.tool === 'pymobiledevice3' && call.args.includes('screenshot'));
    assert.equal(dispatch.length, 1);
    assert.equal(stops.length, 1, 'retry only the stop readback, not the signal');
    assert.ok(trace.slice(trace.indexOf(stops[0]) + 1, trace.indexOf(dispatch[0])).some(call => call.tool === 'xcrun'
      && call.args[3] === 'processes' && call.args.includes('--timeout')));
    assert.ok(trace.every(call => !['native-focus', 'wda'].includes(call.tool) && !call.args.includes('xcuitest')));
    if (flag === '--auto-alerts') {
      assert.ok(capture > trace.indexOf(dispatch[0]));
      assert.ok(trace.slice(trace.indexOf(dispatch[0]) + 1, capture).some(call => call.tool === 'xcrun' && call.args[3] === 'processes'));
    } else assert.equal(capture, -1);
    return { proof, dispatch: dispatch[0].args, stops: stops.map(call => call.args) };
  };
  const plain = launchCase('--no-auto-alerts', 10359, {}, pass, path.join(dir, 'plain.log'));
  const observed = launchCase('--auto-alerts', 10365, {}, pass, path.join(dir, 'passive.log'));
  assert.deepEqual(observed.dispatch, plain.dispatch);
  assert.deepEqual(observed.stops, plain.stops);
  const advisory = observed.proof;
  assert.deepEqual(advisory.coldStart, { stopped: true, pids: [] });
  assert.equal(advisory.alertReadback, 'NO_PROMPT_SEEN');
  assert.equal(advisory.foreground, 'UNVERIFIED');
  assert.equal(advisory.foregroundReadback, undefined);
  assert.deepEqual(advisory.pids, [10365]);
  assert.deepEqual(advisory.alerts, []);
  assert.equal(advisory.noInput, true);
  assert.deepEqual(advisory.clearance, { state: 'UNVERIFIED', reasonCode: 'PASSIVE_ONLY' });
  assert.deepEqual(advisory.alertObservation, { source: 'dvt-frame-ocr', reasonCode: 'NO_VERIFIED_OWN_APP_PROMPT' });
  const journal = JSON.parse(fs.readFileSync(path.join(dir, 'locks/.device-kit-iphone11-last-launch.json')));
  assert.equal(journal.pid, 10365);
  assert.equal(journal.alertReadback, advisory.alertReadback);
  assert.deepEqual(journal.alertObservation, advisory.alertObservation);
  const permissionLines = [row('“TikTok M-Staff” would like to', 0.49, 0.29),
    row('find and connect to devices', 0.50, 0.35), row('on your local network', 0.49, 0.41),
    row('Don’t Allow', 0.26, 0.63), row('Allow', 0.74, 0.63)];
  for (const [nextPid, fields, status, reason] of [
    [10366, { permissionLines }, 'OWN_APP_ALERT_PENDING'],
    [10367, { permissionOcrUnavailable: true }, 'ALERT_READBACK_UNVERIFIED', 'DVT_READ_FAILED'],
    [10368, { dvtPidAfterCapture: 0 }, 'APP_NOT_RUNNING'],
  ]) launchCase('--auto-alerts', nextPid, fields, (...args) => {
    const { stdout } = blocked(status, ...args);
    const { details } = JSON.parse(stdout);
    assert.equal(details.noInput, true);
    if (reason) assert.equal(details.alertObservation.reasonCode, reason);
  }, path.join(dir, `passive-${nextPid}.log`));
}, { bundle: 'com.zhiliaoapp.musically.ep', label: 'TikTok M-Staff', nativeFocus: true });

// T450 R6: SpringBoard owns focus and exposes Contacts only in the source tree.
withDeviceFixture(({ dir, task, bundle, project, registryPath, lease, register, update, pass, blocked, calls, app }) => {
  const id = 'iphone11', runner = 'org.example.fixture.wda', version = '48.1.0/481000';
  const taskDir = path.join(dir, '.claude', 'orchestrator', 'tasks', task);
  fs.mkdirSync(taskDir, { recursive: true });
  lease(id);
  register(id, project, version, task, { name: 'TikTok M-Staff' });
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'shared', task: 'fixture', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  const save = () => fs.writeFileSync(registryPath, JSON.stringify(registry));
  save();
  const springboard = { bundleId: 'com.apple.springboard', pid: 35 };
  const scene = { sourceOnly: true, sourceApp: ' ', sheet: true, activeApps: [springboard],
    title: '“TikTok” Would Like to Access Your Contacts', buttons: ['Don’t Allow', 'Continue'] };
  const base = [id, ...app, '--wda-session', 'FWDA'];
  const output = path.join(taskDir, 'contacts.json');
  const dump = () => blocked('FOREGROUND_MISMATCH', 'ui-dump', ...base, '--task-dir', taskDir, '--out', output);
  const input = () => calls().filter(({ tool, args }) => tool === 'wda' && /\/click$|^\/alert\/accept$/.test(args[1]));
  update({ coreVersion: version, wdaTap: true, iosPID: 13162, coreLaunchReadback: 13162, wdaBundle: runner, wdaRunnerPid: 201,
    wdaDefault: 'auto', wdaActiveAppInfo: springboard });
  pass('launch', ...base, '--no-auto-alerts');

  update({ wdaSystemAlerts: [{ ...scene, title: scene.title.replace('TikTok', 'Unregistered TikTok') }] });
  assert.equal(JSON.parse(dump().stdout).details.foregroundReadback.alert.kind, 'unverified-owner');
  const wrongName = blocked('ALERT_PRESENT', 'alert', ...base, '--button', 'Continue');
  assert.equal(JSON.parse(wrongName.stdout).details.alertKind, 'unverified-owner');
  update({ wdaSystemAlerts: [scene], wdaActiveAppInfo: { ...springboard, pid: 36 } });
  blocked('ALERT_PRESENT', 'alert', ...base, '--button', 'Continue');
  assert.equal(input().length, 0);

  update({ wdaActiveAppInfo: springboard });
  const foreground = JSON.parse(dump().stdout).details.foregroundReadback;
  assert.equal(foreground.alert.kind, 'contacts');
  assert.equal(foreground.frontmost.bundle, springboard.bundleId);
  assert.ok(!fs.existsSync(output), 'a recognized permission prompt is not owned app foreground');
  const checkContacts = () => {
    const receipt = pass('alert', ...base, '--button', 'Continue');
    assert.deepEqual(receipt.alerts.map(({ kind, button, permissionScope }) => [kind, button, permissionScope]),
      [['contacts', 'Continue', 'own-test-app']]);
  };
  checkContacts();
  assert.equal(pass('ui-dump', ...base, '--task-dir', taskDir, '--out', output).foreground, true);

  // Older installs could store the observed label. That registry spelling still works.
  registry.devices[id][bundle].name = 'TikTok';
  save();
  update({ wdaSystemAlerts: [scene] });
  checkContacts();
  assert.deepEqual(input().map(({ args }) => args[1]), ['/element/system-alert-0/click', '/element/system-alert-1/click']);

  // R10: the named system click succeeded, but the first clearance read timed
  // out. The screen now contains the Terms notice, not the Contacts prompt.
  const terms = { appOwned: true, sourceApp: 'TikTok M-Staff', title: 'Updates to our Terms', buttons: ['OK'] };
  const row = (text, y) => ({ text, x: 0.5, y, height: 0.025 });
  const termsFrame = [row(terms.title, 0.42), row('Terms of Service and Privacy Policy', 0.49), row('OK', 0.58)];
  const prepare = fields => update({ wdaSystemAlerts: [{ ...scene, sourceOnly: false }], wdaNamedAlertClicked: false,
    wdaPostNamedAlert: 'timeout-once', wdaSpringboardLag: true, alertClearanceLines: termsFrame, ...fields });
  const continueArgs = ['alert', ...base, '--button', 'Continue'];
  prepare({ wdaSystemAlerts: [{ ...scene, sourceOnly: false }, { ...terms, sourceOnly: true }] });
  const start = calls().length;
  const clearance = pass(...continueArgs).alerts[0].clearance;
  assert.equal(clearance.state, 'CLEAR');
  assert.equal(clearance.source, 'screenshot-fallback');
  assert.equal(clearance.nativeReason, 'NATIVE_OBSERVER_UNAVAILABLE');
  const trace = calls().slice(start);
  const clickAt = trace.findIndex(({ tool, args }) => tool === 'wda' && args[1] === '/alert/accept');
  const shotAt = trace.findIndex(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('screenshot'));
  assert.ok(clickAt >= 0 && shotAt > clickAt);
  assert.equal(trace.slice(clickAt + 1, shotAt).filter(({ tool, args }) => tool === 'wda' && args[1] === '/alert/text').length, 1);

  const tap = ['tap', ...base, '--target', 'text:OK'];
  const termsStart = calls().length;
  update({ wdaCalibrationHang: true, wdaSourceResets: 1 });
  assert.equal(pass(...tap).resolution, 'owned-dialog'); // Logical alias is allowed in WDA source.
  const termsTrace = calls().slice(termsStart).filter(row => row.tool === 'wda');
  assert.ok(!termsTrace.some(row => row.args[1] === '/window/size'));
  assert.equal(termsTrace.filter(row => row.args[1].endsWith('/click')).length, 1);
  update({ wdaCalibrationHang: false });
  update({ wdaSystemAlerts: [{ ...terms, sourceApp: 'TikTok' }] });
  assert.equal(pass(...tap).resolution, 'owned-dialog'); // WDA can report the installed name, too.
  const noClick = (status, ...command) => {
    const count = input().length;
    blocked(status, ...command);
    assert.equal(input().length, count);
  };
  for (const scene of [
    { ...terms, title: 'Confirm payment' }, { ...terms, title: 'Delete this account?' },
    { ...terms, title: 'Enter your verification code' }, { ...terms, secure: true },
    { ...terms, sourceApp: 'Not the registered app' }, { ...terms, buttons: ['OK', 'OK'] },
  ]) {
    update({ wdaSystemAlerts: [scene] });
    noClick('ALERT_PRESENT', ...tap);
  }
  update({ wdaSystemAlerts: [{ ...terms, sourceOnly: true }], wdaForeground: 'com.apple.springboard' });
  noClick('FOREGROUND_MISMATCH', ...tap);
  update({ wdaForeground: undefined });

  for (const [fields, reason] of [
    [{ alertClearanceLines: [row('“TikTok” Would Like to', 0.46), row('Access Your Contacts', 0.49)] }, 'TAPPED_ALERT_TEXT_VISIBLE'],
    [{ alertClearanceLines: [...termsFrame, row('Continue', 0.65)] }, 'TAPPED_ALERT_TEXT_VISIBLE'],
    [{ alertClearanceLines: [] }, 'DVT_FRAME_OCR_UNVERIFIED'],
    [{ wdaPostNamedAlert: 'error' }, undefined],
  ]) {
    prepare(fields);
    const count = input().length;
    const { details } = JSON.parse(blocked('ALERT_UNVERIFIED', ...continueArgs).stdout);
    assert.equal(details.clearance.screenshotReason, reason);
    if (!reason) assert.ok(details.clearance.retryReason);
    assert.equal(input().length, count + 1, 'do not retry the click');
  }
  // T450 R12: the Notifications click was acknowledged, then the fast WDA
  // read hit ENDPOINT_TIMEOUT with no native observer. The same-session retry
  // could not finish within the old 8s watchdog (FOREGROUND_SETTLE_TIMEOUT).
  // Terms remained over the owned foreground app, with no system alert in WDA.
  const notifications = { ...scene, sourceOnly: false, sheet: false,
    title: '“TikTok” Would Like to Send You Notifications', buttons: ['Don’t Allow', 'Allow'],
    message: 'Notifications may include alerts, sounds, and icon badges. These can be configured in Settings.' };
  const allowArgs = ['alert', id, ...app, '--button', 'Allow'];
  const prepareR12 = fields => prepare({ wdaCreated: true, wdaSystemAlerts: [notifications, { ...terms, sourceOnly: true }],
    wdaClearanceRetryDelay: undefined, wdaAfterNamedAlert: undefined,
    wdaForeground: undefined, wdaForegroundPid: undefined, wdaLocked: false, ...fields });
  prepareR12({ wdaClearanceRetryDelay: { '/status': 3000, '/alert/text': 3000, '/wda/locked': 3000 } });
  const r12Start = calls().length;
  const r12 = pass(...allowArgs).alerts;
  assert.equal(r12.length, 1);
  assert.deepEqual({ ...r12[0], at: undefined }, { kind: 'notifications', button: 'Allow', appName: 'TikTok', at: undefined,
    permissionScope: 'own-test-app', title: notifications.title, alertText: `${notifications.title}\n${notifications.message}`,
    clearance: { state: 'CLEAR', source: 'screenshot-fallback', wdaReason: 'ENDPOINT_TIMEOUT',
      nativeReason: 'NATIVE_OBSERVER_UNAVAILABLE', nextSurface: 'in-app-modal' } });
  const r12Trace = calls().slice(r12Start);
  const r12Click = r12Trace.findIndex(({ tool, args }) => tool === 'wda' && args[1] === '/alert/accept');
  assert.ok(r12Click >= 0);
  const readback = r12Trace.slice(r12Click + 1);
  const retried = readback.filter(({ tool }) => tool === 'wda').map(({ args }) => args[1]);
  assert.equal(retried.filter(route => route === '/alert/text').length, 1);
  assert.deepEqual(retried.slice(retried.indexOf('/alert/text') + 1),
    ['/status', '/appium/settings', '/wda/apps/list', '/wda/locked', '/wda/apps/list', '/wda/locked'], 'two samples, never the app tree');
  assert.ok(readback.findIndex(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('screenshot'))
    > readback.findIndex(({ tool, args }) => tool === 'wda' && args[1] === '/wda/locked'));

  for (const changed of [{ wdaForeground: 'com.example.other' }, { wdaForegroundPid: 13312 }, { wdaLocked: true }]) {
    prepareR12({ wdaAfterNamedAlert: changed, wdaSpringboardLag: false });
    const count = input().length, start = calls().length;
    const { details } = JSON.parse(blocked('FOREGROUND_MISMATCH', ...allowArgs).stdout);
    assert.equal(details.handled[0].kind, 'notifications');
    assert.deepEqual([details.click.sent, details.click.button, details.doNotRepeat], [true, 'Allow', true]);
    assert.equal(input().length, count + 1);
    assert.ok(!calls().slice(start).some(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('screenshot')));
  }

  // Reverse: retain the older TikTok registration, but the Inhouse build now
  // reports M-Staff. System prompts still need the actual installed title.
  const reverseScene = { ...scene, title: scene.title.replace('TikTok', 'TikTok M-Staff') };
  update({ coreName: 'TikTok M-Staff', wdaActiveAppInfo: springboard, wdaForeground: undefined,
    wdaForegroundPid: undefined, wdaLocked: false, wdaAfterNamedAlert: undefined, wdaPostNamedAlert: undefined, wdaSpringboardLag: false,
    wdaNamedAlertClicked: false, wdaSystemAlerts: [scene] });
  pass('launch', ...base, '--no-auto-alerts');
  const reverseDump = blocked('FOREGROUND_MISMATCH', 'ui-dump', ...base, '--task-dir', taskDir,
    '--out', path.join(taskDir, 'reverse-contacts.json'));
  assert.equal(JSON.parse(reverseDump.stdout).details.foregroundReadback.alert.kind, 'unverified-owner');
  noClick('ALERT_PRESENT', ...continueArgs);
  update({ wdaSystemAlerts: [reverseScene] });
  checkContacts();
  update({ wdaSystemAlerts: [{ ...terms, sourceApp: 'TikTok' }] });
  assert.equal(pass(...tap).resolution, 'owned-dialog');

  registry.devices[id][bundle].project = 'another-project';
  save();
  update({ wdaSystemAlerts: [scene] });
  noClick('WRONG_OWNER', ...continueArgs);
  update({ wdaSystemAlerts: [terms] });
  noClick('WRONG_OWNER', ...tap);
  console.log('PASS registered iPhone 11 alias: Contacts clearance and exact owned-dialog taps');
}, { project: 'lynx-view', bundle: 'com.zhiliaoapp.musically.ep', label: 'TikTok' });
