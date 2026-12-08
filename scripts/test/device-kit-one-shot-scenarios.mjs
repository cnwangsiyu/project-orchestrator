import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const removals = [];
withDeviceFixture(({ bundle, label, project, task, dir, update, calls, lease, pass, blocked,
  register, registryPath, packageDir, apk, read, appPin, plist }) => {
  const id = 'iphone11', input = ['--bundle', bundle, '--artifact', packageDir];
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[id][bundle];
  const holds = device => fs.existsSync(path.join(dir, 'locks', device + '.d'));
  register(id); update({ awake: true, locked: false, coreVersion: '1.0/1' });
  lease(id);
  assert.equal(JSON.parse(blocked('PREFLIGHT_FAILED', 'run-test', id, ...input).stdout).details.step, 'take');
  assert.ok(holds(id), 'do not return a pre-existing lease, even if its holder name matches');
  fs.rmSync(path.join(dir, 'locks', id + '.d'), { recursive: true });
  const before = calls().length;
  let failure = JSON.parse(blocked('ARTIFACT_MISMATCH', 'run-test', id, ...input, '--sha256', '0'.repeat(64)).stdout);
  assert.equal(failure.details.step, 'artifact'); assert.equal(failure.details.leaseReturned, true);
  assert.ok(!calls().slice(before).some(row => row.args.includes('install') || row.args.includes('launch')));
  update({ iOSMode: 'verify' });
  failure = JSON.parse(blocked('VERIFY_APP', 'run-test', id, ...input, '--screenshot', path.join(dir, 'no.png')).stdout);
  assert.equal(failure.details.step, 'verify-developer'); assert.equal(failure.details.leaseReturned, true);
  assert.deepEqual(failure.details.completed.map(x => x.action), ['install']);
  assert.ok(!fs.existsSync(path.join(dir, 'no.png')));
  update({ iOSMode: 'success' });
  const result = pass('run-test', id, ...input, '--screenshot', path.join(dir, 'test.png'), '--terminate');
  assert.ok(Number.isInteger(result.leasePid) && result.leasePid !== process.pid);
  assert.equal(result.sha256, appPin); assert.equal(result.leaseReturned, true);
  assert.deepEqual(result.completed.map(x => x.action), ['install', 'verify-developer', 'launch', 'screenshot', 'terminate']);
  assert.equal(holds(id), false);
  const ipa = path.join(dir, 'test.ipa');
  const ipaPlist = plist.replace('</dict>', '<key>CFBundleExecutable</key><string>Test</string></dict>');
  const zip = spawnSync('python3', ['-c', 'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z:\n z.writestr("Payload/Test.app/Info.plist",sys.stdin.read())\n z.writestr("Payload/Test.app/Test",b"fixture")', ipa], { input: ipaPlist });
  assert.equal(zip.status, 0);
  assert.equal(pass('run-test', id, '--bundle', bundle, '--artifact', ipa).leaseReturned, true);
  assert.ok(calls().some(({ tool, args }) => tool === 'pymobiledevice3'
    && args.join(' ') === 'apps install --udid FAKEIOS11 ' + ipa));
  const loan = { phase: 'active', owner: project, task: 'old-task', name: label, approvedBy: project,
    reason: 'fixture loan', original: { name: label, version: '1.0/1' }, loanWindowEndsAt: '2020-01-02T00:00:00Z' };
  register(id, 'borrower', '1.0/1', 'borrower-task', { name: 'Borrower Demo', replacement: loan });
  update({ iosPID: 200, coreName: 'Borrower Demo', coreVersion: '1.0/1' });
  const reclaimed = pass('reclaim-run', id, ...input, '--fresh-container');
  assert.deepEqual(reclaimed.completed.map(x => x.action), ['prepare-reclaim', 'terminate', 'install', 'verify-developer', 'launch']);
  removals.push(['xcrun', 'FAKEIOS11', bundle]);
  assert.equal(reclaimed.leaseReturned, true); assert.equal(holds(id), false);
  assert.deepEqual([row().project, row().task, row().name, row().replacement], [project, task, label, undefined]);

  register('s21'); update({ androidPresent: true, androidAPK: 'version-one', androidPID: 330,
    runtimeDump: `Packages:\n  Package [${bundle}] (abcd):\n    requested permissions:\n      android.permission.CAMERA\n    User 0: installed=true\n      runtime permissions:\n        android.permission.CAMERA: granted=false, flags=[]\n`, uiXml: `<hierarchy><node package="${bundle}" bounds="[0,0][400,700]" /></hierarchy>` });
  const beforeFreshRefusal = calls().length;
  blocked('FRESH_CONTAINER_FORBIDDEN', 'run-test', 's21', '--bundle', bundle, '--artifact', apk, '--fresh-container');
  assert.ok(!calls().slice(beforeFreshRefusal).some(row => row.args.includes('install') || row.args.includes('force-stop')));
  assert.equal(holds('s21'), false);
  const android = pass('run-test', 's21', '--bundle', bundle, '--artifact', apk, '--tap', '100,80');
  assert.equal(android.leaseReturned, true); assert.equal(read().androidAPK, 'version-two');
  assert.equal(android.completed.at(-1).result.tapped, true);
  const permissions = android.completed[0].result.permissions;
  assert.deepEqual(permissions.granted, ['android.permission.CAMERA']); assert.deepEqual(permissions.appops, ['CAMERA']);
  assert.equal(permissions.readback, 'VERIFIED');
  assert.ok(calls().some(row => row.tool === 'adb' && row.args.slice(2, -1).join(' ') === 'install -r -g --user 0'));
  assert.equal(holds('s21'), false);

  // The iOS 16 path finds a runner registered by another project and uses
  // legacy DVT to start it while WDA remains bound to the iPhone 8 serial.
  const legacy = 'iphone8', runner = 'org.example.shared.wda';
  lease(legacy); register(legacy);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[legacy][runner] = { project: 'driver-owner', task, name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ wdaLegacy: true, wdaBundle: runner, wdaTap: true, wdaWidth: 375, wdaHeight: 667,
    wdaRunnerPid: 0, wdaCreated: false, wdaForegroundPid: 120, legacyPID: 120 });
  assert.equal(pass('tap', legacy, '--bundle', bundle, '--x', '20', '--y', '30').tapped, true);
  assert.ok(calls().some(({ tool, args }) => tool === 'pymobiledevice3'
    && args.slice(0, 6).join(' ') === 'developer dvt xcuitest --udid FAKEIOS8 --no-mobdev2'));
  assert.ok(calls().some(({ tool, args }) => tool === 'iproxy' && args.includes('FAKEIOS8') && args.at(-1).endsWith(':8100')));
  assert.equal(read().wdaRunnerPid, 0);
}, { removals });
console.log('device-kit one-shot scenarios passed');
