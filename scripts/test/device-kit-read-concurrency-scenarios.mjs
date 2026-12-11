import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

await withDeviceFixture(async ({ res, env, context, dir, app, bundle, label, update, calls, lease, register, setupAndroid, setupAndroidAccount, short, readOnlyUrl }) => {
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
  } finally {
    for (const child of live) child.kill('SIGTERM');
    await Promise.allSettled([...live].map(child => child.finished));
  }
});
console.log('device-kit read-concurrency scenarios passed');
