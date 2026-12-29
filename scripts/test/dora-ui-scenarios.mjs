import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { classifyIosOcr, noIosPrompt } from '../res/dora-ios-ocr.mjs';
import { hierarchyFailure, hierarchyShape, observeHierarchy, parseDoraUi, androidAlerts, iosAlerts as handleIosAlerts, watchIosAlerts, readHierarchy } from '../res/dora-ui.mjs';

// Existing immediate-clearance fixtures do not simulate a delayed next prompt.
const iosAlerts = (...args) => handleIosAlerts(...Array.from({ length: 8 }, (_, i) => args[i]),
  { quietMs: 0, ...args[8] });

const bundle = 'org.example.fixture', name = 'Fixture';
const ios = (text, buttons) => parseDoraUi('ios-alert', bundle, name, JSON.stringify({ text, buttons }));
assert.equal(ios('Fixture would like your location', ['Allow Once', 'Allow While Using App', 'Always Allow']).button, 'Always Allow');
assert.equal(ios('Fixture would like photos', ['Select Photos', 'Allow Full Access']).button, 'Allow Full Access');
assert.equal(ios('Allow Fixture to track?', ['Ask App Not to Track', 'Allow']).button, 'Allow');
assert(ios('Fixture Apple ID sign in', ['OK']).blocked);
assert.deepEqual(ios('Apple账户验证\nFixture account body', ['设置', '以后']),
  { button: '以后', dismissOnly: 'apple-account-verification' });
assert.deepEqual(ios('Apple Account Verification', ['Later', 'Settings']),
  { button: 'Later', dismissOnly: 'apple-account-verification' });
assert(ios('Apple Account Verification', ['Later', 'Settings', 'OK']).blocked);
assert(ios('Apple账户验证', ['以后', '以后']).blocked);
assert(ios('Apple账户验证', ['Later', 'Settings']).blocked);
assert(parseDoraUi('ios-alert', bundle, name, JSON.stringify({
  text: 'Apple Account Verification', buttons: ['Later', 'Settings'], button: 'Settings',
})).blocked);
assert(ios('Fixture payment', ['OK']).blocked);
assert(ios('Different app needs permission', ['Allow']).blocked);
assert(ios('Fixture would like a tip', ['OK']).blocked);
assert(ios('Fixture', ['OK']).blocked);
assert(ios('Fixture would like to install a configuration profile for local network', ['Allow']).blocked);
assert(ios('Fixture would like contacts', ['Allow']).blocked);
assert.equal(ios('"Fixture" Would Like to Send You Notifications', ["Don’t Allow", 'Allow']).button, 'Allow');
assert.equal(ios('Allow "Fixture" to use your location?', ['Allow Once', 'Allow While Using App', "Don't Allow"]).button,
  'Allow While Using App');
assert.equal(ios('"Fixture" Would Like to Find and Connect to Devices on Your Local Network', ['OK']).button, 'OK');
assert.equal(ios('允许“Fixture”查找本地网络中的设备？\n应用将能发现并连接设备。', ['不允许', '允许']).button, '允许');
assert(ios('允许“Other”查找本地网络中的设备？\nFixture', ['不允许', '允许']).blocked);
const wirelessZh = ['无线局域网与蜂窝网络', '仅限无线局域网', '不允许'];
const wirelessEn = ['WLAN Only', "Don't Allow", 'WLAN & Cellular'];
assert.equal(ios('允许“Fixture”使用无线数据？\n关闭无线数据时，部分功能可能无法使用。', wirelessZh).button, wirelessZh[0]);
assert.deepEqual(ios('Allow “Fixture” to Use Wireless Data?', wirelessEn),
  { button: 'WLAN & Cellular', permission: 'wireless-data' });
assert.equal(ios('Allow Fixture to Use Wireless Data?', wirelessEn).button, 'WLAN & Cellular');
assert.equal(ios('“Fixture” would like to use WLAN & Cellular.', wirelessEn).button, 'WLAN & Cellular');
assert(ios('Allow Other Fixture to Use Wireless Data?', wirelessEn).blocked);
assert(parseDoraUi('ios-alert', bundle, name, JSON.stringify({
  text: 'Allow Other to Use WLAN & Cellular?', buttons: ['OK'], testPrompt: true,
})).blocked);
assert(ios('Allow Fixture to Use Wireless Data?\nConfirm purchase', wirelessEn).blocked);
assert(ios('Allow Fixture to Use Wireless Data?', [...wirelessEn, 'WLAN & Cellular']).blocked);
assert(ios('Allow Fixture to Use Wireless Data?', ['WLAN Only', "Don't Allow"]).blocked);
assert(parseDoraUi('ios-alert', bundle, name, JSON.stringify({
  text: 'Allow Fixture to Use Wireless Data?', buttons: wirelessEn, button: 'WLAN Only',
})).blocked);
assert.equal(ios('"Fixture" Would Like to Access the Camera', ['OK']).button, 'OK');
assert.equal(ios('"Fixture" Would Like to Access the Microphone', ['OK']).button, 'OK');
const cameraZh = '“TikTok T-Staff”想访问你的相机';
const cameraBody = '可拍摄照片和视频并应用特效。';
const tstaff = (text, buttons, button) => parseDoraUi('ios-alert', bundle, 'TikTok T-Staff', JSON.stringify({ text, buttons, button }));
assert.deepEqual(tstaff(`${cameraZh}\n${cameraBody}`, ['不允许', '允许']), { button: '允许' });
assert.deepEqual(tstaff(cameraZh, ['好', '拒绝']), { button: '好' });
assert.deepEqual(ios('「Fixture」想访问您的麦克风', ['拒绝', '好']), { button: '好' });
assert.deepEqual(ios('“Fixture”想访问你的本地网络', ['允许', '不允许']), { button: '允许', permission: 'local-network' });
assert.deepEqual(ios('"Fixture" Would Like to Access the Camera', ["Don’t Allow", 'Allow']), { button: 'Allow' });
for (const buttons of [['允许', '允许'], ['允许', '跳过'], ['不允许', '允许', '设置']]) {
  assert(tstaff(cameraZh, buttons).blocked);
}
assert(tstaff(cameraZh, ['不允许', '允许'], '不允许').blocked);
assert(tstaff('“Other”想访问你的相机\nTikTok T-Staff', ['不允许', '允许']).blocked);
assert(tstaff('“TikTok T-Staff Helper”想访问你的相机', ['不允许', '允许']).blocked);
assert(tstaff('“TikTok T-Staff”想修改设置', ['不允许', '允许']).blocked);
assert(tstaff(`${cameraZh}\nConfirm Payment`, ['不允许', '允许']).blocked);
assert.equal(ios('', []).none, true);

