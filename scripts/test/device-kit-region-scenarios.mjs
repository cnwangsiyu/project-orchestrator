import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { androidRegionLog, expectedRegion, lastIosRegionLog, regionMarker, regionSummary } from '../res/device-region.mjs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const marker = { loggedIn: true, accountRegion: 'US', storeRegion: 'SG', priorityRegion: 'SG', locale: 'en_SG', appBuild: '48.3.0',
  accountId: 'discarded-fixture-id', phone: 'discarded-fixture-phone' };
const line = (pid, tag, object, time = '1796310000.123456') => `${time} ${pid} 31 I ${tag}: ${JSON.stringify(object)}\n`;
const structured = line(330, 'TTK_REGION', marker);
const foreign = line(331, 'TTK_REGION', { ...marker, accountRegion: 'GB' });
const stale = line(330, 'TTK_REGION', { ...marker, accountRegion: 'JP' }, '1796309900.123456');
const wrongTag = line(330, 'TTK_REGION_OTHER', { ...marker, accountRegion: 'GB' });
const sameCountry = { ...marker, accountRegion: 'sg' };
const iosLine = (pid, object) => JSON.stringify({ pid, message: 'TTK_REGION: ' + JSON.stringify(object) }) + '\n';

assert.throws(() => expectedRegion('--region-check'), /two-letter/);
assert.equal(regionMarker('resource logged TTK_REGION {"accountRegion":"US"}'), undefined);
assert.deepEqual(regionMarker('TTK_REGION: {"loggedIn":"true","accountRegion":12345,"appBuild":"not a build"}'), {});
assert.deepEqual(lastIosRegionLog(iosLine(7, marker) + iosLine(8, sameCountry) + iosLine(7, sameCountry).trimEnd(), 7),
  regionMarker('TTK_REGION ' + JSON.stringify(marker)));
const adb = async () => ({ code: 0, stdout: Buffer.from(structured + foreign + stale + wrongTag) });
assert.equal((await androidRegionLog(adb, async () => 330, () => {}, '1796309999.000')).accountRegion, 'US');
let first = true;
assert.equal(await androidRegionLog(adb, async () => first ? (first = false, 330) : 331, () => {}, '1796309999.000'), undefined);
assert.deepEqual(await androidRegionLog(async () => ({ code: 0, stdout: Buffer.from(structured + '1796310001.123 330 31 I TTK_REGION: {\n') }),
  async () => 330, () => {}, '1796309999.000'), {});
await assert.rejects(androidRegionLog(async () => { throw Error('native failure'); }, async () => 330,
  () => { throw Error('lease lost'); }, '1796309999.000'), /lease lost/);
const loggedOut = await regionSummary({ bundle: 'org.example.fixture', expected: 'US', app: { loggedIn: false, accountRegion: 'US' },
  appSource: 'fixture', fallbacks: {}, available: () => {} });
assert.equal(loggedOut.verdict, 'UNVERIFIED');

withDeviceFixture(({ bundle, dir, apk, calls, blocked, lease, pass, register, update }) => {
  const app = ['--bundle', bundle];
  blocked('USAGE', 'run-test', 's21', ...app, '--artifact', apk, '--expect-region', 'SG');
  lease('s21');
  register('s21', 'some-other-project');
  blocked('OWNER_UNVERIFIED', 'region', 's21', ...app);
  assert(!calls().some(row => row.args.includes('TTK_REGION:V')));
  register('s21');
  update({ awake: true, locked: false, androidPresent: true, androidAPK: 'version-one', androidPID: 330,
    regionLog: structured + foreign + stale + wrongTag,
    regionProperties: { 'persist.sys.locale': 'en-US', 'persist.sys.timezone': 'America/Los_Angeles',
      'gsm.sim.operator.iso-country': 'US,US', egress: 'SG' } });
  const out = path.join(dir, 's21-region.json');
  const result = pass('region', 's21', ...app, '--expect-region', 'sg', '--out', out);
  assert.equal(result.verdict, 'MISMATCH');
  assert.equal(result.expectedRegion, 'SG');
  assert.equal(result.fields.locale.value, 'en-SG');
  assert.equal(result.fields.sysRegion.value, 'SG');
  assert.equal(result.fields.carrierRegion.source, 'android:gsm.sim.operator.iso-country');
  assert.equal(result.fields.timezone.value, 'America/Los_Angeles');
  assert.equal(result.fields.ipRegion.value, 'SG');
  const saved = fs.readFileSync(out, 'utf8');
  assert(!saved.includes('discarded-fixture'));
  assert.deepEqual(JSON.parse(saved).fields, result.fields);
  assert(calls().some(({ args }) => args.includes('--pid=330') && args.includes('TTK_REGION:V')));
  blocked('EVIDENCE_PATH', 'region', 's21', ...app, '--out', out);
  assert.equal(fs.readFileSync(out, 'utf8'), saved);
  update({ regionLog: wrongTag + foreign + stale });
  const missing = pass('region', 's21', ...app, '--expect-region', 'US');
  assert.deepEqual(missing.fields.accountRegion, { status: 'UNVERIFIED', value: null, source: null });
  assert.equal(missing.verdict, 'UNVERIFIED');
  assert.equal(missing.fields.sysRegion.value, 'US');
  update({ regionLog: line(330, 'TTK_REGION', sameCountry) });
  assert.equal(pass('region', 's21', ...app, '--expect-region', 'SG').verdict, 'MATCH');
  assert.equal(pass('region', 's21', ...app).verdict, 'VERIFIED');
});

withDeviceFixture(({ bundle, apk, pass, register, update }) => {
  register('s21');
  update({ awake: true, locked: false, androidPresent: true, androidAPK: 'version-one', androidPID: 330,
    regionLog: structured, regionProperties: { egress: 'SG' } });
  const result = pass('run-test', 's21', '--bundle', bundle, '--artifact', apk, '--region-check', '--expect-region', 'SG', '--terminate');
  assert.deepEqual(result.completed.map(step => step.action), ['install', 'launch', 'region', 'terminate']);
  assert.equal(result.region.verdict, 'MISMATCH');
  assert.equal(result.leaseReturned, true);
});

withDeviceFixture(({ bundle, calls, lease, pass, register, update }) => {
  lease('iphone8');
  register('iphone8');
  update({ legacyPID: 7, regionLog: iosLine(7, sameCountry) + iosLine(8, marker),
    regionProperties: { Locale: 'en_US', TimeZone: 'America/Los_Angeles', MobileSubscriberCountryCode: '310' } });
  const result = pass('region', 'iphone8', '--bundle', bundle, '--expect-region', 'SG');
  assert.equal(result.verdict, 'MATCH');
  assert.equal(result.fields.timezone.source, 'ios:lockdown:TimeZone');
  assert.equal(result.fields.carrierRegion.status, 'UNVERIFIED');
  assert.equal(result.fields.ipRegion.status, 'UNVERIFIED');
  assert(calls().some(({ args }) => args.includes('TTK_REGION') && args[args.indexOf('--pid') + 1] === '7'));
});

console.log('Device region marker, privacy, fallback, mismatch and local lease scenarios passed');
