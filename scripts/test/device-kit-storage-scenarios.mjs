import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';
import { readCleanupMarker } from '../res/device-unattended-cleanup.mjs';

withDeviceFixture(({ bundle, project, task, by, env, res, dir, app, pass, blocked, register, lease, setupAndroid, update, calls, apk, packageDir }) => {
  setupAndroid();
  update({ locked: false, awake: true, legacyUnlocked: true, splitApk: true, coreVersion: '1.0/1' });
  register('iphone11'); lease('iphone11'); register('iphone8'); lease('iphone8');
  const afc = path.join(dir, 'bin', 'afcclient');
  fs.writeFileSync(afc, `#!${process.execPath}\n` + String.raw`
const fs = require('node:fs');
if (fs.readFileSync(0, 'utf8') !== 'devinfo --plain\nquit\n' || process.argv[2] !== '-u'
  || !['FAKEIOS11', 'FAKEIOS8'].includes(process.argv[3])) process.exit(2);
const { afcFreeBytes, afcMalformed } = JSON.parse(fs.readFileSync(process.env.FIXTURE_STATE));
if (afcFreeBytes === undefined) process.exit(1);
console.log('\x1b[33mafc:/\x1b[0m > devinfo --plain\nFSTotalBytes: 68719476736\nFSFreeBytes: ' + afcFreeBytes
  + (afcMalformed ? '\nFSFreeBytes: 123' : '') + '\nafc:/ > quit');
`, { mode: 0o700 });
  const general = { freeBytes: 2**33, totalBytes: 2**36 };
  for (const id of ['s21', 'iphone11', 'iphone8']) {
    for (const verb of ['info', 'storage', 'preflight']) {
      assert.deepEqual(pass(verb, id).storage, id === 's21' ? general : { ...general, installerUsableBytes: 'UNVERIFIED',
        installerSpaceSource: 'UNVERIFIED', installerSpaceConfidence: 'UNVERIFIED', installerPurgeableBytes: 'UNVERIFIED' });
    }
    const rows = pass('apps', id, '--by-size').apps;
    assert.deepEqual(rows.find(row => row.bundle === bundle), { project, bundle, sizeBytes: id === 's21' ? 150 : 120 });
    if (id === 'iphone11') assert.deepEqual(rows[0], { project: null, bundle: 'org.example.large', sizeBytes: 1000 });
  }
  // Read-only size inventory still needs the same task identity as other device verbs.
  const sizes = () => spawnSync(res, ['device', 'apps', 'iphone8', '--by-size'], { cwd: dir, env, encoding: 'utf8' });
  const missingContext = sizes();
  assert.equal(JSON.parse(missingContext.stdout).status, 'USAGE');
  assert.match(missingContext.stderr, /valid --by, --project and --task are required/);
  env.RES_DEVICE_BY = by; env.RES_DEVICE_PROJECT = project; env.RES_DEVICE_TASK = task;
  const inheritedContext = sizes();
  assert.equal(inheritedContext.status, 0, inheritedContext.stderr);
  assert.equal(JSON.parse(inheritedContext.stdout).apps.find(row => row.bundle === bundle).sizeBytes, 120);
  blocked('USAGE', 'apps', 'iphone8', '--by-size', '--by-size');
  update({ freeBytes: 0, splitApk: false });
  for (const id of ['iphone11', 's21']) {
    const before = calls().length;
    const kind = id === 's21' ? 'INSUFFICIENT_STORAGE' : 'INSTALL_SPACE_INSUFFICIENT';
    const got = blocked(kind, 'install', id, ...app, '--artifact', id === 's21' ? apk : packageDir);
    assert.match(got.stderr, new RegExp(`${kind} needed=\\d+ free=0`));
    assert.equal(JSON.parse(got.stdout).details.next, `res device apps ${id} --by-size`);
    assert.ok(!calls().slice(before).some(row => row.args.some(arg => ['install', 'terminate', 'uninstall'].includes(arg))));
  }

  // T425: only 875,520,000 bytes physically free and 33,120,280 deemed
  // purgeable for this request, despite 34,378,051,584 reported generally.
  const id = 'iphone11', total = 34_378_051_584, physical = 875_520_000;
  update({ freeBytes: total, afcFreeBytes: physical });
  const { storage } = pass('storage', id);
  assert.equal(storage.freeBytes, total);
  assert.equal(storage.installerUsableBytes, physical);
  assert.equal(storage.installerSpaceSource, 'afc:FSFreeBytes');
  assert.equal(storage.installerPurgeableBytes, 'UNVERIFIED');
  assert.match(storage.warning, /far below.*purgeable.*reboot or guarded removal/);
  update({ freeBytes: 48_140_000_000, afcMalformed: true });
  const after = pass('storage', id).storage;
  assert.equal(after.freeBytes, 48_140_000_000);
  assert.equal(after.installerUsableBytes, 'UNVERIFIED', 'general free does not establish installer capacity after cleanup');
  assert.equal(after.warning, undefined);

  // Scale only the free-block count to fit the tiny test artifact. The guard
  // must refuse even though the reported general value would allow the install.
  update({ freeBytes: total, afcFreeBytes: 16, afcMalformed: false });
  const before = calls().length;
  const details = JSON.parse(blocked('INSTALL_SPACE_INSUFFICIENT', 'install', id, ...app, '--artifact', packageDir).stdout).details;
  assert.equal(details.installSpace.storage.installerUsableBytes, 16);
  assert.equal(details.installSpace.storage.freeBytes, total);
  assert.ok(details.installSpace.expandedBytes > 0);
  assert.equal(details.installSpace.marginBytes, 64 * 1024**2);
  assert.equal(details.installSpace.neededBytes, 2 * details.installSpace.expandedBytes + details.installSpace.marginBytes);
  assert.ok(!calls().slice(before).some(({ args }) => args.some(arg => ['install', 'terminate', 'uninstall'].includes(arg))));
  assert.deepEqual(details.inventory.apps.find(row => row.bundle === bundle), { bundle, project, sizeBytes: 120 });
  assert.deepEqual(details.inventory.apps[0], { bundle: 'org.example.large', project: null, sizeBytes: 1000 });

  // When the read-only estimate is unavailable, type the native refusal
  // without replaying the install or returning the installer's raw prose.
  update({ afcFreeBytes: undefined, coreInstallError: 'CoreDeviceError error 3002\n' +
    'Not enough space for promise <redacted fixture>: 2142007512 bytes needed, 908640280 bytes available ' +
    '(875520000 free, 33120280 purgable). (IXUserPresentableErrorDomain error 11 (0x0B))' });
  const attempted = calls().length;
  const native = blocked('INSTALL_SPACE_INSUFFICIENT', 'install', id, ...app, '--artifact', packageDir);
  const error = JSON.parse(native.stdout).details;
  assert.equal(error.installSpace.storage.installerUsableBytes, 'UNVERIFIED');
  assert.deepEqual(error.installerRefusal, { neededBytes: 2_142_007_512, availableBytes: 908_640_280,
    freeBytes: physical, purgeableBytes: 33_120_280, source: 'IXUserPresentableErrorDomain:11' });
  assert.match(error.warning, /far below/);
  assert.doesNotMatch(native.stdout, /redacted fixture/);
  assert.equal(calls().slice(attempted).filter(({ args }) => args.includes('install')).length, 1);

  const legacy = 'iphone8';
  update({ appDynamicBytes: '30000000000', afcFreeBytes: 2_999_999_999, freeBytes: 42_000_000_000 });
  const probeStart = calls().length;
  const scoped = pass('app-storage', legacy, '--bundle', bundle);
  assert.deepEqual(scoped.app, { bundle, installed: true, staticBytes: 100, dynamicBytes: 30_000_000_000,
    totalBytes: 30_000_000_100, sizeSource: 'installation_proxy' });
  assert.equal(scoped.storage.installerUsableBytes, 2_999_999_999);
  assert.doesNotMatch(JSON.stringify(scoped), /fixture-container|org\.example\.large/);
  const query = calls().slice(probeStart).filter(row => row.tool === 'pymobiledevice3');
  assert.deepEqual(query.map(row => row.args), [['apps', 'query', bundle, '--calculate-sizes', '--udid', 'FAKEIOS8']]);
  blocked('USAGE', 'app-storage', legacy);
  blocked('USAGE', 'app-storage', legacy, '--bundle', 'org.example.*');

  update({ appDynamicBytes: 'invalid', afcMalformed: true });
  const partial = pass('app-storage', legacy, '--bundle', bundle);
  assert.deepEqual([partial.app.installed, partial.app.staticBytes, partial.app.dynamicBytes, partial.app.totalBytes,
    partial.storage.installerUsableBytes], [true, 100, 'UNVERIFIED', 'UNVERIFIED', 'UNVERIFIED']);
  update({ appSizeMissing: true });
  const absent = pass('app-storage', legacy, '--bundle', bundle);
  assert.deepEqual([absent.app.installed, absent.app.dynamicBytes], [false, 'UNVERIFIED']);
  update({ appSizeProbeFailed: true });
  assert.equal(pass('app-storage', legacy, '--bundle', bundle).app.installed, 'UNVERIFIED');

  const android = pass('app-storage', 's21', '--bundle', bundle);
  assert.deepEqual(android.app, { bundle, installed: true, staticBytes: 75, dynamicBytes: 'UNVERIFIED',
    totalBytes: 'UNVERIFIED', sizeSource: 'installed_apks' });
  assert.equal(android.storage.installerUsableBytes, android.storage.freeBytes);
  assert.equal(android.storage.installerSpaceSource, 'df:/data');

  update({ iOSMode: 'success', appSizeProbeFailed: false, appSizeMissing: false, appDynamicBytes: 30_000_000_000,
    afcMalformed: false, afcFreeBytes: 2_999_999_999 });
  const launch = () => pass('launch', id, ...app, '--no-auto-alerts').storageGuard;
  assert.deepEqual(launch().warnings, ['APP_DATA_HIGH', 'INSTALLER_SPACE_LOW']);
  env.RES_DEVICE_APP_DATA_MAX_BYTES = '30000000000';
  env.RES_DEVICE_INSTALLER_MIN_FREE_BYTES = '2999999999';
  const atLimits = launch();
  assert.deepEqual(atLimits.limits, { maxDynamicBytes: 30_000_000_000, minInstallerUsableBytes: 2_999_999_999 });
  assert.deepEqual(atLimits.warnings, []);
  update({ afcMalformed: true });
  assert.deepEqual(launch().warnings, [], 'iOS general free space cannot replace the installer estimate');
  env.RES_DEVICE_APP_DATA_MAX_BYTES = '8GB';
  const invalidStart = calls().length;
  blocked('USAGE', 'launch', id, ...app, '--no-auto-alerts');
  assert.ok(!calls().slice(invalidStart).some(({ args }) => args.includes('launch')));
});

