import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const device = 's21', bundle = 'com.ss.android.ugc.trill', project = 'vesdk-mainline';
withDeviceFixture(({ app, apk, digest, dir, task, rulesOwner, addCard, approval, env, update, lease,
  register, pass, blocked, registryPath, calls, read }) => {
  lease(device);
  update({ awake: true, locked: false });
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[device][bundle];
  const scope = { by: rulesOwner, task, devices: [device], deviceTestPackage: bundle, deviceUninstall: true,
    testApkSha256: [digest()], deviceTestReadOnlyUrl: ['fixture://control/sticker'] };
  const good = 'C-fixture-s21-fresh';
  addCard(good, scope);
  addCard('C-peer', { ...scope, by: 'peer' });
  addCard('C-no-uninstall', { ...scope, deviceUninstall: false });
  addCard('C-other-task', { ...scope, task: 'old-task' });
  addCard('C-wrong-hash', { ...scope, testApkSha256: ['0'.repeat(64)] });
  const { testApkSha256, ...noPin } = scope;
  addCard('C-generic-pin', { ...noPin, testArtifactSha256: testApkSha256 });
  const install = [...app, '--artifact', apk, '--sha256', digest()];
  const remove = [...app, '--backup-artifact', apk];
  register(device, project, '48.1.0/480100', 'T430', { name: 'Former Trill' });
  const before = () => calls().filter(({ tool, args }) => tool === 'adb' && ['install', 'uninstall'].includes(args[2]));
  blocked('PROTECTED_APP', 'install', device, ...install);
  for (const card of ['C-peer', 'C-no-uninstall', 'C-other-task', 'C-wrong-hash', 'C-generic-pin']) {
    blocked('PROTECTED_APP', 'install', device, ...install, ...approval(card));
  }
  blocked('FRESH_CONTAINER_FORBIDDEN', 'install', device, ...install, ...approval(good), '--fresh-container');
  blocked('UNINSTALL_FORBIDDEN', 'uninstall', device, ...remove, ...approval(good));
  update({ androidPresent: true, androidAPK: 'version-two' });
  blocked('APP_ALREADY_INSTALLED', 'install', device, ...install, ...approval(good));
  update({ androidPresent: false, androidWorkProfile: true });
  blocked('APP_ALREADY_INSTALLED', 'install', device, ...install, ...approval(good));
  update({ androidWorkProfile: false, androidKeptData: true });
  blocked('APP_ALREADY_INSTALLED', 'install', device, ...install, ...approval(good));
  update({ androidKeptData: false });
  register(device, 'other-project', '48.1.0/480100');
  blocked('TRANSFER_REQUIRED', 'install', device, ...install, ...approval(good));
  assert.deepEqual(before(), []);
  register(device, project, '48.1.0/480100', 'T430', { name: 'Former Trill' });
  const policyDenial = user => `Error: java.lang.SecurityException: Shell does not have permission to access user ${user}`;
  const denied = { stderr: policyDenial(11) + '\n com.android.server.am.ActivityManagerService.handleIncomingUser:16 android.app.ActivityManager.handleIncomingUser:5628' };
  const user11 = { user: 11, status: 'UNVERIFIED_BY_POLICY' };
  update({ androidWorkUser: 11 });
  for (const response of [
    { stderr: policyDenial(10) },
    { stderr: 'Error: java.lang.SecurityException: shell command refused' },
    { stderr: 'error: device offline', code: 1 },
    { ...denied, stdout: `package:${bundle}` },
    { stderr: policyDenial(11) + '\nError: package service failed' },
  ]) {
    update({ packageListResponses: { 11: response } });
    blocked(response.code ? 'TRANSPORT' : 'COMMAND_FAILED', 'install', device, ...install, ...approval(good));
  }
  update({ packageListResponses: { 0: { stderr: policyDenial(0) }, 11: denied } });
  blocked('COMMAND_FAILED', 'install', device, ...install, ...approval(good));
  assert.deepEqual(before(), []);
  update({ packageListResponses: { 11: denied } });
  const installed = pass('install', device, ...install, ...approval(good), '--receipt', path.join(dir, 'install.json'));
  assert.equal(installed.approvedCard, good);
  assert.equal(installed.sha256, digest());
  assert.equal(installed.androidUser, 0);
  assert.deepEqual(installed.packageUsers.before, [{ user: 0, status: 'ABSENT' }, user11]);
  assert.equal(installed.replacedStaleRow.name, 'Former Trill');
  assert.equal(row().task, task);
  assert.deepEqual(row().s21FreshInstall, { cardId: good, sha256: digest() });
  const [dispatch] = before();
  assert.deepEqual(dispatch.args.slice(2, -1), ['install', '-R', '--user', '0']);
  assert.notEqual(dispatch.args.at(-1), apk);
  assert.ok(!read().pmGranted);
  blocked('PROTECTED_APP', 'launch', device, ...app);
  const launchPath = path.join(dir, 'launch.json');
  assert.equal(pass('launch', device, ...app, ...approval(good), '--receipt', launchPath).foreground, true);
  assert.equal(JSON.parse(fs.readFileSync(launchPath)).card, good);
  const logs = pass('logs', device, ...app, ...approval(good), '--since-receipt', launchPath, '--out', path.join(dir, 'launch.log'));
  assert.equal(logs.source, 'PID-filtered Android run-window logcat');
  const tracePath = path.join(dir, 'anr.log');
  const trace = [...app, ...approval(good), '--since-receipt', launchPath, '--out', tracePath];
  blocked('ANR_TRACE_UNAVAILABLE', 'anr-trace', device, ...trace);
  update({ anrTrace: '----- pid 330 at 2026-12-03 12:00:06 -----\nCmd line: com.example.unrelated\n----- end 330 -----' });
  blocked('ANR_TRACE_UNAVAILABLE', 'anr-trace', device, ...trace);
  update({ anrTrace: read().anrTrace.replace('com.example.unrelated', bundle) });
  assert.equal(pass('anr-trace', device, ...trace).pid, 330);
  blocked('PROTECTED_APP', 'open-url', device, ...app, ...approval(good), '--url', 'fixture://control/unapproved');
  assert.equal(pass('open-url', device, ...app, ...approval(good), '--url', scope.deviceTestReadOnlyUrl[0]).foreground, true);
  assert.ok(Array.isArray(pass('terminate', device, ...app, ...approval(good)).pids));
  blocked('UNINSTALL_FORBIDDEN', 'uninstall', device, ...remove);
  blocked('UNINSTALL_FORBIDDEN', 'uninstall', device, ...remove, ...approval('C-peer'));
  blocked('BACKUP_REQUIRED', 'uninstall', device, ...app, ...approval(good));
  update({ androidAPK: 'version-three' });
  blocked('ARTIFACT_MISMATCH', 'uninstall', device, ...remove, ...approval(good));
  update({ androidAPK: 'version-two', androidWorkProfile: true, packageListResponses: null });
  blocked('APP_PROFILE_UNVERIFIED', 'uninstall', device, ...remove, ...approval(good));
  update({ androidWorkProfile: false, splitApk: true });
  blocked('ARTIFACT_MISMATCH', 'uninstall', device, ...remove, ...approval(good));
  update({ splitApk: false, packageListResponses: { 11: { stderr: policyDenial(10) } } });
  blocked('COMMAND_FAILED', 'uninstall', device, ...remove, ...approval(good));
  update({ packageListResponses: { 0: { stderr: policyDenial(0) }, 11: denied } });
  // A denied user-0 inventory cannot establish the live installed identity.
  blocked('APP_MISSING', 'uninstall', device, ...remove, ...approval(good));
  update({ packageListResponses: { 11: denied } });
  assert.equal(before().length, 1);
  const removed = pass('uninstall', device, ...remove, ...approval(good));
  assert.equal(removed.approvedCard, good);
  assert.equal(removed.previous.sha256, digest());
  assert.equal(removed.absent, true);
  assert.equal(removed.androidUser, 0);
  assert.deepEqual(removed.packageUsers, {
    before: [{ user: 0, status: 'PRESENT' }, user11],
    after: [{ user: 0, status: 'ABSENT' }, user11],
  });
  assert.deepEqual(before().at(-1).args.slice(2), ['uninstall', '--user', '0', bundle]);
  assert.equal(row(), undefined);
  assert.equal(read().androidPresent, false);

  for (const other of ['com.zhiliaoapp.musically', 'com.zhiliaoapp.musically.ep', 'com.airwatch.androidagent']) {
    env.FIXTURE_BUNDLE = other;
    register(device, project, '2.0/2');
    update({ androidPresent: true });
    const card = `C-${other}`;
    addCard(card, { ...scope, deviceTestPackage: other });
    blocked('UNINSTALL_FORBIDDEN', 'uninstall', device, '--bundle', other, ...remove.slice(2), ...approval(card));
  }
  assert.equal(before().length, 2);
}, { bundle, label: 'TikTok', project, removals: [['adb', 'FAKEANDROID', bundle]] });

console.log('S21 card-pinned fresh APK scenarios passed');
