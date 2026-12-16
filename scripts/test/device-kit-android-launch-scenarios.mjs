import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { androidForeground, androidLaunchFocus } from '../res/device-platform.mjs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({
  androidDumps, dir, app, bundle, by, task, update, calls, command, fastForegroundCommand, pass, blocked,
  blockedAfterForegroundWait, isAndroidStart, isAndroidForeground, isScreencap, isUiDump, isInput,
  assertFailureShot, setupAndroid
}) => {
  setupAndroid();
  const current = (owner, user = 0) => `mCurrentFocus=Window{f00 u${user} ${owner}/.FixtureActivity}`;
  const resumed = owner => `ResumedActivity: ActivityRecord{f01 u0 ${owner}/.FixtureActivity t1}`;
  const focusApp = `mFocusedApp=ActivityRecord{f02 u0 ${bundle}/.FixtureActivity t1}`;
  const display = (id, focus) => `  Display: mDisplayId=${id}\n    ${focus}\n`;
  assert.equal(androidForeground(display(0, current(bundle + ':push'))
    + display(2, current('com.example.foreign', 10)), resumed(bundle), bundle), true);
  assert.equal(androidForeground(display(0, current(bundle)) + 'mTopFocusedDisplayId=2', resumed(bundle), bundle), 'UNVERIFIED');
  assert.equal(androidForeground(display(0, 'mCurrentFocus=null\n' + focusApp),
    'Display #0 (activities from top to bottom):\n' + resumed(bundle)
    + '\nDisplay #2 (activities from top to bottom):\n' + resumed('com.example.foreign'), bundle), true);
  assert.equal(androidForeground('mCurrentFocus=null', resumed(bundle), bundle), true);
  assert.equal(androidForeground(current('com.example.foreign') + '\n' + focusApp, resumed(bundle), bundle), false);
  assert.equal(androidForeground('mCurrentFocus=Window{f00 u0 NotificationShade}\n' + focusApp, resumed(bundle), bundle), 'UNVERIFIED');
  assert.equal(androidForeground('mCurrentFocus=Window{f00 u0 Splash Screen ' + bundle + '}', resumed(bundle), bundle), true);
  const foreignOwner = 'com.example.foreign';
  const actualMain = `mCurrentFocus=Window{f00 u0 ${bundle}:main/com.vendor.different.MainActivity}`;
  const launchFocus = (window, activity) => androidLaunchFocus(window, activity, bundle);
  const alias = launchFocus(actualMain, resumed(foreignOwner));
  assert.equal(alias.foreground, true);
  assert.equal(alias.focus.mCurrentFocus.activity, 'com.vendor.different.MainActivity');
  assert.equal(alias.focus.mCurrentFocus.packageName, bundle);
  assert.equal(launchFocus(`mCurrentFocus=null\n${focusApp}`, resumed(foreignOwner)).foreground, true);
  assert.equal(launchFocus('mCurrentFocus=null\nmFocusedApp=null', resumed(bundle)).foreground, true);
  assert.equal(launchFocus('mCurrentFocus=null\nmFocusedApp=null', resumed(bundle).replace('ResumedActivity:', 'TopResumedActivity=')).foreground, true);
  assert.equal(launchFocus(current(foreignOwner) + '\n' + focusApp, resumed(bundle)).foreground, false);
  assert.equal(launchFocus(current(bundle, 10), resumed(bundle)).foreground, false);
  assert.equal(launchFocus('mCurrentFocus=Window{f00 u0 NotificationShade}\n' + focusApp, resumed(bundle)).foreground, 'UNVERIFIED');
  assert.equal(launchFocus(display(2, 'mCurrentFocus=null'), resumed(bundle)).foreground, 'UNVERIFIED');
  assert.equal(launchFocus(display(0, actualMain) + 'mTopFocusedDisplayId=2', resumed(bundle)).foreground, 'UNVERIFIED');
  assert.equal(launchFocus(undefined, resumed(bundle)).foreground, 'UNVERIFIED');
  const windowList = androidDumps.windowHistory + androidDumps.permissionWindowList;
  const controller = 'com.google.android.permissioncontroller';
  const permissionActivity = 'com.android.permissioncontroller.permission.ui.GrantPermissionsActivity';
  const realShape = launchFocus(windowList + '\n' + androidDumps.permissionDisplays, androidDumps.activities);
  assert.equal(realShape.foreground, false);
  assert.equal(realShape.focus.topFocusedDisplayId, 0);
  assert.equal(realShape.focus.mCurrentFocus.packageName, controller);
  assert.equal(realShape.focus.mCurrentFocus.activity, permissionActivity);
  assert.equal(realShape.focus.mFocusedApp.packageName, bundle);
  assert.equal(realShape.focus.topResumedActivity.packageName, bundle);
  const noTopDisplay = launchFocus(androidDumps.normalDisplays, androidDumps.activities.replace(
    /  ResumedActivity: .*$/, '  ResumedActivity: ActivityRecord{b02 u10 com.example.other/.OtherActivity t8}'));
  assert.equal(noTopDisplay.foreground, true);
  assert.equal(noTopDisplay.focus.topResumedActivity.field, 'Resumed');
  assert.equal(launchFocus(windowList, androidDumps.activities).foreground, 'UNVERIFIED');
  const namedLookalike = launchFocus('mCurrentFocus=Window{a01 u0 com.example.foreign/.GrantPermissionsActivity}', '');
  assert.equal(namedLookalike.focus.mCurrentFocus.dialog, undefined);
  const dispatchBefore = calls().length;
  // Reproduce mock-tool startup taking longer than the production I/O budget.
  update({ foregroundReadDelayMs: 2700 });
  assert.equal(pass('launch', 's21', ...app).foreground, true);
  update({ foregroundReadDelayMs: 0 });
  const dispatch = calls().slice(dispatchBefore);
  const resolverIndex = dispatch.findIndex(row => row.args[3]?.includes("'resolve-activity'"));
  assert.ok(resolverIndex >= 0 && resolverIndex < dispatch.findIndex(isAndroidStart));
  assert.match(dispatch.find(isAndroidStart).args[3], /'-n' 'com[.]example[.]device[.]fixture\/[.]FixtureActivity'$/);
  assert.doesNotMatch(dispatch.find(isAndroidStart).args[3], /'-p'/);

  const taskFront = 'Warning: Activity not started, its current task has been brought to the front';
  update({ androidLaunch: { stdout: 'Status: ok\nLaunchState: UNKNOWN (0)' } });
  assert.equal(pass('launch', 's21', ...app).foreground, true);
  update({ androidLaunch: { stderr: taskFront } });
  assert.equal(pass('launch', 's21', ...app).foreground, true);
  update({ androidLaunch: {} });
  assert.equal(JSON.parse(blocked('LAUNCH_UNVERIFIED', 'launch', 's21', ...app).stdout).details.foreground, true);
  update({ androidLaunch: { stdout: taskFront + '\nStatus: ok\nLaunchState: UNKNOWN (0)' } });
  assert.equal(pass('launch', 's21', ...app).foreground, true);
  const retryStart = calls().length;
  update({ focusSequence: ['splash-gap', 'main'] });
  assert.equal(pass('launch', 's21', ...app).foreground, true);
  const retryTrace = calls().slice(retryStart);
  assert.equal(retryTrace.filter(isAndroidStart).length, 1);
  assert.equal(retryTrace.filter(isAndroidForeground).length, 2);
  assert.ok(!retryTrace.some(isScreencap));
  assert.equal(retryTrace.filter(isUiDump).length, 1, 'inspect for an owned modal only after foreground settles');

  update({ androidForegroundUser: 10, androidForegroundReadsLeft: 1 });
  const crossUserLaunch = fastForegroundCommand('launch', 's21', ...app);
  assert.notEqual(crossUserLaunch.status, 0, crossUserLaunch.stdout);
  const differentUser = JSON.parse(crossUserLaunch.stdout).details;
  assert.equal(differentUser.foreground, false);
  assert.equal(differentUser.focus.topResumedActivity.user, 10);
  assert.ok(differentUser.attempts > 1);
  update({ androidForegroundUser: 0, androidForegroundReadsLeft: undefined, androidForegroundUnknown: true, nullFocus: true });
  const unknownFocus = assertFailureShot(blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'launch', 's21', ...app));
  assert.equal(unknownFocus.foreground, 'UNVERIFIED');
  assert.ok(unknownFocus.attempts > 1);
  assert.deepEqual(unknownFocus.focus, { mCurrentFocus: null, mFocusedApp: null, topResumedActivity: null });

  const permissionStart = calls().length;
  update({ launchWindow: windowList, launchWindowDisplays: androidDumps.permissionDisplays,
    launchActivities: androidDumps.activities, permissionXml: androidDumps.permissionXml });
  const permission = assertFailureShot(blocked('SYSTEM_DIALOG', 'launch', 's21', ...app, '--no-auto-alerts'));
  assert.equal(permission.foreground, false);
  assert.equal(permission.foregroundReadback, undefined);
  assert.equal(permission.attempts, 1);
  assert.deepEqual(permission.systemDialog, { marker: 'RUNTIME_PERMISSION', packageName: controller,
    activity: permissionActivity, window: { id: 'a01', title: `${controller}/${permissionActivity}` },
    text: 'Allow Device Fixture to access your contacts?' });
  assert.doesNotMatch(JSON.stringify(permission), /fixture private UI text|<hierarchy/);
  const permissionCommands = calls().slice(permissionStart);
  assert.ok(permissionCommands.some(row => row.args[3] === "'dumpsys' 'window' 'displays'"));
  assert.equal(permissionCommands.filter(isUiDump).length, 1);

  update({ permissionXml: androidDumps.permissionXml
    .replace('<node package="' + controller + '" class="android.widget.Button"', '<node package="' + bundle + '" class="android.widget.Button"') });
  const mixedHierarchy = assertFailureShot(blocked('SYSTEM_DIALOG', 'launch', 's21', ...app, '--no-auto-alerts'));
  assert.equal(mixedHierarchy.systemDialog.text, undefined);
  assert.equal(mixedHierarchy.systemDialog.packageName, controller);

  update({ permissionXml: androidDumps.permissionXml, postInstallNextWindow: actualMain });
  const permissionMoved = assertFailureShot(blocked('SYSTEM_DIALOG', 'launch', 's21', ...app, '--no-auto-alerts'));
  assert.equal(permissionMoved.systemDialog.text, undefined);

  const activityFallbackStart = calls().length;
  update({ launchWindow: 'mTopFocusedDisplayId=0\nmCurrentFocus=null\n' + focusApp, launchWindowDisplays: null,
    launchActivities: 'Display #0 (activities from top to bottom):\n    topResumedActivity=ActivityRecord{a01 u0 ' +
      'com.android.permissioncontroller/.permission.ui.GrantPermissionsActivity t7}', postInstallNextWindow: null });
  const activityDialog = assertFailureShot(blocked('SYSTEM_DIALOG', 'launch', 's21', ...app));
  assert.equal(activityDialog.foreground, false);
  assert.equal(activityDialog.systemDialog.packageName, 'com.android.permissioncontroller');
  assert.equal(activityDialog.systemDialog.activity, '.permission.ui.GrantPermissionsActivity');
  assert.ok(!calls().slice(activityFallbackStart).some(isUiDump));

  update({ launchWindow: 'mCurrentFocus=Window{a01 u0 NotificationShade}\n' + focusApp +
    '\n  Window #0 Window{a01 u0 NotificationShade}:\n    mOwnerUid=1000 showForAllUsers=false package=com.android.systemui appop=NONE',
  launchActivities: androidDumps.activities });
  const shade = assertFailureShot(blocked('SYSTEM_DIALOG', 'launch', 's21', ...app));
  assert.equal(shade.systemDialog.marker, 'NOTIFICATION_SHADE');
  assert.equal(shade.systemDialog.packageName, 'com.android.systemui');
  assert.ok(!calls().slice(permissionStart).some(isInput));

  update({ launchWindow: androidDumps.windowHistory + androidDumps.normalDisplays +
    '\nWINDOW MANAGER WINDOWS (dumpsys window windows)\n  mTopFocusedDisplayId=0',
  launchActivities: androidDumps.activities, launchWindowDisplays: null, permissionXml: null });
  const sourceShapeSuccess = pass('launch', 's21', ...app);
  assert.equal(sourceShapeSuccess.foreground, true);
  assert.deepEqual(sourceShapeSuccess.pids, [330]);

  update({ launchWindow: 'Permission Denial: cannot dump WindowManager',
    launchActivities: 'Permission Denial: cannot dump ActivityTaskManager',
    androidLaunch: { stdout: 'Error: activity start denied', code: 1 } });
  const deniedDump = JSON.parse(blocked('COMMAND_FAILED', 'launch', 's21', ...app).stdout).details;
  assert.deepEqual(deniedDump.focus, { mCurrentFocus: null, mFocusedApp: null, topResumedActivity: null });
  assert.deepEqual(deniedDump.foregroundReadback, {
    window: { status: 'COMMAND_FAILED', exitCode: 0 }, activity: { status: 'COMMAND_FAILED', exitCode: 0 },
  });
  update({ androidLaunch: { stdout: 'Status: ok' } });

  const systemStart = calls().length;
  const receiptDir = fs.mkdtempSync(path.join(dir, 'launch-receipts-'));
  const consolePath = path.join(receiptDir, 'console.txt');
  update({ launchWindow: 'mCurrentFocus=Window{fb u0 App updated}\n' + focusApp +
    '\n  Window #7 Window{fb u0 App updated}:\n    mOwnerUid=1000 showForAllUsers=false package=android appop=NONE',
  launchActivities: resumed(bundle) });
  const updated = blocked('SYSTEM_DIALOG', 'launch', 's21', ...app, '--out', consolePath);
  const updatedDetails = assertFailureShot(updated, receiptDir);
  assert.equal(updatedDetails.foreground, false);
  assert.equal(updatedDetails.systemDialog.marker, 'APP_UPDATED');
  assert.deepEqual(updatedDetails.systemDialog.window, { id: 'fb', title: 'App updated' });
  assert.equal(updatedDetails.focus.mFocusedApp.packageName, bundle);
  assert.equal(updatedDetails.focus.topResumedActivity.activity, '.FixtureActivity');
  assert.match(updated.stderr, /mCurrentFocus=android: App updated.*mFocusedApp=.*topResumedActivity=/);
  assert.match(fs.readFileSync(consolePath, 'utf8'), /Status: ok/);
  assert.equal(calls().slice(systemStart).filter(isUiDump).length, 1, 'unowned update hierarchy is observed but never tapped');
  assert.ok(!calls().slice(systemStart).some(isInput));

  update({ androidLaunch: { stdout: 'Error: activity start denied', code: 1 } });
  const deniedByDialog = assertFailureShot(blocked('SYSTEM_DIALOG', 'launch', 's21', ...app));
  assert.equal(deniedByDialog.launchStatus, 'COMMAND_FAILED');
  assert.equal(deniedByDialog.exitCode, 1);
  update({ androidLaunch: { stdout: 'Status: ok' } });

  update({ launchWindow: current('com.android.vending') + '\n' + focusApp,
    postInstallTitle: 'Blocked by Play Protect', postInstallUiOwner: 'com.android.vending' });
  const protect = blocked('SYSTEM_DIALOG', 'launch', 's21', ...app);
  const protectDetails = assertFailureShot(protect);
  assert.equal(protectDetails.systemDialog.marker, 'PLAY_PROTECT');
  assert.equal(protectDetails.systemDialog.packageName, 'com.android.vending');
  assert.doesNotMatch(protect.stdout + protect.stderr, /fixture private UI text/);
  assert.ok(calls().slice(systemStart).some(isUiDump));

  update({ launchWindow: current('com.android.systemui') + '\n' + focusApp,
    postInstallUiOwner: bundle, captureFailure: true });
  const unrelated = blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'launch', 's21', ...app);
  const unrelatedDetails = JSON.parse(unrelated.stdout).details;
  assert.deepEqual(unrelatedDetails.screenshot, { status: 'UNVERIFIED', reason: 'COMMAND_FAILED' });
  assert.equal(unrelatedDetails.focus.mCurrentFocus.packageName, 'com.android.systemui');
  assert.equal(unrelatedDetails.systemDialog, undefined);

  update({ postInstallUiOwner: 'com.android.systemui', postInstallNextWindow: actualMain, captureFailure: false });
  const changed = assertFailureShot(blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'launch', 's21', ...app));
  assert.equal(changed.systemDialog, undefined);
  assert.ok(!calls().slice(systemStart).some(isInput));

  update({ launchWindow: null, launchActivities: null, postInstallTitle: null, postInstallUiOwner: null, postInstallNextWindow: null });

  update({ androidForegroundUnknown: false, nullFocus: false, background: true });
  for (const [stdout, stderr, code] of [
    ['Error: Activity not started, unable to resolve Intent', '', 0],
    ['', 'Error type 3\nError: Activity class does not exist', 0],
    ['Status: ok', 'java.lang.SecurityException: Permission Denial', 0],
    ['', '', 17],
  ]) {
    const traceStart = calls().length;
    update({ androidLaunch: { stdout, stderr, code } });
    const { details } = JSON.parse(blocked('COMMAND_FAILED', 'launch', 's21', ...app).stdout);
    assert.match(details.command, /adb shell am start -W --user 0/);
    assert.match(details.command, /-n com[.]example[.]device[.]fixture\/[.]FixtureActivity/);
    assert.equal(details.exitCode, code);
    assert.equal(details.stdoutTail, stdout);
    assert.equal(details.stderrTail, stderr);
    assert.equal(details.foreground, false);
    assert.ok(calls().slice(traceStart).some(isAndroidForeground));
  }
  const privateArg = 'opaque-fixture-argument';
  update({ androidLaunch: { stdout: 'x'.repeat(5000) + '\nError: ' + privateArg, stderr: 'password=FAKE_VALUE', code: 9 },
    androidForegroundError: true });
  const privateFailure = blocked('COMMAND_FAILED', 'launch', 's21', ...app, '--arg', privateArg);
  const privateDetails = JSON.parse(privateFailure.stdout).details;
  assert.equal(privateDetails.foreground, false);
  assert.equal(privateDetails.foregroundReadback.activity.exitCode, 1);
  assert.ok(privateDetails.stdoutTail.length <= 2048);
  assert.match(privateDetails.stderrTail, /MASKED|REDACTED/i);
  assert.doesNotMatch(privateFailure.stdout + privateFailure.stderr, /opaque-fixture-argument|FAKE_VALUE/);

  update({ androidForegroundError: false, androidLaunch: null,
    androidResolve: 'priority=0\ncom.example.other/.OtherActivity' });
  const badResolve = calls().length;
  const unresolved = JSON.parse(blocked('LAUNCHER_UNRESOLVED', 'launch', 's21', ...app).stdout).details;
  assert.match(unresolved.command, /cmd package resolve-activity/);
  assert.equal(unresolved.foreground, false);
  assert.ok(!calls().slice(badResolve).some(row => isAndroidStart(row) || isScreencap(row)));
  update({ androidResolve: null, androidPresent: false, androidWorkProfile: true });
  const profileStart = calls().length;
  const profile = JSON.parse(blocked('APP_WRONG_PROFILE', 'launch', 's21', ...app).stdout).details;
  assert.deepEqual(profile.installedUsers, [10]);
  assert.ok(!calls().slice(profileStart).some(isAndroidStart));
  update({ androidPresent: true, androidWorkProfile: false, background: false });
  update({ androidLaunch: { stdout: 'Status: ok' }, androidPID: 0 });
  assert.equal(assertFailureShot(blocked('LAUNCH_UNVERIFIED', 'launch', 's21', ...app)).foreground, true);
  update({ androidLaunch: null, androidPID: 330 });
  const log = path.join(dir, 'android.log');
  assert.equal(pass('logs', 's21', ...app, '--out', log).pid, 330);
  assert.match(fs.readFileSync(log, 'utf8'), /fixture app logcat/);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /FAKE_VALUE/);
  assert.deepEqual(pass('terminate', 's21', ...app).pids, []);

  console.log('device-kit android-launch scenarios passed');
}, { foregroundClock: true, toolTimeoutMs: 10000 });