// Native BDC observation from the T426 camera frame (iPhone 17 / iOS 26.2).
const fpsBundle = 'com.zhiliaoapp.musically.ep', fpsName = 'TikTok M-Staff';
const fpsCamera = { text: '“TikTok M-Staff”想访问相机。\n可拍摄照片和视频并应用特效。', buttons: ['不允许', '允许'] };
const fpsAlert = (observation, owner = fpsName) => parseDoraUi('ios-alert', fpsBundle, owner, JSON.stringify(observation));
assert.deepEqual(fpsAlert(fpsCamera), { button: '允许' });
assert(fpsAlert(fpsCamera, 'TikTok T-Staff').blocked);
assert(fpsAlert({ ...fpsCamera, text: '“Other App”想访问相机。\nTikTok M-Staff' }).blocked);
assert(fpsAlert({ ...fpsCamera, text: '“TikTok M-Staff”想访问相机。打开设置' }).blocked);
assert(fpsAlert({ ...fpsCamera, buttons: [...fpsCamera.buttons, '设置'] }).blocked);
assert(fpsAlert({ ...fpsCamera, buttons: ['允许'] }).blocked);
assert(ios('"Fixture" Would Like to Change Camera Settings', ["Don’t Allow", 'Allow']).blocked);
assert.deepEqual(ios('“Fixture”想访问您的麦克风。', ['不允许', '好']), { button: '好' });
assert.deepEqual(ios('“Fixture”想查找并连接到本地网络上的设备？', ['不允许', '允许']), { button: '允许', permission: 'local-network' });
assert.deepEqual(ios('Allow “Fixture” to find devices on local networks?', ['Don’t Allow', 'Allow']), { button: 'Allow', permission: 'local-network' });
assert.deepEqual(ios('“Fixture” would like to access the microphone', ['Don’t Allow', 'Allow']), { button: 'Allow' });

const noAlert = { text: '', buttons: [] };
// A system permission's negative SpringBoard readback must not wait for the
// unrelated full app tree (which timed out after Wireless Data on Dora iOS 26.2).
{
  let clock = 0, accepted = 0;
  const transport = {
    alert: async (_bundle, _timeout, options) => {
      if (!accepted) return fpsCamera;
      assert.equal(options.systemOnly, true);
      clock += 1000;
      return noAlert;
    },
    acceptAlert: async () => { accepted++; },
  };
  const result = await handleIosAlerts(transport, fpsBundle, fpsName, fn => fn(5000), undefined,
    undefined, undefined, false, { now: () => clock, pause: async ms => { clock += ms; } });
  assert.equal(accepted, 1);
  assert.equal(result[0].clearance, 'VERIFIED');
}
// All requested permissions, including iOS 26 Chinese punctuation and 好.
for (const [title, buttons, expected] of [
  ['“Fixture”想访问麦克风。', ['不允许', '好'], '好'],
  ['“Fixture”想访问麦克风？', ['拒绝', '允许'], '允许'],
  ['“Fixture”想访问照片。', ['选择照片', '允许完全访问'], '允许完全访问'],
  ['“Fixture”想向你发送通知。', ['不允许', '允许'], '允许'],
  ['允许“Fixture”跟踪你在其他公司的App和网站上的活动吗？', ['要求App不跟踪', '允许跟踪'], '允许跟踪'],
  ['“Fixture”想访问相机。', ['不允许', '允许'], '允许'],
  ['“Fixture”想访问本地网络。', ['不允许', '允许'], '允许'],
  ['允许“Fixture”使用无线数据？', wirelessZh, wirelessZh[0]],
  ['"Fixture" WOULD LIKE TO ACCESS THE MICROPHONE.', ['Don’t Allow', 'Allow'], 'Allow'],
  ['"Fixture" Would Like to Access Your Photos', ['Select Photos', 'Allow Full Access'], 'Allow Full Access'],
  ['"Fixture" Would Like to Send You Notifications', ['Don’t Allow', 'Allow'], 'Allow'],
  ['Allow "Fixture" to track your activity across other companies’ apps and websites?', ['Ask App Not to Track', 'Allow'], 'Allow'],
]) assert.equal(ios(title, buttons).button, expected, title);

