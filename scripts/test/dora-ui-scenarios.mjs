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
assert(ios('Fixture payment', ['OK']).blocked);
assert(ios('Different app needs permission', ['Allow']).blocked);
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
console.log('Dora shared prompt policy, strongest grants and alert readback scenarios passed');

for (const transient of ['', 'ERROR: could not get idle state.', 'ERROR: null root node returned by UiTestAutomationBridge.']) {
  let calls = 0;
  const data = await readHierarchy(async () => Buffer.from(++calls === 1 ? transient : '<hierarchy></hierarchy>'));
  assert.equal(calls, 2); assert.equal(data.toString(), '<hierarchy></hierarchy>');
}
let reads = 0;
await readHierarchy(async () => { reads++; return Buffer.from(''); });
assert.equal(reads, 2, 'an empty hierarchy is retried only once');
