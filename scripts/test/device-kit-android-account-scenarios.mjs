import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { androidProcessIds } from '../res/device-platform.mjs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({
  rulesOwner, dir, env, bundle, by, project, update, calls, lease, pass, blocked, fastForegroundCommand,
  blockedAfterForegroundWait, register, sha256, approval, readOnlyUrl, card, appendCards, addCard,
  isAndroidStart, isAndroidForeground, isScreencap, assertFailureShot, apk, digest, setupAndroid
}) => {
  setupAndroid();
  const accountName = 'TikTok';
  addCard('C-fixture-approved', { deviceTestPackage: 'com.ss.iphone.ugc.TrillInhouse1' });
  addCard('C-fixture-other', {}, { project: 'another-project' });
  env.FIXTURE_BUNDLE = 'com.ss.android.ugc.trill';
  env.FIXTURE_NAME = accountName;
  const androidAccount = ['--bundle', env.FIXTURE_BUNDLE, '--name', accountName];
  register('s21', project, '2.0/2');
  blocked('PROTECTED_APP', 'launch', 's21', ...androidAccount, ...approval('C-fixture-approved'));
  blocked('PROTECTED_APP', 'install', 's21', ...androidAccount, '--artifact', apk, '--sha256', digest());

  const accountCard = 'C-fixture-android';
  const androidScopes = { deviceTestPackage: env.FIXTURE_BUNDLE, devices: ['s21'],
    deviceTestReadOnlyUrl: [readOnlyUrl, 'fixture://view/second-page?a=1&b=2'],
    deviceTestKeys: ['HOME', 'POWER', 'BACK'] };
  addCard(accountCard, androidScopes);
  const androidInstallCard = 'C-fixture-android-install';
  addCard(androidInstallCard, androidScopes, { testApkSha256: digest() });
  const androidInstall = [...androidAccount, ...approval(androidInstallCard), '--artifact', apk, '--sha256', digest()];
  addCard('C-fixture-android-single', { ...androidScopes, deviceTestReadOnlyUrl: readOnlyUrl, deviceTestKeys: ['HOME'] });
  addCard('C-fixture-android-other-package', { ...androidScopes, deviceTestPackage: 'com.example.other' });
  addCard('C-fixture-android-other-device', { ...androidScopes, devices: ['iphone11'] });
  env.FIXTURE_NAME = 'TikTok (trill inhouse, user account)';
  register('s21', project, '2.0 (2)');
  env.FIXTURE_NAME = accountName;
  const androidApproved = [...androidAccount, ...approval(accountCard)];
  blocked('PROTECTED_APP', 'install', 's21', ...androidAccount, ...approval('C-fixture-other'), '--artifact', apk, '--sha256', digest());
  assert.equal(pass('install', 's21', ...androidInstall).version, '2.0/2');
  const scopeCard = 'C-fixture-android-scope', titleForPin = 'S21 fixture APK';
  addCard(scopeCard, { ...androidScopes, title: titleForPin, testApkSha256: 'a'.repeat(64) });
  const shaScope = { scopeSource: titleForPin, testApkSha256: [digest()] };
  appendCards(card(scopeCard, 'scope', project, { ...shaScope, by: 'peer-session' }));
  const scopedInstall = [...androidAccount, ...approval(scopeCard), '--artifact', apk, '--sha256', digest()];
  const beforePeerPin = calls().length;
  assert.match(blocked('PROTECTED_APP', 'install', 's21', ...scopedInstall).stderr,
    /scope change needs a new user card or the rules owner/);
  assert.match(blocked('PROTECTED_APP', 'launch', 's21', ...androidAccount, ...approval(scopeCard)).stderr,
    /scope change needs a new user card or the rules owner/);
  assert.ok(!calls().slice(beforePeerPin).some(row => row.tool === 'adb'
    && (row.args[2] === 'install' || row.args.at(-1).includes("'am' 'start'"))));
  appendCards(card(scopeCard, 'scope', project, { ...shaScope, by: rulesOwner }));
  assert.equal(pass('install', 's21', ...scopedInstall).sha256, digest());
  const secondUrl = androidScopes.deviceTestReadOnlyUrl[1];
  const androidRun = path.join(dir, 'open-android.json');
  const androidEvidence = name => path.join(dir, name + '.log');
  // Reconstructed from the S21 report (the raw ps output was not saved).
  assert.deepEqual(androidProcessIds(`  PID  NAME\r\n\r\n31670 ${env.FIXTURE_BUNDLE}\r\n` +
    ` 31671\t${env.FIXTURE_BUNDLE}:service with space\r\n  99 [kworker/u16:3 some queue]\n` +
    ` 98 ${env.FIXTURE_BUNDLE}.other\n PID NAME\n 31670 ${env.FIXTURE_BUNDLE}\n`, env.FIXTURE_BUNDLE), [31670, 31671]);
  assert.throws(() => androidProcessIds('PID NAME\nabc malformed', env.FIXTURE_BUNDLE), /inventory row/);
  assert.equal(pass('open-url', 's21', '--bundle', env.FIXTURE_BUNDLE, '--url', 'fixture://control/page').foreground, true);
  const noDeviceCalls = calls().length;
  blocked('PROTECTED_APP', 'open-url', 's21', ...androidApproved, '--url', secondUrl + 'x');
  blocked('PROTECTED_APP', 'open-url', 's21', ...androidAccount, ...approval('C-fixture-android-other-package'), '--url', readOnlyUrl);
  blocked('PROTECTED_APP', 'open-url', 's21', ...androidAccount, ...approval('C-fixture-android-other-device'), '--url', readOnlyUrl);
  blocked('PROTECTED_APP', 'launch', 's21', ...androidApproved, '--activity', '.FixtureActivity');
  blocked('PROTECTED_APP', 'launch', 's21', ...androidApproved, '--env', 'FIXTURE=hello');
  blocked('PROTECTED_APP', 'launch', 's21', ...androidApproved, '--arg', 'fixture');
  blocked('PROTECTED_APP', 'terminate', 's21', ...androidAccount);
  blocked('USAGE', 'dumpsys', 's21', ...androidApproved, '--service', 'settings', '--out', androidEvidence('bad-service'));
  blocked('PROTECTED_APP', 'keyevent', 's21', ...androidApproved, '--key', 'ENTER');
  blocked('PROTECTED_APP', 'keyevent', 's21', ...androidAccount, ...approval('C-fixture-android-single'), '--key', 'BACK');
  blocked('PROTECTED_APP', 'logs', 's21', ...androidAccount, '--out', androidEvidence('unapproved-log'));
  blocked('USAGE', 'logs', 's21', ...androidApproved, '--tag', '*:V', '--out', androidEvidence('bad-tag'));
  assert.equal(calls().length, noDeviceCalls);

  update({ apkSignerFailure: true });
  assert.equal(pass('preflight', 's21', ...androidAccount).ownership.version, '2.0/2');
  update({ apkSignerFailure: false, pullFailure: true, androidHashUnavailable: true });
  assert.equal(pass('preflight', 's21', ...androidAccount).ownership.version, '2.0/2');
  update({ cmdDumpFailure: true });
  assert.equal(pass('preflight', 's21', ...androidAccount).ownership.version, '2.0/2');
  blocked('SIGNATURE_OR_VERSION', 'install', 's21', ...androidInstall);
  const openUrlArgs = [...androidApproved, '--url', secondUrl];
  const openWindow = (pkg, activity) => `mCurrentFocus=Window{f00 u0 ${pkg}/${activity}}`;
  const openResumed = activity => `topResumedActivity=ActivityRecord{f01 u0 ${env.FIXTURE_BUNDLE}/${activity} t1}`;
  const splashWindow = openWindow(env.FIXTURE_BUNDLE, '.SplashActivity');
  const splashResumed = openResumed('.SplashActivity');

  update({ pullFailure: false, androidHashUnavailable: false, cmdDumpFailure: false, androidPID: 330, awake: true, locked: false,
    launchWindow: splashWindow, launchActivities: splashResumed });
  const warmOpenStart = calls().length;
  assert.equal(pass('open-url', 's21', ...androidAccount, ...approval('C-fixture-android-single'), '--url', readOnlyUrl).foreground, true);
  assert.equal(calls().slice(warmOpenStart).filter(isAndroidForeground).length, 1);

  const transition = ['splash-gap', 'starting-window', 'starting-window', ...Array(8).fill('splash'), 'route'];
  update({ androidPID: 0, launchWindow: null, launchActivities: null, focusSequence: transition });
  const coldOpenStart = calls().length;
  env.FIXTURE_FOREGROUND_TICK = '500';
  const coldResult = fastForegroundCommand('open-url', 's21', ...openUrlArgs, '--receipt', androidRun);
  delete env.FIXTURE_FOREGROUND_TICK;
  assert.equal(coldResult.status, 0, coldResult.stderr);
  const coldOpen = JSON.parse(coldResult.stdout);
  assert.equal(coldOpen.foreground, true);
  assert.deepEqual(coldOpen.pids, [330]);
  assert.equal(JSON.parse(fs.readFileSync(androidRun)).pids[0], 330);
  const coldOpenTrace = calls().slice(coldOpenStart);
  const isPidof = row => row.tool === 'adb' && row.args[3]?.startsWith("'pidof'");
  assert.equal(coldOpenTrace.filter(isAndroidStart).length, 1);
  assert.match(coldOpenTrace.find(isAndroidStart).args.at(-1), /'--user' '0'/);
  assert.ok(coldOpenTrace.find(isAndroidStart).args.at(-1)
    .includes("'android.intent.action.VIEW' '-d' '" + secondUrl + "' '-p' '" + env.FIXTURE_BUNDLE + "'"));
  assert.equal(coldOpenTrace.filter(isAndroidForeground).length, transition.length + 2);
  assert.ok(coldOpenTrace.findIndex(isPidof) < coldOpenTrace.findIndex(isAndroidStart));
  assert.ok(coldOpenTrace.findLastIndex(isPidof) > coldOpenTrace.findLastIndex(isAndroidForeground));
  assert.ok(!coldOpenTrace.some(isScreencap));

  const foreignPackage = 'com.android.permissioncontroller';
  update({ androidPID: 0, launchWindow: openWindow(foreignPackage, '.GrantPermissionsActivity'),
    launchActivities: openResumed('.FixtureActivity') });
  const foreignOpen = assertFailureShot(blocked('FOREGROUND_MISMATCH', 'open-url', 's21', ...openUrlArgs));
  assert.equal(foreignOpen.foreground, false);
  assert.equal(foreignOpen.focus.mCurrentFocus.packageName, foreignPackage);
  assert.equal(foreignOpen.focus.topResumedActivity.packageName, env.FIXTURE_BUNDLE);

  // Simulate the final polls returning only the window readback.
  update({ androidPID: 0, launchWindow: splashWindow, launchActivities: splashResumed, androidForegroundReadsLeft: 2 });
  const timedOutReceipt = path.join(dir, 'open-android-timeout.json');
  const timedOutResult = blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'open-url', 's21', ...openUrlArgs, '--receipt', timedOutReceipt);
  const timedOutOpen = assertFailureShot(timedOutResult);
  assert.equal(timedOutOpen.attempts, 10, 'the 20 s deadline allows ten polls on the 2 s fixture clock');
  assert.equal(timedOutOpen.foreground, 'UNVERIFIED');
  assert.equal(timedOutOpen.lastCompleteFocus.mCurrentFocus.activity, '.SplashActivity');
  assert.equal(timedOutOpen.lastCompleteFocus.topResumedActivity.activity, '.SplashActivity');
  assert.match(timedOutResult.stderr, /last complete: .*topResumedActivity=.*\.SplashActivity/);
  assert.ok(!fs.existsSync(timedOutReceipt));
  update({ launchWindow: null, launchActivities: null, androidForegroundReadsLeft: undefined });
  for (const service of ['activity', 'package', 'meminfo', 'audio', 'media.audio_flinger']) {
    assert.equal(pass('dumpsys', 's21', ...androidApproved, '--service', service, '--out', androidEvidence(service)).service, service);
  }
  assert.match(fs.readFileSync(androidEvidence('audio'), 'utf8'), /state:started/);
  assert.match(fs.readFileSync(androidEvidence('media.audio_flinger'), 'utf8'), /active-track/);
  assert.doesNotMatch(fs.readFileSync(androidEvidence('audio'), 'utf8') + fs.readFileSync(androidEvidence('media.audio_flinger'), 'utf8'), /unrelated/);
  const pulls = () => calls().filter(row => row.tool === 'adb' && row.args[2] === 'pull').length;
  const deviceHashes = () => calls().filter(row => row.tool === 'adb' && row.args[3]?.includes("'res-installed-sha256'")).length;
  function sample(name) {
    const before = calls().length;
    const start = performance.now();
    const result = pass('dumpsys', 's21', ...androidApproved, '--service', 'audio', '--out', androidEvidence(name));
    const elapsed = performance.now() - start;
    const native = calls().slice(before).find(row => row.tool === 'adb' && row.args.at(-1) === "'dumpsys' 'audio'");
    const at = Date.parse(result.executedAt);
    assert.ok(at <= native.at && native.at - at < 1000);
    return elapsed;
  }
  update({ pullDelay: 500, androidUpdate: '2026-12-03 10:05:08' });
  const beforeSamples = pulls(), beforeHashes = deviceHashes();
  const cold = sample('cache-cold');
  assert.equal(pulls(), beforeSamples);
  assert.equal(deviceHashes(), beforeHashes + 1);
  const warm = sample('cache-hit');
  assert.equal(pulls(), beforeSamples);
  assert.equal(deviceHashes(), beforeHashes + 1);
  update({ pullDelay: 0, apkPath: 'replaced' });
  sample('cache-path');
  assert.equal(pulls(), beforeSamples);
  assert.equal(deviceHashes(), beforeHashes + 2);
  update({ androidCode: '3', androidAPK: 'version-three' });
  register('s21', project, '3.0/3');
  sample('cache-code');
  assert.equal(pulls(), beforeSamples + 1); // New digest needs SDK metadata.
  update({ androidCode: '2', androidAPK: 'version-two', noUpdateTime: true });
  register('s21', project, '2.0/2');
  sample('cache-missing-marker');
  sample('cache-missing-marker-again');
  assert.equal(pulls(), beforeSamples + 1);
  assert.equal(deviceHashes(), beforeHashes + 5);
  update({ noUpdateTime: false });
  sample('cache-repopulate');
  assert.equal(pulls(), beforeSamples + 1);
  // Even a same-second take with the same owner and PID gets a new hold directory.
  const hold = path.join(dir, 'locks', 's21.d');
  const old = fs.readFileSync(path.join(hold, 'info'));
  fs.renameSync(hold, hold + '.old');
  fs.mkdirSync(hold);
  fs.writeFileSync(path.join(hold, 'info'), old);
  sample('cache-new-lease');
  assert.equal(pulls(), beforeSamples + 1);
  assert.equal(deviceHashes(), beforeHashes + 7);
  const runReceipt = JSON.parse(fs.readFileSync(androidRun));
  assert.ok(Date.parse(runReceipt.executedAt) <= calls().findLast(row => row.tool === 'adb'
    && row.args.at(-1).includes("'android.intent.action.VIEW'")).at);
  console.log(`device-kit audio timing: known SHA=${Math.round(cold)}ms fingerprint=${Math.round(warm)}ms (fixture pull delay=500ms)`);
  update({ awake: true, locked: false });
  const pinnedAndroid = [...androidAccount, ...approval(androidInstallCard)];
  const beforeBack = calls().length;
  assert.equal(pass('keyevent', 's21', ...pinnedAndroid, '--key', 'BACK').foreground, true);
  update({ backLeavesApp: true });
  assert.equal(pass('keyevent', 's21', ...pinnedAndroid, '--key', 'BACK').foreground, false);
  blocked('FOREGROUND_MISMATCH', 'keyevent', 's21', ...pinnedAndroid, '--key', 'BACK');
  assert.equal(calls().slice(beforeBack).filter(row => row.tool === 'adb'
    && row.args.at(-1) === "'input' 'keyevent' 'KEYCODE_BACK'").length, 2);
  update({ backLeavesApp: false, background: false });
  assert.equal(pass('keyevent', 's21', ...androidApproved, '--key', 'HOME').foreground, false);
  update({ awake: true, locked: false });
  const sleepKeys = () => calls().filter(row => row.tool === 'adb'
    && row.args.at(-1) === "'input' 'keyevent' 'KEYCODE_SLEEP'").length;
  const beforeSleep = sleepKeys();
  const powerReceipt = androidEvidence('screen-restored');
  // Same protected-app card used above, which does not grant app key events.
  const slept = pass('keyevent', 's21', ...androidAccount, ...approval('C-fixture-android-single'), '--key', 'POWER', '--out', powerReceipt);
  assert.equal(slept.screen, 'off-or-dozing');
  assert.deepEqual(JSON.parse(fs.readFileSync(powerReceipt)), slept);
  assert.equal(pass('keyevent', 's21', '--key', 'POWER').screen, 'off-or-dozing');
  assert.equal(sleepKeys(), beforeSleep + 1, 'already sleeping must not dispatch a key');
  update({ awake: true, locked: false, sleepNoEffect: true });
  const stale = JSON.parse(blocked('KEYEVENT_UNVERIFIED', 'keyevent', 's21', '--key', 'POWER').stdout);
  assert.equal(stale.details.observed, 'on');
  assert.equal(sleepKeys(), beforeSleep + 2, 'failed readback must not repeat the mutation');
  update({ awake: false, locked: true, sleepNoEffect: false });
  const windowInput = androidEvidence('run-window-input');
  fs.writeFileSync(windowInput, '--------- beginning of main\n'
    + '1796310000.123455   330   331 I PageAudio: before boundary\n'
    + '1796310000.123457   330   331 I PageAudio: retained after boundary\n');
  update({ logBytesFile: windowInput, logChunkBytes: 1 });
  const sinceLogs = (name, ...filters) => pass('logs', 's21', ...androidApproved, '--since-receipt', androidRun,
    '--tag', 'PageAudio', '--seconds', '1', '--out', androidEvidence(name), ...filters);
  const covered = sinceLogs('covered-window');
  assert.equal(covered.pid, 330);
  assert.equal(covered.coverage, 'VERIFIED');
  assert.match(fs.readFileSync(androidEvidence('covered-window'), 'utf8'), /before boundary/);
  const unverified = sinceLogs('late-window', '--grep', 'retained');
  assert.equal(unverified.coverage, 'UNVERIFIED');
  assert.match(unverified.message, /coverage is UNVERIFIED/);
  assert.match(fs.readFileSync(androidEvidence('late-window'), 'utf8'), /retained after boundary/);
  assert.doesNotMatch(fs.readFileSync(androidEvidence('late-window'), 'utf8'), /before boundary/);
  assert.equal(sinceLogs('empty-window', '--grep', 'no-match').coverage, 'UNVERIFIED');
  assert.ok(calls().some(row => row.tool === 'adb'
    && row.args.at(-1).includes("'logcat' '--pid=330' '-T' '1796310000.123456789' '-v' 'threadtime' '-v' 'epoch' '-v' 'usec' '*:S' 'PageAudio:V'")));
  update({ deviceClock: '1796310601.123456789' });
  blocked('LOG_WINDOW_UNVERIFIED', 'logs', 's21', ...androidApproved, '--since-receipt', androidRun, '--out', androidEvidence('old-run'));

  console.log('device-kit android-account scenarios passed');
});