// Camera clears into a transient empty frame, then mic appears without a
// second launch or alert invocation. Every input gets its own fresh readback.
{
  let clock = 0, accepted = 0, emptyReads = 0;
  const microphone = { text: '“TikTok M-Staff”想访问麦克风。', buttons: ['不允许', '好'] };
  const network = { text: '“TikTok M-Staff”想访问本地网络。', buttons: ['不允许', '允许'] };
  const grants = [], captures = [];
  const transport = {
    alert: async () => accepted === 0 ? fpsCamera : accepted === 1
      ? ++emptyReads <= 2 ? noAlert : microphone : accepted === 2 ? network : noAlert,
    acceptAlert: async (id, button) => {
      assert.equal(id, fpsBundle);
      assert.equal(button, ['允许', '好', '允许'][accepted++]);
    },
  };
  const result = await handleIosAlerts(transport, fpsBundle, fpsName, fn => fn(5000), undefined,
    async (before, _choice, index) => captures.push([before.text, index]), grant => grants.push(grant), false,
    { now: () => clock, pause: async ms => { clock += ms; } });
  assert.equal(accepted, 3);
  assert.equal(clock, 3000);
  assert.deepEqual(result.map(row => row.button), ['允许', '好', '允许']);
  assert(result.every(row => row.clearance === 'VERIFIED'));
  assert.deepEqual(grants, result);
  assert.deepEqual(captures, [fpsCamera, microphone, network].map((row, i) => [row.text, i]));
}
// The fifth prompt is refused; input remains bounded to four.
{
  let accepted = 0;
  const transport = {
    alert: async () => ({ text: `Fixture setup ${accepted}`, buttons: ['OK'] }),
    acceptAlert: async () => { accepted++; },
  };
  assert.equal((await handleIosAlerts(transport, bundle, name, fn => fn(5000))).alertReadback, 'OWN_APP_PROMPT_PENDING');
  assert.equal(accepted, 4);
}
// Transport calls cannot start beyond the shared 20-second budget.
{
  let clock = 0;
  const transport = { alert: async () => assert.fail('lease preflight consumed the prompt budget') };
  assert.equal((await handleIosAlerts(transport, bundle, name, async fn => {
    clock = 20_000; return fn(5000);
  }, undefined, undefined, undefined, false, { now: () => clock, timeoutMs: 20_000 })).alertReadback, 'OWN_APP_PROMPT_PENDING');
}
{
  let clock = 0, inputs = 0;
  const transport = {
    alert: async (_id, timeout) => { assert.equal(timeout, 20_000 - clock); clock += 10_000; return fpsCamera; },
    acceptAlert: async () => { inputs++; },
  };
  assert.equal((await handleIosAlerts(transport, fpsBundle, fpsName, fn => fn(60_000), undefined,
    undefined, undefined, false, { now: () => clock, timeoutMs: 20_000 })).alertReadback, 'OWN_APP_PROMPT_PENDING');
  assert.equal(inputs, 0);
}
// Real lease fences and reads take time: four prompts can exceed the old 20 s
// budget while each remains below the separate per-prompt bound.
{
  let clock = 0, accepted = 0;
  const prompts = ['本地网络', '相机', '麦克风', '照片'].map(resource => ({
    text: `“Fixture”想访问${resource}。`, buttons: ['不允许', '允许'],
  }));
  const steps = [];
  const transport = {
    alert: async (_id, _timeout, options) => {
      assert.equal(options.name, name); clock += 8000; return prompts[accepted] ?? noAlert;
    },
    acceptAlert: async () => { clock += 8000; accepted++; },
  };
  const grants = await handleIosAlerts(transport, bundle, name, fn => fn(20_000), undefined,
    undefined, undefined, false, { now: () => clock, quietMs: 0, onStep: row => steps.push(row) });
  assert.equal(accepted, 4); assert(clock > 90_000 && clock < 180_000);
  assert(grants.every(row => row.clearance === 'VERIFIED'));
  assert.equal(steps.filter(row => row.phase === 'input-acknowledged').length, 4);
}
{
  let clock = 0, inputs = 0;
  const transport = {
    alert: async () => { clock += 10_000; return fpsCamera; },
    acceptAlert: async () => { inputs++; },
  };
  assert.equal((await handleIosAlerts(transport, fpsBundle, fpsName, fn => fn(20_000), undefined,
    undefined, undefined, false, { now: () => clock, promptTimeoutMs: 5000 })).alertReadback, 'OWN_APP_PROMPT_PENDING');
  assert.equal(inputs, 0);
}
const unavailable = { ...noAlert, probe: 'unavailable' };
const sameTitle = { ...fpsCamera, text: fpsCamera.text.replace('应用特效', '使用特效') };
// Unknown native readback falls back to OCR, without replaying input.
for (const [after, expected, blocked] of [
  [noAlert, 'VERIFIED'], [sameTitle, 'UNVERIFIED'],
  [unavailable, 'NO_PROMPT_SEEN'],
  [{ text: 'Confirm purchase', buttons: ['OK'] }, 'UNVERIFIED', 'payment'],
  [{ text: 'Delete this account?', buttons: ['OK'] }, 'UNVERIFIED', 'destructive'],
  [{ text: 'Enter verification code', buttons: ['OK'] }, 'UNVERIFIED', 'credential'],
]) {
  let inputs = 0;
  const transport = { alert: async () => inputs ? after : fpsCamera, acceptAlert: async () => { inputs++; } };
  const result = iosAlerts(transport, fpsBundle, fpsName, fn => fn(5000));
  if (blocked) await assert.rejects(result, new RegExp('prompt stopped: ' + blocked));
  else assert.equal((await result)[0].clearance, expected);
  assert.equal(inputs, 1);
}

// The provider's failure is optional, never the lease fence after that read.
{
  let calls = 0, reads = 0, grant;
  const transport = { alert: async () => ++reads <= 2 ? fpsCamera : unavailable, acceptAlert: async () => {} };
  await assert.rejects(iosAlerts(transport, fpsBundle, fpsName, async fn => {
    const result = await fn(5000);
    if (++calls === 4) throw Error('lease lost');
    return result;
  }, undefined, undefined, value => { grant = value; }), /lease lost/);
  assert.equal(reads, 3);
  assert.equal(grant.clearance, 'UNVERIFIED');
  assert.equal(grant.clearanceRechecked, undefined);
}

const controller = 'com.android.permissioncontroller';
const xml = labels => `<hierarchy><node package="${controller}" class="android.widget.FrameLayout" bounds="[0,0][500,800]">` +
  `<node package="${controller}" class="android.widget.TextView" resource-id="${controller}:id/permission_message" text="Allow Fixture to access this device's location?" bounds="[0,0][500,100]"/>` +
  labels.map((label, i) => `<node package="${controller}" class="android.widget.Button" text="${label}" enabled="true" clickable="true" bounds="[0,${150 + i * 100}][500,${220 + i * 100}]"/>`).join('') + '</node></hierarchy>';
