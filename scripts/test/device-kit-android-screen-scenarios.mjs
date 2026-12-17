import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({
  dir, env, app, bundle, project, update, calls, short, lease, pass, blocked, blockedAfterForegroundWait,
  isAndroidStart, dismissKeyguard, androidCapture, apk, packageArgs, wakeKey
}) => {

  blocked('DEVICE_FORBIDDEN', 'info', 'iphone15pm');
  blocked('DEVICE_FORBIDDEN', 'open-url', 'iphone15pm', ...app, '--url', 'fixture://control/ping');
  lease('ipad-air');
  blocked('DEVICE_UNQUALIFIED', 'open-url', 'ipad-air', ...app, '--url', 'fixture://control/ping');
  blocked('LEASE_REQUIRED', 'info', 's21');
  blocked('LEASE_REQUIRED', 'keyevent', 's21', '--key', 'POWER');
  lease('s21', { pid: 2147483647 });
  blocked('LEASE_REQUIRED', 'info', 's21');
  lease('s21', { start: short() - 7200 });
  blocked('LEASE_REQUIRED', 'info', 's21');
  lease('s21', { start: short() - 65, until: '+1m' });
  blocked('LEASE_EXPIRED', 'info', 's21');
  lease('s21', { project: 'wrong-project' });
  blocked('LEASE_REQUIRED', 'info', 's21');
  assert.deepEqual(calls(), []);

  lease('s21');
  assert.equal(pass('info', 's21').observed, 'device');
  assert.equal(pass('screen-state', 's21').screen, 'off-or-dozing');
  assert.equal(pass('wake', 's21').screen, 'on');
  assert.equal(pass('ensure-unlocked', 's21').locked, false);
  assert.deepEqual(pass('preflight', 's21', '--thermal').thermal, { batteryDecic: 295, ready: true });
  update({ temperature: 296 });
  blocked('THERMAL_GATE', 'preflight', 's21', '--thermal');
  assert.equal(pass('volume', 's21', '--set', '5').value, 5);
  const baseline = path.join(dir, 'baseline.json');
  const handback = path.join(dir, 'handback.json');
  update({ cellular: true });
  pass('safe-state', 's21', '--snapshot', baseline);
  update({ airplane: true, wifi: false, bluetooth: false, cellular: false, volume: 2 });
  const restored = pass('safe-state', 's21', '--restore', baseline, '--reason', 'Restore fixture radios', '--receipt', handback);
  assert.deepEqual(restored.fields, { airplane: false, wifi: true, bluetooth: true, cellular: true, volume: 5, screen: 'on' });
  assert.equal(JSON.parse(fs.readFileSync(handback)).comparison.bluetooth.status, 'VERIFIED');
  assert.deepEqual(pass('info', 's21').radio.pending, []);
  const radioNotes = fs.readFileSync(path.join(dir, 'notes', 's21.radio.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(radioNotes.find(note => note.event === 'radio-change-result').changed, ['airplane', 'wifi', 'bluetooth', 'cellular']);
  pass('screenshot', 's21', '--out', path.join(dir, 'android.png'));
  blocked('EVIDENCE_PATH', 'screenshot', 's21', '--out', path.join(dir, 'android.png'));
  blocked('UNINSTALL_FORBIDDEN', 'uninstall', 's21');
  blocked('USAGE', 'clear-data', 's21');
  blocked('OWNER_UNVERIFIED', 'launch', 's21', '--bundle', 'com.ss.android.ugc.trill', '--name', 'TikTok');
  fs.writeFileSync(apk, 'version-one');
  update({ installPolicy: true });
  blocked('INSTALL_POLICY', 'install', 's21', ...packageArgs());
  update({ installPolicy: false });
  assert.equal(pass('install', 's21', ...packageArgs()).version, '1.0/1');
  fs.writeFileSync(apk, 'version-two');
  assert.equal(pass('install', 's21', ...packageArgs()).version, '2.0/2');
  const launched = pass('launch', 's21', ...app, '--activity', '.FixtureActivity', '--arg', '--demo', '--env', 'FIXTURE=hello');
  assert.deepEqual(launched.pids, [330]);
  assert.equal(launched.foreground, true);
  const beforeWake = calls().length;
  update({ awake: false, locked: false });
  const fromSleep = pass('launch', 's21', ...app);
  assert.equal(fromSleep.screenReadiness.before.screen, 'off-or-dozing');
  assert.deepEqual(fromSleep.screenReadiness.actions, ['KEYCODE_WAKEUP']);
  assert.equal(fromSleep.screenAfterLaunch.screen, 'on');
  const wakeCalls = calls().slice(beforeWake);
  assert.ok(wakeCalls.findIndex(wakeKey) >= 0 && wakeCalls.findIndex(wakeKey) < wakeCalls.findIndex(isAndroidStart));

  update({ awake: false, locked: true });
  const beforeInsecure = calls().length;
  const fromInsecure = pass('screenshot', 's21', '--out', path.join(dir, 'insecure-after-wake.png'));
  assert.equal(fromInsecure.screenReadiness.before.secure, false);
  assert.deepEqual(fromInsecure.screenReadiness.actions, ['KEYCODE_WAKEUP', 'dismiss-keyguard']);
  assert.equal(fromInsecure.screenBeforeScreenshot.locked, false);
  const insecureCalls = calls().slice(beforeInsecure);
  const wakeIndex = insecureCalls.findIndex(wakeKey), dismissIndex = insecureCalls.findIndex(dismissKeyguard);
  assert.ok(wakeIndex >= 0 && wakeIndex < dismissIndex && dismissIndex < insecureCalls.findIndex(androidCapture));
  assert.ok(insecureCalls.slice(wakeIndex + 1, dismissIndex).some(row => row.args[3] === "'dumpsys' 'window' 'policy'"));

  update({ awake: true, locked: true, androidSecure: true });
  const beforeSecure = calls().length;
  const secureLaunch = JSON.parse(blocked('SCREEN_LOCKED_SECURE', 'launch', 's21', ...app).stdout).details;
  assert.equal(secureLaunch.screenReadiness.after.secure, true);
  assert.deepEqual(secureLaunch.screenReadiness.actions, []);
  const secureShot = path.join(dir, 'secure-no-capture.png');
  blocked('SCREEN_LOCKED_SECURE', 'screenshot', 's21', '--out', secureShot);
  assert.equal(fs.existsSync(secureShot), false);
  assert.ok(!calls().slice(beforeSecure).some(row => [isAndroidStart, androidCapture, dismissKeyguard, wakeKey].some(test => test(row))));

  update({ androidSecure: false, lockSecurityUnknown: true });
  const beforeUnknownLock = calls().length;
  blocked('SCREEN_LOCK_UNVERIFIED', 'launch', 's21', ...app);
  assert.ok(!calls().slice(beforeUnknownLock).some(row => dismissKeyguard(row) || isAndroidStart(row)));

  update({ androidKeyguardUser: 10, lockSecurityUnknown: false });
  const beforeOtherUser = calls().length;
  blocked('SCREEN_LOCKED', 'launch', 's21', ...app);
  assert.ok(!calls().slice(beforeOtherUser).some(row => dismissKeyguard(row) || isAndroidStart(row)));

  update({ androidKeyguardUser: 0, dismissNoEffect: true });
  const stuckKeyguard = JSON.parse(blocked('SCREEN_LOCKED', 'launch', 's21', ...app).stdout).details;
  assert.deepEqual(stuckKeyguard.screenReadiness.actions, ['dismiss-keyguard']);
  assert.equal(stuckKeyguard.screenReadiness.after.locked, true);

  update({ awake: false, locked: false, dismissNoEffect: false, wakeNoEffect: true });
  const beforeNoWake = calls().length;
  const noWake = JSON.parse(blocked('SCREEN_OFF', 'launch', 's21', ...app).stdout).details;
  assert.deepEqual(noWake.screenReadiness.actions, ['KEYCODE_WAKEUP']);
  assert.equal(noWake.screenReadiness.after.screen, 'off-or-dozing');
  assert.ok(!calls().slice(beforeNoWake).some(isAndroidStart));

  update({ awake: true, wakeNoEffect: false, screenSleepsOnLaunch: true, nullFocus: true, androidForegroundUnknown: true });
  const beforeSleepAfterStart = calls().length;
  const screenOff = JSON.parse(blockedAfterForegroundWait('SCREEN_OFF', 'launch', 's21', ...app).stdout).details;
  assert.equal(screenOff.screenAfterLaunch.screen, 'off-or-dozing');
  assert.deepEqual(screenOff.focus, { mCurrentFocus: null, mFocusedApp: null, topResumedActivity: null });
  assert.deepEqual(screenOff.screenshot, { status: 'UNVERIFIED', reason: 'SCREEN_OFF' });
  assert.ok(calls().slice(beforeSleepAfterStart).some(isAndroidStart));
  assert.ok(!calls().slice(beforeSleepAfterStart).some(row => wakeKey(row) || androidCapture(row)));
  update({ awake: true, screenSleepsOnLaunch: false, nullFocus: false, androidForegroundUnknown: false });

  const hold = path.join(dir, 'locks', 's21.d');
  const started = short();
  lease('s21', { start: started });
  fs.writeFileSync(path.join(hold, 'priority'), 'low');
  fs.writeFileSync(path.join(hold, 'preempt.json'), JSON.stringify({ by: 'device-kit-fixture', pid: String(process.pid),
    start: String(started), waiter: 'normal-waiter' }));
  blocked('PREEMPTED', 'wake', 's21');
  blocked('PREEMPTED', 'keyevent', 's21', '--key', 'HOME');
  assert.equal(pass('keyevent', 's21', '--key', 'POWER').screen, 'off-or-dozing');

  console.log('device-kit android-screen scenarios passed');
});
