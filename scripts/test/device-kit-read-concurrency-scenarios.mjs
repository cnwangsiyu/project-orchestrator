import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

// The iPhone 11 subcase uses the TikTok M-Staff/TikTok alias scoped to lynx-view.
await withDeviceFixture(async ({ res, env, context, dir, task, app, bundle, label, update, calls, lease, register, registryPath,
  setupAndroid, setupAndroidAccount, short, readOnlyUrl, androidDumps }) => {
  const { androidApproved } = setupAndroidAccount();
  const live = new Set();
  const command = (verb, id, ...args) => {
    const scopedContext = context.filter((value, i) => !args.includes(context[i - i % 2]));
    const child = spawn(res, ['device', verb, id, ...scopedContext, ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    live.add(child);
    const result = new Promise((resolve, reject) => {
      let stdout = '', stderr = '';
      child.stdout.on('data', bytes => { stdout += bytes; });
      child.stderr.on('data', bytes => { stderr += bytes; });
      child.on('error', reject);
      child.on('close', status => { live.delete(child); resolve({ status, stdout, stderr }); });
    });
    child.finished = result;
    result.child = child;
    return result;
  };
  const waitFile = async (file, running) => {
    // Startup includes the controller and fake transport; lock timing is tested after the marker.
    const deadline = Date.now() + 30_000;
    let finished;
    running.then(result => { finished = result; }, error => { finished = { stderr: error.message }; });
    while (!fs.existsSync(file)) {
      assert.ok(!finished, finished?.stderr || finished?.stdout || 'fixture capture exited before starting');
      assert.ok(Date.now() < deadline, 'fixture log capture did not start');
      await delay(50);
    }
  };
  const pass = got => {
    assert.equal(got.status, 0, got.stderr);
    return JSON.parse(got.stdout);
  };
  const configure = (name, hold) => {
    const start = path.join(dir, name + '-start.txt'), end = path.join(dir, name + '-end.txt');
    const release = hold === undefined ? path.join(dir, name + '-release') : undefined;
    update({ logStartFile: start, logEndFile: end, logHoldMs: hold, logReleaseFile: release });
    return { start, end, release };
  };
  const isMutation = row => row.tool === 'adb' && row.args.some(arg => /'am' 'force-stop'|'input'|'wm'/.test(arg));
  try {
    const first = configure('passive-first');
    const logs = command('logs', 's21', ...androidApproved, '--seconds', '60', '--out', path.join(dir, 'logs.log'));
    await waitFile(first.start, logs);
    const second = configure('passive-second');
    const otherLogs = command('logs', 's21', ...androidApproved, '--seconds', '60', '--out', path.join(dir, 'other.log'));
    await waitFile(second.start, otherLogs);
    // Another command cannot impersonate the lease holder.
    const foreign = await command('screenshot', 's21', '--by', 'another-holder', '--out', path.join(dir, 'foreign.png'));
    assert.notEqual(foreign.status, 0);
    const [shot, dump] = await Promise.all([
      command('screenshot', 's21', ...androidApproved, '--out', path.join(dir, 'shot.png')),
      command('dumpsys', 's21', ...androidApproved, '--service', 'package', '--out', path.join(dir, 'dump.txt')),
    ]);
    pass(shot); pass(dump);
    assert.equal(pass(await command('open-url', 's21', ...androidApproved, '--url', readOnlyUrl)).foreground, true);
    assert.equal(pass(await command('launch', 's21', ...androidApproved)).foreground, true);
    assert.equal(live.size, 2, 'diagnostic reads and approved mutations must finish during both live captures');
    for (const capture of [first, second]) fs.writeFileSync(capture.release, '');
    pass(await logs); pass(await otherLogs);
    assert.ok(fs.existsSync(first.end) && fs.existsSync(second.end));

    // A plan retains exclusivity even when its first step is a read.
    setupAndroid();
    const planned = configure('planned', 3000);
    const planFile = path.join(dir, 'plan.json');
    fs.writeFileSync(planFile, JSON.stringify([['logs', ...androidApproved, '--seconds', '30', '--out', path.join(dir, 'planned.log')]]));
    const plan = command('run', 's21', '--plan', planFile);
    await waitFile(planned.start, plan);
    const plannedShot = command('screenshot', 's21', ...androidApproved, '--out', path.join(dir, 'planned.png'));
    pass(await plan); pass(await plannedShot);
    assert.ok(calls().findLast(row => row.tool === 'adb' && row.args[2] === 'exec-out').at >= Number(fs.readFileSync(planned.end)));

    // Screenshot readiness fails fast when the needed exclusive lock is busy.
    setupAndroid();
    const dark = configure('dark');
    const darkLogs = command('logs', 's21', ...androidApproved, '--seconds', '30', '--out', path.join(dir, 'dark.log'));
    await waitFile(dark.start, darkLogs);
    update({ awake: false, locked: false });
    const darkBefore = calls().length;
    const darkShot = await command('screenshot', 's21', ...androidApproved, '--out', path.join(dir, 'dark.png'));
    assert.notEqual(darkShot.status, 0);
    const darkReceipt = JSON.parse(darkShot.stdout);
    assert.equal(darkReceipt.status, 'DEVICE_BUSY');
    assert.equal(darkReceipt.details.reason, 'readiness-needs-exclusive');
    assert.equal(darkReceipt.details.holder, 'logs');
    assert.equal(darkReceipt.details.mode, 'passive');
    assert.ok(Date.parse(darkReceipt.details.since));
    assert.match(darkShot.stderr, /held by logs \(passive\) since/);
    assert.ok(Date.now() - calls().at(-1).at < 3000, 'lock upgrade waited after the final readiness readback');
    assert.ok(!calls().slice(darkBefore).some(isMutation));
    fs.writeFileSync(dark.release, '');
    pass(await darkLogs);
    pass(await command('screenshot', 's21', ...androidApproved, '--out', path.join(dir, 'dark.png')));
    const darkMutations = calls().slice(darkBefore).filter(isMutation);
    assert.ok(darkMutations.length > 0);
    assert.ok(darkMutations.every(row => row.at >= Number(fs.readFileSync(dark.end))));

    // An insecure keyguard dismissal follows the same upgrade path.
    setupAndroid();
    const keyguard = configure('keyguard');
    const keyguardLogs = command('logs', 's21', ...androidApproved, '--seconds', '30', '--out', path.join(dir, 'keyguard.log'));
    await waitFile(keyguard.start, keyguardLogs);
    update({ awake: true, locked: true, androidSecure: false });
    const keyguardBefore = calls().length;
    const lockedShot = await command('screenshot', 's21', ...androidApproved, '--out', path.join(dir, 'keyguard.png'));
    assert.equal(JSON.parse(lockedShot.stdout).status, 'DEVICE_BUSY', lockedShot.stderr);
    assert.equal(JSON.parse(lockedShot.stdout).details.reason, 'readiness-needs-exclusive');
    assert.ok(!calls().slice(keyguardBefore).some(isMutation));
    // Keep the holder live through the refusal even under slow CLI startup.
    fs.writeFileSync(keyguard.release, '');
    pass(await keyguardLogs);
    pass(await command('screenshot', 's21', ...androidApproved, '--out', path.join(dir, 'keyguard.png')));
    assert.ok(calls().slice(keyguardBefore).some(row => row.tool === 'adb' && row.args.some(arg => /'wm' 'dismiss-keyguard'/.test(arg))));

    // Lease replacement cancels a running shared capture and denies old holders.
    setupAndroid();
    const changed = configure('changed', 30000);
    const changedLogs = command('logs', 's21', ...androidApproved, '--seconds', '30', '--out', path.join(dir, 'changed.log'));
    await waitFile(changed.start, changedLogs);
    lease('s21', { by: 'new-holder', start: short() });
    const changedBefore = calls().length;
    const changedShot = await command('screenshot', 's21', ...androidApproved, '--out', path.join(dir, 'changed.png'));
    assert.notEqual(changedShot.status, 0);
    assert.equal(calls().length, changedBefore);
    const nextShot = command('screenshot', 's21', ...androidApproved, '--by', 'new-holder', '--out', path.join(dir, 'next.png'));
    await delay(300);
    assert.equal(calls().length, changedBefore, 'a new lease shared the old capture transport');
    const cancelled = await changedLogs;
    assert.notEqual(cancelled.status, 0);
    assert.match(JSON.parse(cancelled.stdout).status, /^LEASE_/);
    assert.ok(!fs.existsSync(path.join(dir, 'changed.log')));
    pass(await nextShot);

    // DVT can capture during a live syslog relay, but another relay must wait.
    env.FIXTURE_BUNDLE = bundle; env.FIXTURE_NAME = label;
    lease('iphone8'); register('iphone8');
    update({ legacyPID: 330, legacyBlack: false });
    const ios = configure('ios');
    const iosLogs = command('logs', 'iphone8', ...app, '--seconds', '60', '--out', path.join(dir, 'ios.log'));
    await waitFile(ios.start, iosLogs);
    const foreignShot = await command('screenshot', 'iphone8', '--task', 'other-task', '--out', path.join(dir, 'ios-foreign.png'));
    assert.equal(JSON.parse(foreignShot.stdout).status, 'LEASE_REQUIRED');
    const next = configure('ios-next');
    const nextLogs = command('logs', 'iphone8', ...app, '--seconds', '60', '--out', path.join(dir, 'ios-next.log'));
    assert.equal(pass(await command('screenshot', 'iphone8', '--out', path.join(dir, 'ios.png'))).source, 'dvt');
    assert.ok(!fs.existsSync(ios.end), 'DVT screenshot completed during syslog');
    assert.ok(!fs.existsSync(next.start), 'second relay did not start during the first');
    fs.writeFileSync(ios.release, '');
    pass(await iosLogs);
    await waitFile(next.start, nextLogs);
    assert.ok(Number(fs.readFileSync(next.start)) >= Number(fs.readFileSync(ios.end)));
    fs.writeFileSync(next.release, '');
    pass(await nextLogs);

    const taskDir = path.join(dir, '.claude', 'orchestrator', 'tasks', task);
    fs.mkdirSync(taskDir, { recursive: true });
    setupAndroid();
    const android = configure('android-ui');
    const androidLogs = command('logs', 's21', ...app, '--seconds', '120', '--out', path.join(dir, 'android-ui.log'));
    await waitFile(android.start, androidLogs);
    const permission = 'com.google.android.permissioncontroller';
    update({ launchWindow: androidDumps.permissionWindowList, launchWindowDisplays: androidDumps.permissionDisplays,
      launchActivities: androidDumps.activities, permissionPoint: '60,20',
      permissionXml: `<hierarchy><node package="${permission}"><node package="${permission}" class="android.widget.TextView" resource-id="${permission}:id/permission_message" text="Allow ${label} to send you notifications?"/>` +
        `<node package="${permission}" class="android.widget.Button" text="Allow" enabled="true" clickable="true" bounds="[20,0][100,40]"/></node></hierarchy>` });
    assert.equal(pass(await command('alert', 's21', ...app, '--button', 'Allow')).alerts[0].button, 'Allow');
    update({ uiXml: `<hierarchy><node package="${bundle}" bounds="[0,0][400,700]"/></hierarchy>` });
    assert.equal(pass(await command('ui-dump', 's21', ...app, '--task-dir', taskDir, '--out', path.join(taskDir, 'android.xml'))).foreground, true);
    assert.equal(pass(await command('tap', 's21', ...app, '--target', 'point:100,200')).tapped, true);
    assert.ok(!fs.existsSync(android.end), 'Android UI completed before logcat was released');
    fs.writeFileSync(android.release, '');
    pass(await androidLogs);

    // T450: an owned iPhone 11 app resolves Notifications and performs
    // recording-button taps without losing the PID-scoped syslog relay.
    const id = 'iphone11', runner = 'org.example.fixture.wda', version = '48.1.0/481000';
    const mApp = ['--bundle', 'com.zhiliaoapp.musically.ep', '--name', 'TikTok'];
    env.FIXTURE_BUNDLE = mApp[1]; env.FIXTURE_NAME = mApp[3];
    lease(id);
    register(id, undefined, version, task, { name: 'TikTok M-Staff' });
    const registry = JSON.parse(fs.readFileSync(registryPath));
    registry.devices[id][runner] = { project: 'shared', task: 'fixture', name: 'Fixture WDA', version: '1.0/1', at: 1 };
    fs.writeFileSync(registryPath, JSON.stringify(registry));
    const springboard = { bundleId: 'com.apple.springboard', pid: 35 };
    const scene = { buttons: ['Don’t Allow', 'Allow'], activeApps: [springboard] };
    const wda = ['--wda-session', 'FWDA'];
    update({ coreVersion: version, iosPID: 9729, coreLaunchReadback: 9729, wdaTap: true,
      wdaBundle: runner, wdaRunnerPid: 201, wdaDefault: 'auto', wdaActiveAppInfo: springboard });
    pass(await command('launch', id, ...mApp, ...wda, '--no-auto-alerts'));
    const race = configure('ios-ui');
    const logOut = path.join(dir, 'ios-ui.log');
    update({ logTail: 'fixture app syslog after UI' });
    const running = command('logs', id, ...mApp, '--seconds', '120', '--out', logOut);
    await waitFile(race.start, running);
    const dispatches = calls().length;
    const foreignAlert = await command('alert', id, ...mApp, ...wda, '--button', 'Allow', '--task', 'other-task');
    assert.equal(JSON.parse(foreignAlert.stdout).status, 'LEASE_REQUIRED');
    assert.equal(calls().length, dispatches, 'another task cannot dispatch under the capture lease');
    update({ wdaSystemAlerts: [{ ...scene, title: '“TikTok” Would Like to Send You Notifications' }] });
    const alerts = await command('alert', id, ...mApp, ...wda, '--button', 'Allow');
    assert.deepEqual(pass(alerts).alerts.map(({ kind, button, clearance }) => [kind, button, clearance?.state]),
      [['notifications', 'Allow', 'CLEAR']]);

    // The optional local-network focus observer must not open a second relay.
    update({ nativeFocusFixture: true, nativeFocusMode: 'alert-transition',
      wdaSystemAlerts: [{ ...scene, title: 'Allow “TikTok” to find devices on local networks?' }] });
    const network = pass(await command('alert', id, ...mApp, ...wda, '--button', 'Allow'));
    assert.equal(network.alerts[0].clearance.state, 'CLEAR');
    assert.ok(!calls().slice(dispatches).some(({ tool }) => tool === 'native-focus'));
    update({ wdaActiveAppInfo: { bundleId: mApp[1], pid: 9729 }, wdaDefault: undefined,
      interactionXml: '<AppiumAUT><XCUIElementTypeApplication name="TikTok" visible="true" width="414" height="896"><XCUIElementTypeWindow name="main-window" visible="true" width="414" height="896"/></XCUIElementTypeApplication></AppiumAUT>' });
    assert.equal(pass(await command('ui-dump', id, ...mApp, ...wda, '--task-dir', taskDir, '--out', path.join(taskDir, 'ios.json'))).foreground, true);
    for (const button of ['Start Recording', 'Stop Recording']) {
      update({ wdaLabel: button });
      assert.equal(pass(await command('tap', id, ...mApp, ...wda, '--target', 'text:' + button, '--no-auto-alerts')).tapped, true);
    }
    assert.ok(!fs.existsSync(race.end), 'iPhone 11 UI completed before syslog was released');
    fs.writeFileSync(race.release, '');
    assert.equal(pass(await running).pid, 9729);
    assert.match(fs.readFileSync(logOut, 'utf8'), /fixture app syslog\nfixture app syslog after UI/);

    const old = configure('ios-old-generation');
    const previous = command('logs', id, ...mApp, '--seconds', '120', '--out', path.join(dir, 'ios-old.log'));
    await waitFile(old.start, previous);
    assert.ok(previous.child.kill('SIGSTOP'), 'old controller must still hold its endpoint lock');
    try {
      lease(id, { start: short() - 60 });
      const before = calls().length;
      const rejected = await command('alert', id, ...mApp, ...wda, '--button', 'Allow');
      assert.equal(JSON.parse(rejected.stdout).status, 'DEVICE_BUSY');
      assert.equal(calls().length, before, 'a replacement lease cannot dispatch while the old generation holds the endpoint');
    } finally { previous.child.kill('SIGCONT'); }
    assert.equal(JSON.parse((await previous).stdout).status, 'LEASE_CHANGED');

    const active = configure('ios-active-plan');
    fs.writeFileSync(planFile, JSON.stringify([['logs', ...mApp, '--seconds', '120', '--out', path.join(dir, 'ios-active.log')]]));
    const activePlan = command('run', id, '--plan', planFile);
    await waitFile(active.start, activePlan);
    const blockedTap = await command('tap', id, ...mApp, ...wda, '--target', 'text:Stop Recording', '--no-auto-alerts');
    const contention = JSON.parse(blockedTap.stdout);
    assert.equal(contention.status, 'DEVICE_BUSY');
    assert.equal(contention.details.mode, 'exclusive');
    fs.writeFileSync(active.release, '');
    pass(await activePlan);
  } finally {
    for (const child of live) child.kill('SIGTERM');
    await Promise.allSettled([...live].map(child => child.finished));
  }
}, { project: 'lynx-view', nativeFocus: true });
console.log('device-kit read-concurrency scenarios passed');