const android = labels => parseDoraUi('alert', bundle, name, xml(labels));
assert.equal(android(['Only this time', 'While using the app', 'Allow all the time']).button.toLowerCase(), 'allow all the time');
assert.equal(android(['Allow', 'Allow full access']).button.toLowerCase(), 'allow full access');
assert(parseDoraUi('alert', bundle, 'Other', xml(['Allow'])).blocked);

let state = { text: 'Fixture would like photos', buttons: ['Select Photos', 'Allow Full Access'] };
const taps = [];
const bdc = { alert: async () => state, acceptAlert: async (_, button) => { taps.push(button); state = { text: '', buttons: [] }; } };
assert.deepEqual(await iosAlerts(bdc, bundle, name, fn => fn(5000)), [{ kind: 'system-alert', button: 'Allow Full Access', alertText: 'Fixture would like photos', clearance: 'VERIFIED' }]);
assert.deepEqual(taps, ['Allow Full Access']);
state = { text: 'Fixture would like photos', buttons: ['Allow Full Access'] };
bdc.acceptAlert = async (_, button) => taps.push(button);
assert.equal((await iosAlerts(bdc, bundle, name, fn => fn(5000)))[0].clearance, 'UNVERIFIED');
assert.equal(taps.length, 2, 'an unchanged alert must not be tapped again');
const events = [];
state = { text: 'Fixture would like photos', buttons: ['Allow Full Access'] };
bdc.acceptAlert = async () => { events.push('tap'); state = { text: '', buttons: [] }; };
await iosAlerts(bdc, bundle, name, fn => fn(5000), undefined, async before => {
  assert.equal(before.text, 'Fixture would like photos');
  events.push('capture');
});
assert.deepEqual(events, ['capture', 'tap']);
state = { text: 'Fixture setup', buttons: ['OK'] };
assert.deepEqual(await iosAlerts(bdc, bundle, name, fn => fn(5000), undefined, async () => events.push('capture-unknown')),
  [{ kind: 'system-alert', button: 'OK', alertText: 'Fixture setup', clearance: 'VERIFIED' }]);
assert.deepEqual(events, ['capture', 'tap', 'capture-unknown', 'tap']);
state = { text: 'Apple Account Verification', buttons: ['Later', 'Settings'] };
assert.equal((await iosAlerts(bdc, bundle, name, fn => fn(5000), undefined, async () => events.push('capture-apple'))).alertReadback, 'NO_PROMPT_SEEN');
assert.equal((await iosAlerts(bdc, bundle, name, fn => fn(5000), undefined, undefined, undefined, true)).alertReadback, 'NO_PROMPT_SEEN');
assert.deepEqual(await iosAlerts(bdc, bundle, name, fn => fn(5000), undefined, async () => events.push('capture-later'),
  undefined, true), [{ kind: 'system-alert', button: 'Later', alertText: 'Apple Account Verification', clearance: 'VERIFIED', dismissal: 'apple-account-verification' }]);
assert.deepEqual(events.slice(-2), ['capture-later', 'tap']);
console.log('Dora shared prompt policy, strongest grants and alert readback scenarios passed');

for (const transient of ['', 'ERROR: could not get idle state.', 'ERROR: null root node returned by UiTestAutomationBridge.']) {
  let calls = 0;
  const data = await readHierarchy(async () => Buffer.from(++calls === 1 ? transient : '<hierarchy></hierarchy>'));
  assert.equal(calls, 2); assert.equal(data.toString(), '<hierarchy></hierarchy>');
}
let reads = 0;
await readHierarchy(async () => { reads++; return Buffer.from(''); });
assert.equal(reads, 2, 'an empty hierarchy is retried only once');
for (const [replies, parsed] of [[['bad', 'good'], true], [['bad', 'bad'], false], [['', 'bad'], false]]) {
  let at = 0;
  const seen = observeHierarchy(async () => Buffer.from(replies[at++]), data => { if (String(data) !== 'good') throw Error('unparsable'); return true; });
  if (parsed) assert.equal(await seen, true);
  else await assert.rejects(seen, /unparsable/);
  assert.equal(at, 2, 'one extra read in total');
}
assert.equal(hierarchyFailure('<hierarchy rotation="0" />'), 'EMPTY_HIERARCHY');
assert.deepEqual(hierarchyShape('noise<hierarchy></hierarchy>\n'), { bytes: 29, leadingBytes: 5, trailingBytes: 1 });

const modal = (title, controls) => `<hierarchy><node package="${bundle}" class="android.app.Dialog">` +
  `<node package="${bundle}" class="android.widget.TextView" text="${title}"/>` +
  controls.map((label, index) => `<node package="${bundle}" class="android.widget.Button" text="${label}" clickable="true" enabled="true" bounds="[0,${index * 50}][100,${index * 50 + 40}]"/>`).join('') +
  '</node></hierarchy>';
