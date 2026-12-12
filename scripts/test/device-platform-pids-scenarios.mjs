import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { platform } from '../res/device-platform.mjs';

// Offline CoreDevice inventory: extensions belong to cleanup, not foreground checks.
{
  const directory = '/var/containers/Bundle/Application/fixture/Device Fixture.app';
  const main = { processIdentifier: 17434, executable: directory + '/Fixture' };
  const widget = { processIdentifier: 17435,
    executable: 'file:///private' + directory.replaceAll(' ', '%20') + '/PlugIns/Widget.appex/Widget' };
  const extension = { processIdentifier: 17436, executable: '/private' + directory + '/Extensions/Share.appex/Share' };
  const nested = { processIdentifier: 17437, executable: directory + '/Helpers/Helper.app/Helper' };
  const unrelated = { processIdentifier: 17438, executable: directory + '.other/Other' };
  let runningProcesses = [main, widget, extension, nested, unrelated, { processIdentifier: 17439 }];
  const device = platform({ platform: 'ios', transport: 'coredevice' }, 'FAKEIOS11', async (exe, args) => {
    assert.equal(exe, 'xcrun');
    assert.deepEqual(args, ['devicectl', 'device', 'info', 'processes', '--device', 'FAKEIOS11',
      '--quiet', '--json-output', '-']);
    return { code: 0, stdout: Buffer.from(JSON.stringify({ result: { runningProcesses } })), stderr: Buffer.alloc(0) };
  });
  const bundle = 'com.example.device.fixture';
  for (const url of ['file:///private' + directory.replaceAll(' ', '%20') + '/', directory]) {
    const app = { url };
    runningProcesses = [main, widget];
    assert.deepEqual(await device.pids(bundle, app), [17434]);
    assert.deepEqual(await device.pids(bundle, app, true), [17434, 17435]);
    runningProcesses = [main, widget, extension, nested, unrelated, { processIdentifier: 17439 }];
    assert.deepEqual(await device.pids(bundle, app, false), [17434]);
    assert.deepEqual(await device.pids(bundle, app, true), [17434, 17435, 17436, 17437]);
    runningProcesses = [widget, extension, nested, unrelated];
    assert.deepEqual(await device.pids(bundle, app), []);
    assert.deepEqual(await device.pids(bundle, app, true), [17435, 17436, 17437]);
  }
  runningProcesses = [{ ...main, processIdentifier: 0 }];
  await assert.rejects(device.pids(bundle, { url: directory }), /unverified CoreDevice PID/);
  await assert.rejects(device.pids(bundle, { url: directory }, true), /unverified CoreDevice PID/);
}

// The shoot-page screenshot read has a distinct budget and a single retry.
{
  const url = 'file:///private/var/containers/Bundle/Application/fixture/Fixture.app/';
  const bundle = 'com.example.device.fixture', app = { url };
  const config = { screenshot: true };
  const replies = [];
  let calls = 0;
  const result = (code, stdout = '', stderr = '', timedOut = false) => ({
    code, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), timedOut,
  });
  const timeout = result(null, '', '', true);
  const cliTimeout = result(1, '', 'The CoreDevice operation timed out');
  const disconnected = result(1, '', 'connection reset');
  const success = result(0, JSON.stringify({ result: { runningProcesses: [{ processIdentifier: 3041, executable: url + 'Fixture' }] } }));
  const device = platform({ platform: 'ios', transport: 'coredevice' }, 'FAKEIOS11', async (exe, args, options) => {
    calls++;
    assert.equal(exe, 'xcrun');
    assert.deepEqual(args, ['devicectl', 'device', 'info', 'processes', '--device', 'FAKEIOS11',
      '--quiet', '--json-output', '-', '--timeout', '20']);
    assert.deepEqual(options, { timeout: 22_000 });
    assert.ok(replies.length > 0, 'unexpected extra attempt');
    return replies.shift();
  });
  for (const transient of [timeout, cliTimeout, disconnected]) {
    const before = calls;
    replies.push(transient, success);
    assert.deepEqual(await device.pids(bundle, app, false, config), [3041]);
    assert.equal(calls - before, 2);
  }
  replies.push(timeout, cliTimeout);
  await assert.rejects(device.pids(bundle, app, false, config), { kind: 'TIMEOUT' });
  replies.push(result(1, '', 'device is locked'));
  await assert.rejects(device.pids(bundle, app, false, config), { kind: 'LOCKED' });
  assert.equal(replies.length, 0);
}

console.log('device-platform pids scenarios passed');
