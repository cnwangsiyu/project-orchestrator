import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

// T510: a non-account slot still has a card-pinned replacement and restore.
withDeviceFixture(({ res, env, dir, context, project, task, label, bundle, plist, sha256,
  register, lease, update, calls, pass, blocked, approval, addCard, readOnlyUrl, registryPath }) => {
  const owner = 'lynx-view', ownerTask = 'original-task';
  const id = 'iphone11';
  const makeIPA = (name, metadata, executable = 'fixture') => {
    const file = path.join(dir, name + '.ipa');
    const zip = spawnSync('python3', ['-c', `import sys, zipfile
metadata = sys.stdin.read().replace('</dict>', '<key>CFBundleExecutable</key><string>Test</string></dict>')
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('Payload/Test.app/Info.plist', metadata)
    z.writestr('Payload/Test.app/Test', sys.argv[2])`, file, executable], { input: metadata });
    assert.equal(zip.status, 0, zip.stderr?.toString());
    return { file, pin: sha256(fs.readFileSync(file)) };
  };
  const testIPA = makeIPA('Webview test', plist);
  const prepare = phone => spawnSync(res, ['device-app', 'claim', '--device', phone, '--bundle', bundle,
    ...context, '--name', label, '--version', '2.0/2', '--transfer-approved-by', owner,
    '--reason', 'Fixture loan', '--prepare-replacement', testIPA.pin, '--artifact', testIPA.file], { env, encoding: 'utf8' });
  const input = base => ['--bundle', bundle, '--name', label, '--artifact', base.file, '--sha256', base.pin];
  const transfer = ['--replace-approved-by', owner];
  const row = phone => JSON.parse(fs.readFileSync(registryPath)).devices[phone][bundle];
  const installs = () => calls().filter(call => call.args.includes('install'));
  const originalStaffPlist = plist.replace('2.0', '1.0').replace('<string>2</string>', '<string>1</string>');
  const restoreIPA = makeIPA('Lynx original', originalStaffPlist);
  const otherRestoreIPA = makeIPA('unpinned original', originalStaffPlist, 'different bytes');
  const otherCard = 'C-webview-other';
  const scope = { deviceTestPackage: bundle, deviceUninstall: false,
    testArtifactSha256: testIPA.pin, deviceTestReadOnlyUrl: readOnlyUrl };
  addCard(otherCard, { ...scope, devices: [id, 'iphone8'], restoreArtifactSha256: restoreIPA.pin });
  const named = ['--bundle', bundle, '--name', label];
  for (const phone of ['iphone8', id]) {
    const loanCard = `C-webview-loan-${phone}`;
    addCard(loanCard, { ...scope, devices: [phone], ...(phone === id && { restoreArtifactSha256: restoreIPA.pin }) });
    const cardArgs = approval(loanCard);
    lease(phone);
    register(phone, owner, '1.0/1', ownerTask);
    update({ coreName: label, coreVersion: '1.0/1', legacyVersion: '1.0/1', iosPID: 200, legacyPID: 200,
      iosContainer: '/fixture/data-container' });
    // A valid card alone cannot install over another project's claim.
    blocked('USAGE', 'install', phone, ...input(testIPA), ...cardArgs);
    const claim = prepare(phone);
    assert.equal(claim.status, 0, claim.stderr);
    const before = installs().length;
    const stopped = blocked('PROTECTED_APP', 'terminate', phone, ...named, ...transfer);
    assert.match(stopped.stderr, /requires an answered --approved-card/);
    assert.equal(pass('terminate', phone, ...named, ...transfer, ...cardArgs).mode, 'prepared-transfer');
    assert.equal(row(phone).project, owner);
    const install = pass('install', phone, ...input(testIPA), ...transfer, ...cardArgs);
    assert.equal(install.installProof.sha256, testIPA.pin);
    assert.equal(row(phone).replacement.approvedCard, loanCard);
    assert.equal(row(phone).project, project);
    assert.equal(row(phone).task, task);
    if (phone === id) {
      blocked('PROTECTED_APP', 'launch', phone, ...named, '--no-auto-alerts');
      blocked('PROTECTED_APP', 'launch', phone, ...named, ...approval(otherCard), '--no-auto-alerts');
      blocked('PROTECTED_APP', 'launch', phone, ...named, ...cardArgs, '--payload-url', readOnlyUrl);
      blocked('PROTECTED_APP', 'open-url', phone, ...named, ...cardArgs, '--url', 'fixture://view/not-approved');
      update({ coreAppURL: 'file:///different/Fixture.app/' });
      blocked('IDENTITY_UNVERIFIED', 'launch', phone, ...named, ...cardArgs, '--no-auto-alerts');
      update({ coreAppURL: null });
      pass('launch', phone, ...named, ...cardArgs, '--no-auto-alerts');
      pass('open-url', phone, ...named, ...cardArgs, '--url', readOnlyUrl);
      update({ coreAppsError: true });
      const shot = (name, args = cardArgs) => ['screenshot', phone, ...named, ...args,
        '--dvt', '--out', path.join(dir, name + '.png')];
      blocked('PROTECTED_APP', ...shot('missing-card', []));
      blocked('PROTECTED_APP', ...shot('wrong-card', approval(otherCard)));
      const captured = pass(...shot('loan-panel'));
      assert.equal(captured.source, 'dvt');
      assert.deepEqual(captured.pids, [200]);
      update({ coreAppURL: 'file:///different/Fixture.app/' });
      blocked('IDENTITY_UNVERIFIED', ...shot('wrong-installed-path'));
      update({ coreAppsError: false, coreAppURL: null });
    } else {
      blocked('DVT_URL_UNSUPPORTED', 'open-url', phone, ...named, ...cardArgs, '--url', readOnlyUrl);
      pass('launch', phone, ...named, ...cardArgs, '--no-auto-alerts');
    }
    assert.equal(pass('terminate', phone, ...named, ...cardArgs).stopped, true);
    const restore = ['install', phone, ...input(restoreIPA), '--restore-for', owner];
    blocked('PROTECTED_APP', ...restore, ...approval(otherCard));
    if (phone === id) {
      blocked('PROTECTED_APP', 'install', phone, ...input(otherRestoreIPA), '--restore-for', owner, ...cardArgs);
      assert.equal(pass(...restore, ...cardArgs).sha256, restoreIPA.pin);
      assert.equal(row(phone).replacement, undefined);
      assert.equal(row(phone).project, owner);
      assert.equal(row(phone).task, ownerTask);
    } else {
      blocked('PROTECTED_APP', ...restore, ...cardArgs);
    }
    assert.equal(installs().length - before, phone === id ? 2 : 1);
  }
  assert.ok(!calls().some(call => call.args.includes('uninstall')));
}, { bundle: 'com.zhiliaoapp.musically.ep', label: 'TikTok M-Staff', project: 'webview-followup' });
console.log('device-kit iOS test build loan scenarios passed');