const cleanupMessage = 'TTK_CLEANUP {"bytesBefore":8100000000,"bytesAfter":500,"buckets":{"caches":8099999500}}';
const cleanupFrame = (pid, message = cleanupMessage) => JSON.stringify({ pid, message });
const capture = text => ({ code: 0, stdout: Buffer.from(text + '\n') });
assert.equal(readCleanupMarker(capture(cleanupFrame(200)), 201, true), undefined);
assert.equal(readCleanupMarker(capture(cleanupFrame(200, cleanupMessage.replace('"caches"', '"private"'))), 200, true), undefined);
assert.equal(readCleanupMarker(capture(`1700000000.001 330 331 I TTK_CLEANUP: ${cleanupMessage}`), 330, false, '1700000000.002'), undefined);
assert.equal(readCleanupMarker(capture(`1700000000.003 330 331 I TTK_CLEANUP: ${cleanupMessage}`), 330, false, '1700000000.002').bytesAfter, 500);

withDeviceFixture(({ id = 'iphone11', bundle, app, dir, plist, register, lease, update, pass, calls, sha256 }) => {
  const ipa = path.join(dir, 'unattended-cleanup.ipa');
  const create = spawnSync('python3', ['-B', '-c', `import sys,zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('Payload/Fixture.app/Info.plist', sys.stdin.read())
    z.writestr('Payload/Fixture.app/Fixture', bytes.fromhex('cffaedfe') + bytes(28) + b'TTK_UNATTENDED_TEST\\0TTK_UNATTENDED_CLEANUP=1')`, ipa],
  { input: plist.replace('</dict>', '<key>CFBundleExecutable</key><string>Fixture</string></dict>'), encoding: 'utf8' });
  assert.equal(create.status, 0, create.stderr);
  register(id);
  update({ awake: true, locked: false, iOSMode: 'success', coreVersion: '1.0/1', iosPID: 200,
    cleanupFixture: true, cleanupAfterBytes: 500, cleanupLog: cleanupFrame(200), appDynamicBytes: 8_100_000_000 });
  const lookup = row => row.tool === 'pymobiledevice3' && row.args[1] === 'query' && row.args.includes('--calculate-sizes');
  const cleanupLaunch = row => row.tool === 'xcrun' && row.args.includes('launch')
    && row.args.some(arg => arg.includes('TTK_UNATTENDED_CLEANUP'));
  const before = calls().length;
  const oneShot = pass('run-test', id, '--bundle', bundle, '--artifact', ipa, '--no-auto-alerts');
  assert.equal(oneShot.leaseReturned, true);
  assert.equal(oneShot.storageGuard.cleanup.status, 'MEASURED');
  assert.deepEqual([oneShot.storageGuard.cleanup.before.app.dynamicBytes, oneShot.storageGuard.cleanup.after.app.dynamicBytes], [8_100_000_000, 500]);
  assert.deepEqual(oneShot.storageGuard.cleanup.after.warnings, []);
  const shotCalls = calls().slice(before);
  assert.equal(shotCalls.filter(cleanupLaunch).length, 1);
  assert.equal(shotCalls.filter(lookup).length, 2);
  assert.ok(shotCalls.findIndex(cleanupLaunch) > shotCalls.findIndex(row => row.args.includes('terminate')));
  assert.ok(!shotCalls.some(row => row.args.includes('uninstall')));
  const journal = fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8');
  assert.match(journal, /action=storage-cleanup-before.*"dynamicBytes":8100000000/);
  assert.match(journal, /action=storage-cleanup-after.*"dynamicBytes":500/);

  lease(id);
  pass('install', id, ...app, '--artifact', ipa, '--sha256', sha256(fs.readFileSync(ipa)));
  update({ cleanupLog: cleanupFrame(201), cleanupAfterBytes: 8_030_000_000, appDynamicBytes: 8_100_000_000 });
  const standaloneStart = calls().length;
  const standalone = pass('launch', id, ...app, '--no-auto-alerts');
  assert.equal(standalone.storageGuard.cleanup.status, 'UNVERIFIED', 'reject another PID even when the app size changes');
  assert.deepEqual(standalone.storageGuard.cleanup.after.warnings, ['APP_DATA_HIGH']);
  assert.equal(calls().slice(standaloneStart).filter(cleanupLaunch).length, 1, 'do not loop on persistent storage pressure');
});
