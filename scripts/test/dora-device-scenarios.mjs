import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runDoraLease } from '../res/dora-device.mjs';
import { leaseProfiles, profiles } from '../res/device-host.mjs';

const profile = leaseProfiles['dora-android'];
const { bundle, activity, marker, tag } = profile.fixture;
const serial = 'FAKE-DORA', model = 'Model31', sdk = 34, target = '192.0.2.16:7744';
const now = 1796389000000, fingerprint = 'a'.repeat(64);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/cl8AAAAASUVORK5CYII=', 'base64');
const res = fileURLToPath(new URL('../res/res', import.meta.url));

async function scenario(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-dora-'));
  const screenshot = path.join(root, 'dora.png'), log = path.join(root, 'dora.log');
  const calls = [];
  let generation = options.busy ? 'other-generation' : '', occupied = false, connected = false;
  let installed = !!options.present, launchAttempted = false, clock = now;
  const expires = () => now / 1000 + (options.nearExpiry ? 20 : 180);
  const add = value => { calls.push(value); };
  const listing = devices => ({ devices, total: devices.length, page: 1, page_size: 24 });
  const call = async (verb, ...args) => {
    switch (verb) {
      case 'list':
        if (args[1] === 'public') {
          assert.deepEqual(args.slice(0, -2), ['--scope', 'public', '--os', 'android', '--device-type', 'physical', '--usage', 'idle', '--connect-state', 'online', '--country', 'CN']);
          return listing(options.busy ? [] : [{ serial, model, sdk, country: 'CN', type: 1, os: 1, sessionUsage: 1 }]);
        }
        if (options.brokenReadback && generation && !calls.includes('connect')) return { devices: [], total: 1 };
        return listing(occupied ? [{ serial, sessionUsage: 2, sessionOccupier: 'test account' }] : []);
      case 'get':
        assert.equal(args[1], serial);
        return { device_info: { device: { serial, os: 1, device_type: 1, model, sdk, country: 'CN' },
          device_state: { state: 2 }, device_usage_session: { usage: generation ? 2 : 1, session_id: generation,
            ...(generation && { occupier: 'test account' }), to_release_at: expires() } } };
      case 'occupy':
        add('occupy');
        assert.deepEqual(args, ['--serial', serial, '--time-sec', '180']);
        generation = 'our-generation'; occupied = true;
        if (options.ambiguous) throw Error('no response');
        return { session_id: generation };
      case 'adb':
        add('endpoint');
        return { address: options.invalidEndpoint ? `adb connect ${target}` : target };
      case 'release':
        add('release');
        assert.equal(generation, 'our-generation');
        if (!options.failedRelease) { generation = ''; occupied = false; }
        if (options.releaseLostReply) throw Error('no response');
        return {};
      default: throw Error('unexpected Dora command');
    }
  };
  const startAdb = () => ({
    async run(args) {
      const answer = message => Buffer.from(message);
      if (args[0] === 'devices') {
        const row = connected ? `${target} device product:model transport_id:${options.transportChanged && launchAttempted ? 2 : 1}\n` : '';
        return answer(`List of devices attached\n${row}${options.nonexclusive && !connected ? 'LOCALUSB device transport_id:99\n' : ''}`);
      }
      if (args[0] === 'connect' || args[0] === 'disconnect') {
        assert.equal(args[1], target);
        add(args[0]);
        connected = args[0] === 'connect' || !!options.disconnectStuck;
        return answer('');
      }
      assert.deepEqual(args.slice(0, 2), ['-t', '1']);
      const command = args.slice(2);
      if (command[0] === 'install') {
        assert.deepEqual(command, ['install', '--user', '0', '/task/fixture.apk']);
        add('install');
        if (options.installFailed) return answer('Failure');
        installed = true;
        if (options.expired) clock = now + 181000;
        return answer('Success');
      }
      if (command[0] === 'uninstall') {
        assert.deepEqual(command, ['uninstall', bundle]);
        add('uninstall');
        if (options.uninstallFails) return answer('Failure');
        installed = false;
        return answer('Success');
      }
      if (command[0] === 'exec-out') { assert.deepEqual(command, ['exec-out', 'screencap', '-p']); add('screenshot'); return png; }
      if (command[0] === 'logcat') {
        assert.deepEqual(command, ['logcat', '-d', '--pid', '1234', '-v', 'brief', '-s', `${tag}:I`, '*:S']);
        add('logs');
        return answer(`I/Unrelated( 4321): don't publish\nI/${tag}( ${options.otherPid ? 4321 : 1234}): ${marker}\n`);
      }
      const shell = command[1]?.replaceAll("'", '');
      if (shell === 'getprop ro.serialno') return answer(options.serialMismatch ? 'OTHER' : serial);
      if (shell === 'getprop ro.product.model') return answer(model);
      if (shell === 'getprop ro.build.version.sdk') return answer(String(sdk));
      if (shell === 'am get-current-user') return answer('0');
      if (shell === 'pm list users') return answer(`Users:\n  UserInfo{0:Owner:13} running\n${options.otherUser ? '  UserInfo{10:Other:10}\n' : ''}`);
      if (shell === `pm list packages -u --user 0 ${bundle}`) return answer(installed ? `package:${bundle}` : '');
      if (shell === `pm path --user 0 ${bundle}`) return answer('package:/data/app/~~hash/test-hash/base.apk');
      if (shell === 'sha256sum /data/app/~~hash/test-hash/base.apk') {
        const wanted = options.swappedApk && launchAttempted ? 'b'.repeat(64) : fingerprint;
        return answer(`${wanted}  /data/app/~~hash/test-hash/base.apk`);
      }
      if (shell === `am start -W --user 0 -n ${bundle}/${activity}`) {
        add('launch');
        launchAttempted = true;
        if (options.leaseStolen) generation = 'other-generation';
        return answer(options.launchFails || options.swappedApk ? 'Status: error' : 'Status: ok\nTotalTime: 67\nWaitTime: 73');
      }
      if (shell === 'dumpsys window windows') {
        if (options.foreignForeground) return answer('mCurrentFocus=Window{123 u0 com.example.foreign/.Home}');
        return answer(`mCurrentFocus=Window{123 u0 ${bundle}/.MainActivity}`);
      }
      if (shell === 'dumpsys activity activities') return answer(`topResumedActivity=ActivityRecord{123 u0 ${bundle}/.MainActivity t1}`);
      if (shell === `pidof -s ${bundle}`) return answer('1234');
      throw Error('unexpected ADB command');
    },
    async close() { add('close'); return !options.adbStuck; },
  });
  try {
    const result = await runDoraLease({ profile, serial, model, sdk, seconds: 180,
      fixture: { ...profile.fixture, sha256: fingerprint, artifact: '/task/fixture.apk' }, screenshot, log }, {
      call, startAdb, now: () => clock,
      assertRunning: () => { if (options.interrupted && launchAttempted) throw Error('signal'); },
      guard: async () => { if (options.otherOwner) throw Error('owned by someone else'); },
    });
    for (const unavailable of [serial, target, 'our-generation', 'other-generation', 'test account']) {
      assert(!JSON.stringify(result).includes(unavailable), 'receipt should not encode remote identifiers');
    }
    return { result, calls, hasScreenshot: fs.existsSync(screenshot), log: fs.existsSync(log) && fs.readFileSync(log, 'utf8') };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const ok = await scenario();
assert.equal(ok.result.status, 'PASS');
assert.deepEqual(ok.calls, ['occupy', 'endpoint', 'connect', 'install', 'launch', 'screenshot', 'logs', 'uninstall', 'disconnect', 'close', 'release']);
assert.deepEqual(ok.result.cleanup, { fixture: 'absent', disconnect: 'disconnected', adb: 'stopped', release: 'generation absent', registration: 'deregistered' });
assert.deepEqual(ok.result.activityMs, { total: 67, wait: 73 });
assert(ok.hasScreenshot);
assert.equal(ok.log, `${marker}\n`);
assert(!Object.hasOwn(profiles, 'dora-android'));

for (const [option, unwanted, expectedStatus, fixtureState] of [
  ['busy', ['occupy', 'release'], 'FAILED', 'unchanged'],
  ['ambiguous', ['endpoint', 'release'], 'UNVERIFIED', 'unchanged'],
  ['brokenReadback', ['endpoint', 'release'], 'UNVERIFIED', 'unchanged'],
  ['nearExpiry', ['endpoint'], 'FAILED', 'unchanged'],
  ['invalidEndpoint', ['connect'], 'FAILED', 'unchanged'],
  ['nonexclusive', ['connect', 'install'], 'UNVERIFIED', 'unchanged'],
  ['serialMismatch', ['install', 'uninstall', 'launch'], 'FAILED', 'unchanged'],
  ['present', ['install', 'uninstall', 'launch'], 'FAILED', 'unchanged'],
  ['otherUser', ['install', 'uninstall', 'launch'], 'FAILED', 'unchanged'],
  ['otherOwner', ['install', 'uninstall', 'launch'], 'FAILED', 'unchanged'],
  ['installFailed', ['launch', 'screenshot', 'logs', 'uninstall'], 'UNVERIFIED', 'UNVERIFIED'],
  ['launchFails', ['screenshot', 'logs'], 'FAILED', 'absent'],
  ['foreignForeground', ['screenshot', 'logs'], 'FAILED', 'absent'],
  ['otherPid', [], 'FAILED', 'absent'],
  ['interrupted', ['screenshot', 'logs'], 'FAILED', 'absent'],
  ['swappedApk', ['uninstall', 'screenshot', 'logs'], 'UNVERIFIED', 'UNVERIFIED'],
  ['transportChanged', ['uninstall', 'screenshot', 'logs'], 'UNVERIFIED', 'UNVERIFIED'],
  ['leaseStolen', ['uninstall', 'screenshot', 'logs', 'release'], 'UNVERIFIED', 'UNVERIFIED'],
  ['expired', ['uninstall', 'screenshot', 'logs', 'release'], 'UNVERIFIED', 'UNVERIFIED'],
  ['uninstallFails', [], 'UNVERIFIED', 'UNVERIFIED'],
  ['disconnectStuck', [], 'UNVERIFIED', 'absent'],
  ['adbStuck', [], 'UNVERIFIED', 'absent'],
  ['failedRelease', [], 'UNVERIFIED', 'absent'],
  ['releaseLostReply', [], 'PASS', 'absent'],
]) {
  const { result, calls, log } = await scenario({ [option]: true });
  assert.equal(result.status, expectedStatus, option);
  assert.equal(result.cleanup.fixture, fixtureState, option);
  assert(unwanted.every(step => !calls.includes(step)), `${option}: unsafe step ${calls}`);
  if (calls.includes('connect')) assert(calls.indexOf('close') > calls.indexOf('disconnect'), option);
  if (calls.includes('close') && calls.includes('release')) assert(calls.indexOf('release') > calls.indexOf('close'), option);
  if (option === 'uninstallFails') assert.equal(calls.filter(call => call === 'uninstall').length, 1);
  if (option === 'otherPid') assert.equal(log, false);
  if (option === 'failedRelease') assert.equal(result.cleanup.release, 'UNVERIFIED');
  if (calls.includes('endpoint')) assert.equal(result.cleanup.registration, 'deregistered', option);
}

for (const device of ['s21', 'iphone8', 'iphone11', 'dora-android']) {
  assert.notEqual(spawnSync(res, ['device', 'uninstall', device], { encoding: 'utf8' }).status, 0);
}
assert.notEqual(spawnSync(res, ['device', 'dora-run', 's21'], { encoding: 'utf8' }).status, 0);
console.log('Dora lifecycle, provenance, cancellation and cleanup scenarios passed');
