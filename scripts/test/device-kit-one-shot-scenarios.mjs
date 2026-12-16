import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const removals = [];
withDeviceFixture(({ bundle, label, project, task, dir, update, calls, lease, pass, blocked,
  register, registryPath, packageDir, apk, read, appPin, commandWithEnv, expectBlocked, env }) => {
  const id = 'iphone11', input = ['--bundle', bundle, '--artifact', packageDir];
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[id][bundle];
  const holds = device => fs.existsSync(path.join(dir, 'locks', device + '.d'));
  register(id); update({ awake: true, locked: false, coreVersion: '1.0/1' });
  lease(id);
  assert.equal(JSON.parse(blocked('PREFLIGHT_FAILED', 'run-test', id, ...input).stdout).details.step, 'take');
  assert.ok(holds(id), 'do not return a pre-existing lease, even if its holder name matches');
  fs.rmSync(path.join(dir, 'locks', id + '.d'), { recursive: true });
  // Simulate losing the take response after the real command published its lease.
  const timeoutTake = path.join(dir, 'take-timeout.cjs');
  fs.writeFileSync(timeoutTake, `const child = require('node:child_process');
const spawnSync = child.spawnSync;
child.spawnSync = (exe, args, opts) => {
  const result = spawnSync(exe, args, opts);
  return exe.endsWith('/res/res') && args?.[0] === 'take' && result.status === 0
    ? { ...result, status: null, stderr: '', error: { code: 'ETIMEDOUT' } } : result;
};
require('node:module').syncBuiltinESMExports();`);
  const timedOut = expectBlocked('PREFLIGHT_FAILED', commandWithEnv({ ...env, NODE_OPTIONS: `--require ${JSON.stringify(timeoutTake)}` },
    'run-test', id, ...input));
  const timedOutDetails = JSON.parse(timedOut.stdout).details;
  assert.equal(timedOutDetails.step, 'take');
  assert.equal(timedOutDetails.leaseReturned, true);
  assert.equal(holds(id), false);
  const before = calls().length;
  let failure = JSON.parse(blocked('ARTIFACT_MISMATCH', 'run-test', id, ...input, '--sha256', '0'.repeat(64)).stdout);
  assert.equal(failure.details.step, 'artifact'); assert.equal(failure.details.leaseReturned, true);
  assert.ok(!calls().slice(before).some(row => row.args.includes('install') || row.args.includes('launch')));
  update({ iOSMode: 'verify' });
  failure = JSON.parse(blocked('VERIFY_APP', 'run-test', id, ...input, '--screenshot', path.join(dir, 'no.png')).stdout);
  assert.equal(failure.details.step, 'verify-developer'); assert.equal(failure.details.leaseReturned, true);
  assert.deepEqual(failure.details.completed.map(x => x.action), ['install']);
  assert.ok(!fs.existsSync(path.join(dir, 'no.png')));
  update({ iOSMode: 'success', appDynamicBytes: 8_000_000_001 });
  const beforeRun = calls().length;
  const result = pass('run-test', id, ...input, '--screenshot', path.join(dir, 'test.png'), '--terminate');
  assert.ok(Number.isInteger(result.leasePid) && result.leasePid !== process.pid);
  assert.equal(result.sha256, appPin); assert.equal(result.leaseReturned, true);
  assert.deepEqual(result.completed.map(x => x.action), ['install', 'verify-developer', 'launch', 'screenshot', 'terminate']);
  assert.deepEqual(result.storageGuard.warnings, ['APP_DATA_HIGH']);
  assert.equal(result.storageGuard.storage.installerUsableBytes, 'UNVERIFIED');
  const runCalls = calls().slice(beforeRun);
  const sizeLookup = row => row.tool === 'pymobiledevice3' && row.args[1] === 'query' && row.args.includes('--calculate-sizes');
  assert.equal(runCalls.filter(sizeLookup).length, 1, 'one storage check per session');
  assert.ok(runCalls.findIndex(sizeLookup) < runCalls.findIndex(row => row.args.includes('install')));
  assert.ok(!runCalls.some(row => row.args.some(arg => ['uninstall', 'rm', 'afc'].includes(arg))));
  assert.equal(holds(id), false);
  update({ appDynamicBytes: 20 });
  const loan = { phase: 'active', owner: project, task: 'old-task', name: label, approvedBy: project,
    reason: 'fixture loan', original: { name: label, version: '1.0/1' }, loanWindowEndsAt: new Date(Date.now() + 3_600_000).toISOString() };
  register(id, 'borrower', '1.0/1', 'borrower-task', { name: 'Borrower Demo', replacement: loan });
  update({ iosPID: 200, coreName: 'Borrower Demo', coreVersion: '1.0/1' });
  const reclaimed = pass('reclaim-run', id, ...input, '--fresh-container', '--owner-attests-release', 'borrower');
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
withDeviceFixture(({ bundle, dir, update, calls, lease, pass, read, register, registryPath, packageDir }) => {
  const id = 'iphone11', runner = 'org.example.active.wda', other = 'org.example.other.wda';
  const input = ['--bundle', bundle, '--artifact', packageDir];
  const wdaCalls = () => calls().filter(row => row.tool === 'wda');
  const starts = () => calls().filter(row => row.tool === 'pymobiledevice3' && row.args.includes('xcuitest')).length;
  register(id);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  const runners = registry.devices[id];
  runners[runner] = { project: 'driver-owner', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ awake: true, locked: false, wdaTap: true, wdaBundle: runner, wdaRunnerPid: 0,
    wdaRequireUserspace: true, wdaXCTestUnavailable: true });
  const fallback = pass('run-test', id, ...input);
  assert.equal(fallback.leaseReturned, true);
  assert.deepEqual(fallback.completed.slice(1).map(step => step.result.alertsUnavailable), ['WDA_START_FAILED', 'WDA_START_FAILED']);

  update({ wdaRunnerPid: 0, wdaCreated: false, wdaXCTestUnavailable: false });
  const before = starts();
  const normal = pass('run-test', id, ...input, '--tap', 'id:fixture.record', '--screenshot', path.join(dir, 'wda.png'));
  assert.equal(normal.leaseReturned, true);
  assert.deepEqual(normal.completed.slice(1, 3).map(step => step.result.foreground), [true, true]);
  assert.equal(normal.completed[3].result.tapped, true);
  assert.equal(starts(), before + 1, 'verify, launch and tap use a single cold start');
  assert.equal(read().wdaRunnerPid, 0);

  lease(id);
  update({ wdaRunnerPid: 0, wdaCreated: false, wdaCleanupUnverified: true, wdaCleanupKillRefused: true });
  const tapped = pass('tap', id, '--bundle', bundle, '--element-id', 'fixture.record');
  assert.equal(tapped.tapped, true);
  assert.equal(tapped.runnerCleanupWarning, 'WDA_UNAVAILABLE');
  update({ wdaCleanupUnverified: false, wdaCleanupKillRefused: false });

  // Put the non-answering registration first; only the matching live identity is eligible.
  const current = JSON.parse(fs.readFileSync(registryPath));
  current.devices[id] = { [other]: { ...runners[runner], name: 'Other WDA' }, ...current.devices[id] };
  fs.writeFileSync(registryPath, JSON.stringify(current));
  const statusBefore = wdaCalls().filter(row => row.args[1] === '/status').length;
  assert.equal(pass('launch', id, '--bundle', bundle).foreground, true);
  assert.ok(wdaCalls().filter(row => row.args[1] === '/status').length >= statusBefore + 2);
  update({ wdaStatusBuild: { productBundleIdentifier: 'org.example.unregistered.wda' } });
  assert.equal(pass('launch', id, '--bundle', bundle).alertsUnavailable, 'WDA_UNAVAILABLE');
  update({ wdaStatusBuild: undefined, wdaDefaultAlert: 'accept' });
  assert.equal(pass('verify-developer', id, '--bundle', bundle, '--wda-session', 'FWDA').alertsUnavailable, 'IOS_TAP_UNAVAILABLE');
});
console.log('device-kit one-shot scenarios passed');
