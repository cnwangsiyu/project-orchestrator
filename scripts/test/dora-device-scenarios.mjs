import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { command, DoraError, quotaError } from '../res/dora-common.mjs';
import { createLogStream } from '../res/dora-android-log-stream.mjs';
import { requestProjectLease, serveProjectLease } from '../res/dora-project.mjs';
import { projectActions } from '../res/dora-project-actions.mjs';
import { androidInstallTimeoutFor, doraCli, phoneScript, phoneSections, runDoraLease } from '../res/dora-device.mjs';
import { androidTransferTimeoutFor, stagedPackageTimeoutFor } from '../res/dora-android-transfer.mjs';
import { leaseProfiles, profiles } from '../res/device-host.mjs';
import { answerPhoneScript, isPhoneScript } from './fixtures/dora-phone.mjs';
import { androidLauncherComponent, androidResolvedComponent } from '../res/device-platform.mjs';
// T386: TikTok exposes several MAIN/LAUNCHER entries; resolve-activity returns the chooser, query-activities lists the app's own.
assert.equal(androidResolvedComponent('priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\nandroid/com.android.internal.app.ResolverActivity\n', 'com.zhiliaoapp.musically'), null);
assert.equal(androidLauncherComponent('priority=0 preferredOrder=0\ncom.zhiliaoapp.musically/com.ss.android.ugc.aweme.splash.SplashActivity\npriority=0\ncom.zhiliaoapp.musically/.AliasLauncher\n', 'com.zhiliaoapp.musically'),
  'com.zhiliaoapp.musically/com.ss.android.ugc.aweme.splash.SplashActivity');
assert.equal(androidLauncherComponent('com.other.app/.Main\n', 'com.zhiliaoapp.musically'), null);

// Large APKs over private ADB get a size-scaled install timeout (T386: a ~300 MB APK timed out at a fixed 35 s).
assert.equal(androidInstallTimeoutFor(0), 60_000);
assert.equal(androidInstallTimeoutFor(300 * 2 ** 20), 360_000);
assert.equal(androidInstallTimeoutFor(5 * 2 ** 30), 20 * 60_000);
// Build 7 reached the old 815 s ceiling before PM was dispatched.
assert.equal(androidInstallTimeoutFor(791_014_205), 815_000);
assert.equal(androidTransferTimeoutFor(791_014_205), 1_079_250);
assert.equal(androidTransferTimeoutFor(5 * 2 ** 30), 20 * 60_000);

assert.equal(stagedPackageTimeoutFor(709_527_522), 398_500);
assert.equal(stagedPackageTimeoutFor(2 * 2 ** 30), 600_000);

const profile = leaseProfiles['dora-android'];
const { bundle, activity, marker, tag } = profile.fixture;
const serial = 'FAKE-DORA', model = 'Model31', sdk = 34, target = '192.0.2.16:7744';
const now = 1796389000000, fingerprint = 'a'.repeat(64);
const coverage = 'sdk-instrumented-matching-approved';
const coverageEvidence = { reference: { sha256: 'b'.repeat(64), bitsJobId: 'fixture-job' },
  instrumented: [{ file: 'lib/arm64-v8a/libSdk.so', sha256: fingerprint, referenceSha256: fingerprint }] };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/cl8AAAAASUVORK5CYII=', 'base64');
const res = fileURLToPath(new URL('../res/res', import.meta.url));

