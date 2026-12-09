import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

function withWdaFixture(run) {
  withDeviceFixture(fixture => {
    // Keep the real listener probe on macOS. On Linux only this fixture
    // translates the same probe to /proc; production still uses Darwin lsof.
    if (process.platform === 'linux') {
      fixture.env.PYTHONPATH = fileURLToPath(new URL('./fixtures/linux-wda/', import.meta.url));
      fixture.env.PYTHONDONTWRITEBYTECODE = '1';
    }
    run(fixture);
  });
}

function transportArgs(calls) {
  const start = calls.find(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'xcuitest');
  assert.ok(start, 'expected an XCTest startup');
  return start.args.slice(3, start.args.indexOf('--env'));
}

withWdaFixture(({ lease, register, update, pass, blocked, calls, read, registryPath, bundle }) => {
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
  assert.deepEqual(transportArgs(calls()), ['--udid', 'FAKEIOS11', '--no-mobdev2', '--userspace']);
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

withWdaFixture(({ lease, register, update, blocked, registryPath, calls }) => {
  const id = 'iphone8', runner = 'org.example.legacy.wda';
  lease(id); register(id);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'other-owner', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ wdaLegacy: true, wdaBundle: runner, wdaMissing: true });
  blocked('RUNNER_MISSING', 'wda-status', id);
  assert.ok(!calls().some(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('xcuitest')));

  // Force a simulated exit after command dispatch so this case tests the
  // classic DVT arguments without relying on a compatible installed runner.
  update({ wdaMissing: false, wdaTap: true, wdaXCTestUnavailable: true });
  blocked('WDA_START_FAILED', 'wda-status', id);
  assert.deepEqual(transportArgs(calls()), ['--udid', 'FAKEIOS8', '--no-mobdev2']);
});

console.log('device kit WDA startup scenarios passed');