for (const [title, controls, expected] of [
  ['Confirm privacy choices', ['Agree', 'Continue'], 'Continue'],
  ['Update available', ['Continue', 'Not Now'], 'Not Now'],
  ['Confirm subscription', ['Continue'], null],
  ['Delete this account?', ['OK'], null],
  ['Enter your verification code', ['OK'], null],
]) {
  let screen = modal(title, controls), tapped = 0;
  const ops = { checkpoint: async () => {}, foreground: async () => 'fixture-window', device: async args => {
    if (args[1] === '-tt') return Buffer.from(screen);
    tapped++;
    const index = controls.indexOf(expected);
    assert.equal(args[1], `'input' 'tap' '50' '${index * 50 + 20}'`);
    screen = `<hierarchy><node package="${bundle}" class="android.widget.FrameLayout"/></hierarchy>`;
    return { code: 0, output: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  } };
  const result = androidAlerts(ops, bundle, name);
  if (expected) assert.deepEqual(await result, [{ kind: 'test-prompt', button: expected, alertText: title }]);
  else await assert.rejects(result, /needs explicit handling/);
  assert.equal(tapped, Number(!!expected));
  let observed = { text: title, buttons: controls }, iosTaps = 0;
  const transport = { alert: async () => observed, acceptAlert: async (_bundle, button) => {
    assert.equal(button, expected);
    iosTaps++;
    observed = { text: '', buttons: [] };
  } };
  const grant = iosAlerts(transport, bundle, name, fn => fn(5000));
  if (expected) assert.deepEqual(await grant, [{ kind: 'system-alert', button: expected, alertText: title, clearance: 'VERIFIED' }]);
  else await assert.rejects(grant, /prompt stopped/);
  assert.equal(iosTaps, Number(!!expected));
}

// T512 14b: a Feed overlay placeholder was reported pending with alerts=[].
// Keep the receipt shape and the relevant hierarchy structure, without Feed data.
{
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/android-alert-t512-14b-feed.json', import.meta.url)));
  assert.deepEqual(fixture.launch.alerts, []);
  assert.equal(fixture.launch.alertReadback, 'OWN_APP_PROMPT_PENDING');
  assert.deepEqual(parseDoraUi('test-alert', fixture.launch.bundle, 'TikTok', fixture.hierarchy), { none: true });
  const alerts = await androidAlerts({ checkpoint: async () => {}, device: async args => {
    assert.equal(args[1], '-tt', 'a clear Feed must not dispatch input or screenshot OCR');
    return Buffer.from(fixture.hierarchy);
  } }, fixture.launch.bundle, 'TikTok', undefined, { acceptPrompts: true });
  const receipt = { ...fixture.launch, alerts, alertReadback: alerts.alertReadback };
  assert.equal(receipt.status, 'PASS');
  assert.deepEqual(receipt.alerts, []);
  assert.equal(receipt.alertReadback, 'CLEAR');

  for (const id of ['parentPanel', 'alertDialog', 'dialog', 'dialog_container']) {
    const placeholder = `<hierarchy><node package="${bundle}" class="android.widget.FrameLayout">` +
      `<node package="${bundle}" class="android.view.ViewGroup" resource-id="${bundle}:id/${id}" bounds="[0,0][1000,1000]">` +
      `<node package="${bundle}" class="android.widget.TextView" text="Old prompt" visible-to-user="false"/>` +
      '</node></node></hierarchy>';
    assert.deepEqual(parseDoraUi('test-alert', bundle, name, placeholder), { none: true });
  }
  const explicit = `<hierarchy><node package="${bundle}" class="android.app.Dialog" bounds="[100,200][900,800]"/></hierarchy>`;
  const pending = await androidAlerts({ checkpoint: async () => {}, foreground: async () => 'fixture-window',
    device: async args => Buffer.from(args[1] === '-tt' ? explicit : '') }, bundle, name, undefined, { acceptPrompts: true });
  assert.equal(pending.alertReadback, 'OWN_APP_PROMPT_PENDING', 'an explicit unreadable dialog remains pending');
}

// An earlier T512 receipt had no hierarchy or screenshot, only unverified-prompt-text.
// Model that parser input (an owned dialog with no exposed body), not a claimed transcription.
{
  const dialog = (body, buttons, extra = '') => `<hierarchy><node package="${bundle}" class="android.app.Dialog" bounds="[100,200][900,800]">` +
    (body ? `<node package="${bundle}" class="android.widget.TextView" text="${body}"/>` : '') +
    buttons.map(([label, id, x]) => `<node package="${bundle}" class="android.widget.Button" text="${label}" resource-id="${id}" clickable="true" enabled="true" bounds="[${x - 50},650][${x + 50},750]"/>`).join('') +
    extra + '</node></hierarchy>';
  const clear = `<hierarchy><node package="${bundle}" class="android.widget.FrameLayout"/></hierarchy>`;
  const png = Buffer.alloc(24);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(png);
  png.writeUInt32BE(1000, 16); png.writeUInt32BE(1000, 20);
  const box = (text, x, y) => ({ text, x, y, width: 0.08, height: 0.02 });
  const ocr = (body, x = 0.7) => ({ rows: [box(body, 0.5, 0.4), box('OK', x, 0.7)], controls: [box('OK', x, 0.7)] });
  async function scan(screen, { image, clearAfter = 1, acceptPrompts = true, foreground = async () => 'verified-window' } = {}) {
    const taps = [];
    const result = androidAlerts({ checkpoint: async () => {}, foreground, device: async args => {
      if (args[0] === 'exec-out') return png;
      if (args[1] === '-tt') return Buffer.from(screen);
      taps.push(args[1]);
      if (taps.length === clearAfter) screen = clear;
      return { code: 0, output: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    } }, bundle, name, undefined, { acceptPrompts, recognize: async () => image, pause: async () => {} });
    return { taps, result };
  }
  const blank = dialog('', [['', 'android:id/button1', 500]]);
  const legacy = await scan(blank, { acceptPrompts: false });
  await assert.rejects(legacy.result, /unverified-prompt-text/);
  const id = await scan(blank, { image: ocr('Fixture readiness') });
  assert.deepEqual(await id.result, [{ kind: 'test-prompt', button: 'button1', strategy: 'button-id', clearance: 'VERIFIED' }]);
  assert.deepEqual(id.taps, ["'input' 'tap' '500' '700'"]);

  const unreadable = await scan(blank);
  assert.equal((await unreadable.result).alertReadback, 'OWN_APP_PROMPT_PENDING');
  assert.deepEqual(unreadable.taps, []);
  const ocrOnly = await scan(dialog('', []), { image: ocr('Fixture readiness') });
  assert.equal((await ocrOnly.result)[0].strategy, 'ocr');
  assert.deepEqual(ocrOnly.taps, ["'input' 'tap' '700' '700'"]);

  const stubborn = dialog('Fixture readiness', [['OK', '', 300], ['Proceed', 'android:id/button1', 500]]);
  const retried = await scan(stubborn, { image: ocr('Fixture readiness'), clearAfter: 3 });
  assert.deepEqual((await retried.result).map(({ strategy, clearance }) => [strategy, clearance]),
    [['text', 'UNVERIFIED'], ['button-id', 'UNVERIFIED'], ['ocr', 'VERIFIED']]);
  assert.equal(retried.taps.length, 3);
  const bounded = await scan(stubborn, { image: ocr('Fixture readiness', 0.5), clearAfter: Infinity });
  assert.equal((await bounded.result).alertReadback, 'OWN_APP_PROMPT_PENDING');
  assert.equal(bounded.taps.length, 2, 'do not tap the same point twice on one prompt');

  for (const [warning, reason] of [['Confirm purchase', 'payment'], ['Delete this account?', 'destructive'], ['Enter your verification code', 'credential-entry']]) {
    for (const [screen, image] of [[dialog(warning, [['OK', 'android:id/button1', 500]]), undefined], [blank, ocr(warning)]]) {
      const denied = await scan(screen, { image });
      await assert.rejects(denied.result, new RegExp(reason));
      assert.deepEqual(denied.taps, []);
    }
  }
  const foreign = await scan(blank, { image: ocr('Fixture readiness'), foreground: async () => { throw Error('window not owned'); } });
  await assert.rejects(foreign.result, /window not owned/);
  assert.deepEqual(foreign.taps, []);
}

let modalBefore = { text: 'Privacy options', buttons: ['Agree'], appModal: true, controls: { Agree: ['90', '100'] } };
let modalTaps = 0;
const modalTransport = {
  alert: async () => modalBefore,
  foreground: async id => id === bundle,
  acceptAlert: async () => assert.fail('an app modal must not reach the system accept command'),
  tap: async (id, point) => {
    assert.deepEqual([id, point], [bundle, ['90', '100']]);
    modalTaps++;
    modalBefore = { text: '', buttons: [] };
  },
};
assert.deepEqual(await iosAlerts(modalTransport, bundle, name, fn => fn(5000)),
  [{ kind: 'test-prompt', button: 'Agree', alertText: 'Privacy options', clearance: 'VERIFIED' }]);
assert.equal(modalTaps, 1);

// Native unreadability uses OCR geometry, with the broadest offered grant.
{
  const box = (text, y, x = 0.5) => ({ text, x, y, width: 0.3, height: 0.025 });
  const rows = [box('Allow "Fixture" to Use Wireless Data?', 0.38)];
  const prompt = classifyIosOcr({ rows, controls: [box('WLAN Only', 0.50), box('WLAN & Cellular', 0.56)] }, name);
  assert.equal(prompt.ocrButton, 'WLAN & Cellular');
  assert.deepEqual(prompt.ocrControls[prompt.ocrButton], ['0.500000', '0.560000']);
  assert.equal(classifyIosOcr({ rows: [box('Other app would like permission', 0.38)], controls: [box('Allow', 0.5)] }, name).alertReadback, 'NO_PROMPT_SEEN');
  let taps = 0, reads = 0;
  const transport = { alert: async () => { throw Error('BDC alert text is unverified'); },
    alertOcr: async () => ++reads <= 2 ? prompt : noIosPrompt(),
    tapAlertBox: async (id, point) => { assert.equal(id, bundle); assert.deepEqual(point, ['0.500000', '0.560000']); taps++; },
    acceptAlert: async () => assert.fail('OCR must use its box') };
  const result = await iosAlerts(transport, bundle, name, fn => fn(5000));
  assert.equal(taps, 1); assert.equal(result[0].clearance, 'NO_PROMPT_SEEN');
  assert.equal(result.alertReadback, 'NO_PROMPT_SEEN');
  transport.alertOcr = async () => { throw Error('screenshot unavailable'); };
  assert.equal((await iosAlerts(transport, bundle, name, fn => fn(5000))).alertReadback, 'NO_PROMPT_SEEN');
  for (const [text, blocked] of [['Confirm purchase', 'payment'], ['Delete this account?', 'destructive'], ['Enter verification code', 'credential']]) {
    assert.equal(classifyIosOcr({ rows: [box(text, 0.4)], controls: [box('OK', 0.5)] }, name).blocked, blocked);
  }
}

// Real iPhone 16 / iOS 18.3.2: replay the provider text that accompanied each screenshot.
{
  const dir = new URL('./fixtures/dora-ios-18.3.2-r20/', import.meta.url);
  const fixtures = JSON.parse(fs.readFileSync(new URL('alerts.json', dir)));
  for (const { image, alert, permission, grant } of fixtures) {
    const png = fs.readFileSync(new URL(image, dir));
    assert.equal(png.toString('hex', 0, 8), '89504e470d0a1a0a', image);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1178, 2556], image);
    const choice = fpsAlert(alert);
    assert.equal(choice.button, grant, image);
    if (permission !== 'microphone') assert.equal(choice.permission, permission, image);
    assert(fpsAlert(alert, 'Different app').blocked, image);
  }

  const microphone = fixtures.find(row => row.permission === 'microphone');
  let micCleared = false;
  const transport = {
    alert: async () => micCleared ? noAlert : microphone.alert,
    acceptAlert: async (id, button) => {
      assert.equal(id, fpsBundle);
      assert.equal(button, microphone.grant);
      assert(!micCleared);
      micCleared = true;
    },
  };
  const [grant] = await iosAlerts(transport, fpsBundle, fpsName, fn => fn(5000));
  assert.equal(grant.clearance, 'VERIFIED');
}

