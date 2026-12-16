import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const device = 's21', bundle = 'com.ss.android.ugc.trill', project = 'vesdk-mainline';
withDeviceFixture(({ app, apk, digest, task, rulesOwner, card, appendCards, approval, env, update, lease,
  register, pass, blocked, registryPath, calls, read }) => {
  lease(device);
  update({ awake: true, locked: false, androidPresent: true, androidAPK: 'version-two', androidWorkUser: 11,
    packageListResponses: { 11: { stderr: 'Error: java.lang.SecurityException: Shell does not have permission to access user 11' } } });
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[device][bundle];
  const title = 'Remove the existing S21 test package';
  const scope = { by: rulesOwner, scopeSource: title, task, devices: [device], deviceTestPackage: bundle,
    deviceUninstall: true, deviceUninstallUser: 0, deviceUninstallExisting: true, deviceInstall: false };
  const add = (id, overrides, approved = true, ask = {}) => appendCards(
    card(id, 'asked', project, { title, task, ...ask }),
    card(id, 'answered', project, { task, approved, answer: 'Remove the existing test package' }),
    card(id, 'scope', project, { ...scope, ...overrides }));
  const good = 'C-existing-remove';
  add(good);
  add('C-missing-existing', { deviceUninstallExisting: undefined });
  add('C-missing-no-install', { deviceInstall: undefined });
  add('C-wrong-user', { deviceUninstallUser: 11 });
  add('C-peer-scope', { by: 'peer' });
  add('C-wrong-source', { scopeSource: 'Different title' });
  add('C-wrong-task', { task: 'other-task' });
  add('C-denied', {}, false);
  appendCards(card('C-text-only', 'asked', project, { title, task }),
    card('C-text-only', 'answered', project, { task, approved: undefined, answer: 'Remove the existing test package' }),
    card('C-text-only', 'scope', project, scope));
  const mutations = () => calls().filter(({ tool, args }) => tool === 'adb' && ['install', 'uninstall'].includes(args[2]));
  const remove = id => [...app, ...approval(id)];
  register(device, 'foreign-owner', '2.0/2', 'T430');
  blocked('UNINSTALL_FORBIDDEN', 'uninstall', device, ...remove(good));
  register(device, project, '2.0/2', 'T430');
  assert.equal(row().task, 'T430');
  for (const id of ['C-missing-existing', 'C-missing-no-install', 'C-wrong-user', 'C-peer-scope', 'C-wrong-source',
    'C-wrong-task', 'C-denied', 'C-text-only']) {
    blocked('PROTECTED_APP', 'uninstall', device, ...remove(id));
  }
  blocked('PROTECTED_APP', 'launch', device, ...remove(good));
  blocked('PROTECTED_APP', 'install', device, ...remove(good), '--artifact', apk, '--sha256', digest());
  register(device, project, '2.0/2', 'T430', { name: 'TikTok (trill inhouse, user account)' });
  blocked('UNINSTALL_FORBIDDEN', 'uninstall', device, '--bundle', bundle, '--name', 'TikTok (trill inhouse, user account)', ...approval(good));
  for (const account of ['com.zhiliaoapp.musically', 'com.zhiliaoapp.musically.ep']) {
    env.FIXTURE_BUNDLE = account;
    register(device, project, '2.0/2', 'T430');
    add(`C-${account}`, { deviceTestPackage: account });
    blocked('UNINSTALL_FORBIDDEN', 'uninstall', device, '--bundle', account, '--name', env.FIXTURE_NAME, ...approval(`C-${account}`));
  }
  env.FIXTURE_BUNDLE = bundle;
  register(device, project, '3.0/3', 'T430');
  blocked('PREFLIGHT_FAILED', 'uninstall', device, ...remove(good));
  register(device, project, '2.0/2', 'T430');
  assert.deepEqual(mutations(), []);

  const receipt = pass('uninstall', device, ...remove(good));
  const denied = { user: 11, status: 'UNVERIFIED_BY_POLICY' };
  assert.deepEqual(receipt.packageUsers, {
    before: [{ user: 0, status: 'PRESENT' }, denied],
    after: [{ user: 0, status: 'ABSENT' }, denied],
  });
  assert.equal(receipt.androidUser, 0);
  assert.equal(receipt.approvedCard, good);
  assert.equal(receipt.existing, true);
  assert.equal(receipt.registry, 'cleared');
  assert.equal(receipt.absent, true);
  assert.equal(read().androidPresent, false);
  assert.equal(row(), undefined);
  assert.deepEqual(mutations().map(({ args }) => args.slice(2)), [['uninstall', '--user', '0', bundle]]);
}, { bundle, label: 'TikTok', project, removals: [['adb', 'FAKEANDROID', bundle]] });

console.log('S21 existing project-registered uninstall scenarios passed');
