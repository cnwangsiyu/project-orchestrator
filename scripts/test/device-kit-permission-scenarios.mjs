import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ setupAndroid, androidDumps: dumps, bundle, label, update, pass, blocked, isInput, calls,
  env, dir, project, task, lease, register, registryPath, packageArgs }) => {
  setupAndroid();
  const id = 's21', controller = 'com.google.android.permissioncontroller';
  const button = (name, box) => `<node package="${controller}" class="android.widget.Button" enabled="true" clickable="true" bounds="${box}" text="${name}"/>`;
  const permission = (name = label, choices = ['Only this time', 'While using the app', 'Allow all the time']) => ({
    launchWindow: dumps.permissionWindowList, launchWindowDisplays: dumps.permissionDisplays, launchActivities: dumps.activities,
    permissionXml: `<hierarchy><node package="${controller}"><node package="${controller}" class="android.widget.TextView" resource-id="${controller}:id/permission_message" text="Allow ${name} to use location?"/>` +
      choices.map((name, i) => button(name, `[20,${i * 50}][100,${i * 50 + 40}]`)).join('') + '</node></hierarchy>',
    permissionPoint: '60,120',
  });
  update(permission());
  const granted = pass('launch', id, '--bundle', bundle);
  assert.deepEqual(granted.alerts, [{ kind: 'runtime-permission', button: 'Allow all the time',
    alertText: `Allow ${label} to use location?` }]);
  const before = calls().filter(isInput).length;
  update(permission('Other app'));
  const mismatch = JSON.parse(blocked('ALERT_PRESENT', 'alert', id, '--bundle', bundle, '--button', 'Allow all the time').stdout);
  assert.equal(mismatch.details.buttons.length, 3);
  assert.equal(calls().filter(isInput).length, before);
  update(permission(label, ['Continue with test', 'Cancel']));
  const stopped = JSON.parse(blocked('ALERT_PRESENT', 'launch', id, '--bundle', bundle).stdout);
  assert.deepEqual(stopped.details.buttons, ['Continue with test', 'Cancel']);
  update({ permissionPoint: '60,20' });
  assert.equal(pass('alert', id, '--bundle', bundle, '--button', 'Continue with test').alerts[0].button, 'Continue with test');
  for (const [title, expected] of [['Privacy options', 'Continue'], ['Confirm subscription', null],
    ['Erase test data?', null], ['Enter your verification code', null]]) {
    const modal = permission(label, ['Continue', 'Agree']);
    update({ permissionXml: modal.permissionXml.replaceAll(controller, bundle)
      .replace(`<node package="${bundle}">`, `<node package="${bundle}" class="android.app.Dialog">`)
      .replace(`Allow ${label} to use location?`, title), permissionPoint: '60,20' });
    const inputs = calls().filter(isInput).length;
    if (expected) assert.deepEqual(pass('alert', id, '--bundle', bundle, '--accept').alerts,
      [{ kind: 'test-prompt', button: expected, alertText: title }]);
    else blocked('ALERT_PRESENT', 'alert', id, '--bundle', bundle, '--accept');
    assert.equal(calls().filter(isInput).length, inputs + Number(!!expected));
  }
  update({ permissionXml: null, permissionPoint: null });
  const optedOut = pass('install', id, ...packageArgs(), '--no-auto-alerts');
  assert.equal(optedOut.permissions, undefined);
  assert.ok(!calls().findLast(row => row.tool === 'adb' && row.args[2] === 'install').args.includes('-g'));

  register(id, 'another-project', optedOut.version);
  const registryBefore = fs.readFileSync(registryPath, 'utf8');
  const approval = ['--transfer-approved-by', 'another-project', '--reason', 'Allow this one system permission'];
  const cameraTitle = `Allow ${label} to take pictures and record video?`;
  const camera = permission(label, ['While using the app', "Don't allow"]);
  camera.permissionXml = camera.permissionXml.replace(`Allow ${label} to use location?`, cameraTitle)
    .replace('text="While using the app"', `resource-id="${controller}:id/permission_allow_foreground_only_button" text="While using the app"`)
    .replace(`text="Don't allow"`, `resource-id="${controller}:id/permission_deny_button" text="Don't allow"`);
  const transfer = (...args) => ['alert', id, '--bundle', bundle, ...approval, ...args];
  update({ ...camera, permissionPoint: '60,20' });
  const beforeTransfer = calls().filter(isInput).length;
  blocked('WRONG_OWNER', 'alert', id, '--bundle', bundle, '--accept');
  update({ permissionXml: camera.permissionXml.replace(cameraTitle, `Allow ${label} to use location?`) });
  blocked('ALERT_PRESENT', ...transfer('--button', 'While using the app'));
  update({ permissionXml: camera.permissionXml.replace(cameraTitle, 'Sign in to your account') });
  blocked('ALERT_PRESENT', ...transfer('--button', 'While using the app'));
  update({ permissionXml: camera.permissionXml.replace(':id/permission_allow_foreground_only_button', ':id/other_button') });
  blocked('ALERT_PRESENT', ...transfer('--accept'));
  assert.equal(calls().filter(isInput).length, beforeTransfer);
  update({ permissionXml: camera.permissionXml });
  const [handled] = pass(...transfer('--accept')).alerts;
  assert.deepEqual(handled, { kind: 'runtime-permission', owner: approval[1], approvedBy: approval[1],
    reason: approval[3], title: cameraTitle, button: 'While using the app' });
  assert.ok(fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8').includes(' alert=' + JSON.stringify(handled) + ' result=HANDLED'));
  assert.equal(calls().filter(isInput).length, beforeTransfer + 1);
  assert.equal(fs.readFileSync(registryPath, 'utf8'), registryBefore);

  const account = 'com.zhiliaoapp.musically';
  env.FIXTURE_BUNDLE = account; env.FIXTURE_NAME = 'TikTok';
  register(id, project, '2.0/2', 'previous-task');
  const app = ['--bundle', account];
  update({ uiXml: `<hierarchy><node package="${account}" password="false" enabled="true" bounds="[0,0][400,700]"><node package="${account}" class="android.widget.EditText" password="false" enabled="true" focused="true" bounds="[40,80][240,140]"/></node></hierarchy>` });
  assert.equal(pass('tap', id, ...app, '--x', '100', '--y', '80').tapped, true);
  assert.equal(pass('text', id, ...app, '--value', 'fixture').textSent, true);
  blocked('PROTECTED_APP', 'text', id, ...app, '--value', 'fixture', '--submit');

  lease('iphone11'); register('iphone11', project, '1.0/1', 'previous-task');
  const runner = 'org.example.shared.wda';
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices.iphone11[runner] = { project: 'shared', task, name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ wdaTap: true, wdaBundle: runner, wdaRunnerPid: 201, iosPID: 200, wdaSystemAlerts: [
    { title: '"TikTok" Would Like to Access Your Photos', buttons: ['Limit Access', 'Allow Full Access'] }] });
  assert.equal(pass('tap', 'iphone11', ...app, '--x', '20', '--y', '30').alerts[0].button, 'Allow Full Access');
  update({ wdaNoButtonsEndpoint: true, wdaSystemAlerts: [{ title: 'Allow "TikTok" to use your location?', precise: false,
    buttons: ['Allow Once', 'Allow While Using App', 'Always Allow'] }] });
  assert.deepEqual(pass('launch', 'iphone11', ...app).alerts.map(({ button }) => button), ['Precise Location', 'Always Allow']);
  update({ wdaSystemAlerts: [{ title: 'Open in "TikTok"?', buttons: ['Open', 'Cancel'] }],
    coreAllAppsAfterRead: [{ bundleIdentifier: 'org.example.other', name: 'TikTok' }] });
  assert.match(JSON.parse(blocked('ALERT_PRESENT', 'alert', 'iphone11', ...app, '--accept').stdout).details.reason, /inventory/);
  update({ wdaSystemAlerts: [], coreAllApps: [], wdaNoButtonsEndpoint: false });
  update({ wdaForeground: 'com.example.other' });
  blocked('FOREGROUND_MISMATCH', 'launch', 'iphone11', ...app);
  update({ wdaForeground: null });
  assert.equal(pass('text', 'iphone11', ...app, '--value', 'fixture').textSent, true);
  assert.equal(pass('screenshot', 'iphone11', ...app, '--out', path.join(dir, 'account.png')).image, 'visible');
});
console.log('device-kit permission scenarios passed');
