import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const en = (title, yes = 'Allow', no = "Don't Allow") => ({ title, buttons: [yes, no] });
const zh = (title, yes = '\u5141\u8bb8', no = '\u4e0d\u5141\u8bb8') => ({ title, buttons: [yes, no] });
const appName = 'Device Fixture';
const camera = en('"Device Fixture" Would Like to Access the Camera');
const cases = [
  ['microphone', en('"Device Fixture" Would Like to Access the Microphone'), zh('\u201cDevice Fixture\u201d\u60f3\u8981\u8bbf\u95ee\u9ea6\u514b\u98ce')],
  ['camera', camera, zh('\u201cDevice Fixture\u201d\u60f3\u8981\u8bbf\u95ee\u76f8\u673a')],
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
const refused = [
  ['passcode', 'Enter Device Passcode'],
  ['password', 'Enter your password'],
  ['apple-id', 'Sign In with Apple ID'],
  ['payment', 'Confirm Payment'],
  ['trust-computer', 'Trust This Computer?'],
  ['software-update', 'Software Update Available'],
  ['carrier', 'Carrier Settings Update'], ['carrier', 'SIM Required'],
  ['erase-reset', 'Erase This iPhone?'], ['erase-reset', 'Reset settings?'],
  ['profile-vpn', 'Install Configuration Profile'], ['profile-vpn', 'Add VPN Configurations'],
  ['developer-trust', 'Untrusted Enterprise Developer'],
  ['location-always', 'Allow "Device Fixture" to Always Allow location access?'],
  ['unrecognized', '"Another App" Would Like to Access the Camera'],
  ['unrecognized', '"Device Fixture" Would Like to Paste from "Another App"'],
];
const samples = cases.flatMap(([kind, ...scenes]) => scenes.map(scene =>
  [scene.title, scene.buttons, appName, [kind], false, [kind, scene.buttons[0]]]));
for (const [kind, title] of refused) samples.push([title, ['Allow', 'OK'], appName, true, false, [kind, null]]);
for (const [kind, enScene, zhScene] of cases.filter(([kind]) =>
  ['local-network', 'notifications', 'bluetooth', 'motion', 'speech-recognition', 'contacts', 'calendar'].includes(kind))) {
  for (const { title, buttons } of [enScene, zhScene]) samples.push([title, buttons, appName, true, false, [kind, null]]);
}
for (const [scene, full] of [[cases[2][1], 'Allow Full Access'], [cases[2][2], '\u5141\u8bb8\u5b8c\u5168\u8bbf\u95ee']]) {
  samples.push([scene.title, [full, ...scene.buttons], appName, true, false, ['photos', scene.buttons[0]]]);
  samples.push([scene.title, [full, ...scene.buttons], appName, ['photos', 'photos-full-access'], false, ['photos', full]]);
}
for (const [scene, plain, limit, limitEllipsis] of [
  [cases[2][1], 'Allow', 'Limit Access', 'Select Photos\u2026'],
  [cases[2][2], '\u5141\u8bb8', '\u9650\u5236\u8bbf\u95ee', '\u9009\u62e9\u7167\u7247\u2026'],
]) {
  const twoButtons = [plain, scene.buttons[1]];
  for (const grant of [true, ['photos']]) {
    samples.push([scene.title, twoButtons, appName, grant, false, ['photos', null]]);
    for (const limited of [limit, limitEllipsis]) {
      samples.push([scene.title, [limited, ...twoButtons], appName, grant, false, ['photos', limited]]);
    }
  }
  samples.push([scene.title, twoButtons, appName, ['photos', 'photos-full-access'], false, ['photos', plain]]);
}
const [, openIn] = cases.find(([kind]) => kind === 'open-in');
const [, paste] = cases.find(([kind]) => kind === 'paste');
samples.push([openIn.title, openIn.buttons, appName, true, false, ['open-in', null]]);
samples.push([paste.title, paste.buttons, appName, true, false, ['paste', 'Allow Paste']]);
samples.push([camera.title, ['Allow', 'Allow', "Don't Allow"], appName, true, false, ['camera', null]]);
samples.push([camera.title, camera.buttons, appName, true, true, ['camera', "Don't Allow"]]);
samples.push([camera.title, camera.buttons, appName, true, false, ['Enter Device Passcode'], ['passcode', null]]);
samples.push([camera.title, camera.buttons, appName, true, false, ['Used by "Another App".'], ['unrecognized', null]]);
const policy = fs.readFileSync(new URL('../res/device-wda-alerts.py', import.meta.url), 'utf8');
const checked = spawnSync('python3', ['-B', '-c', policy + '\n' + [
  'import json, sys',
  'for *args, expected in json.load(sys.stdin):',
  '    actual = classify_alert(*args)',
  '    if list(actual) != expected:',
  '        raise SystemExit(f"unexpected alert classification {actual!r}; expected {expected!r}")',
].join('\n')], { input: JSON.stringify(samples), encoding: 'utf8' });
assert.equal(checked.status, 0, checked.stderr || checked.error?.message);

withDeviceFixture(({ lease, update, register, bundle, label, project, task, app, pass, blocked,
  packageDir, appPin, approval, addCard, registryPath, calls, dir }) => {
  const id = 'iphone11', runner = 'org.example.fixture.wda', card = 'C-fixture-alert';
  const url = 'file:///private/var/containers/Bundle/Application/fixture/Fixture.app/';
  const base = [...app, '--wda-bundle', runner, '--wda-name', 'Fixture WDA', '--wda-session', 'FWDA'];
  const args = [...base, ...approval(card)];
  const tap = [...args, '--element-id', 'fixture.record'];
  const scope = { devices: [id], deviceTestPackage: bundle, testArtifactSha256: appPin, deviceTestUiTargets: ['id:fixture.record'] };
  const clicks = () => calls().filter(row => row.tool === 'wda' && row.args[1].endsWith('/click'));
  const systemClicks = () => clicks().filter(row => row.args[1].includes('/system-alert-'));
  const evidence = (kind, ...args) => JSON.parse(blocked(kind, ...args).stdout).details;
  lease(id);
  register(id);
  update({ wdaTap: true, wdaRunnerPid: 201, wdaBundle: runner, coreAppURL: url });
  addCard(card, { ...scope, deviceTestAlerts: true });
  addCard('C-no-alert-grant', scope);
  addCard('C-explicit-alerts', { ...scope, deviceTestAlerts: ['contacts'] });
  addCard('C-open-in', { ...scope, deviceTestAlerts: ['open-in'] });
  addCard('C-full-photos', { ...scope, deviceTestAlerts: ['photos', 'photos-full-access'] });
  pass('install', id, ...app, '--artifact', packageDir, '--sha256', appPin);
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  registry.devices[id][runner] = { project, task, name: 'Fixture WDA', version: '1.0/1', at: Math.floor(Date.now() / 1000) };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ iosPID: 200, wdaSystemAlerts: [camera] });

  blocked('USAGE', 'alert', id, ...args);
  blocked('USAGE', 'alert', id, ...args, '--accept', '--dismiss');
  assert.equal(evidence('ALERT_PRESENT', 'alert', id, ...base, ...approval('C-no-alert-grant'), '--accept').alertKind, 'camera');
  assert.equal(evidence('ALERT_PRESENT', 'tap', id, ...tap).alertKind, 'camera');
  assert.equal(evidence('ALERT_PRESENT', 'tap', id, ...base, ...approval('C-no-alert-grant'), '--element-id', 'fixture.record', '--auto-alerts').alertKind, 'camera');
  update({ wdaSystemAlerts: [{ ...camera, activeApps: [{ bundleId: 'com.apple.springboard', pid: 150 }] }] });
  assert.equal(evidence('ALERT_PRESENT', 'alert', id, ...args, '--accept').reason, 'approved app not frontmost');
  update({ wdaSystemAlerts: [camera], wdaForegroundPid: 999 });
  assert.equal(evidence('ALERT_PRESENT', 'alert', id, ...args, '--accept').reason, 'approved app not frontmost');
  update({ wdaForegroundPid: undefined });
  for (const [scene, kind] of [
    [{ ...camera, message: 'Enter Device Passcode' }, 'passcode'],
    [{ ...camera, message: 'Used by "Another App".' }, 'unrecognized'],
    [{ ...camera, sourceMessage: 'Mismatched body' }, 'camera'],
    [{ ...cases.at(-1)[1], message: 'From Another App' }, 'unrecognized'],
  ]) {
    update({ wdaSystemAlerts: [scene] });
    assert.equal(evidence('ALERT_PRESENT', 'alert', id, ...args, '--accept').alertKind, kind);
  }

  for (const scene of [{ ...camera, appOwned: true }, { ...camera, secure: true }, { ...camera, buttons: ['Allow', 'Allow'] },
    { ...camera, title: camera.title.replace(label, 'Other App') }, { ...camera, title: 'Password: fixture-private' }]) {
    update({ wdaSystemAlerts: [scene] });
    const stopped = blocked('ALERT_PRESENT', 'alert', id, ...args, '--accept');
    assert.doesNotMatch(stopped.stdout + stopped.stderr, /fixture-private/);
  }
  const photos = en(cases[2][1].title);
  update({ wdaSystemAlerts: [photos] });
  assert.equal(evidence('ALERT_PRESENT', 'alert', id, ...args, '--accept').alertKind, 'photos');
  const routing = { ...openIn, message: '' };
  const explicitOpen = [...base, ...approval('C-open-in'), '--accept'];
  const other = [{ bundleIdentifier: 'org.example.other.app', name: label }];
  update({ wdaSystemAlerts: [routing] });
  const fullInventoryCalls = () => calls().filter(row => row.tool === 'xcrun' && row.args.includes('--include-all-apps'));
  assert.equal(evidence('ALERT_PRESENT', 'alert', id, ...args, '--accept').alertKind, 'open-in');
  assert.equal(fullInventoryCalls().length, 0);
  for (const state of [{ coreAllApps: other }, { coreAllAppsError: true }, { coreAllApps: [{ bundleIdentifier: other[0].bundleIdentifier }] },
    { coreAllAppsAfterRead: other }]) {
    update(state);
    const refusal = evidence('ALERT_PRESENT', 'alert', id, ...explicitOpen);
    assert.equal(refusal.alertKind, 'open-in');
    assert.match(refusal.reason, /installed-app inventory/);
    update({ coreAllApps: undefined, coreAllAppsError: undefined, coreAllAppsAfterRead: undefined });
  }
  assert.equal(clicks().length, 0);
  const inventoryBefore = fullInventoryCalls().length;
  assert.equal(pass('alert', id, ...explicitOpen).alerts[0].button, 'Open');
  assert.equal(fullInventoryCalls().length, inventoryBefore + 2);
  update({ wdaSystemAlerts: [photos] });
  assert.equal(pass('alert', id, ...base, ...approval('C-full-photos'), '--accept').alerts[0].button, 'Allow');
  update({ wdaSystemAlerts: [{ ...paste, message: '' }] });
  assert.equal(pass('alert', id, ...args, '--accept').alerts[0].button, 'Allow Paste');
  update({ wdaSystemAlerts: [cases[8][1]] });
  assert.equal(evidence('ALERT_PRESENT', 'alert', id, ...args, '--accept').alertKind, 'contacts');
  assert.equal(pass('alert', id, ...base, ...approval('C-explicit-alerts'), '--accept').alerts[0].button, 'Allow');
  update({ wdaSystemAlerts: [camera] });
  assert.equal(pass('alert', id, ...args, '--dismiss').alerts[0].button, "Don't Allow");

  const out = path.join(dir, 'capture');
  update({ wdaAfterTap: [camera] });
  const tapped = pass('tap', id, ...tap, '--auto-alerts', '--out', out);
  assert.equal(tapped.alerts[0].kind, 'camera');
  assert.equal(tapped.alerts[0].screenshot, out + '.alert-1.png');
  assert.equal(fs.statSync(tapped.alerts[0].screenshot).mode & 0o777, 0o600);
  assert.equal(clicks().filter(row => row.args[1].includes('/approved-control/')).length, 1);
  assert.match(fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8'),
    /action=alert .*approved-card=C-fixture-alert alert=\{"kind":"camera","button":"Allow","appName":"Device Fixture","at":.*"screenshot":.* result=HANDLED/);

  update({ wdaDefaultAlert: 'accept' });
  blocked('IOS_TAP_UNAVAILABLE', 'launch', id, ...args, '--auto-alerts');
  update({ wdaDefaultAlert: '', wdaStatusBuild: { productBundleIdentifier: 'org.example.other.wda' }, wdaSystemAlerts: [camera] });
  blocked('WDA_UNAVAILABLE', 'launch', id, ...args, '--auto-alerts');
  const beforeMismatch = systemClicks().length;
  blocked('WDA_UNAVAILABLE', 'alert', id, ...args, '--accept');
  assert.equal(systemClicks().length, beforeMismatch);
  for (const params of [['--env', 'FIXTURE=1'], ['--arg', 'fixture'], ['--activity', 'FixtureActivity']]) {
    blocked('PROTECTED_APP', 'launch', id, ...args, '--auto-alerts', ...params);
  }
  assert.ok(!calls().some(row => row.tool === 'xcrun' && row.args.includes('launch')));
  update({ wdaStatusBuild: undefined });
  update({ wdaSystemAlerts: Array.from({ length: 6 }, () => camera) });
  const before = systemClicks().length;
  const limited = evidence('ALERT_PRESENT', 'launch', id, ...args, '--auto-alerts');
  assert.equal(limited.handled.length, 5);
  assert.equal(systemClicks().length, before + 5);
  assert.ok(!calls().some(row => row.tool === 'wda' && row.args[0] === 'POST'
    && /\/alert\/(?:accept|dismiss)|\/wda\/tap/.test(row.args[1])));

  // Seed the exact public identity an earlier card-approved install would have recorded.
  const crossLease = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  crossLease.devices[id][bundle].installProof = {
    schema: 1, sha256: appPin, cardId: card, project, task, observedAt: new Date().toISOString(),
    identity: { bundle, name: label, version: '2.0/2', url, team: 'ABCDEFGHIJ', applicationId: 'ABCDEFGHIJ.' + bundle },
  };
  fs.writeFileSync(registryPath, JSON.stringify(crossLease));
  lease(id, { start: Math.floor(Date.now() / 1000) - 100 });
  update({ iosPID: 200, wdaSystemAlerts: [camera] });
  const beforeCrossLease = calls().length;
  blocked('PROTECTED_APP', 'tap', id, ...tap);
  blocked('PROTECTED_APP', 'tap', id, ...tap, '--auto-alerts');
  blocked('PROTECTED_APP', 'alert', id, ...args, '--accept');
  blocked('PROTECTED_APP', 'alert', id, ...args, '--dismiss');
  blocked('PROTECTED_APP', 'launch', id, ...args, '--auto-alerts');
  assert.ok(!calls().slice(beforeCrossLease).some(row => row.tool === 'wda'
    || row.tool === 'xcrun' && row.args.includes('launch')));
});
console.log('device-kit ios-alert scenarios passed');
