import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import { withDeviceFixture } from './fixtures/device-kit.mjs';
import { waitForReboot } from '../res/device-reboot.mjs';

withDeviceFixture(({ lease, update, pass, blocked, calls }) => {
  blocked('LEASE_REQUIRED', 'reboot', 'iphone11');
  blocked('DEVICE_FORBIDDEN', 'reboot', 'iphone15pm');
  lease('ipad-air'); blocked('DEVICE_UNQUALIFIED', 'reboot', 'ipad-air');
  for (const id of ['iphone11', 'iphone8', 's21']) lease(id);
  const android = pass('reboot', 's21');
  assert.equal(android.ready, true); assert.equal(android.bootCompleted, true);
  assert.equal(android.screenReadiness.actions.length, 2);
  assert.match(android.screenReadiness.actions[0], /WAKEUP/); assert.match(android.screenReadiness.actions[1], /dismiss-keyguard/);
  assert.equal(android.lock.locked, false); assert.equal(android.radios.wifi, true);
  assert.ok(android.elapsedMs > 0 && Number.isFinite(Date.parse(android.reachableAt)));
  update({ awake: true, locked: true, androidSecure: true });
  const human = JSON.parse(blocked('NEEDS_HUMAN', 'reboot', 's21').stdout).details;
  assert.equal(human.restarted, true); assert.equal(human.ready, false);
  assert.deepEqual(human.screenReadiness.actions, []); assert.equal(human.radios.airplane, false);
  update({ rebootReject: true }); blocked('COMMAND_FAILED', 'reboot', 's21');
  update({ rebootLocked: true });
  const first = JSON.parse(blocked('NEEDS_HUMAN', 'reboot', 'iphone11').stdout).details;
  assert.equal(first.lock.unlockedSinceBoot, false); assert.equal(first.restarted, true);
  assert.match(first.message, /passcode.*first unlock/i); assert.equal(first.radios.wifi, 'UNVERIFIED');
  const legacy = JSON.parse(blocked('READINESS_UNVERIFIED', 'reboot', 'iphone8').stdout).details;
  assert.equal(legacy.restarted, true); assert.equal(legacy.lock.locked, 'UNVERIFIED');
  update({ rebootLocked: false, legacyUnlocked: true });
  const unlocked = JSON.parse(blocked('READINESS_UNVERIFIED', 'reboot', 'iphone8').stdout).details;
  assert.equal(unlocked.lock.locked, false);
  assert.equal(unlocked.lock.unlockedSinceBoot, 'UNVERIFIED');
  assert.ok(!calls().some(r => r.tool === 'xcrun' && r.args[0] === 'devicectl' && r.args.includes('FAKEIOS8')));
  assert.deepEqual(calls().filter(r => r.tool === 'xcrun' && r.args.includes('reboot')).map(r => r.args),
    [['devicectl', 'device', 'reboot', '--device', 'FAKEIOS11', '--timeout', '30']]);
  assert.ok(calls().filter(r => r.tool === 'pymobiledevice3').every(r => r.args.join(' ') === 'diagnostics restart --udid FAKEIOS8'));
  assert.equal(calls().filter(r => r.tool === 'adb' && r.args.join(' ') === '-s FAKEANDROID reboot').length, 3);
});

// An old boot_completed=1, a failed probe, or a new lease cannot verify a reboot.
for (const lost of [false, true]) {
  let clock = 0, sent = 0, probes = 0;
  await assert.rejects(waitForReboot({ ios: false, now: () => clock, pause: async ms => { clock += ms; },
    dispatch: async () => { sent++; }, checkLease: () => {
      if (lost && clock >= 1000) throw Error('LEASE_CHANGED');
      return { deadline: 2500 };
    }, read: async () => ++probes === 2 ? { reachable: 'UNVERIFIED' } : { reachable: true, bootId: 'unchanged', bootCompleted: true },
    fail: kind => { throw Error(kind); } }), lost ? /LEASE_CHANGED/ : /REBOOT_UNVERIFIED/);
  assert.equal(sent, 1);
}
// A lost native reply is not permission to send a second reboot. A new boot ID is enough.
{
  let sends = 0, reads = 0;
  const result = await waitForReboot({
    read: async () => ({ reachable: true, bootId: ++reads === 1 ? 'old' : 'new', bootCompleted: true }),
    dispatch: async () => { sends++; throw Object.assign(Error('reply lost'), { kind: 'TRANSPORT' }); },
    checkLease: () => ({ deadline: 300_000 }), ios: false, now: () => 0,
    fail: (kind, message) => { throw Object.assign(Error(message), { kind }); },
  });
  assert.equal(sends, 1); assert.equal(result.restarted, true); assert.equal(result.commandReadback, 'TRANSPORT');
}
console.log('device-kit leased reboot scenarios passed');
