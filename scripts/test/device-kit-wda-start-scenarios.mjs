import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ lease, register, update, pass, blocked, calls, read, registryPath, bundle }) => {
  const id = 'iphone11', runner = 'org.example.shared.wda';
  blocked('LEASE_REQUIRED', 'wda-status', id);
  lease(id);
  register(id);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'vesdk-mainline', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ wdaBundle: runner, wdaTap: true, wdaRunnerPid: 0, wdaRequireUserspace: true, iosPID: 200 });
  const result = pass('wda-status', id);
  assert.equal(result.sessionBound, true);
  const start = calls().find(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('xcuitest'));
  assert.ok(start.args.includes('--userspace'));
  assert.ok(start.args.includes('--no-mobdev2'));
  assert.equal(start.args[start.args.indexOf('--udid') + 1], 'FAKEIOS11');
  assert.ok(!start.args.includes('--tunnel'));
  assert.equal(read().wdaRunnerPid, 0, 'cold runner is stopped and read back');
  assert.ok(!calls().some(({ tool, args }) => tool === 'xcrun' && args.includes('launch')));
  assert.ok(!calls().some(({ tool, args }) => tool === 'wda' && /tap|click|apps\/launch/.test(args[1])));
  assert.equal(pass('tap', id, '--bundle', bundle, '--x', '20', '--y', '40', '--no-auto-alerts').tapped, true);

  update({ wdaStartDiagnostic: 'Unable to connect to tunneld' });
  const failure = blocked('WDA_START_FAILED', 'wda-status', id);
  assert.match(failure.stderr, /tunnel unavailable/);
  assert.equal(JSON.parse(failure.stdout).details.stage, 'xctest');
  assert.equal(read().wdaRunnerPid, 0);
  update({ wdaStartDiagnostic: undefined });
  update({ wdaCreated: false, wdaSessionRejected: true });
  const rejected = blocked('WDA_SESSION_UNAVAILABLE', 'wda-status', id);
  assert.equal(JSON.parse(rejected.stdout).details.stage, 'session');
  assert.equal(read().wdaRunnerPid, 0);
  update({ wdaSessionRejected: undefined });
  const beforeMissing = calls().length;
  update({ wdaMissing: true });
  const missing = blocked('RUNNER_MISSING', 'wda-status', id);
  assert.match(missing.stderr, /report to the rules owner: the shared runner must be rebuilt and re-registered/);
  assert.equal(JSON.parse(missing.stdout).details.bundle, runner);
  assert.ok(!calls().slice(beforeMissing).some(({ tool }) => ['pymobiledevice3', 'wda', 'iproxy'].includes(tool)));
});

withDeviceFixture(({ lease, register, update, blocked, registryPath, calls }) => {
  const id = 'iphone8', runner = 'org.example.legacy.wda';
  lease(id); register(id);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'other-owner', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ wdaLegacy: true, wdaBundle: runner, wdaMissing: true });
  blocked('RUNNER_MISSING', 'wda-status', id);
  assert.ok(!calls().some(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('xcuitest')));
});

console.log('device kit WDA startup scenarios passed');
