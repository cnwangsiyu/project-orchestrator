import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { parseDoraUi, iosAlerts, readHierarchy } from '../res/dora-ui.mjs';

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
assert.equal(ios('Allow “Fixture” to Use Wireless Data?', wirelessEn).button, 'WLAN & Cellular');
assert.equal(ios('Allow Fixture to Use Wireless Data?', wirelessEn).button, 'WLAN & Cellular');
assert(ios('Allow Other Fixture to Use Wireless Data?', wirelessEn).blocked);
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
assert.deepEqual(ios('“Fixture”想访问你的本地网络', ['允许', '不允许']), { button: '允许' });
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
assert.deepEqual(await iosAlerts(bdc, bundle, name, fn => fn(5000)), [{ button: 'Allow Full Access' }]);
assert.deepEqual(taps, ['Allow Full Access']);
state = { text: 'Fixture would like photos', buttons: ['Allow Full Access'] };
bdc.acceptAlert = async (_, button) => taps.push(button);
await assert.rejects(iosAlerts(bdc, bundle, name, fn => fn(5000)), /did not change/);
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
await assert.rejects(iosAlerts(bdc, bundle, name, fn => fn(5000), undefined, async () => events.push('capture-unknown')), /unrecognized-prompt/);
assert.deepEqual(events, ['capture', 'tap', 'capture-unknown']);
state = { text: 'Apple Account Verification', buttons: ['Later', 'Settings'] };
await assert.rejects(iosAlerts(bdc, bundle, name, fn => fn(5000), undefined, async () => events.push('capture-apple')), /dismiss-only/);
assert.equal(events.at(-1), 'capture-apple');
await assert.rejects(iosAlerts(bdc, bundle, name, fn => fn(5000), undefined, undefined, undefined, true), /dismiss-only/);
assert.deepEqual(await iosAlerts(bdc, bundle, name, fn => fn(5000), undefined, async () => events.push('capture-later'),
  undefined, true), [{ button: 'Later', dismissal: 'apple-account-verification' }]);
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
