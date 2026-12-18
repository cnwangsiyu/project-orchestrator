import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { platform } from '../res/device-platform.mjs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const removed = [];
withDeviceFixture(({ app, bundle, label, project, env, dir, update, read, pass, blocked, calls, lease,
  register, registryPath, packageDir, plist, appPin, addCard, approval }) => {
  const core = 'iphone11', legacy = 'iphone8', account = 'com.zhiliaoapp.musically';
  const row = (device, id = bundle) => JSON.parse(fs.readFileSync(registryPath)).devices[device]?.[id];
  const expectRemoval = (id, bid = bundle) => removed.push(id === legacy
    ? ['pymobiledevice3', 'FAKEIOS8', bid] : ['xcrun', 'FAKEIOS11', bid]);
  lease(core); lease(legacy); lease('s21');
  const install = [...app, '--artifact', packageDir];
  register(core); register(legacy);
  blocked('UNINSTALL_FORBIDDEN', 'uninstall', 's21', ...app);
  blocked('UNINSTALL_FORBIDDEN', 'uninstall', core, '--bundle', 'com.apple.Preferences', '--name', 'Settings');
  blocked('OWNER_UNVERIFIED', 'uninstall', core, '--bundle', bundle, '--name', 'Other');
  update({ keepAfterUninstall: true });
  blocked('REMOVE_UNVERIFIED', 'uninstall', core, ...app);
  expectRemoval(core);
  assert.equal(row(core).name, label);
  update({ keepAfterUninstall: false });
  assert.equal(pass('uninstall', core, ...app).registry, 'cleared'); expectRemoval(core);
  assert.equal(row(core), undefined);
  assert.equal(pass('uninstall', legacy, ...app).absent, true); expectRemoval(legacy);
  assert.equal(row(legacy), undefined);
  assert.equal(pass('install', core, ...install).sha256, appPin);
  register(core, project, '0.0/0', 'previous-task', { name: 'Old name' });
  blocked('WRONG_OWNER', 'install', core, ...install);
  update({ coreMissing: true });
  register(core, 'other');
  blocked('WRONG_OWNER', 'install', core, ...install);
  register(core, project, '0.0/0', 'previous-task', { name: 'Old name', urlSchemes: ['stale-fixture'] });
  assert.deepEqual(pass('install', core, '--bundle', bundle, '--artifact', packageDir).replacedStaleRow, { name: 'Old name', version: '0.0/0', project });
  assert.equal(row(core).name, label);
  assert.deepEqual(row(core).urlSchemes, ['stale-fixture']);
  register(core, project, '2.0/2', 'previous-task', { name: 'Older display name' });
  update({ coreName: 'Older display name', iosTeam: 'BBBBBBBBBB', iosPrefix: 'BBBBBBBBBB' });
  blocked('ARTIFACT_MISMATCH', 'install', core, ...install, '--fresh-container', '--sha256', '0'.repeat(64));
  assert.equal(pass('install', core, ...install, '--fresh-container').freshContainer, true); expectRemoval(core);
  register(core, 'foreign-owner', '2.0/2');
  const scope = { devices: [core], deviceTestPackage: bundle };
  addCard('C-not-remove', scope); addCard('C-remove', { ...scope, deviceUninstall: true });
  blocked('PROTECTED_APP', 'uninstall', core, ...app);
  blocked('PROTECTED_APP', 'uninstall', core, ...app, ...approval('C-not-remove'));
  assert.equal(pass('uninstall', core, ...app, ...approval('C-remove')).previous.project, 'foreign-owner'); expectRemoval(core);
  assert.equal(row(core), undefined);
  register(core, project, '2.0/2', 'borrower-task', { replacement: { phase: 'active', owner: 'original-project' } });
  blocked('TRANSFER_REQUIRED', 'uninstall', core, ...app);
  assert.equal(row(core).replacement.owner, 'original-project');

  env.FIXTURE_BUNDLE = account; env.FIXTURE_NAME = 'TikTok';
  update({ coreMissing: false, coreName: 'TikTok', coreVersion: '2.0/2', iosTeam: null, iosPrefix: null });
  register(core, project, '2.0/2');
  const signedIn = ['--bundle', account, '--name', 'TikTok'];
  addCard('C-account-remove', { ...scope, deviceTestPackage: account, deviceUninstall: true });
  blocked('FRESH_CONTAINER_FORBIDDEN', 'install', core, ...signedIn, '--artifact', packageDir, '--fresh-container');
  blocked('PROTECTED_APP', 'uninstall', core, ...signedIn, ...approval('C-remove'));
  blocked('BACKUP_REQUIRED', 'uninstall', core, ...signedIn, ...approval('C-account-remove'));
  const backup = path.join(dir, 'prior.ipa');
  const zip = spawnSync('python3', ['-c', 'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z:\n z.writestr("Payload/Prior.app/Info.plist",sys.stdin.read()); z.writestr("Payload/Prior.app/FakeExec",b"fixture")', backup], {
    input: plist.replace(label, 'TikTok').replace(bundle, account).replace('</dict>', '<key>CFBundleExecutable</key><string>FakeExec</string></dict>'), env });
  assert.equal(zip.status, 0);
  update({ iosTeam: '', iosPrefix: '' });
  blocked('BACKUP_REQUIRED', 'uninstall', core, ...signedIn, ...approval('C-account-remove'), '--backup-artifact', backup);
  update({ iosTeam: null, iosPrefix: null });
  const removal = pass('uninstall', core, ...signedIn, ...approval('C-account-remove'), '--backup-artifact', backup);
  expectRemoval(core, account); assert.equal(removal.absent, true); assert.equal(row(core, account), undefined);
  assert.equal(read().coreMissing, true);
  assert.ok(!calls().some(call => call.args.includes('backup')));
}, { removals: removed });
// A fresh bundle can be claimed before its first install; the claim is not installed metadata.
withDeviceFixture(({ res, dir, env, by, project, task, bundle, label, packageDir, registryPath, lease, update, pass, calls }) => {
  const id = 'iphone11';
  lease(id); update({ coreMissing: true });
  const claim = spawnSync(res, ['device-app', 'claim', '--device', id, '--bundle', bundle, '--name', 'Reserved New Build',
    '--version', '0.0/0', '--by', by, '--project', project, '--task', task, '--url-scheme', 'fresh-fixture'], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(claim.status, 0, claim.stderr);
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[id][bundle];
  assert.equal(row().name, 'Reserved New Build');
  const install = pass('install', id, '--bundle', bundle, '--artifact', packageDir);
  assert.deepEqual(install.replacedStaleRow, { project, name: 'Reserved New Build', version: '0.0/0' });
  assert.deepEqual([row().project, row().task, row().name, row().version], [project, task, label, '2.0/2']);
  assert.deepEqual(row().urlSchemes, ['fresh-fixture']);
  assert.ok(!calls().some(({ args }) => args.includes('uninstall')));
}, { bundle: 'com.example.new', label: 'New Build' });
// A claim records ownership; it does not remove profile bundle-pattern protection.
withDeviceFixture(({ res, dir, env, by, project, task, bundle, app, packageDir, lease, update, pass, blocked, calls }) => {
  const id = 'iphone8';
  lease(id);
  update({ legacyVersion: '1.0/1', legacyUnlocked: true });
  const claim = spawnSync(res, ['device-app', 'claim', '--device', id, ...app,
    '--version', '1.0/1', '--by', by, '--project', project, '--task', task], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(claim.status, 0, claim.stderr);
  blocked('PROTECTED_APP', 'uninstall', id, ...app);
  blocked('PROTECTED_APP', 'install', id, ...app, '--artifact', packageDir);
  blocked('FRESH_CONTAINER_FORBIDDEN', 'install', id, ...app, '--artifact', packageDir, '--fresh-container');
  assert.equal(pass('launch', id, ...app).bundle, bundle);
  assert.ok(!calls().some(({ args }) => args.includes('uninstall') || args.includes('install')));
}, { bundle: 'com.example.old.perf' });
// T328: the bundle is a Lynx-owned test build on iOS, not a protected account identity.
const staff = 'com.zhiliaoapp.musically.ep';
withDeviceFixture(({ app, packageDir, label, project, register, lease, update, read, pass, command, registryPath }) => {
  for (const id of ['iphone11', 'iphone8']) {
    const install = ['install', id, '--bundle', staff, '--artifact', packageDir];
    lease(id); register(id, project, '1.0/1', 'previous-lynx-test');
    update({ enforceTeam: true, iosTeam: 'AAAAAAAAAA', iosPrefix: 'AAAAAAAAAA', candidateTeam: 'BBBBBBBBBB' });
    assert.notEqual(command(...install).status, 0, 'the OS rejects an in-place team change');
    assert.equal(read().iosTeam, 'AAAAAAAAAA');
    assert.deepEqual(pass('uninstall', id, ...app).previous, { project, name: label, version: '1.0/1' });
    assert.equal(JSON.parse(fs.readFileSync(registryPath)).devices[id][staff], undefined);
    assert.equal(pass(...install).version, '2.0/2');
    assert.equal(read().iosTeam, 'BBBBBBBBBB');
    assert.equal(JSON.parse(fs.readFileSync(registryPath)).devices[id][staff].project, project);
  }
}, { project: 'lynx', bundle: staff, label: 'TikTok M-Staff', removals: [['xcrun', 'FAKEIOS11', staff], ['pymobiledevice3', 'FAKEIOS8', staff]] });
// The Lynx iPhone 11 slot accepts either exact label without adopting the artifact label.
withDeviceFixture(({ bundle, label, project, task, packageDir, appPin, register, lease, update, pass, blocked, calls, registryPath, dir, res, env }) => {
  const id = 'iphone11', slot = 'TikTok M-Staff';
  const input = ['--bundle', bundle, '--name', slot, '--artifact', packageDir];
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[id][bundle];
  const check = (device, caller, name) => spawnSync(res, ['device-app', 'check', '--device', device, '--bundle', bundle,
    '--project', caller, '--expect-name', name], { env, encoding: 'utf8', timeout: 10_000 });
  const logs = (name, stem) => ['logs', id, '--bundle', bundle, ...(name ? ['--name', name] : []),
    '--seconds', '1', '--out', path.join(dir, `${stem}.log`)];
  const dispatched = start => calls().slice(start).filter(({ args }) => args.includes('install') || args.includes('terminate'));
  lease(id); register(id, project, '1.0/1', 'previous-task', { name: slot });
  update({ coreName: slot });
  const info = path.join(packageDir, 'Info.plist'), original = fs.readFileSync(info, 'utf8');
  fs.writeFileSync(info, original.replace('<string>TikTok</string>', '<string>Unregistered TikTok</string>'));
  const rejected = calls().length;
  blocked('ARTIFACT_MISMATCH', 'install', id, ...input);
  assert.deepEqual(dispatched(rejected), [], 'an unregistered display name must stop before dispatch');
  assert.equal(row().name, slot);
  fs.writeFileSync(info, original);
  register(id, 'another-project', '1.0/1', 'previous-task', { name: slot });
  const foreign = calls().length;
  blocked('WRONG_OWNER', 'install', id, ...input, '--sha256', appPin);
  assert.deepEqual(dispatched(foreign), [], 'the display-name alias cannot change ownership');
  register(id, project, '1.0/1', 'previous-task', { name: slot });
  const installed = pass('install', id, ...input, '--sha256', appPin);
  assert.deepEqual([installed.bundle, installed.name, installed.registeredName, installed.sha256], [bundle, label, slot, appPin]);
  assert.deepEqual([row().project, row().task, row().name, row().observedName, row().version], [project, task, slot, label, '2.0/2']);
  for (const [registered, observed, direction] of [[slot, label, 'forward'], [label, slot, 'reverse']]) {
    register(id, project, '2.0/2', task, { name: registered });
    update({ coreName: observed, iosPID: 202 });
    for (const [name, stem] of [[registered, 'registered'], [observed, 'observed'], [null, 'default']]) {
      const receipt = pass(...logs(name, `${direction}-${stem}`));
      assert.match(fs.readFileSync(receipt.out, 'utf8'), /fixture app syslog/);
    }
    assert.equal(check(id, project, observed).stdout.trim(), 'OWNED-BY-YOU');
  }
  const logStart = calls().length;
  blocked('WRONG_OWNER', ...logs('Unregistered TikTok', 'wrong-argument'));
  update({ coreName: 'Unregistered TikTok' });
  blocked('APP_GUARD_REFUSED', ...logs(slot, 'wrong-observed'));
  update({ coreName: slot, coreVersion: '2.0/3' });
  blocked('APP_GUARD_REFUSED', ...logs(slot, 'wrong-build'));
  update({ coreVersion: '2.0/2' });
  register(id, 'another-project', '2.0/2', task, { name: label });
  blocked('WRONG_OWNER', ...logs(slot, 'foreign-owner'));
  assert.equal(check(id, 'another-project', slot).status, 4, 'do not alias even for the foreign owner');
  assert.ok(!calls().slice(logStart).some(({ args }) => args.includes('syslog')));
  register('iphone8', project, '2.0/2', task, { name: label });
  assert.equal(check('iphone8', project, slot).status, 4, 'do not alias the same bundle on a different device');

  register(id, project, '2.0/2', task, { name: label });
  fs.writeFileSync(info, original.replace('<string>TikTok</string>', `<string>${slot}</string>`));
  const reverse = pass('install', id, '--bundle', bundle, '--name', label, '--artifact', packageDir);
  assert.deepEqual([reverse.name, reverse.registeredName, row().name, row().observedName], [slot, label, label, slot]);
  const beforeFailedReadback = row();
  update({ coreNameAfterInstall: label });
  blocked('INSTALL_UNVERIFIED', 'install', id, ...input);
  assert.deepEqual(row(), beforeFailedReadback, 'readback must match the artifact, not just an equivalent registry name');
}, { project: 'lynx-view', bundle: staff, label: 'TikTok' });
withDeviceFixture(({ bundle, project, packageDir, register, lease, update, blocked, calls }) => {
  lease('iphone11'); register('iphone11', project, '1.0/1', 'previous-task', { name: 'TikTok M-Staff' });
  update({ coreName: 'TikTok M-Staff' });
  blocked('ARTIFACT_MISMATCH', 'install', 'iphone11', '--bundle', bundle, '--name', 'TikTok M-Staff', '--artifact', packageDir);
  assert.ok(!calls().some(({ args }) => args.includes('install') || args.includes('terminate')));
}, { project: 'lynx-view', bundle: 'org.example.otherstaff', label: 'TikTok' });
// There is no currently qualified non-S21 local Android handset. Exercise its
// serial/user-scoped backend without adding a device or changing any profile.
const future = platform({ platform: 'android' }, 'FAKEOTHER', async (exe, args, options) => {
  assert.equal(exe, 'adb'); assert.deepEqual(args, ['-s', 'FAKEOTHER', 'uninstall', '--user', '0', 'org.example.test']);
  assert.equal(options.operation, true); return { code: 0 };
});
assert.equal((await future.uninstall('org.example.test')).code, 0);
console.log('device-kit package scenarios passed');
