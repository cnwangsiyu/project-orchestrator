import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ res, env, dir, by, project, task, label, bundle, plist, sha256,
  register, lease, update, read, calls, pass, blocked, registryPath }) => {
  const owner = 'original-owner', ownerTask = 'original-task';
  const id = 'iphone11';
  env.TMPDIR = path.join(dir, 'scratch');
  fs.mkdirSync(env.TMPDIR);
  const makeIPA = (name, metadata = plist, extra = '') => {
    const file = path.join(dir, name + '.ipa');
    const zip = spawnSync('python3', ['-c', `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('Payload/Test.app/Info.plist', sys.stdin.buffer.read())
    z.writestr('Payload/Test.app/Test', b'fixture')
    link = zipfile.ZipInfo('Payload/Test.app/TestLink')
    link.create_system = 3
    link.external_attr = 0o120777 << 16
    z.writestr(link, 'Test')
    if sys.argv[2]:
        z.writestr(sys.argv[2], b'bad')`, file, extra], { input: metadata.replace('</dict>', '<key>CFBundleExecutable</key><string>Test</string></dict>') });
    assert.equal(zip.status, 0, zip.stderr?.toString());
    return { file, pin: sha256(fs.readFileSync(file)) };
  };
  const first = makeIPA('approved first');
  const secondName = 'Alternate Demo';
  const second = makeIPA('approved second', plist.replace(label, secondName).replace('2.0', '3.0'));
  const bad = makeIPA('bad', plist, 'Payload/Test.app/../outside');
  const unapproved = makeIPA('not approved', plist.replace('2.0', '4.0'));
  const original = makeIPA('original', plist.replace('2.0', '1.0').replace('<string>2</string>', '<string>1</string>'));
  const prepare = (device, base, version, extra = [], name = label) => spawnSync(res, ['device-app', 'claim',
    '--device', device, '--bundle', env.FIXTURE_BUNDLE, '--project', project, '--task', task, '--by', by,
    '--name', name, '--version', version, '--transfer-approved-by', owner, '--reason', 'Fixture loan',
    '--prepare-replacement', base.pin, ...extra], { env, encoding: 'utf8' });
  const input = (base, name = label) => ['--bundle', env.FIXTURE_BUNDLE, '--name', name, '--artifact', base.file, '--sha256', base.pin];
  const transfer = ['--replace-approved-by', owner];
  const row = (device = id) => JSON.parse(fs.readFileSync(registryPath)).devices[device][env.FIXTURE_BUNDLE];
  const installs = () => calls().filter(call => call.args.includes('install'));
  const noStage = () => assert.deepEqual(fs.readdirSync(env.TMPDIR).filter(name => name.startsWith('res-device-ipa-')), []);
  lease(id);
  register(id, owner, '1.0/1', ownerTask);
  update({ awake: true, locked: false });
  assert.notEqual(prepare(id, first, '2.0/2', ['--artifact', 'relative.ipa']).status, 0);
  assert.notEqual(prepare(id, first, '2.0/2', ['--loan-swap-sha256', 'not-a-digest']).status, 0);
  const prepared = prepare(id, first, '2.0/2', ['--artifact', first.file, '--loan-swap-sha256', second.pin]);
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(row().replacement.artifact, first.file);
  assert.equal(row().replacement.sha256, first.pin);
  assert.deepEqual(row().replacement.swapShas, [first.pin, second.pin]);
  blocked('USAGE', 'install', id, ...input(first).slice(0, -2), ...transfer);
  blocked('ARTIFACT_MISMATCH', 'install', id, ...input({ ...first, pin: second.pin }), ...transfer);
  blocked('ARTIFACT_MISMATCH', 'install', id, ...input(bad), ...transfer);
  const duplicate = { file: path.join(dir, 'different path.ipa'), pin: first.pin };
  fs.copyFileSync(first.file, duplicate.file);
  blocked('ARTIFACT_MISMATCH', 'install', id, ...input(duplicate), ...transfer);
  update({ freeBytes: 1 });
  blocked('INSTALL_SPACE_INSUFFICIENT', 'install', id, ...input(first), ...transfer);
  noStage();
  assert.equal(installs().length, 0);
  update({ freeBytes: 2 ** 33, coreInstallError: 'CoreDeviceError 7000 connection closed' });
  blocked('TRANSPORT', 'install', id, ...input(first), ...transfer);
  noStage();
  assert.equal(row().replacement.phase, 'pending');
  update({ coreInstallError: null });
  const installed = pass('install', id, ...input(first), ...transfer);
  assert.equal(installed.artifact, first.file);
  assert.equal(installed.sha256, first.pin);
  assert.equal(read().ipaScratchMode, 0o700);
  const installedOriginal = row().replacement.original;
  assert.deepEqual(installedOriginal, { name: label, version: '1.0/1' });
  assert.equal(row().replacement.artifact, first.file);
  noStage();

  const beforeSwap = installs().length;
  blocked('TRANSFER_REQUIRED', 'install', id, ...input(unapproved), ...transfer);
  blocked('WRONG_OWNER', 'install', id, ...input(second, secondName), '--replace-approved-by', 'wrong-owner');
  update({ iosPID: 44 });
  blocked('APP_RUNNING', 'install', id, ...input(second, secondName), ...transfer);
  update({ iosPID: 0, candidateTeam: 'ZZZZZZZZZZ' });
  blocked('SIGNATURE_OR_VERSION', 'install', id, ...input(second, secondName), ...transfer);
  assert.equal(installs().length, beforeSwap);
  update({ candidateTeam: null });
  const swapped = pass('install', id, ...input(second, secondName), ...transfer);
  assert.equal(swapped.name, secondName);
  assert.equal(row().replacement.sha256, second.pin);
  assert.equal(row().replacement.artifact, second.file);
  assert.deepEqual(row().replacement.original, installedOriginal);
  assert.equal(pass('install', id, ...input(first), ...transfer).sha256, first.pin);
  assert.equal(pass('install', id, ...input(original), '--restore-for', owner).version, '1.0/1');
  assert.equal(row().project, owner);
  assert.equal(row().task, ownerTask);
  assert.equal(row().replacement, undefined);
  noStage();
  for (const { tool, args } of installs()) {
    assert.equal(tool, 'xcrun');
    assert.ok(args.at(-1).endsWith('/Payload/Test.app'));
    assert.equal(fs.existsSync(args.at(-1)), false);
  }

  // An allowlist on an account app must not authorize an active card-free swap.
  env.FIXTURE_BUNDLE = 'com.ss.iphone.ugc.TrillInhouse1';
  env.FIXTURE_NAME = 'TikTok';
  const account = makeIPA('account', plist.replace(bundle, env.FIXTURE_BUNDLE).replace(label, env.FIXTURE_NAME));
  register(id, project, '2.0/2', task, { replacement: { phase: 'active', owner, task: ownerTask,
    name: env.FIXTURE_NAME, approvedBy: owner, sha256: account.pin, swapShas: [account.pin],
    original: { name: env.FIXTURE_NAME, version: '1.0/1' } } });
  const beforeRefusal = installs().length;
  blocked('PROTECTED_APP', 'install', id, ...input(account, env.FIXTURE_NAME), ...transfer);
  assert.equal(installs().length, beforeRefusal);
  noStage();

  env.FIXTURE_BUNDLE = bundle;
  env.FIXTURE_NAME = label;
  lease('iphone8');
  register('iphone8', owner, '1.0/1', ownerTask);
  const classic = prepare('iphone8', first, '2.0/2');
  assert.equal(classic.status, 0, classic.stderr);
  assert.equal(pass('install', 'iphone8', ...input(first), ...transfer).sha256, first.pin);
  assert.equal(row('iphone8').replacement.artifact, first.file);
  assert.deepEqual(installs().at(-1).args, ['apps', 'install', '--udid', 'FAKEIOS8', first.file]);
  noStage();

  // Android uses the same prepared pin list but remains in-place, reversible install -r.
  lease('s21');
  register('s21', owner, '2.0/2', ownerTask);
  const apk = (name, contents) => {
    const file = path.join(dir, name + '.apk');
    fs.writeFileSync(file, contents);
    return { file, pin: sha256(contents) };
  };
  const ownerAPK = apk('original', 'version-two');
  const firstAPK = apk('first', 'version-two|First Android');
  const secondAPK = apk('second', 'version-two|Second Android');
  const newerAPK = apk('newer', 'version-three|Newer Android');
  update({ androidPresent: true, androidAPK: 'version-two', androidPID: 0 });
  const androidPrep = prepare('s21', firstAPK, '2.0/2', ['--loan-swap-sha256', secondAPK.pin,
    '--loan-swap-sha256', newerAPK.pin], 'First Android');
  assert.equal(androidPrep.status, 0, androidPrep.stderr);
  const androidBefore = installs().length;
  pass('install', 's21', ...input(firstAPK, 'First Android'), ...transfer);
  blocked('SIGNATURE_OR_VERSION', 'install', 's21', ...input(newerAPK, 'Newer Android'), ...transfer);
  blocked('TRANSFER_REQUIRED', 'install', 's21', ...input(secondAPK, 'Second Android').slice(0, -2), ...transfer);
  pass('install', 's21', ...input(secondAPK, 'Second Android'), ...transfer);
  assert.equal(row('s21').replacement.sha256, secondAPK.pin);
  pass('install', 's21', ...input(ownerAPK), '--restore-for', owner);
  assert.equal(row('s21').project, owner);
  assert.equal(row('s21').replacement, undefined);
  assert.equal(installs().slice(androidBefore).length, 3);
  assert.ok(installs().slice(androidBefore).every(({ tool, args }) => tool === 'adb' && args.includes('-r')));

  // The one-shot wrapper computes and supplies the CoreDevice pin itself.
  fs.rmSync(path.join(dir, 'locks', id + '.d'), { recursive: true });
  register(id);
  update({ coreName: label, coreVersion: '1.0/1', iosPID: 0 });
  const run = pass('run-test', id, '--bundle', bundle, '--artifact', first.file, '--terminate');
  assert.equal(run.leaseReturned, true);
  assert.equal(run.sha256, first.pin);
  assert.equal(run.completed[0].result.artifact, first.file);
  assert.equal(installs().at(-1).tool, 'xcrun');
  noStage();
});
console.log('device-kit ios IPA scenarios passed');