async function scenario(options = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-dora-')));
  const screenshot = path.join(root, 'dora.png'), log = path.join(root, 'dora.log');
  const calls = [], fixtureReads = [], profileReads = [];
  const largeBytes = 16 * 2 ** 20 + 1, largeApk = path.join(root, 'large.apk');
  let stageDir, stagePresent = false, pushedBytes = 0;
  const manufacturer = Object.hasOwn(options, 'manufacturer') ? options.manufacturer : 'samsung';
  const deviceSdk = options.legacyInventory ? 32 : options.sdk ?? sdk;
  const deviceModel = options.model ?? model;
  const owner = { id: 0, name: 'Private Owner', type: 'full.SYSTEM', flags: 'PRIMARY|ADMIN|INITIALIZED|FULL|SYSTEM' };
  const additional = {
    clone: { id: 999, name: 'Private Clone', type: 'profile.CLONE', flags: 'INITIALIZED|400000' },
    managed: { id: 10, name: 'Private Work', type: 'profile.MANAGED', flags: 'MANAGED_PROFILE|PROFILE' },
    flaggedClone: { id: 999, name: 'Private Clone', type: 'unrecognized', flags: 'DUAL_APP|1010' },
    full: { id: 10, name: 'Private Human', type: 'full.SECONDARY', flags: 'FULL|INITIALIZED' },
    misleading: { id: 999, name: 'Private Clone, type=profile.CLONE', type: 'full.SECONDARY', flags: 'FULL|CLONE' },
    unknown: { id: 999, name: 'Private Clone', type: 'unrecognized', flags: 'INITIALIZED' },
  }[options.user];
  const users = additional ? [owner, additional] : [owner];
  const userList = () => `${users.length + (options.badInventory ? 1 : 0)} users:\n\n` + users.map(({ id, name, type, flags }, index) =>
    `${index}: id=${id}, name=${name}${options.legacyInventory ? '' : `, type=${type}`}, flags=${flags}${id === 0 ? ' (running) (current)' : ' (parentId=0)'}`).join('\n')
    + (options.badInventory ? '\nUnparsed Private Account' : '');
  let generation = options.resume ? 'our-generation' : options.busy ? 'other-generation' : '', occupied = !!options.resume, connected = false;
  let installed = !!options.present, profileInstalled = !!options.profileBefore, launchAttempted = false, clock = now;
  let screenOn = !options.screenOff, logSize = 261777;
  let expiry = now / 1000 + (options.nearExpiry ? 20 : options.projectLease ? 480 : 180);
  const expires = () => expiry;
  const second = 'org.example.second';
  let secondInstalled = false, streamOut;
  const streamClock = '1796389000.000000000';
  const streamRow = (suffix, uid, pid, tag, msg) => streamOut?.('stdout', Buffer.from(`1796389000.${suffix} ${uid} ${pid} ${pid} I ${tag}: ${msg}\n`));
  const duration = options.duration ?? (options.projectLease ? 480 : 180);
  if (options.duration) expiry = now / 1000 + options.duration;
  const healthEvents = [];
  const add = value => { calls.push(value); };
  const listing = devices => ({ devices, total: devices.length, page: 1, page_size: 24 });
  const call = async (verb, ...args) => {
    switch (verb) {
      case 'list':
        if (args[1] === 'public') {
          assert.deepEqual(args.slice(0, -2), ['--scope', 'public', '--os', 'android', '--device-type', 'physical', '--usage', 'idle', '--connect-state', 'online', '--country', 'CN']);
          return listing(options.busy ? [] : [{ serial, model: deviceModel, manufacturer, sdk: deviceSdk, country: 'CN', idc: 'fixture', type: 1, os: 1, sessionUsage: 1 }]);
        }
        if (options.brokenReadback && generation && !calls.includes('connect')) return { devices: [], total: 1 };
        return listing(occupied ? [{ serial, sessionUsage: 2, sessionOccupier: 'test account' }] : []);
      case 'get':
        assert.equal(args[1], serial);
        return { device_info: { device: { serial, idc: options.idcMoved ? 'fixture-moved' : 'fixture', os: 1, device_type: 1, model: deviceModel, sdk: deviceSdk, country: 'CN' },
          device_state: { state: 2 }, device_usage_session: { usage: generation ? 2 : 1, session_id: generation,
            ...(generation && { occupier: 'test account' }), to_release_at: expires() } } };
      case 'occupy':
        add('occupy');
        if (options.quota) throw quotaError(10, 10);
        if (options.neverOccupied) throw Error('occupy did not reach provider');
        assert.deepEqual(args, ['--serial', serial, '--time-sec', String(duration)]);
        generation = 'our-generation'; occupied = true;
        if (options.ambiguous) throw Error('no response');
        return { session_id: generation };
      case 'adb':
        add('endpoint');
        return { address: options.invalidEndpoint ? `adb connect ${target}` : target };
      case 'renew':
        add('renew');
        assert.deepEqual(args, ['--serial', serial, '--time-sec', '60']);
        expiry += 60;
        if (options.lostOnRenew) generation = 'other-generation';
        if (options.renewLostReply) throw Error('unverified reply');
        return {};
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
    async run(args, _timeout, { packageReply = false, stream } = {}) {
      const answer = message => Buffer.from(message);
      const reply = ({ stdout = 'Success', stderr = '', code = 0, timeout = false } = {}) => {
        assert(packageReply, 'package commands must request status and both streams');
        if (timeout) throw Object.assign(Error('private ADB: timed out'), { code: 'TIMEOUT' });
        return { code, output: answer(stdout), stderr: answer(stderr) };
      };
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
      if (isPhoneScript(command)) return answerPhoneScript(command[1], (single, exec) =>
        this.run(['-t', '1', ...(exec ? ['exec-out', ...single.split(' ')] : ['shell', single])], 12_000));
      if (options.projectLease && command[0] === 'install' && command.at(-1) === '/task/second.apk') {
        assert.deepEqual(command, ['install', '-g', '--user', '0', '/task/second.apk']);
        add('installSecond');
        secondInstalled = true;
        return reply();
      }
      if (command[0] === 'install') {
        assert(!options.large, 'large installs must never use direct ADB install');
        assert.deepEqual(command, ['install', ...(options.projectLease ? ['-g'] : []), '--user', '0', '/task/fixture.apk']);
        add('install');
        installed = !options.absentAfterInstall;
        if (options.profileAfterInstall) profileInstalled = true;
        if (options.expired) clock = now + 181000;
        return reply(options.installReply);
      }
      if (command[0] === 'exec-out') { assert.deepEqual(command, ['exec-out', 'screencap', '-p']); add('screenshot'); return options.page?.(command) ?? png; }
      if (options.buffer && command[1]?.startsWith("printf 'getLogSize 0")) {
        return reply({ stdout: options.buffer === 'no-read' ? '' : String(logSize) });
      }
      if (options.buffer && command[0] === 'logcat' && command[3] === '-G') {
        assert.deepEqual(command.slice(0, 4), ['logcat', '-b', 'main', '-G']);
        const size = Number(command[4]);
        add(`ring:${size}`);
        if (options.buffer === 'denied' || options.buffer === 'restore-fails' && size === 261777) return reply({ code: 1 });
        logSize = size;
        return reply({ stdout: '' });
      }
      if (stream) {
        assert(packageReply && stream.leaseLong && _timeout > expiry * 1000 - clock);
        assert.deepEqual(command.slice(0, 5), ['logcat', '-b', 'all', '-T', streamClock]);
        assert(!command.some(arg => /^--(?:uid|pid)|^-d$/.test(arg)));
        add('stream-spawn');
        streamOut = stream.onOutput;
        return new Promise((resolve, reject) => stream.signal.addEventListener('abort', () => {
          add('stream-abort');
          reject(Object.assign(new DoraError('cancelled'), { code: 'ABORTED' }));
        }, { once: true }));
      }
      if (command[0] === 'logcat') {
        assert.deepEqual(command, ['logcat', '-d', '--pid', '1234', '-v', 'brief', '-s', `${tag}:I`, '*:S']);
        add('logs');
        return answer(`I/Unrelated( 4321): don't publish\nI/${tag}( ${options.otherPid ? 4321 : 1234}): ${marker}\n`);
      }
      const boundedDump = command[1]?.startsWith("'dumpsys' '-t' '5' ");
      if (boundedDump) assert.equal(_timeout, 12_000);
      const shell = command[1]?.replaceAll("'", '').replace(/^dumpsys -t 5 /, 'dumpsys ');
      const page = await options.page?.(command, shell);
      if (options.stolen) generation = 'other-generation';
      if (page !== undefined) return packageReply ? reply({ stdout: page }) : answer(page);
      if (options.stream && shell === 'date +%s.%N') return answer(streamClock);
      if (options.stream && shell?.startsWith('log -p i -t ResDoraLogcat ')) {
        const value = shell.split(' ').at(-1), start = value.endsWith(':start');
        assert.match(value, /^[a-f0-9-]{36}:(?:start|stop)$/);
        add(start ? 'stream-start-marker' : 'stream-stop-marker');
        if (options.stream === 'start-fails') return reply({ code: 1 });
        streamRow(start ? '000010' : '000050', 'shell', 4000, 'ResDoraLogcat', value);
        return reply();
      }
      if (options.large) {
        if (command[0] === 'push') {
          assert(stagePresent && command[3].startsWith(`${stageDir}/part.`));
          assert.equal(command[1], '-Z');
          add('pushPart');
          pushedBytes += fs.statSync(command[2]).size;
          if (options.pushFails && command[3].endsWith('part.00')) {
            throw Object.assign(new DoraError('private ADB: timed out'), { code: 'TIMEOUT' });
          }
          return answer('pushed');
        }
        if (shell?.startsWith('if [ ! -e /data/local/tmp/res-dora-apk-')) return answer(stagePresent ? '' : 'absent');
        if (shell === `mkdir -m 700 -- ${stageDir}`) { add('mkdirStage'); stagePresent = true; return answer(''); }
        if (shell?.startsWith('umask 077; cat')) {
          assert.equal(pushedBytes, largeBytes);
          add('assembleStage'); return answer('');
        }
        if (shell === `sha256sum ${stageDir}/app.apk`) {
          if (options.appearedDuringTransfer) installed = true;
          add('hashStage'); return answer(`${options.stageHashMismatch ? 'b'.repeat(64) : fingerprint}  ${stageDir}/app.apk`);
        }
        if (shell?.startsWith(`rm -f -- ${stageDir}/part.00`)) {
          assert(shell.split(' ').slice(3).every(file => file.startsWith(`${stageDir}/`)));
          return answer('');
        }
        if (shell === `test -d ${stageDir} && test ! -L ${stageDir}`) { assert(stagePresent); return answer(''); }
        if (shell === `rmdir -- ${stageDir}`) {
          if (options.stageCleanupFails) throw new DoraError('staging directory could not be removed');
          add('removeStage'); stagePresent = false; return answer('');
        }
        if (shell === `pm install -g --user 0 ${stageDir}/app.apk`) {
          assert(stagePresent);
          assert.equal(_timeout, stagedPackageTimeoutFor(largeBytes));
          add('pmInstall');
          installed = !options.absentAfterInstall;
          return reply(options.installReply);
        }
      }
      if (shell === 'getprop ro.serialno') return answer(options.serialMismatch ? 'OTHER' : serial);
      if (shell === 'getprop ro.product.model') return answer(deviceModel);
      if (shell === 'getprop ro.build.version.sdk') return answer(String(deviceSdk));
      if (shell === 'am get-current-user') return answer(options.inactiveOwner || (options.userChangedAfterWake && calls.includes('wake')) ? '10' : '0');
      if (shell === 'cmd lock_settings get-disabled --user 0') {
        add('lockscreenRead');
        if (options.lockscreenReadFails) throw Error('PRIVATE_DEVICE_DETAIL');
        return answer(options.lockscreenDisabled ?? 'true');
      }
      if (shell === 'cmd user list -v --all') return answer(userList());
      if (options.projectLease && shell === `pm list packages -u --user 0 ${second}`) {
        return answer(secondInstalled ? `package:${second}` : '');
      }
      if (options.projectLease && shell === `pm uninstall --user 0 ${second}`) {
        add('uninstallSecond');
        secondInstalled = false;
        return reply();
      }
      if (options.projectLease && shell === `pm path --user 0 ${second}`) return answer('package:/data/app/~~hash/second-hash/base.apk');
      if (options.projectLease && shell === 'sha256sum /data/app/~~hash/second-hash/base.apk') {
        return answer(`${'d'.repeat(64)}  /data/app/~~hash/second-hash/base.apk`);
      }
      if (shell === `pm list packages -u --user 0 ${bundle}`) {
        fixtureReads.push(installed ? 'present' : 'absent');
        return answer(installed ? `package:${bundle}` : '');
      }
      if (additional && shell === `pm list packages -u --user ${additional.id} ${bundle}`) {
        profileReads.push(`known:${profileInstalled}`);
        return answer(profileInstalled ? `package:${bundle}` : '');
      }
      if (shell === `dumpsys package ${bundle}`) {
        profileReads.push(`installed:${profileInstalled}`);
        const rows = (options.missingProfileState ? [owner] : users).map(({ id }) =>
          `    User ${id}: ceDataInode=1 installed=${id === 0 ? installed : profileInstalled} hidden=${id !== 0 && profileInstalled}`);
        return answer(`Packages:\n  Package [${bundle}] (deadbeef):\n${rows.join('\n')}`);
      }
      if (shell === `pm uninstall --user 0 ${bundle}`) {
        add('uninstall');
        if (options.uninstallFails) return reply({ stdout: '', stderr: 'Failure [DELETE_FAILED_INTERNAL_ERROR: PRIVATE_DEVICE_DETAIL]', code: 1 });
        if (!options.uninstallRetained) installed = false;
        if (options.profileAfterUninstall) profileInstalled = true;
        return reply(options.uninstallReply);
      }
      if (shell === `pm path --user 0 ${bundle}`) return answer('package:/data/app/~~hash/test-hash/base.apk');
      if (shell === 'sha256sum /data/app/~~hash/test-hash/base.apk') {
        fixtureReads.push('hash');
        const wanted = options.installReadbackMismatch || (options.swappedApk && launchAttempted) ? 'b'.repeat(64) : fingerprint;
        return answer(`${wanted}  /data/app/~~hash/test-hash/base.apk`);
      }
      if (shell === `am start -W --user 0 -n ${bundle}/${activity}`) {
        add('launch');
        launchAttempted = true;
        if (options.leaseStolen) generation = 'other-generation';
        const status = options.launchFails || options.swappedApk ? 'Status: error' : 'Status: ok\nTotalTime: 67\nWaitTime: 73';
        return packageReply ? reply({ stdout: status }) : answer(status);
      }
      if (shell === 'input keyevent KEYCODE_WAKEUP') {
        add('wake');
        if (!options.wakeFails) screenOn = true;
        return answer('');
      }
      if (shell === 'input keyevent KEYCODE_SLEEP') {
        add('sleep');
        if (!options.sleepFails) screenOn = false;
        return answer('');
      }
      if (shell === 'dumpsys power') {
        assert(boundedDump);
        if (options.powerTimeout) throw Object.assign(Error('PRIVATE_DEVICE_DETAIL'), { code: 'TIMEOUT' });
        return answer(`mWakefulness=${screenOn ? 'Awake' : 'Asleep'}\nDisplay Power: state=${screenOn ? 'ON' : 'OFF'}`);
      }
      if (shell === 'dumpsys window policy') {
        assert(boundedDump);
        if (options.leaseStolenBeforeWake) generation = 'other-generation';
        if (options.pixelPolicy) return answer(`WINDOW MANAGER POLICY STATE (dumpsys window policy)
    KeyguardServiceDelegate
      showing=${!!options.locked}
      secure=${!!options.secure}
      systemIsReady=true
      currentUser=-10000
      KeyguardStateMonitor
        mIsShowing=${options.monitorShowing ?? 'false'}
        mSimSecure=${options.monitorSimSecure ?? 'false'}
        mCurrentUserId=${options.monitorUser ?? '0'}
${options.duplicateMonitorUser ? '        mCurrentUserId=10\n' : ''}    Automation section
      mCurrentUserId=0`);
        return answer('Private Account\nKeyguardServiceDelegate:\n  showing=' + !!options.locked
          + (options.unknownSecure ? '' : '\n  secure=' + !!options.secure)
          + (options.noPolicyUser ? '' : '\n  currentUser=' + (options.keyguardOtherUser ? 10 : 0)));
      }
      if (shell === 'dumpsys window displays') {
        assert(boundedDump);
        if (options.windowTimeout) throw Object.assign(Error('PRIVATE_DEVICE_DETAIL'), { code: 'TIMEOUT' });
        if (options.dumpTimeout) return answer('DUMP TIMEOUT\nPRIVATE_DEVICE_DETAIL');
        if (options.foreignForeground) return answer('mCurrentFocus=Window{123 u0 com.example.foreign/.Home}');
        if (options.nullFocus) return answer('mCurrentFocus=null\nmFocusedApp=null');
        if (options.focusedApp) return answer(`mCurrentFocus=null\nmFocusedApp=ActivityRecord{123 u0 ${bundle}/.MainActivity t1}`);
        if (options.secondaryDisplay) return answer(`mTopFocusedDisplayId=2\nmCurrentFocus=Window{123 u0 ${bundle}/.MainActivity}`);
        return answer(`mCurrentFocus=Window{123 u${options.focusOtherUser ? 10 : 0} ${bundle}/.MainActivity}\nPrivate Window Title`);
      }
      if (shell === 'dumpsys activity activities') {
        assert(boundedDump);
        if (options.activityTimeout) throw Object.assign(Error('PRIVATE_DEVICE_DETAIL'), { code: 'TIMEOUT' });
        if (options.noResumed) return answer('topResumedActivity=null');
        return answer(`${options.legacyResumed ? 'mResumedActivity' : 'topResumedActivity'}=ActivityRecord{123 u0 ${bundle}/.MainActivity t1}\nPrivate Activity Extras`);
      }
      if (shell === `pidof -s ${bundle}`) return answer('1234');
      throw Error('unexpected ADB command');
    },
    async close() { add('close'); return !options.adbStuck; },
  });
  try {
    if (options.large) {
      fs.writeFileSync(largeApk, '');
      fs.truncateSync(largeApk, largeBytes);
    }
    const session = options.projectLease || options.recovery ? {
      resume: options.resume ? 'our-generation' : undefined, idc: 'fixture',
      inventoryDrift: options.inventoryDrift,
      checkCandidate: row => assert.equal(row.serial, serial), guard: async () => {},
      recordInstallHealth: event => { assert(['success', 'timeout'].includes(event.outcome)); healthEvents.push(event); },
      recordStage: dir => { stageDir = dir; add('journalStage'); },
      recordInstall: ({ bundle: app, sha256 }) => {
        if (options.checkJournal) {
          assert.equal(sha256, app === bundle ? fingerprint : 'd'.repeat(64));
          add(app === bundle ? 'journal' : 'journalSecond');
        }
      },
      serve: async ops => {
        assert.equal(ops.idc, 'fixture');
        assert.deepEqual(ops.inventoryDrift, options.inventoryDrift);
        if (options.recovery) { await ops.recover([{ bundle, sha256: fingerprint }]); return; }
        await ops.install({ bundle, sha256: fingerprint, artifact: options.large ? largeApk : '/task/fixture.apk',
          ...(options.coverage && { coverage, coverageEvidence }), ...(options.markerException && { markerException: 'C-marker-fixture' }) },
          options.markerException ? async () => add('markerCardRechecked') : undefined);
        await ops.verify(bundle);
        if (options.control) return options.control(ops);
        if (options.stream) {
          const started = await ops.startLogStream({ bundle, uid: '10234', dir: root });
          assert.equal(started.readyEpoch, '1796389000.000010');
          assert(!fs.existsSync(started.log), 'no raw output on disk while streaming');
          await ops.device(['shell', `'am' 'start' '-W' '--user' '0' '-n' '${bundle}/${activity}'`], 6000, { operation: true });
          streamOut('stdout', Buffer.from('--------- beginning of system\n'));
          streamRow('000020', 1000, 600, 'ActivityManager', `Start proc 1234:${bundle}/u0a234 for activity`);
          streamRow('000030', 'u0_a234', 1240, 'Fixture', 'app marker');
          await ops.device(['exec-out', 'screencap', '-p'], 6000, { operation: true });
          streamOut('stdout', Buffer.from('--------- beginning of crash\n'));
          streamRow('000040', 1001, 1241, 'AndroidRuntime', 'renderer marker');
          if (options.stream === 'explicit') {
            await ops.renew(60);
            const stopped = await ops.stopLogStream('requested');
            assert.equal(stopped.captureStatus, 'COMPLETE');
          } else if (options.stream === 'expiry') {
            const ready = Promise.withResolvers();
            const controller = serveProjectLease({ socketFile: `/tmp/res-dora-expiry-${randomUUID()}.sock`, context: {}, ops,
              assertRunning() {}, execute() { assert.fail('Unexpected action'); }, publish: ready.resolve });
            await ready.promise;
            clock = expiry * 1000 - ops.reserve() + 1;
            await controller;
          }
          return;
        }
        if (options.buffer) {
          const status = await ops.resizeMainLog();
          assert.equal(status, options.buffer === 'no-read' ? 'UNAVAILABLE' : options.buffer === 'denied' ? 'UNCHANGED' : 'ENLARGED');
          if (options.buffer === 'interrupted') throw Error('owner stopped after resize');
          if (options.buffer !== 'restore-fails') await ops.restoreMainLog();
          return;
        }
        if (options.markerException) {
          assert(ops.hasMarkerException());
          await ops.prepareScreen({ wake: false });
          return;
        }
        if (options.large) return;
        await ops.install({ bundle: second, sha256: 'd'.repeat(64), artifact: '/task/second.apk' });
        if (options.leaseStolen) {
          await ops.device(['shell', `'am' 'start' '-W' '--user' '0' '-n' '${bundle}/${activity}'`], 6000, { operation: true });
          assert.fail('operation returned after losing generation');
        }
        if (options.duration) { assert.equal(ops.deadline() - clock, options.duration * 1000); return; }
        const prior = ops.deadline();
        await ops.renew(60);
        add('renewVerified');
        assert.equal(ops.deadline() - prior, 60_000);
      },
    } : undefined;
    const result = await runDoraLease({ profile, serial, model: deviceModel, sdk: deviceSdk, seconds: duration, session,
      fixture: { ...profile.fixture, sha256: fingerprint, artifact: '/task/fixture.apk' }, screenshot, log, allowedVendor: options.allowedVendor }, {
      call, startAdb, now: () => clock,
      assertRunning: () => { if (options.interrupted && launchAttempted) throw Error('signal'); },
      guard: async () => { if (options.otherOwner) throw Error('owned by someone else'); },
      authorize: async () => { if (options.revokedApproval) throw new DoraError('card no longer approves this install'); },
    });
    assert.equal(result.serial, serial);
    assert.equal(result.model, deviceModel);
    assert.equal(result.sdk, deviceSdk);
    for (const unavailable of [target, 'our-generation', 'other-generation', 'test account', 'Private Owner', 'Private Clone', 'Private Work', 'Private Human', 'Private Account', 'Private Window Title', 'Private Activity Extras', 'PRIVATE_DEVICE_DETAIL']) {
      assert(!JSON.stringify(result).includes(unavailable), 'receipt should not encode remote identifiers or raw replies');
    }
    const streamFiles = fs.readdirSync(root).filter(file => /^dora-logcat-.*\.log$/.test(file));
    const streamLog = streamFiles.length && fs.readFileSync(path.join(root, streamFiles[0]), 'utf8');
    return { result, calls, healthEvents, fixtureReads, profileReads, streamLog, hasScreenshot: fs.existsSync(screenshot), log: fs.existsSync(log) && fs.readFileSync(log, 'utf8') };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const revoked = await scenario({ revokedApproval: true });
assert.equal(revoked.result.status, 'FAILED');
assert.match(revoked.result.failure, /card no longer approves this install/);
assert.equal(revoked.result.outcomes.install, 'NOT_DISPATCHED');
assert.equal(revoked.result.cleanup.release, 'generation absent');
assert(!revoked.calls.some(step => ['install', 'uninstall', 'launch'].includes(step)));

const inventoryDrift = { scope: 'public', attempts: 3, pageRetries: 4, restarts: 2, incomplete: true };
const project = await scenario({ projectLease: true, renewLostReply: true, inventoryDrift });
assert.equal(project.result.status, 'PASS');
assert.deepEqual(project.result.inventoryDrift, inventoryDrift);
assert.deepEqual(project.calls, ['occupy', 'endpoint', 'connect', 'install', 'installSecond', 'renew', 'renewVerified',
  'uninstallSecond', 'uninstall', 'disconnect', 'close', 'release']);
assert.deepEqual(project.result.packages.map(row => row.cleanup), ['ABSENCE_VERIFIED', 'ABSENCE_VERIFIED']);
assert.equal(project.result.cleanup.release, 'generation absent');
for (const [buffer, cleanup, changes] of [
  ['allowed', 'restored', ['ring:4194304', 'ring:261777']],
  ['interrupted', 'restored', ['ring:4194304', 'ring:261777']],
  ['denied', 'unchanged', ['ring:4194304']],
  ['no-read', undefined, []],
  ['restore-fails', 'UNVERIFIED', ['ring:4194304', 'ring:261777']],
]) {
  const run = await scenario({ projectLease: true, buffer });
  assert.equal(run.result.cleanup.logcatBuffer, cleanup, buffer);
  assert.deepEqual(run.calls.filter(step => step.startsWith('ring:')), changes, buffer);
  assert.equal(run.result.status, buffer === 'interrupted' ? 'FAILED' : buffer === 'restore-fails' ? 'UNVERIFIED' : 'PASS', buffer);
  assert.equal(run.result.cleanup.release, 'generation absent', buffer);
}

for (const stream of ['explicit', 'release', 'expiry']) {
  const run = await scenario({ projectLease: true, stream });
  assert.equal(run.result.status, 'PASS');
  assert.equal(run.result.cleanup.release, 'generation absent');
  assert.equal(run.result.cleanup.logStream, 'stopped and masked');
  assert.equal(run.result.logStream.reason, stream === 'explicit' ? 'requested' : 'lease-close');
  assert.equal(run.result.logStream.captureStatus, 'COMPLETE');
  assert.equal(run.result.logStream.endEpoch, '1796389000.000050');
  assert.deepEqual(run.result.logStream.pidsSeen, [1234, 1240]);
  assert.equal(run.result.logStream.lineCount, 7);
  assert.match(run.streamLog, /beginning of system[\s\S]*app marker[\s\S]*beginning of crash[\s\S]*renderer marker/);
  assert.deepEqual(run.calls.filter(step => /stream|launch|screenshot|uninstall|release/.test(step)), [
    'stream-spawn', 'stream-start-marker', 'launch', 'screenshot', 'stream-stop-marker', 'stream-abort', 'uninstall', 'release',
  ]);
}

// Several reads in one remote shell: every section survives a real shell, and a cut-off reply is refused.
for (const PATH of ['/usr/bin:/bin', '/bin']) { // The second has no gzip.
  const commands = [['open', "printf 'no newline'"], ['binary', "printf '\\000\\377\\n'"], ['failed', '(echo hidden >&2; exit 7)'],
    ['forged', "printf '\\nother-mark 0 1.0\\n'"], ['path', "p=$(printf 'package:/a b'); r=$?; printf '%s\\n' \"$p\"; (exit $r)"], ['use', 'printf %s "${p#package:}"']];
  const reply = spawnSync('/bin/sh', ['-c', phoneScript('mark-1', commands)], { env: { PATH } });
  const sections = phoneSections(reply.stdout, 'mark-1', commands);
  assert.deepEqual(Object.entries(sections).map(([name, { output, code }]) => [name, output.toString('latin1'), code]), [
    ['open', 'no newline', 0], ['binary', '\0\xff\n', 0], ['failed', '', 7], ['forged', '\nother-mark 0 1.0\n', 0], ['path', 'package:/a b\n', 0], ['use', '/a b', 0]]);
  assert.equal(phoneSections(reply.stdout.subarray(0, -9), 'mark-1', commands), undefined);
  assert.equal(phoneSections(reply.stdout, 'mark-2', commands), undefined);
}

// T494: taps on a real controller, real foreground checks and a fake phone.
{
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dora-tap-page-')));
  const context = { by: 'holder', project: 'project', task: 'task', generation: 'f'.repeat(32) };
  const windows = { entry: [`${bundle}/.EntryActivity`, 'a1'], settings: [`${bundle}/.SettingsActivity`, 'b2'],
    foreign: ['com.example.foreign/.Home', 'c3'], permission: ['com.android.permissioncontroller/.GrantPermissionsActivity', 'd4'] };
  const tree = `<?xml version='1.0'?><hierarchy rotation="0"><node package="${bundle}" class="android.widget.FrameLayout" bounds="[0,0][300,600]" enabled="true">`
    + `<node package="${bundle}" class="android.widget.Button" text="RECORD" bounds="[30,30][100,100]" enabled="true" clickable="true" password="false"/></node></hierarchy>\nUI hierchary dumped to: /dev/tty\n`;
  const noise = 'Private leading noise\n' + tree;
  const open = async extra => {
    const state = { page: 'entry', opens: 'settings', taps: 0, dumps: [], reads: 0, unfocused: 0 };
    const ready = Promise.withResolvers(), finalized = Promise.withResolvers();
    const socketFile = `/tmp/res-dora-tap-${randomUUID()}.sock`;
    const options = { projectLease: true, page(command, shell) {
      if (command[0] === 'exec-out') return state.brokenScreen ? Buffer.from('not a PNG') : undefined;
      if (command[1] === '-tt') { state.reads++; return state.dumps.shift() ?? tree; }
      if (options.geometry && shell === 'dumpsys window windows') {
        const [component, id] = windows[state.page], [owner] = component.split('/');
        const row = (index, name, pkg, type) => `  Window #${index} Window{${name}}:\n    mDisplayId=0\n    mOwnerUid=10123 package=${pkg}\n    mAttrs={ty=${type}}\n    Frames: frame=[0,0][300,600]\n    isVisible=true\n`;
        const list = 'WINDOW MANAGER WINDOWS (dumpsys window windows)\n' + (state.cover ? row(0, 'ee u0 Overlay', 'com.example.overlay', 'APPLICATION_OVERLAY') : '')
          + row(state.cover ? 1 : 0, `${id} u0 ${component}`, owner, 'BASE_APPLICATION') + '  mTopFocusedDisplayId=0';
        const change = state.duringWindows?.(options);
        return change?.then ? change.then(() => list) : list;
      }
      const [component, id] = windows[state.page];
      if (options.geometry && shell === 'dumpsys window displays') {
        return `WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)\n  Display: mDisplayId=0\n  mCurrentFocus=Window{${id} u0 ${component}}\n  InsetsState\n`
          + '    mDisplayFrame=Rect(0, 0 - 300, 600)\n      InsetsSource id=1 type=statusBars frame=[0,0][300,12] visible=true flags=[]';
      }
      if (shell === 'dumpsys window displays') return state.unfocused-- > 0 ? 'mCurrentFocus=null\nmFocusedApp=null' : `mCurrentFocus=Window{${id} u0 ${component}}`;
      if (shell === 'dumpsys activity activities') return `topResumedActivity=ActivityRecord{123 u0 ${component} t1}`;
      if (shell?.startsWith('input ')) {
        state.taps++;
        state.page = state.opens;
        state.onInput?.(options);
        state.dumps = state.dumpsAfter ?? [];
        if (state.lostReply) throw Object.assign(new DoraError('private ADB: timed out'), { code: 'TIMEOUT' });
        return '';
      }
    }, async control(ops) {
      const execute = projectActions({ profile, context, board: dir, dir, ops, ...(!options.geometry && { ui: { uiPoint: async () => null } }) });
      return serveProjectLease({ socketFile, context, ops, execute, assertRunning() {}, publish: ready.resolve, finalized: finalized.promise });
    }, ...extra };
    const done = scenario(options);
    void done.then(run => finalized.resolve(run.result), ready.reject);
    await ready.promise;
    const request = (verb, opts = {}) => requestProjectLease(socketFile, { context, options: { verb, generation: context.generation, ...opts } });
    const act = (verb, opts, changes = {}) => {
      Object.assign(state, { page: 'entry', opens: 'settings', dumps: [], dumpsAfter: undefined, reads: 0, taps: 0, unfocused: 0, brokenScreen: false, lostReply: false, cover: false, duringWindows: undefined }, changes);
      return request(verb, { bundle, ...opts });
    };
    return { state, request, act, done, options };
  };
  const byText = { 'element-text': 'RECORD' }, byPoint = { x: '65', y: '65' };
  const kept = (reply, inputStatus) => {
    assert.equal(reply.status, 'FAILED');
    assert.equal(reply.inputStatus, inputStatus);
    assert.equal(reply.leaseState, 'KEPT');
    assert(!JSON.stringify(reply).includes('Private leading noise'));
    return reply.failureDetails;
  };
  try {
    const lease = await open({ stream: 'start-fails' });
    const { state, act, request } = lease;
    // S23: the button opens another activity of the same app, with a moment of no focus.
    const newPage = await act('tap', byText, { onInput() { state.unfocused = 1; } });
    assert.equal(newPage.status, 'PASS', newPage.failure);
    assert.deepEqual([newPage.inputStatus, newPage.window, newPage.windowChanged, state.taps], ['SENT', 'b2', true, 1]);
    assert.deepEqual(fs.readFileSync(newPage.capture.out), png);
    state.onInput = undefined;
    const samePage = await act('tap', byText, { opens: 'entry' });
    assert.deepEqual([samePage.status, samePage.window, samePage.windowChanged], ['PASS', 'a1', false]);
    for (const [verb, opts] of [['tap', byPoint], ['swipe', { 'from-x': '1', 'from-y': '9', 'to-x': '1', 'to-y': '2' }]]) {
      const moved = await act(verb, opts);
      assert.deepEqual([moved.status, moved.inputStatus, moved.windowChanged], ['PASS', 'SENT', true]);
    }
    // S25: the prompt check before a coordinate tap cannot be parsed. It is read twice and nothing is sent.
    const unread = kept(await act('tap', byPoint, { dumps: [noise, noise, noise] }), 'NOT_SENT');
    assert.deepEqual([state.reads, state.taps], [2, 0]);
    assert.equal(unread.stage, 'ui-parse');
    assert.equal(unread.leadingBytes, 'Private leading noise\n'.length);
    const recovered = await act('tap', byPoint, { dumps: [noise], dumpsAfter: [noise] });
    assert.deepEqual([recovered.status, state.reads, state.taps], ['PASS', 4, 1]);
    kept(await act('tap', byPoint, { dumpsAfter: [noise, noise, noise] }), 'SENT');
    assert.deepEqual([state.reads, state.taps], [3, 1]);
    assert(fs.existsSync(kept(await act('tap', byText, { dumpsAfter: [noise, noise] }), 'SENT').capture.out));
    for (const selector of [byText, byPoint]) {
      const foreign = kept(await act('tap', selector, { opens: 'foreign' }), 'SENT');
      assert.equal(foreign.outcome, 'OTHER_APP_WINDOW');
      assert.equal(foreign.focusedWindow.packageName, 'com.example.foreign');
      const dialog = kept(await act('tap', selector, { opens: 'permission' }), 'SENT');
      assert.deepEqual([dialog.outcome, dialog.focusedWindow.dialog], ['SYSTEM_DIALOG', 'RUNTIME_PERMISSION']);
      assert.equal(kept(await act('tap', selector, { page: 'foreign' }), 'NOT_SENT').outcome, 'OTHER_APP_WINDOW');
      assert.equal(state.taps, 0, 'a foreign window before the tap is still refused');
    }
    kept(await act('tap', byText, { lostReply: true }), 'UNKNOWN');
    assert.equal(state.taps, 1, 'an input whose reply was lost is never sent again');
    kept(await act('tap', byText, { brokenScreen: true }), 'SENT');
    const out = path.join(dir, 'screen.png');
    kept(await act('screenshot', { out }, { brokenScreen: true }), undefined);
    assert.equal((await act('screenshot', { out })).status, 'PASS');
    kept(await act('screenshot', { out: path.join(dir, 'missing', 'screen.png') }), undefined);
    kept(await act('ui-dump', { out: path.join(dir, 'ui.xml') }, { dumps: [noise, noise] }), undefined);
    kept(await act('alert', {}, { dumps: [noise, noise] }), undefined);
    assert.equal((await act('ui-dump', { out: path.join(dir, 'ui.xml') })).status, 'PASS');
    const stream = kept(await request('logs-stream-start', { bundle }), undefined);
    assert.deepEqual([stream.stage, stream.outcome], ['logs-stream-start', 'NOT_STARTED']);
    assert(fs.existsSync(stream.receipt));
    kept(await request('logs-stream-stop'), undefined);
    assert.equal((await act('tap', byText)).status, 'PASS', 'the same install stays usable');
    const released = await request('dora-release');
    const { result, calls } = await lease.done;
    assert.equal(released.status, 'PASS');
    assert.equal(result.packages[0].cleanup, 'ABSENCE_VERIFIED');
    assert.equal(calls.filter(call => call === 'install').length, 1);

    // The real window guard, and the cost of each input in remote round trips.
    for (const pixelPolicy of [false, true]) {
      const guarded = await open({ geometry: true, pixelPolicy });
      const { state: phone, act: send } = guarded;
      const swipe = { 'from-x': '65', 'from-y': '300', 'to-x': '65', 'to-y': '100' };
      if (pixelPolicy) assert.equal((await send('tap', byPoint)).status, 'PASS'); // Learns that this phone needs the owner reads.
      for (const [verb, opts, phoneTrips, stages] of [
        ['tap', byText, 10, ['foreground', 'app-identity', 'lease-check', 'hierarchy', 'foreground', 'hierarchy',
          'lease-check', 'input-window', 'input', 'lease-check', 'foreground', 'hierarchy', 'screen-capture', 'lease-check']],
        ['tap', byPoint, 7, ['app-identity', 'lease-check', 'hierarchy', 'lease-check', 'input-window', 'input', 'lease-check',
          'foreground', 'hierarchy', 'lease-check', 'foreground']],
        ['swipe', swipe, 7, ['app-identity', 'lease-check', 'hierarchy', 'lease-check', 'input-window', 'input', 'lease-check',
          'foreground', 'hierarchy', 'lease-check', 'foreground']],
      ]) {
        const reply = await send(verb, opts);
        assert.deepEqual([reply.status, reply.inputStatus, reply.window, reply.windowChanged], ['PASS', 'SENT', 'b2', true], reply.failure);
        assert.deepEqual(reply.timings.roundTrips, { provider: 8, phone: phoneTrips }, verb);
        assert.deepEqual(reply.timings.stages.map(row => row.stage).sort(), [...stages].sort());
        const at = stage => reply.timings.stages.findIndex(row => row.stage === stage);
        assert(at('input-window') < at('input') && reply.timings.stages.every(row => row.ms >= 0 && row.startMs >= 0));
        assert.equal(reply.timings.stages[at('input-window')].onPhoneMs.windows, 1000);
      }
      for (const opts of [byText, byPoint]) {
        const refused = async (outcome, changes) => {
          const details = kept(await send('tap', opts, changes), 'NOT_SENT');
          assert.equal(details.outcome, outcome);
          assert(details.timings.stages.length > 0);
          assert.equal(phone.taps, 0, outcome);
          return details;
        };
        assert.equal((await refused('UI_TARGET_OCCLUDED', { cover: true })).coveringWindow.package, 'com.example.overlay');
        // Focus moves while the windows are being read, after the focus read passed.
        await refused('FOREGROUND_MISMATCH', { duringWindows() { phone.page = 'foreign'; } });
        await refused('FOREGROUND_MISMATCH', { duringWindows() { phone.page = 'permission'; } });
      }
      const moved = y => tree.replace('[30,30][100,100]', `[30,${y}][100,${y + 70}]`);
      const settled = await send('tap', byText, { dumps: [tree, moved(40), moved(40)] });
      assert.deepEqual([settled.status, settled.bounds, phone.taps], ['PASS', [30, 40, 100, 110], 1]);
      kept(await send('tap', byText, { dumps: [tree, moved(40), moved(50)] }), 'NOT_SENT');
      assert.equal(phone.taps, 0, 'a target that keeps moving is refused');
      // The lease check before input is repeated when the window read outlasted it.
      const { now } = performance;
      const outlast = async () => { await delay(50); performance.now = () => now.call(performance) + 5000; };
      const slow = await send('tap', byPoint, { duringWindows: outlast });
      performance.now = now;
      assert.deepEqual([slow.status, slow.timings.roundTrips.provider], ['PASS', 10]);
      // Ownership lost during that read: nothing is sent and the lease ends.
      const lost = await send('tap', byText, { duringWindows: async options => { await outlast(); options.stolen = true; } });
      performance.now = now;
      assert.deepEqual([lost.inputStatus, lost.leaseState, phone.taps], ['NOT_SENT', 'ENDED', 0]);
      await guarded.done;
    }

    // Lost ownership, transport or app identity still ends the lease and says what happened to the input.
    for (const [loss, inputStatus, change] of [
      ['generation', 'UNKNOWN', options => { options.stolen = true; }],
      ['app hash', 'SENT', options => { options.installReadbackMismatch = true; }],
    ]) {
      const ending = await open();
      ending.state.onInput = change;
      const reply = await ending.act('tap', byText, { opens: 'foreign' });
      const run = await ending.done;
      assert.deepEqual([reply.leaseState, reply.inputStatus, ending.state.taps], ['ENDED', inputStatus, 1], loss);
      assert.notEqual(run.result.status, 'PASS', loss);
      assert.equal(run.result.failureDetails.inputStatus, inputStatus, loss);
      await assert.rejects(ending.request('dora-status'), /not available/);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const markerException = await scenario({ projectLease: true, checkJournal: true, markerException: true });
assert.equal(markerException.result.status, 'PASS');
assert.deepEqual(markerException.calls, ['occupy', 'endpoint', 'connect', 'markerCardRechecked', 'journal', 'install', 'uninstall', 'disconnect', 'close', 'release']);
assert.equal(markerException.result.packages[0].markerException, 'C-marker-fixture');
assert.equal(markerException.result.packages[0].cleanup, 'ABSENCE_VERIFIED');
assert.equal(markerException.result.cleanup.release, 'generation absent');
for (const failure of ['leaseStolen', 'lostOnRenew']) {
  const lost = await scenario({ projectLease: true, [failure]: true });
  assert.equal(lost.result.status, 'UNVERIFIED', failure);
  assert.match(lost.result.failure, /generation|renewal/, failure);
  assert(lost.result.packages.every(row => row.cleanup === 'UNVERIFIED'));
  assert(!lost.calls.some(step => ['uninstall', 'uninstallSecond', 'release', 'renewVerified'].includes(step)), failure);
  assert.equal(lost.result.cleanup.adb, 'stopped');
}

const journaled = await scenario({ projectLease: true, checkJournal: true, coverage: true });
assert.equal(journaled.result.status, 'PASS');
const audited = journaled.result.packages.find(row => row.bundle === bundle);
assert.equal(audited.coverage, coverage);
assert.deepEqual(audited.coverageEvidence, coverageEvidence);
assert.equal(audited.cleanup, 'ABSENCE_VERIFIED');
assert.deepEqual(journaled.calls.filter(step => /^(journal|install)/.test(step)), ['journal', 'install', 'journalSecond', 'installSecond']);

const large = { projectLease: true, large: true, checkJournal: true };
const movedIdc = await scenario({ ...large, idcMoved: true });
assert.equal(movedIdc.result.status, 'FAILED');
assert(!movedIdc.calls.includes('occupy'));
const staged = await scenario(large);
assert.equal(staged.result.status, 'PASS', JSON.stringify(staged.result));
assert.deepEqual(staged.calls.filter(step => /journal|Stage|pushPart|pmInstall|uninstall/.test(step)), [
  'journalStage', 'mkdirStage', ...Array(5).fill('pushPart'), 'assembleStage', 'hashStage',
  'journal', 'pmInstall', 'removeStage', 'uninstall',
]);
assert.equal(staged.result.installHealth[0].outcome, 'success');
assert(staged.healthEvents.some(event => event.outcome === 'success'));
assert.equal(staged.result.transfers[0].transport, 'parallel-adb-push');
assert.equal(staged.result.transfers[0].pushTimeoutMs, androidTransferTimeoutFor(16 * 2 ** 20 + 1));
assert.equal(staged.result.transfers[0].packageTimeoutMs, stagedPackageTimeoutFor(16 * 2 ** 20 + 1));
assert.equal(staged.result.cleanup.staging, 'all absent');
assert.deepEqual(staged.fixtureReads, ['absent', 'absent', 'present', 'hash', 'present', 'hash', 'present', 'present', 'hash', 'absent']);
for (const options of [{ pushFails: true }, { stageHashMismatch: true }, { appearedDuringTransfer: true }]) {
  const rejected = await scenario({ ...large, ...options });
  assert.equal(rejected.result.status, 'FAILED');
  assert(!rejected.calls.some(step => ['journal', 'pmInstall', 'uninstall'].includes(step)));
  assert.equal(rejected.calls.filter(step => step === 'pushPart').length, 5);
  assert.equal(rejected.result.cleanup.staging, 'all absent');
  if (options.pushFails) {
    assert.equal(rejected.result.installHealth[0].outcome, 'timeout');
    assert(rejected.healthEvents.some(event => event.outcome === 'timeout'));
  } else assert.equal(rejected.result.installHealth, undefined);
  if (options.pushFails) assert.deepEqual(rejected.result.failureDetails,
    { stage: 'staged-install', phase: 'push', outcome: 'TIMEOUT' });
}
const uncertain = await scenario({ ...large, absentAfterInstall: true, installReply: { timeout: true } });
assert.equal(uncertain.result.status, 'UNVERIFIED');
assert.equal(uncertain.result.installHealth[0].outcome, 'timeout');
assert(uncertain.healthEvents.some(event => event.outcome === 'timeout'));
assert.equal(uncertain.result.failureCode, 'INSTALL_TIMEOUT');
assert.deepEqual(uncertain.result.failureDetails, { stage: 'install', phase: 'packageInstall', outcome: 'INSTALL_TIMEOUT',
  timeoutMs: stagedPackageTimeoutFor(16 * 2 ** 20 + 1), packageOutcome: 'TIMEOUT' });
assert.equal(uncertain.result.cleanup.packageInstall, 'UNVERIFIED');
assert.equal(uncertain.result.cleanup.release, 'generation absent');
assert(!uncertain.calls.includes('uninstall'));
const pendingStage = await scenario({ ...large, stageCleanupFails: true });
assert.equal(pendingStage.result.installHealth[0].outcome, 'success');
assert.equal(pendingStage.result.status, 'UNVERIFIED');
assert.equal(pendingStage.result.cleanup.staging, 'UNVERIFIED');
assert.equal(pendingStage.result.packages[0].cleanup, 'ABSENCE_VERIFIED');

for (const options of [{}, { present: true }, { present: true, resume: true },
  { present: true, installReadbackMismatch: true }, { user: 'managed', profileBefore: true }]) {
  const recovery = await scenario({ ...options, recovery: true });
  assert.equal(recovery.result.status, options.installReadbackMismatch || options.profileBefore ? 'FAILED' : 'PASS');
  assert.equal(recovery.result.cleanup.release, 'generation absent');
  assert.equal(recovery.calls.includes('uninstall'), !!options.present && !options.installReadbackMismatch);
  assert(!recovery.calls.some(step => /^(?:install|wake|launch|journal)/.test(step)));
  if (options.resume) assert(!recovery.calls.includes('occupy'));
}
const neverOccupied = await scenario({ neverOccupied: true });
assert.equal(neverOccupied.result.status, 'FAILED');
assert.equal(neverOccupied.result.cleanup.release, 'never occupied');
assert(!neverOccupied.calls.includes('release'));
const uncertainOccupy = await scenario({ ambiguous: true, nearExpiry: true });
assert.equal(uncertainOccupy.result.status, 'UNVERIFIED');
assert(!uncertainOccupy.calls.includes('release'));
const quota = await scenario({ projectLease: true, quota: true });
assert.equal(quota.result.status, 'QUOTA');
assert.equal(quota.result.current, 10); assert.equal(quota.result.limit, 10);
assert(!quota.calls.some(step => ['release', 'connect', 'install'].includes(step)));
const longest = await scenario({ projectLease: true, duration: 14400 });
assert.equal(longest.result.status, 'PASS');


const ok = await scenario();
assert.equal(ok.result.status, 'PASS');
assert.deepEqual(ok.calls, ['occupy', 'endpoint', 'connect', 'install', 'wake', 'launch', 'screenshot', 'logs', 'uninstall', 'disconnect', 'close', 'release']);
assert.deepEqual(ok.result.cleanup, { fixture: 'absent', disconnect: 'disconnected', adb: 'stopped', release: 'generation absent', registration: 'deregistered' });
assert.deepEqual(ok.result.activityMs, { total: 67, wait: 73 });
assert(ok.hasScreenshot);
assert.equal(ok.log, `${marker}\n`);
assert(!Object.hasOwn(profiles, 'dora-android'));
assert.deepEqual(ok.result.outcomes, { install: 'SUCCESS_LINE', cleanup: 'ABSENCE_VERIFIED' });
assert.equal(ok.result.leaseVerified, true);
assert.equal((await scenario({ busy: true })).result.leaseVerified, false);

const pixel = { model: 'Pixel 8', manufacturer: 'Google', sdk: 34, pixelPolicy: true };
const pixelOk = await scenario(pixel);
assert.equal(pixelOk.result.status, 'PASS');
for (const state of [pixelOk.result.screenBeforeWake, pixelOk.result.screenBeforeLaunch, pixelOk.result.foregroundEvidence.screen]) {
  assert.equal(state.keyguardUser, -10000);
  assert.equal(state.keyguardUser0Verified, true);
}
assert.equal(pixelOk.calls.filter(step => step === 'lockscreenRead').length, 5);
for (const options of [
  { secure: true }, { monitorSimSecure: 'true' }, { monitorUser: '10' },
  { monitorUser: '' }, { duplicateMonitorUser: true }, { monitorShowing: 'true' }, { monitorShowing: '' },
  { lockscreenDisabled: 'false' }, { lockscreenDisabled: 'unknown' }, { lockscreenReadFails: true },
]) {
  const run = await scenario({ ...pixel, ...options });
  const label = JSON.stringify(options);
  assert.equal(run.result.status, 'FAILED', label);
  assert(!run.calls.some(step => ['wake', 'launch', 'screenshot', 'logs'].includes(step)), label);
  assert.equal(run.result.cleanup.fixture, 'absent', label);
  assert.equal(run.result.cleanup.release, 'generation absent', label);
}
const pixelUserChanged = await scenario({ ...pixel, userChangedAfterWake: true });
assert.equal(pixelUserChanged.result.status, 'UNVERIFIED');
assert(pixelUserChanged.calls.includes('wake'));
assert(!pixelUserChanged.calls.some(step => ['launch', 'screenshot', 'logs'].includes(step)));

for (const sdk of [34, 35, 36]) {
  for (const options of [{ nullFocus: true }, { nullFocus: true, legacyResumed: true }, { focusedApp: true }]) {
    const run = await scenario({ sdk, model: sdk === 34 ? 'Pixel 9' : 'SM-S9160', ...options });
    assert.equal(run.result.status, 'PASS');
    assert.deepEqual(run.result.foregroundEvidence.topResumedActivity, { packageName: bundle, activity: '.MainActivity' });
  }
}
const woke = await scenario({ screenOff: true });
assert.equal(woke.result.status, 'PASS');
assert.equal(woke.result.screenBeforeWake.screen, 'off-or-dozing');
assert.equal(woke.result.screenBeforeLaunch.screen, 'on');
assert.equal(woke.result.cleanup.screen, 'restored-off-or-dozing');
assert(woke.calls.indexOf('wake') < woke.calls.indexOf('launch'));
assert(woke.calls.indexOf('sleep') > woke.calls.indexOf('uninstall'));
assert(woke.calls.indexOf('sleep') < woke.calls.indexOf('disconnect'));
for (const option of ['secure', 'unknownSecure', 'keyguardOtherUser', 'noPolicyUser', 'powerTimeout']) {
  const run = await scenario({ [option]: true });
  assert.equal(run.result.status, 'FAILED', option);
  assert(!run.calls.some(step => ['wake', 'launch', 'screenshot', 'logs'].includes(step)), option);
  assert.equal(run.result.cleanup.fixture, 'absent', option);
  assert.equal(run.result.cleanup.release, 'generation absent', option);
}
for (const options of [{ locked: true }, { screenOff: true, wakeFails: true }]) {
  const run = await scenario(options);
  assert.equal(run.result.status, 'FAILED');
  assert(!run.calls.some(step => ['launch', 'screenshot', 'logs'].includes(step)));
  assert.equal(run.result.cleanup.fixture, 'absent');
}
const noRestore = await scenario({ screenOff: true, sleepFails: true });
assert.equal(noRestore.result.status, 'UNVERIFIED');
assert.equal(noRestore.result.cleanup.screen, 'UNVERIFIED');
assert.equal(noRestore.result.cleanup.release, 'generation absent');
const lostBeforeWake = await scenario({ leaseStolenBeforeWake: true });
assert.equal(lostBeforeWake.result.status, 'UNVERIFIED');
assert(!lostBeforeWake.calls.some(step => ['wake', 'launch', 'screenshot', 'logs', 'uninstall', 'release'].includes(step)));
assert.equal(lostBeforeWake.result.cleanup.fixture, 'UNVERIFIED');
for (const [option, probe] of [['windowTimeout', 'windowFocus'], ['activityTimeout', 'resumedActivity'], ['dumpTimeout', 'windowFocus']]) {
  const run = await scenario({ [option]: true });
  assert.equal(run.result.status, 'FAILED');
  assert.equal(run.result.probes[probe].outcome, 'TIMEOUT');
  assert.equal(run.result.failure, `Dora foreground ${probe}: TIMEOUT`);
  assert.equal(run.result.foregroundEvidence.screen.screen, 'on');
  assert.equal(run.result.foregroundEvidence.screen.secure, false);
  assert(!run.calls.some(step => ['screenshot', 'logs'].includes(step)));
  assert.equal(run.result.cleanup.fixture, 'absent');
  assert.equal(run.result.cleanup.release, 'generation absent');
}
for (const option of ['secondaryDisplay', 'focusOtherUser', 'noResumed']) {
  const run = await scenario({ [option]: true, nullFocus: option === 'noResumed' });
  assert.equal(run.result.status, 'FAILED', option);
  assert(!run.calls.some(step => ['screenshot', 'logs'].includes(step)), option);
}

for (const manufacturer of ['Google', 'motorola', 'Sony', 'Samsung Electronics']) {
  assert.equal((await scenario({ manufacturer })).result.status, 'PASS', manufacturer);
}
for (const manufacturer of ['OPPO Electronics', 'OnePlus', 'realme', 'vivo', 'iQOO', 'Xiaomi', 'Redmi', 'Honor', 'Huawei', null, 'unknown']) {
  const { result, calls } = await scenario({ manufacturer });
  assert.equal(result.status, 'FAILED', manufacturer);
  assert.deepEqual(result.outcomes, { install: 'NOT_DISPATCHED', cleanup: 'NOT_ATTEMPTED' });
  assert.deepEqual(calls, [], manufacturer);
}
for (const manufacturer of ['OPPO', 'OnePlus / OPPO', 'Samsung']) {
  const { result, calls } = await scenario({ manufacturer, allowedVendor: 'oneplus' });
  assert.equal(result.status, 'FAILED', manufacturer);
  assert.deepEqual(calls, [], manufacturer);
}
assert.equal((await scenario({ manufacturer: 'OnePlus', allowedVendor: 'oneplus' })).result.status, 'PASS');
const prompted = await scenario({ manufacturer: 'OnePlus', allowedVendor: 'oneplus', installReply: { timeout: true }, absentAfterInstall: true });
assert.equal(prompted.result.status, 'UNVERIFIED');
assert.deepEqual(prompted.result.outcomes, { install: 'CONFIRM_PENDING_SUSPECTED', cleanup: 'NOT_PRESENT_BEFORE_UNINSTALL' });
assert(!prompted.calls.some(step => ['launch', 'uninstall'].includes(step)));
assert.equal(prompted.result.cleanup.release, 'generation absent');

for (const [option, unwanted, expectedStatus, fixtureState] of [
  ['busy', ['occupy', 'release'], 'FAILED', 'unchanged'],
  ['ambiguous', ['endpoint'], 'FAILED', 'unchanged'],
  ['brokenReadback', ['endpoint', 'release'], 'UNVERIFIED', 'unchanged'],
  ['nearExpiry', ['endpoint'], 'FAILED', 'unchanged'],
  ['invalidEndpoint', ['connect'], 'FAILED', 'unchanged'],
  ['nonexclusive', ['connect', 'install'], 'UNVERIFIED', 'unchanged'],
  ['serialMismatch', ['install', 'uninstall', 'launch'], 'FAILED', 'unchanged'],
  ['present', ['install', 'uninstall', 'launch'], 'FAILED', 'unchanged'],
  ['otherOwner', ['install', 'uninstall', 'launch'], 'FAILED', 'unchanged'],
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
  if (option === 'uninstallFails') {
    assert.equal(calls.filter(call => call === 'uninstall').length, 1);
    assert.equal(result.outcomes.cleanup, 'FAILURE_CODE:DELETE_FAILED_INTERNAL_ERROR');
  }
  if (option === 'otherPid') assert.equal(log, false);
  if (option === 'failedRelease') assert.equal(result.cleanup.release, 'UNVERIFIED');
  if (calls.includes('endpoint')) assert.equal(result.cleanup.registration, 'deregistered', option);
}

for (const options of [{ user: 'clone' }, { user: 'managed' }, { user: 'managed', legacyInventory: true }, { user: 'flaggedClone', legacyInventory: true }]) {
  const { result, calls, profileReads } = await scenario(options);
  assert.equal(result.status, 'PASS');
  assert.deepEqual(calls, ok.calls);
  assert.deepEqual(profileReads, ['known:false', 'installed:false', 'known:false']);
  assert.deepEqual(result.cleanup, ok.result.cleanup);
  assert.equal(result.userInventory, undefined);
}

const ownerInventory = { id: 0, type: 'FULL.SYSTEM', flags: ['PRIMARY', 'ADMIN', 'INITIALIZED', 'FULL', 'SYSTEM'] };
const userFailure = 'Dora Android has a full or unverified secondary user';
for (const [options, failure, extra] of [
  [{ user: 'full' }, userFailure, { id: 10, type: 'FULL.SECONDARY', flags: ['FULL', 'INITIALIZED'] }],
  [{ user: 'misleading' }, userFailure, { id: 999, type: 'FULL.SECONDARY', flags: ['FULL', 'CLONE'] }],
  [{ user: 'unknown' }, userFailure, { id: 999, type: 'UNKNOWN', flags: ['INITIALIZED'] }],
  [{ badInventory: true }, 'Dora Android user inventory is unverified'],
  [{ user: 'managed', inactiveOwner: true }, 'Dora Android user 0 is not active', { id: 10, type: 'PROFILE.MANAGED', flags: ['MANAGED_PROFILE', 'PROFILE'] }],
]) {
  const { result, calls } = await scenario(options);
  assert.equal(result.status, 'FAILED');
  assert.equal(result.failure, failure);
  assert.deepEqual(result.userInventory, extra ? [ownerInventory, extra] : [ownerInventory]);
  assert(!calls.some(step => ['install', 'uninstall', 'launch', 'screenshot', 'logs'].includes(step)));
  assert.equal(result.cleanup.fixture, 'unchanged');
  assert.equal(result.cleanup.release, 'generation absent');
}

for (const [options, status, fixtureState, steps, profileReads] of [
  [{ profileBefore: true }, 'FAILED', 'unchanged', [], ['known:true']],
  [{ profileAfterInstall: true }, 'UNVERIFIED', 'UNVERIFIED', ['install', 'uninstall'], ['known:false', 'installed:true', 'known:true']],
  [{ missingProfileState: true }, 'FAILED', 'absent', ['install', 'uninstall'], ['known:false', 'installed:false', 'known:false']],
  [{ profileAfterUninstall: true }, 'UNVERIFIED', 'UNVERIFIED', ['install', 'launch', 'uninstall'], ['known:false', 'installed:false', 'known:true']],
]) {
  const run = await scenario({ user: 'managed', ...options });
  assert.equal(run.result.status, status);
  assert.equal(run.result.cleanup.fixture, fixtureState);
  assert.equal(run.result.cleanup.release, 'generation absent');
  assert.deepEqual(run.profileReads, profileReads);
  assert.deepEqual(run.calls.filter(step => ['install', 'launch', 'uninstall'].includes(step)), steps);
}

const streamedInstall = { stdout: 'Performing Streamed Install\r\nSuccess\r\n\r\n' };
const streamed = await scenario({ installReply: streamedInstall, user: 'managed' });
assert.equal(streamed.result.status, 'PASS');
assert.deepEqual(streamed.calls, ok.calls);
assert.deepEqual(streamed.fixtureReads, ['absent', 'present', 'hash', 'hash', 'present', 'hash', 'absent']);
assert.deepEqual(streamed.profileReads, ['known:false', 'installed:false', 'known:false']);
const wrongHash = await scenario({ installReply: streamedInstall, installReadbackMismatch: true });
assert.equal(wrongHash.result.status, 'UNVERIFIED');
assert.deepEqual(wrongHash.result.outcomes, { install: 'SUCCESS_LINE', cleanup: 'APK_UNVERIFIED' });
assert(!wrongHash.calls.some(step => ['launch', 'uninstall'].includes(step)));

for (const [installReply, install] of [
  [{ timeout: true }, 'TIMEOUT'],
  [{ stdout: 'Failure\nSuccess' }, 'FAILURE_REPLY'],
  [{ stdout: 'INSTALL_FAILED_PRIVATE_DEVICE_DETAIL\nSuccess' }, 'FAILURE_REPLY'],
  [{ stdout: '', stderr: 'adb: failed to install: Failure [INSTALL_FAILED_USER_RESTRICTED: PRIVATE_DEVICE_DETAIL]', code: 1 }, 'FAILURE_CODE:INSTALL_FAILED_USER_RESTRICTED'],
  [{ stderr: 'Failure [INSTALL_FAILED_INVALID_APK: PRIVATE_DEVICE_DETAIL]' }, 'FAILURE_CODE:INSTALL_FAILED_INVALID_APK'],
  [{ stdout: 'Success\nPRIVATE_DEVICE_DETAIL' }, 'UNRECOGNIZED_REPLY'],
  [{ stdout: 'Not Success' }, 'UNRECOGNIZED_REPLY'],
  [{ stdout: ' Success ' }, 'UNRECOGNIZED_REPLY'],
  [{ code: 1 }, 'COMMAND_FAILED'],
]) {
  for (const [options, reads, uninstalls, status, cleanup] of [
    [{}, ['absent', 'present', 'hash', 'absent'], 1, 'FAILED', 'ABSENCE_VERIFIED'],
    [{ absentAfterInstall: true }, ['absent', 'absent'], 0, 'UNVERIFIED', 'NOT_PRESENT_BEFORE_UNINSTALL'],
    [{ installReadbackMismatch: true }, ['absent', 'present', 'hash'], 0, 'UNVERIFIED', 'APK_UNVERIFIED'],
    [{ uninstallRetained: true }, ['absent', 'present', 'hash', 'present'], 1, 'UNVERIFIED', 'ABSENCE_UNVERIFIED'],
    [{ uninstallReply: { timeout: true }, uninstallRetained: true }, ['absent', 'present', 'hash'], 1, 'UNVERIFIED', 'TIMEOUT'],
  ]) {
    const { result, calls, fixtureReads, hasScreenshot, log } = await scenario({ installReply, ...options });
    assert.equal(result.status, status);
    assert.deepEqual(result.outcomes, { install, cleanup });
    assert.equal(result.cleanup.fixture, status === 'FAILED' ? 'absent' : 'UNVERIFIED');
    assert.deepEqual(fixtureReads, reads);
    assert.deepEqual(calls.filter(step => step === 'uninstall'), Array(uninstalls).fill('uninstall'));
    assert(!calls.some(step => ['launch', 'screenshot', 'logs'].includes(step)));
    assert(!hasScreenshot && !log);
    assert.equal(result.cleanup.release, 'generation absent');
  }
}

async function signingPreflight() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-dora-signing-'));
  try {
    const signing = path.join(root, 'user-signing'), receipts = path.join(signing, 'receipts');
    fs.mkdirSync(receipts, { recursive: true });
    const fixture = profile.fixture, artifact = path.join(root, 'fixture.apk');
    const bytes = 'synthetic APK bytes';
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const apksigner = path.join(root, 'apksigner'), aapt = path.join(root, 'aapt2');
    fs.writeFileSync(artifact, bytes);
    fs.writeFileSync(apksigner, `#!/bin/sh
printf '%s\\n' 'Signer #1 certificate SHA-256 digest: ${fixture.certSha256}'
`, { mode: 0o700 });
    const [versionName, versionCode] = fixture.version.split('/');
    fs.writeFileSync(aapt, `#!/bin/sh
case "$2" in
badging) printf '%s\\n' "package: name='${bundle}' versionCode='${versionCode}' versionName='${versionName}'" "sdkVersion:'${fixture.minSdk}'" "targetSdkVersion:'${fixture.targetSdk}'" ;;
permissions) printf '%s\\n' 'package: ${bundle}' ;;
*) exit 1 ;;
esac
`, { mode: 0o700 });
    const write = (file, data) => fs.writeFileSync(path.join(signing, file), JSON.stringify(data));
    write(`receipts/${fixture.registration}.json`, { status: 'PASS', id: fixture.registration, identityId: fixture.identity,
      applicationId: bundle, inputSha256: fixture.inputSha256, outputSha256: sha256, certSha256: fixture.certSha256, targetSdk: fixture.targetSdk });
    const entry = { id: fixture.registration, kind: 'android-apk', enabled: true, expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      approved_card: profile.card, identity_id: fixture.identity, input: { sha256: fixture.inputSha256 },
      expected_certificate: { sha256: fixture.certSha256 }, method: { apksigner },
      output: { path: artifact, application_id: bundle, target_device: profile.kind, target_sdk: fixture.targetSdk } };
    const identity = { id: fixture.identity, platform: 'android', certSha256: fixture.certSha256,
      applicationIds: [bundle], covers: `${profile.kind} only; package ${bundle} only (blank fixture); no other package` };
    const args = ['--by', 'fixture', '--project', 'fixture', '--task', 'fixture', '--serial', serial, '--model', model,
      '--sdk', String(sdk), '--artifact', artifact, '--sha256', sha256, '--screenshot', path.join(root, 'dora.png'), '--log', path.join(root, 'dora.log')];
    let lockCalls = 0;
    const run = (expireWhileWaiting = false, extra = [], deviceModel = model) => {
      const input = [...args];
      input[input.indexOf('--model') + 1] = deviceModel;
      return doraCli([...input, ...extra], { profile: { ...profile, host: os.hostname() }, root, lock: async (kind, check) => {
        assert.equal(kind, 'dora-android-' + createHash('sha256').update(serial).digest('hex').slice(0, 24));
        lockCalls++;
        const realNow = Date.now;
        try {
          if (expireWhileWaiting) Date.now = () => Date.parse(entry.expires_at);
          check();
        } finally { Date.now = realNow; }
        return 'preflight passed'; // Do not invoke the live lease callback.
      } });
    };
    write('registry.json', { entries: [entry] });
    write('identities.json', { identities: [identity] });
    const cardLog = path.join(root, 'board', 'cards.ndjson');
    fs.mkdirSync(path.dirname(cardLog));
    const asked = { id: profile.card, event: 'asked', at: '2025-01-01T00:00:00Z', project: 'fixture',
      devices: [profile.kind], deviceTestPackage: fixture.bundle, testApkSha256: sha256 };
    const answered = { id: profile.card, event: 'answered', at: '2025-01-01T00:01:00Z', answer: 'Use the fixture' };
    const save = (...rows) => fs.writeFileSync(cardLog, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    for (const decision of [answered, { ...answered, approved: 'true' }, { ...answered, approved: false }]) {
      save(asked, decision);
      await assert.rejects(run(), /approved:true/);
    }
    save({ ...asked, testApkSha256: 'a'.repeat(64) }, { ...answered, approved: true });
    await assert.rejects(run(), /SHA-256 is not approved/);
    save(asked, { ...answered, approved: true });
    assert.equal(await run(), 'preflight passed');
    assert.equal(await run(false, [], 'Pixel 9'), 'preflight passed');
    for (const invalid of [' Pixel 9', 'Pixel 9 ', 'Pixel  9', 'Pixel\t9', 'Pixel/9', 'x'.repeat(41)]) {
      await assert.rejects(run(false, [], invalid), /dora-run/);
    }
    assert.equal(await run(false, ['--allow-confirmation-vendor', 'OnePlus']), 'preflight passed');
    await assert.rejects(run(false, ['--allow-confirmation-vendor', 'all']), /dora-run/);
    await assert.rejects(run(true), /registration expired/);
    for (const fields of [{ enabled: false }, { expires_at: '2000-01-01T00:00:00Z' }, { expires_at: 'not a date' }, { expires_at: undefined }]) {
      write('registry.json', { entries: [{ ...entry, ...fields }] });
      await assert.rejects(run(), /registration is disabled or expired/);
    }
    write('registry.json', { entries: [entry] });
    for (const fields of [
      { covers: identity.covers.replace(profile.kind, 'S21') }, { covers: identity.covers.replace(bundle, 'org.example.foreign') },
      { certSha256: fingerprint }, { applicationIds: ['org.example.foreign'] }, { applicationIds: [bundle, 'org.example.foreign'] },
      { enabled: false }, { revoked: true },
    ]) {
      write('identities.json', { identities: [{ ...identity, ...fields }] });
      await assert.rejects(run(), /identity does not match the approved device, package or certificate/);
    }
    for (const identities of [[], [identity, identity]]) {
      write('identities.json', { identities });
      await assert.rejects(run(), /signing identity is missing or ambiguous/);
    }
    assert.equal(lockCalls, 4);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

await signingPreflight();

for (const device of ['s21', 'iphone8', 'iphone11', 'dora-android']) {
  assert.notEqual(spawnSync(res, ['device', 'uninstall', device], { encoding: 'utf8' }).status, 0);
}
assert.notEqual(spawnSync(res, ['device', 'dora-run', 's21'], { encoding: 'utf8' }).status, 0);
// A missing Dora executor must not block help or any ordinary device dispatch.
const notLoaded = 'Dora executor load fixture';
const hook = `export async function load(url, context, nextLoad) {
  if (new URL(url).pathname.endsWith('/res/dora-device.mjs')) throw Error(${JSON.stringify(notLoaded)});
  return nextLoad(url, context);
}`;
const setup = `import { register } from 'node:module'; register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(hook)}`)});`;
const deviceCli = fileURLToPath(new URL('../device.mjs', import.meta.url));
const dispatch = (...args) => spawnSync(process.execPath,
  ['--import', `data:text/javascript,${encodeURIComponent(setup)}`, deviceCli, ...args], { encoding: 'utf8', timeout: 10_000 });
const help = dispatch('--help');
assert.equal(help.status, 0, help.stderr);
assert.match(help.stdout, /res device dora-run dora-android/);
const ordinary = dispatch('info', 'not-a-registered-device', '--by', 'fixture', '--project', 'fixture', '--task', 'fixture');
assert.equal(JSON.parse(ordinary.stdout).status, 'UNKNOWN_DEVICE');
assert.doesNotMatch(ordinary.stderr, new RegExp(notLoaded));
const dora = dispatch('dora-run', 'dora-android');
assert.notEqual(dora.status, 0);
assert.match(dora.stderr, new RegExp(notLoaded));

// Exercise capture failures and retained output independently of the lease transport.
const streamDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-logcat-')));
try {
  for (const mode of ['not-ready', 'chatty', 'capped', 'disconnected', 'expired']) {
    let stream, disconnect, deviceClosed = false;
    const line = (tag, msg) => stream.onOutput('stdout', Buffer.from(`1796389000.000001 0 301 301 I ${tag}: ${msg}\r\n`));
    const capture = createLogStream({ dir: streamDir, bundle, since: '1796389000.000000000',
      byteLimit: mode === 'capped' ? 5500 : 8 * 1024 * 1024, markerWait: 5, stopWait: 5,
      ...(mode === 'capped' && { uid: '10234' }),
      device: async (args, _timeout, opts) => {
        if (args.includes('-d')) return { code: 0 };
        stream = opts.stream;
        opts.onDispatch();
        return new Promise((resolve, reject) => {
          disconnect = result => { deviceClosed = true; resolve(result); };
          stream.signal.addEventListener('abort', () => reject(Object.assign(new DoraError('cancelled'), { code: 'ABORTED' })), { once: true });
        });
      },
      mark: async (tag, nonce) => {
        if (mode !== 'not-ready' && !deviceClosed && !stream.signal.aborted) {
          stream.onOutput('stdout', Buffer.from('1796389000.000001 0 301 301 I '));
          stream.onOutput('stdout', Buffer.from(`${tag}: ${nonce}\r\n`));
        }
      },
    });
    if (mode === 'not-ready') await assert.rejects(capture.ready(), /did not read its start marker/);
    else {
      const started = await capture.ready();
      assert.equal(started.readyEpoch, '1796389000.000001');
      assert(!fs.existsSync(started.log));
      line('Fixture', ['pass', 'word=fixture-do-not-persist'].join(''));
      if (mode === 'chatty') {
        line('chatty', 'uid=10234 identical 5 lines');
        stream.onOutput('stderr', Buffer.from('logcat: unexpected EOF\n'));
      }
      if (mode === 'capped') line('Fixture', 'x'.repeat(1700));
      if (mode === 'disconnected') disconnect({ code: 1 });
      if (mode === 'expired') {
        capture.setDeadline(0);
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(Error('reader expiry timer did not abort')), 1000);
          stream.signal.addEventListener('abort', () => { clearTimeout(timeout); resolve(); }, { once: true });
        });
      }
    }
    const result = await capture.finish('requested');
    assert.equal(result.captureStatus, mode === 'not-ready' ? 'UNVERIFIED' : 'PARTIAL');
    assert.equal(result.gapDetected, mode !== 'capped');
    assert.equal(result.truncated, mode === 'capped');
    if (mode === 'capped') {
      assert.equal(result.lineCount, 4);
      assert.equal(result.fallback.status, 'EMPTY');
      assert.deepEqual(result.fallback.filter, { uid: '10234' });
    }
    if (mode === 'chatty') {
      assert.deepEqual({ ...result.gaps }, { chatty: 1, 'overrun-or-transport-marker': 1 });
      assert.equal(result.fallback.reason, 'uid-unverified');
    }
    if (mode === 'expired') assert.equal(result.fallback.reason, 'lease-expired');
    if (mode === 'disconnected') assert.equal(result.gaps['reader-interrupted'], 1);
    assert.equal(result.endEpoch, ['chatty', 'capped'].includes(mode) ? '1796389000.000001' : null, mode);
    assert.equal(fs.statSync(result.log).mode & 0o777, 0o600);
    const masked = fs.readFileSync(result.log, 'utf8');
    assert.doesNotMatch(masked, /fixture-do-not-persist/);
    if (mode === 'capped') {
      assert.match(masked, /TRUNCATED: dropped .* input bytes .*1796389000/);
      assert(Buffer.byteLength(masked) <= 5500);
      assert.match(masked, /:stop/);
    }
    assert.equal(JSON.parse(fs.readFileSync(result.receipt, 'utf8')).lineCount, result.lineCount);
  }
  // T512's prefix and reader stopped advancing well before the settled URL
  // dispatch. Use the observed device epochs from that receipt at a small cap.
  for (const mode of ['handoff', 'stall', 'filtered', 'undrained', 'filtered-undrained']) {
    const channels = [], standby = Promise.withResolvers();
    const start = '1797550131.164389778', stale = '1797550248.744394', link = '1797550454.360128';
    let stamp = '1797550134.707400';
    const send = (stream, label, message, sender = '1000', time = stamp) => stream.onOutput('stdout',
      Buffer.from(`${time} ${sender} 12298 12298 I ${label}: ${message}\n`));
    const rotating = mode === 'stall' || mode === 'handoff', filtered = mode.startsWith('filtered'), undrained = mode.endsWith('undrained');
    const capture = createLogStream({ dir: streamDir, bundle, since: start,
      byteLimit: 8192, markerWait: 12, stopWait: 12, rolloverMs: rotating ? 15 : 55_000,
      ...(filtered && { filter: { tags: ['Effect'], uid: '1000' } }),
      device: async (args, _timeout, opts) => {
        if (args.includes('-d')) return { code: 0 };
        const { stream } = opts;
        channels.push(stream);
        opts.onDispatch();
        return new Promise((resolve, reject) => stream.signal.addEventListener('abort', () => {
          if (stream === channels[0] && channels.length > 1) standby.resolve();
          reject(Object.assign(new DoraError('cancelled'), { code: 'ABORTED' }));
        }, { once: true }));
      },
      mark: async (label, value) => {
        if (undrained && value.endsWith(':stop')) {
          channels.at(-1).onOutput('stdout', Buffer.from('1797550490.000000 0 301'));
          return;
        }
        for (const [i, stream] of channels.entries()) {
          if (stream.signal.aborted || mode === 'stall' && i === 0 && value.includes(':handoff:')) continue;
          send(stream, label, value);
          if (value.endsWith(':stop')) stream.onOutput('stdout', Buffer.from('partial row after the stop fence'));
        }
      },
    });
    await capture.ready();
    stamp = stale;
    for (let i = 0; i < 25; i++) send(channels[0], 'Noise', `early-${i} ${'x'.repeat(200)}`);
    if (rotating) {
      const timeout = setTimeout(() => standby.reject(Error('no rollover')), 1000);
      try { await standby.promise; } finally { clearTimeout(timeout); }
    }
    stamp = link;
    await capture.phase('open-url');
    send(channels.at(-1), 'Effect', 'LINK_EFFECT_APPLY');
    await capture.phase('screenshot');
    stamp = '1797550490.000000';
    for (let i = 0; i < 25; i++) send(channels.at(-1), 'Noise', `late-${i} ${'x'.repeat(200)}`);
    send(channels.at(-1), 'Effect', 'LINK_EFFECT_STILL_RUNNING');
    if (filtered) send(channels.at(-1), 'Effect', 'OTHER_UID', '1001', undrained ? '1797550491.000000' : stamp);
    const result = await capture.finish('requested');
    const body = fs.readFileSync(result.log, 'utf8');
    assert.match(body, /LINK_EFFECT_APPLY/);
    assert.match(body, /LINK_EFFECT_STILL_RUNNING/);
    assert.equal(result.lastReceivedEpoch, mode === 'filtered-undrained' ? '1797550491.000000' : stamp);
    assert.equal(result.lastPersistedEpoch, stamp);
    assert.equal(result.lineCount, result.keptLines + result.filteredLines + result.droppedLines);
    assert(Buffer.byteLength(body) <= 8192);
    assert.deepEqual(result.phases.map(p => p.action), ['start', 'open-url', 'screenshot']);
    assert.equal(result.phases[1].startEpoch, link);
    assert.equal(result.phases[1].keptLines, 2);
    assert.equal(result.captureStatus, mode === 'filtered' ? 'COMPLETE' : 'PARTIAL');
    if (filtered) {
      assert.deepEqual(result.filter, { tags: ['Effect'], uid: '1000' });
      assert.equal(result.filteredLines, 51);
      assert.equal(result.droppedLines, 0);
      assert.doesNotMatch(body, /early-|late-|OTHER_UID/);
    } else {
      assert(result.droppedBytes > 0 && result.firstDroppedEpoch <= stale);
      assert.match(body, /TRUNCATED: dropped/);
      assert.doesNotMatch(body, /early-0 /);
      assert.match(body, /late-24/);
    }
    if (rotating) {
      assert.equal(result.handoffs.length, 1);
      assert.equal(result.handoffs[0].verified, mode === 'handoff');
      assert.equal(result.gaps['reader-handoff-unverified'], mode === 'stall' ? 1 : undefined);
    }
    assert.equal(result.stopFence, undrained ? 'NOT_DRAINED' : 'OBSERVED');
    assert.equal(result.endEpoch, undrained ? null : stamp);
    assert.equal(result.discardedPartialAtStop, undrained);
    assert.equal(result.gaps['incomplete-last-line'], undefined);
    assert.doesNotMatch(body, /partial row after the stop fence/);
  }
  // T512 SDK 35: the last app line is followed by unrelated records and a
  // stalled partial frame. Only the finite replay has the timeout and stop.
  for (const mode of ['drain-on-close', 'recovered', 'no-marker', 'replay-timeout', 'replay-capped']) {
    const since = '1797666199.317430173', ready = '1797666202.296083', attach = '1797666245.047448';
    const timeout = '1797666248.047448', last = '1797666268.574427', stop = '1797666273.000000';
    const label = mode === 'replay-capped' ? 'WebView:JNI' : 'WebView/JNI';
    const filter = { tags: [label], uids: ['10300', '99042'] };
    const row = (epoch, uid, tag, msg) => `${epoch} ${uid} 1011 1011 E ${tag}: ${msg}\n`;
    const write = (stream, body) => stream.onOutput('stdout', Buffer.from(body));
    const dumps = [];
    let stream, started, nonce, stopWrites = 0;
    const capture = createLogStream({ dir: streamDir, bundle, since, filter, byteLimit: 5500, markerWait: 10, stopWait: 10,
      device: async (args, ms, { stream: output, onDispatch, operation, packageReply }) => {
        if (args.includes('-d')) {
          dumps.push({ args, ms, operation, packageReply, long: output.leaseLong,
            logExists: fs.existsSync(started.log), receiptExists: fs.existsSync(started.receipt) });
          if (args.includes('ResDoraLogcat:V')) {
            write(output, row(last, 'shell', 'ResDoraLogcat', 'unrelated:stop'));
            if (mode !== 'no-marker') write(output, row(stop, 'shell', 'ResDoraLogcat', nonce));
          } else {
            if (mode === 'replay-capped') write(output, row(attach, '10300', label, 'x'.repeat(2000)));
            write(output, row('1797666199.317430172', '10300', label, 'BEFORE_START')
              + row(attach, '10300', label, 'attachChecked')
              + row(timeout, 'u0_i42', label, 'code=-2100 renderer timed out')
              + row(timeout, 'u0_a300', label, ['pass', 'word=replay-must-mask'].join(''))
              + row(timeout, 'u0_i43', label, 'WRONG_UID')
              + row(timeout, '10300', 'Other', 'WRONG_TAG'));
            if (mode !== 'no-marker') write(output, row('1797666273.000000001', '10300', label, 'AFTER_STOP'));
            if (mode === 'replay-timeout') throw Object.assign(new DoraError('private fixture output'), { code: 'TIMEOUT' });
          }
          return { code: 0 };
        }
        stream = output;
        onDispatch();
        return new Promise((_, reject) => stream.signal.addEventListener('abort', () => setImmediate(() => {
          if (mode === 'drain-on-close' && stream.drainOnAbort) {
            write(stream, row(stop, '99042', label, 'final renderer row') + row(stop, 'shell', 'ResDoraLogcat', nonce)
              + row(stop, '99042', label, 'AFTER_STOP'));
          }
          reject(Object.assign(new DoraError('cancelled'), { code: 'ABORTED' }));
        }), { once: true }));
      },
      mark: async (tag, value, stopping) => {
        if (!stopping) { write(stream, row(ready, 'shell', tag, value)); return; }
        stopWrites++;
        nonce = value;
        if (mode !== 'drain-on-close') write(stream, '1797666268.574428 0 301');
      },
    });
    started = await capture.ready();
    write(stream, row(attach, 'u0_a300', label, 'attachChecked') + row(last, '99043', label, 'WRONG_UID'));
    const result = await capture.finish('requested');
    const live = fs.readFileSync(result.log, 'utf8');
    assert.equal(stopWrites, 1);
    assert.match(live, /attachChecked/);
    assert.doesNotMatch(live, /WRONG_UID|AFTER_STOP|1797666268\.574428/);
    assert.equal(result.endEpoch, mode === 'no-marker' ? null : stop);
    const persisted = JSON.parse(fs.readFileSync(result.receipt, 'utf8'));
    assert.equal(persisted.endEpoch, result.endEpoch);
    assert.deepEqual(persisted.fallback, result.fallback);
    if (mode === 'drain-on-close') {
      assert.equal(result.captureStatus, 'COMPLETE');
      assert.equal(result.stopFence, 'OBSERVED');
      assert.equal(result.endEpochSource, 'live');
      assert.equal(result.discardedPartialAtStop, false);
      assert.match(live, /final renderer row/);
      assert.equal(result.fallback, undefined);
      assert.deepEqual(dumps, []);
      continue;
    }
    assert.equal(result.captureStatus, 'PARTIAL');
    assert.equal(result.stopFence, 'NOT_DRAINED');
    assert.equal(result.endEpochSource, mode === 'no-marker' ? null : 'dump-marker');
    assert.equal(result.lastReceivedEpoch, last);
    assert.equal(result.lastPersistedEpoch, attach);
    assert.equal(result.droppedLines, 0);
    assert.equal(result.discardedPartialAtStop, true);
    assert.equal(dumps.length, 2);
    for (const [i, dump] of dumps.entries()) {
      assert.deepEqual(dump.args.slice(0, 4), ['logcat', '-d', '-b', i === 0 ? 'main' : 'all']);
      assert(!dump.args.includes('-T'));
      assert(dump.operation && dump.packageReply && !dump.long && dump.ms <= 8000);
      assert.equal(dump.logExists, i === 1);
      assert.equal(dump.receiptExists, false);
    }
    assert.deepEqual(dumps[0].args.slice(-2), ['ResDoraLogcat:V', '*:S']);
    assert.deepEqual(dumps[1].args.slice(-2), mode === 'replay-capped' ? ['--uid=10300,99042', '*:V'] : ['WebView/JNI:V', '*:S']);
    assert.deepEqual(result.fallback.filter, filter);
    if (mode === 'replay-timeout') {
      assert.equal(result.fallback.status, 'PARTIAL');
      assert.deepEqual(result.fallback.deviceReplay, { status: 'UNAVAILABLE', reason: 'timeout' });
      assert.equal(result.fallback.source, 'live-retained');
      assert.match(fs.readFileSync(result.fallback.log, 'utf8'), /attachChecked/);
    } else {
      assert.equal(result.fallback.source, 'device-dump');
      assert.equal(result.fallback.status, mode === 'replay-capped' ? 'PARTIAL' : 'CAPTURED');
      const artifact = fs.readFileSync(result.fallback.log, 'utf8');
      assert.match(artifact, /code=-2100 renderer timed out/);
      assert.doesNotMatch(artifact, /BEFORE_START|AFTER_STOP|WRONG_UID|WRONG_TAG|replay-must-mask/);
      assert.equal(fs.statSync(result.fallback.log).mode & 0o777, 0o600);
      assert(Buffer.byteLength(artifact) <= 5500);
    }
  }
  // SDK 35 neg3: 84 MB crossed the old unfiltered wire for 95 app rows.
  // Model a slow link without allocating the noise and a finite logd ring.
  for (const mode of ['scoped-healthy', 'wrapped-ring', 'early-ring', 'early-ring-no-fence']) {
    const since = '1797669342.494880902', ready = '1797669348.642697';
    const link = '1797669717.990507', lastApp = '1797669754.122993', lastWire = '1797669761.015179', stop = '1797669790.120300';
    const fences = ['1797669433.356635', '1797669565.785362', '1797669633.267958', '1797669694.903686'];
    const watermarks = ['1797669393.173575', '1797669520.283567', '1797669600.000000', '1797669670.000000'];
    const tags = ['TTKUT', 'WebView/JNI', 'WebView/Host', 'WebView/VirtualDisplay'];
    const readers = [], dumps = [], handoffs = fences.map(() => Promise.withResolvers());
    const wrap = mode === 'wrapped-ring', early = mode.startsWith('early-ring'), proof = mode === 'early-ring';
    let epoch = ready, roll = 0, nonce, stopStarted = false;
    const row = (at, sender, label, msg) => Buffer.from(`${at} ${sender} 1234 1234 I ${label}: ${msg}\n`);
    const forwards = (reader, label) => !reader.args.includes('*:S') || reader.args.includes(`${label}:V`);
    const send = (reader, label, msg, at = epoch, sender = 'shell') => {
      if (!reader.output.signal.aborted && !reader.backlogged && forwards(reader, label)) {
        reader.output.onOutput('stdout', row(at, sender, label, msg));
      }
    };
    const load = (reader, bytes) => {
      if (forwards(reader, 'UnrelatedChurn') && bytes > 16 * 1024 * 1024) reader.backlogged = true;
    };
    const capture = createLogStream({ dir: streamDir, bundle, uid: '10667', since, filter: { tags }, rolloverMs: 20,
      markerWait: 10, stopWait: early ? 50 : 10, stopProbeDelay: early ? 2 : 1000,
      device: async (args, _timeout, { stream: output, onDispatch, operation }) => {
        if (args.includes('-d')) {
          dumps.push({ args, operation, liveOpen: !readers.at(-1).output.signal.aborted });
          if (proof && args[3] === 'main' && !args.includes('-T')) {
            output.onOutput('stdout', row(stop, 'shell', 'ResDoraLogcat', nonce));
          } else if (early && args[3] === 'all' && args.includes('WebView/JNI:V') && !args.includes('-T')) {
            output.onOutput('stdout', row(lastApp, 'u0_i42', 'WebView/JNI', 'isolated renderer replay'));
            if (proof) output.onOutput('stdout', row('1797669790.120300001', '10667', 'TTKUT', 'post-fence row'));
          }
          return { code: 0 };
        }
        const index = readers.push({ args, output, backlogged: false }) - 1;
        onDispatch();
        return new Promise((_, reject) => output.signal.addEventListener('abort', () => {
          if (!stopStarted) handoffs[index]?.resolve();
          reject(Object.assign(new DoraError('cancelled'), { code: 'ABORTED' }));
        }, { once: true }));
      },
      mark: async (label, message) => {
        const active = readers.at(-1);
        if (message.includes(':handoff:')) {
          const outgoing = readers.at(-2), index = roll++;
          load(outgoing, index < 2 ? 18 * 1024 * 1024 : 0);
          if (wrap && index < 2) {
            outgoing.backlogged = true;
            send(active, 'TTKUT', `bridged-${index}`, fences[index].replace(/\d$/, '0'), '10667');
          }
          send(outgoing, label, message, fences[index]);
          send(active, label, message, fences[index]);
        } else if (message.endsWith(':stop')) {
          stopStarted = true;
          nonce = message;
          load(active, 18_778_921);
          if (wrap || early) active.output.onOutput('stdout', Buffer.from('1797669761.015180 shell 1234'));
          else send(active, label, message, stop);
        } else send(active, label, message);
      },
    });
    const started = await capture.ready();
    assert(started.wireTags.includes('ResDoraLogcat'));
    for (const [i, handoff] of handoffs.entries()) {
      send(readers.at(-1), 'ActivityManager', 'watermark', watermarks[i]);
      const deadline = setTimeout(() => handoff.reject(Error(`SDK 35 fixture did not rotate: ${i}`)), 1000);
      try { await handoff.promise; } finally { clearTimeout(deadline); }
    }
    epoch = link;
    await capture.phase('open-url');
    send(readers.at(-1), 'TTKUT', 'last owned app row', lastApp, '10667');
    send(readers.at(-1), 'ActivityManager', 'unrelated later row', lastWire, '1000');
    const result = await capture.finish('requested');
    assert.equal(readers.length, 5);
    for (const reader of readers) {
      assert(reader.args.includes('TTKUT:V') && reader.args.includes('ResDoraLogcat:V') && reader.args.includes('*:S'));
      assert(!reader.args.some(arg => arg.startsWith('--uid=')));
    }
    assert.deepEqual(readers.slice(1).map(reader => reader.args[4]), watermarks);
    assert.deepEqual(result.handoffs.map(handoff => handoff.previousFenceSeen), [!wrap, !wrap, true, true]);
    assert.deepEqual(result.handoffs.map(handoff => handoff.verified), [!wrap, !wrap, true, true]);
    assert.equal(result.droppedLines, 0);
    if (mode === 'scoped-healthy') {
      assert.equal(result.captureStatus, 'COMPLETE');
      assert.equal(result.stopFence, 'OBSERVED');
      assert.equal(result.endEpoch, stop);
      assert.equal(result.endEpochSource, 'live');
      assert.equal(result.fallback, undefined);
      assert.deepEqual(dumps, []);
    } else {
      assert.equal(result.captureStatus, 'PARTIAL');
      assert.equal(result.stopFence, 'NOT_DRAINED');
      assert.equal(result.lastReceivedEpoch, lastWire);
      assert.equal(result.lastPersistedEpoch, lastApp);
      assert.equal(result.endEpoch, proof ? stop : null);
      assert.equal(result.endEpochSource, proof ? 'dump-marker' : null);
      assert.equal(result.stopProbe.status, proof ? 'FOUND' : 'NOT_OBSERVED');
      assert(dumps.length === 2 && dumps.every(probe => probe.operation && probe.liveOpen === early));
      assert(dumps.every(probe => !probe.args.includes('-T') && !probe.args.some(arg => arg.startsWith('--uid='))));
      assert.equal(result.fallback.deviceReplay.status, early ? 'CAPTURED' : 'EMPTY');
      assert.equal(result.fallback.source, early ? 'device-dump' : 'live-retained');
      const evidence = fs.readFileSync(result.fallback.log, 'utf8');
      assert.match(evidence, early ? /isolated renderer replay/ : /last owned app row/);
      assert.doesNotMatch(evidence, /ResDoraLogcat|unrelated later row|post-fence row/);
      if (wrap) assert.match(evidence, /bridged-0[\s\S]*bridged-1/);
    }
  }
  let observedBytes = 0;
  const bytes = 25 * 1024 * 1024;
  await command(process.execPath, ['-e', `process.stdout.write(Buffer.alloc(${bytes}))`], 'fixture reader', {
    discardStdout: true, continuousStdout: true, onOutput: (_, chunk) => { observedBytes += chunk.length; },
  });
  assert.equal(observedBytes, bytes);
} finally { fs.rmSync(streamDir, { recursive: true, force: true }); }

console.log('Dora lifecycle, provenance, cancellation and cleanup scenarios passed');
