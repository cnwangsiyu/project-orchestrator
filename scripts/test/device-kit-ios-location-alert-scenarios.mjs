import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

// T475 round.zPI2DIOO: the exact iPhone 11 location prompt, read with SpringBoard
// as the only active app. Upgrade and Chinese labels are locationd's own strings.
withDeviceFixture(({ lease, register, registryPath, update, pass, blocked, calls, app }) => {
  const id = 'iphone11', runner = 'org.example.fixture.wda', version = '48.1.0/481000';
  lease(id); register(id, undefined, version);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'shared', task: 'fixture', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  const springboard = { bundleId: 'com.apple.springboard', pid: 35 };
  const message = "We'll use your location to improve your experience, such as showing you more relevant content, ads, and location-based features.";
  const prompt = (title, ...buttons) => ({ title, message, buttons, activeApps: [springboard] });
  const title = 'Allow “TikTok M-Staff” to use your location?', titleZh = '允许“TikTok M-Staff”使用你的位置？';
  const upgrade = 'Allow “TikTok M-Staff” to also use your location even when you are not using the app?';
  const upgradeZh = '允许“TikTok M-Staff”在你并未使用该App时使用你的位置吗？';
  const first = prompt(title, 'Precise: On', 'Allow Once', 'Allow While Using App', 'Don’t Allow');
  const always = prompt(upgrade, 'Keep Only While Using', 'Change to Always Allow');
  const base = [id, ...app, '--wda-session', 'FWDA'];
  const posts = () => calls().filter(row => row.tool === 'wda' && /\/click$|^\/alert\/accept$/.test(row.args[1]));
  const tracking = prompt('Allow “TikTok M-Staff” to track your activity across other companies’ apps and websites?', 'Ask App Not to Track', 'Allow');
  const accept = (...args) => ['alert', ...base, ...(args.length ? args : ['--accept'])];
  update({ coreVersion: version, wdaTap: true, iosPID: 9729, coreLaunchReadback: 9729, wdaBundle: runner, wdaRunnerPid: 201,
    wdaDefault: 'auto', wdaActiveAppInfo: springboard, wdaSystemAlerts: [] });
  pass('launch', ...base, '--no-auto-alerts');

  const grants = (scene, button, kind = 'location', args = []) => {
    update({ wdaSystemAlerts: [scene] });
    const [handled] = pass(...accept(...args)).alerts;
    assert.deepEqual([handled.kind, handled.button, handled.clearance.state], [kind, button, 'CLEAR']);
    assert.deepEqual(posts().at(-1).body, { name: button });
  };
  grants(first, 'Allow While Using App');
  grants(first, 'Allow While Using App', 'location', ['--button', 'Allow While Using App']);
  grants(prompt(title, 'Allow Once', 'Allow While Using App', 'Always Allow', 'Don’t Allow'), 'Always Allow');
  grants(prompt(title, 'Precise: On', 'Allow Once', 'Don’t Allow'), 'Allow Once');
  grants(always, 'Change to Always Allow');
  grants(prompt(titleZh, '精确位置：打开', '允许一次', '使用App时允许', '不允许'), '使用App时允许');
  grants(prompt(upgradeZh, '保持仅使用期间', '更改为始终允许'), '更改为始终允许');
  grants(prompt('“TikTok M-Staff” Would Like to Access Your Contacts', 'Don’t Allow', 'Allow Full Access'), 'Allow Full Access', 'contacts');
  grants(prompt('“TikTok M-Staff” Would Like to Access Your Calendar', 'Allow Full Access', 'Don’t Allow'), 'Allow Full Access', 'calendar');

  // T492: the exact photo library prompt. A caller may refuse its own app's permission by name.
  const photos = { ...prompt('“TikTok M-Staff” Would Like to Access Your Photo Library', 'Limit Access…', 'Allow Full Access', 'Don’t Allow'),
    message: 'To upload photos or videos from your device, apply effects to your photos, and download posts, allow access to your photos.\n3,248 Photos, 548 Videos\nPhotos may contain data associated with location, depth information, captions, and audio.' };
  grants(photos, 'Allow Full Access', 'photos');
  grants(photos, 'Don’t Allow', 'photos', ['--button', 'Don’t Allow']);
  grants(first, 'Don’t Allow', 'location', ['--button', 'Don’t Allow']);
  // --dismiss picks the prompt's own denial, whatever its wording or position.
  grants(photos, 'Don’t Allow', 'photos', ['--dismiss']);
  grants(first, 'Don’t Allow', 'location', ['--dismiss']);
  grants(prompt(titleZh, '允许一次', '使用App时允许', '不允许'), '不允许', 'location', ['--dismiss']);
  grants(tracking, 'Ask App Not to Track', 'tracking', ['--dismiss']);

  // Turning Precise on leaves the prompt up. One command sends one click and
  // reports the prompt that remains; the next command sends the grant.
  for (const [off, on, grant, name] of [['Precise: Off', 'Precise: On', 'Allow While Using App', title],
    ['精确位置：关闭', '精确位置：打开', '使用App时允许', titleZh]]) {
    update({ wdaSystemAlerts: [prompt(name, off, grant), prompt(name, on, grant)] });
    const { details } = JSON.parse(blocked('ALERT_PRESENT', ...accept()).stdout);
    assert.deepEqual(details.handled.map(row => row.button), [off]);
    assert.equal(pass(...accept()).alerts[0].button, grant);
  }

  const before = posts().length;
  const refused = (scene, ...args) => {
    update({ wdaSystemAlerts: [scene] });
    blocked('ALERT_PRESENT', ...accept(...args));
    assert.equal(posts().length, before);
  };
  for (const own of [first, always, prompt(titleZh, ...first.buttons), prompt(upgradeZh, '更改为始终允许')]) {
    for (const other of ['A Different App', 'TikTok M-Staff 2', 'TikTok']) {
      refused({ ...own, title: own.title.replace('TikTok M-Staff', other) });
    }
  }
  refused({ ...first, buttons: [...first.buttons, 'Allow While Using App'] });
  refused({ ...always, buttons: [...always.buttons, 'Change to Always Allow'] });
  refused(prompt(title, 'Precise: Off', 'Precise: Off', 'Allow While Using App'));
  refused(prompt(title, 'Precise: On', 'Don’t Allow'));
  for (const text of ['Confirm Subscription', 'Delete this account?', 'Enter your verification code']) refused({ ...first, message: text });
  for (const button of ['Allow Once', 'Precise: On']) refused(first, '--button', button);
  refused({ ...photos, title: photos.title.replace('TikTok M-Staff', 'TikTok') }, '--button', 'Don’t Allow');
  refused({ ...photos, title: 'Delete this draft?' }, '--button', 'Don’t Allow');
  refused({ ...photos, buttons: [...photos.buttons, 'Don’t Allow'] }, '--button', 'Don’t Allow');
  refused(photos, '--button', 'Limit Access…');
  refused({ ...photos, title: photos.title.replace('TikTok M-Staff', 'TikTok') }, '--dismiss');
  refused({ ...photos, title: 'Delete this draft?' }, '--dismiss');
  refused({ ...photos, title: 'Confirm privacy choices' }, '--dismiss');
  refused({ ...photos, buttons: [...photos.buttons, 'Don’t Allow'] }, '--dismiss');
  refused({ ...photos, buttons: ['Limit Access…', 'Allow Full Access'] }, '--dismiss');

  // verify-developer and tap share the route, and continue to a later prompt.
  update({ wdaSystemAlerts: [prompt(title, 'Precise: Off', ...first.buttons.slice(1)), first, always] });
  const verified = pass('verify-developer', ...base).alerts;
  assert.deepEqual(verified.map(row => row.button), ['Precise: Off', 'Allow While Using App', 'Change to Always Allow']);
  assert.equal(verified.at(-1).clearance.source, 'wda-apps-list');
  update({ wdaSystemAlerts: [first] });
  const tapped = pass('tap', ...base, '--element-id', 'fixture.record').alerts;
  assert.deepEqual(tapped.map(row => [row.button, row.clearance.source]), [['Allow While Using App', 'wda-apps-list']]);
  console.log('PASS iPhone 11 location prompts: broadest grant, Always upgrade, Precise, refusals and shared routes');
}, { bundle: 'com.zhiliaoapp.musically.ep', label: 'TikTok M-Staff', nativeFocus: true });