// Derived iOS 18.5 layout: the owner confirmed R19b has no mic screenshot.
{
  const derived = JSON.parse(fs.readFileSync(new URL('./fixtures/dora-ios-18-mic-derived.json', import.meta.url)));
  assert.equal(derived.derived, true);
  const prompt = classifyIosOcr(derived, derived.name);
  assert.equal(prompt.ocrButton, '允许');
  assert.match(prompt.text, /麦克风/);
  assert.deepEqual(prompt.ocrControls['允许'], ['0.678000', '0.576000']);
  for (const label of ['好', '允许', 'OK']) {
    const result = parseDoraUi('ios-alert', fpsBundle, derived.name,
      JSON.stringify({ text: derived.text, buttons: ['不允许', label] }));
    assert.equal(result.button, label);
    const ocr = classifyIosOcr({ ...derived, controls: derived.controls.map(row =>
      row.text === '允许' ? { ...row, text: label } : row) }, derived.name);
    assert.equal(ocr.ocrButton, label);
  }
  // Camera at dispatch; microphone 15 seconds later, well past the quiet gap.
  let clock = 0, camera = false, mic = false;
  const transport = { alert: async () => !camera ? fpsCamera : clock >= 15_000 && !mic ? prompt : noAlert,
    acceptAlert: async () => { assert(!camera); camera = true; },
    tapAlertBox: async (_id, point) => { assert(camera); assert(clock >= 15_000);
      assert.deepEqual(point, ['0.678000', '0.576000']); mic = true; } };
  const pause = async ms => { clock += ms; };
  const watcher = watchIosAlerts((remaining, signal, sent, attempts) => handleIosAlerts(transport, fpsBundle, derived.name,
    fn => fn(5000), undefined, undefined, undefined, false,
    { now: () => clock, pause, timeoutMs: remaining, signal, sent, attempts }),
    { durationMs: 30_000, now: () => clock, pause });
  const result = await watcher.done;
  assert(camera && mic);
  assert.equal(result.alerts.length, 2);
  assert.equal(result.promptWatch.status, 'COMPLETED');
  assert.equal(result.promptWatch.elapsedMs, 180_000);
  assert(result.promptWatch.scans > 2);
  await watcher.close();
}
// Unchanged uncertain input is never replayed by a later watcher pass.
{
  let clock = 0, inputs = 0;
  const pause = async ms => { clock += ms; };
  const transport = { alert: async () => fpsCamera, acceptAlert: async () => { inputs++; } };
  const watcher = watchIosAlerts((remaining, signal, sent, attempts) => handleIosAlerts(transport, fpsBundle, fpsName,
    fn => fn(5000), undefined, undefined, undefined, false,
    { now: () => clock, pause, timeoutMs: remaining, signal, sent, attempts }),
    { durationMs: 10_000, now: () => clock, pause });
  const result = await watcher.done;
  assert.equal(inputs, 1); assert(result.promptWatch.scans > 2);
  assert.equal(result.promptWatch.alertReadback, 'OWN_APP_PROMPT_PENDING');
  assert.equal(result.alerts[0].clearance, 'UNVERIFIED');
}
// Closing during an in-flight read cancels the next input and all later scans.
{
  let release, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  let reads = 0;
  const watcher = watchIosAlerts((remaining, signal, sent, attempts) => handleIosAlerts({
    alert: async () => { reads++; entered(); await held; return fpsCamera; },
    acceptAlert: async () => assert.fail('cancelled watcher must not tap') }, fpsBundle, fpsName,
    fn => fn(5000), undefined, undefined, undefined, false, { timeoutMs: remaining, signal, sent, attempts }),
    { durationMs: 30_000 });
  await ready;
  const closing = watcher.close(); release(); await closing;
  assert.equal((await watcher.done).promptWatch.status, 'STOPPED');
  assert.equal(reads, 1);
}
for (const stop of ['payment', 'destructive', 'credential']) {
  let scans = 0;
  const watcher = watchIosAlerts(async () => { scans++;
    throw Object.assign(Error('fixture dangerous prompt'), { promptStop: stop }); }, { durationMs: 30_000 });
  await assert.rejects(watcher.done, error => error.promptStop === stop);
  await watcher.close(); assert.equal(scans, 1);
}

// Four inputs are shared across passes, even when later prompts differ.
{
  let clock = 0, inputs = 0;
  const pause = async ms => { clock += ms; };
  const transport = { alert: async () => clock >= (inputs + 1) * 1000
    ? { text: `Fixture setup ${inputs}`, buttons: ['OK'] } : noAlert,
    acceptAlert: async () => { inputs++; } };
  const watcher = watchIosAlerts((remaining, signal, sent, attempts) => handleIosAlerts(transport, bundle, name,
    fn => fn(5000), undefined, undefined, undefined, false,
    { now: () => clock, pause, timeoutMs: remaining, quietMs: 0, signal, sent, attempts }),
    { durationMs: 10_000, now: () => clock, pause });
  const result = await watcher.done;
  assert.equal(inputs, 4); assert(result.promptWatch.scans > 4);
  assert.equal(result.promptWatch.inputs, 4);
  assert.equal(result.promptWatch.alertReadback, 'OWN_APP_PROMPT_PENDING');
}

// R19d: proof/freshness outlived 35 s; the camera command was never dispatched.
// Active-prompt grace permits it to complete, then continues for a delayed mic.
{
  const f = JSON.parse(fs.readFileSync(new URL('./fixtures/dora-ios-18-r19d-pending.json', import.meta.url)));
  assert.equal(f.watch.inputs, 1); assert.equal(f.cameraDispatched, false);
  assert.equal(f.cameraSteps.at(-2).phase, 'input-start');
  let clock = 0, inputs = 0, reads = 0;
  const transport = { alert: async () => { clock += inputs ? 1000 : ++reads === 1 ? 10_633 : 7890;
    return inputs ? noAlert : f.camera; }, acceptAlert: async () => { inputs++; } };
  const bounded = await handleIosAlerts(transport, fpsBundle, fpsName, fn => fn(5000), undefined,
    async () => { clock += 17_488; }, undefined, false, { timeoutMs: 35_000, now: () => clock });
  assert.equal(inputs, 0); assert.equal(bounded.alertReadback, 'OWN_APP_PROMPT_PENDING');
  // A real first accept leaves the camera visible. Only the native-box retry
  // may clear it; a delayed microphone then appears in a later scan.
  clock = 0; inputs = 0;
  let cameraCleared = false, mic = false, cameraClearedAt;
  const commands = [];
  const provider = { alert: async () => { clock += 1000;
      return !cameraCleared ? f.camera : !mic && clock >= cameraClearedAt + 15_000 ? f.microphone : noAlert; },
    acceptAlert: async (_id, label) => { commands.push(['button', label]); inputs++;
      if (cameraCleared) mic = true; },
    tap: async (_id, point) => { commands.push(['native-box', point]); inputs++; cameraCleared = true; cameraClearedAt = clock; } };
  const pause = async ms => { clock += ms; };
  const watcher = watchIosAlerts((remaining, signal, sent, attempts) => handleIosAlerts(provider, fpsBundle, fpsName,
    fn => fn(5000), undefined, async () => { clock += 17_488; }, undefined, false,
    { now: () => clock, pause, timeoutMs: remaining, signal, sent, attempts }), { durationMs: 35_000, now: () => clock, pause });
  const result = await watcher.done;
  assert(cameraCleared && mic); assert.equal(inputs, 3);
  assert.deepEqual(commands, [['button', '允许'], ['native-box', ['268', '575']], ['button', '好']]);
  assert(result.promptWatch.scans > 1); assert(result.promptWatch.elapsedMs >= 180_000);
  assert.equal(result.promptWatch.inputs, 3);
  assert.equal(result.alerts.length, 2); assert(result.alerts.every(row => row.clearance === 'VERIFIED'));
  assert.deepEqual(result.alerts[0].attempts.map(row => row.strategy), ['button', 'native-box']);
}
// Native accept and its verified box both persist; OCR is the third strategy.
{
  let clock = 0, cleared = false;
  const rows = [ { text: '“Fixture”想访问麦克风', x: .5, y: .4, width: .5, height: .025 } ];
  const prompt = { text: rows[0].text, buttons: ['不允许', '允许'], controls: { 允许: ['200', '500'] } };
  const screen = classifyIosOcr({ rows, controls: [{ text: '允许', x: .7, y: .5, width: .1, height: .025 }] }, name);
  const commands = [];
  const provider = { alert: async () => cleared ? noAlert : prompt,
    acceptAlert: async () => commands.push('button'), tap: async () => commands.push('native-box'),
    alertOcr: async () => screen, tapAlertBox: async (_id, point) => { assert.deepEqual(point, ['0.700000', '0.500000']); commands.push('ocr'); cleared = true; } };
  const result = await handleIosAlerts(provider, bundle, name, fn => fn(5000), undefined, undefined, undefined, false,
    { now: () => clock, pause: async ms => { clock += ms; }, quietMs: 0 });
  assert.deepEqual(commands, ['button', 'native-box', 'ocr']);
  assert.equal(result[0].clearance, 'VERIFIED');
  assert.equal(result[0].attempts.length, 3);
}
// A later unreadable scan cannot downgrade an already verified clearance.
{
  let clock = 0, accepted = false;
  const pause = async ms => { clock += ms; };
  const provider = { alert: async () => !accepted ? fpsCamera : clock < 10_000 ? noAlert : noIosPrompt(),
    acceptAlert: async () => { accepted = true; } };
  const watcher = watchIosAlerts((remaining, signal, sent, attempts) => handleIosAlerts(provider, fpsBundle, fpsName,
    fn => fn(5000), undefined, undefined, undefined, false,
    { now: () => clock, pause, timeoutMs: remaining, signal, sent, attempts }), { durationMs: 15_000, now: () => clock, pause });
  const result = await watcher.done;
  assert.equal(result.alerts[0].clearance, 'VERIFIED');
  assert.equal(result.promptWatch.alertReadback, 'NO_PROMPT_SEEN');
  assert.equal(result.promptWatch.inputs, 1);
}
// Live-24: camera was requested at 5 s while the first 37.543 s probe was
// still returning an old empty observation. A second scan must see it.
{
  let clock = 0, scans = 0, inputs = 0;
  const provider = { alert: async () => inputs ? noAlert : fpsCamera,
    acceptAlert: async () => { inputs++; } };
  const pause = async ms => { clock += ms; };
  const watcher = watchIosAlerts((remaining, signal, sent, attempts) => {
    if (++scans === 1) { clock += 37_543; return Promise.resolve([]); }
    return handleIosAlerts(provider, fpsBundle, fpsName, fn => fn(5000), undefined, undefined, undefined, false,
      { now: () => clock, pause, timeoutMs: remaining, signal, sent, attempts });
  }, { durationMs: 35_000, now: () => clock, pause });
  const result = await watcher.done;
  assert.equal(inputs, 1); assert(result.promptWatch.scans > 2);
  assert.equal(result.alerts[0].clearance, 'VERIFIED');
  assert.equal(result.promptWatch.elapsedMs, 180_000);
}
// A later verified empty scan clears a stale pending advisory in the journal.
// Live-25: an in-flight quiet read reaches the final boundary after mic cleared.
{
  let clock = 0, inputs = 0;
  const pause = async ms => { clock += ms; };
  const provider = { alert: async () => { clock += 8000; return inputs ? noAlert : fpsCamera; },
    acceptAlert: async () => { inputs++; } };
  const watcher = watchIosAlerts((remaining, signal, sent, attempts) => handleIosAlerts(provider, fpsBundle, fpsName,
    fn => { clock += clock > 170_000 ? 10_000 : 1000; return fn(60_000); }, undefined, undefined, undefined, false,
    { now: () => clock, pause, timeoutMs: remaining, quietMs: 0, signal, sent, attempts }),
  { durationMs: 35_000, now: () => clock, pause });
  const result = await watcher.done;
  assert.equal(inputs, 1); assert.equal(result.alerts[0].clearance, 'VERIFIED');
  assert.equal(result.promptWatch.alertReadback, 'NO_PROMPT_SEEN');
}
{
  let clock = 0, scans = 0;
  const watcher = watchIosAlerts(async () => {
    const rows = [];
    if (++scans === 1) rows.alertReadback = 'OWN_APP_PROMPT_PENDING';
    return rows;
  }, { durationMs: 2000, now: () => clock, pause: async ms => { clock += ms; } });
  const result = await watcher.done;
  assert.equal(result.promptWatch.scans, 2);
  assert.equal(result.promptWatch.alertReadback, undefined);
}
