import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

function fixtureIPA(dir, name, plist) {
  const file = path.join(dir, name + '.ipa');
  const zip = spawnSync('python3', ['-c', `import sys, zipfile, plistlib
metadata = plistlib.loads(sys.stdin.buffer.read())
metadata['CFBundleExecutable'] = 'Test'
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('Payload/Test.app/Info.plist', plistlib.dumps(metadata))
    z.writestr('Payload/Test.app/Test', b'fixture')`, file], { input: plist });
  assert.equal(zip.status, 0, zip.stderr?.toString());
  return file;
}

const bundle = 'com.zhiliaoapp.musically', label = 'TikTok';
const removals = [];
withDeviceFixture(({ app, dir, env, project, task, res, context, packageDir, plist, appPin, sha256,
  lease, register, update, calls, pass, blocked, command, addCard, approval, registryPath }) => {
  const id = 'iphone8', card = 'C-fresh-account';
  const originalPlist = plist.replace('2.0', '1.0').replace('<string>2</string>', '<string>1</string>');
  const backup = fixtureIPA(dir, 'original', originalPlist);
  const originalPin = sha256(fs.readFileSync(backup));
  const scope = { devices: [id], deviceTestPackage: bundle, testArtifactSha256: appPin };
  addCard(card, scope);
  addCard('C-wrong-digest', { ...scope, testArtifactSha256: '0'.repeat(64) });
  addCard('C-wrong-device', { ...scope, devices: ['iphone11'] });
  addCard('C-wrong-bundle', { ...scope, deviceTestPackage: 'com.example.other' });
  addCard('C-unpinned', { devices: [id], deviceTestPackage: bundle });
  addCard('C-wrong-project', scope, { project: 'another-project' });
  lease(id); lease('s21');
  const reset = (owner = project, ownerTask = task) => {
    register(id, owner, '1.0/1', ownerTask);
    update({ legacyMissing: false, legacyVersion: '1.0/1', legacyPID: 0, awake: true, locked: false });
  };
  reset();
  const install = [...app, '--artifact', packageDir, '--sha256', appPin, '--fresh-container'];
  const approved = [...install, ...approval(card)];
  const waiverReason = '  Owner waived restore of never-logged-in M-Staff; preserve exact spacing.  ';
  const waiver = ['--owner-waived-restore', '--waiver-reason', waiverReason];
  const mutations = () => calls().filter(row => row.args.includes('uninstall') || row.args.includes('install')
    || row.tool === 'pymobiledevice3' && row.args.includes('kill'));
  const before = mutations().length;
  blocked('FRESH_CONTAINER_FORBIDDEN', 'install', id, ...install);
  for (const ref of ['C-wrong-digest', 'C-wrong-device', 'C-wrong-bundle', 'C-unpinned', 'C-wrong-project', 'C-missing']) {
    blocked('PROTECTED_APP', 'install', id, ...install, ...approval(ref));
  }
  blocked('PROTECTED_APP', 'install', id, ...app, '--artifact', packageDir, '--fresh-container', ...approval(card));
  blocked('FRESH_CONTAINER_FORBIDDEN', 'install', 's21', ...app, '--artifact', path.join(dir, 'artifact.apk'),
    '--sha256', appPin, '--fresh-container', ...approval(card));
  blocked('BACKUP_REQUIRED', 'install', id, ...approved);
  blocked('BACKUP_REQUIRED', 'install', id, ...approved, ...waiver);
  blocked('USAGE', 'install', id, ...approved, '--owner-waived-restore');
  blocked('USAGE', 'install', id, ...approved, '--owner-waived-restore', '--waiver-reason', '   ');
  blocked('USAGE', 'install', id, ...approved, '--waiver-reason', waiverReason);
  blocked('FRESH_CONTAINER_FORBIDDEN', 'install', 's21', ...app, '--artifact', path.join(dir, 'artifact.apk'),
    '--sha256', appPin, '--fresh-container', ...approval(card), ...waiver);
  blocked('BACKUP_REQUIRED', 'install', id, ...approved, '--backup-artifact', packageDir);
  // An IPA whose version differs from the installed identity cannot be a backup.
  update({ legacyVersion: '2.0/2' }); register(id, project, '2.0/2');
  blocked('BACKUP_REQUIRED', 'install', id, ...approved, '--backup-artifact', backup);
  reset('foreign-owner', 'owner-task');
  blocked('WRONG_OWNER', 'install', id, ...approved, '--backup-artifact', backup);
  reset(project, 'other-task');
  blocked('OWNER_UNVERIFIED', 'install', id, ...approved, '--backup-artifact', backup);
  reset();
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), plist + '\n');
  blocked('ARTIFACT_MISMATCH', 'install', id, ...approved, '--backup-artifact', backup);
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), plist);
  assert.equal(mutations().length, before, 'refusals must happen before stop, wipe or install');

  const receiptFile = path.join(dir, 'fresh.json');
  const got = command('install', id, ...approved, '--backup-artifact', backup, '--receipt', receiptFile);
  assert.equal(got.status, 0, got.stderr);
  const receipt = JSON.parse(got.stdout);
  removals.push(['pymobiledevice3', 'FAKEIOS8', bundle]);
  assert.equal(receipt.freshContainer, true);
  assert.equal(receipt.approvedCard, card);
  assert.equal(receipt.restoreWaiver, undefined);
  assert.deepEqual(receipt.wipedIdentity, { bundle, name: label, version: '1.0/1', sha256: originalPin,
    digestSource: 'verified-backup-artifact' });
  assert.deepEqual(JSON.parse(fs.readFileSync(receiptFile)), receipt);
  assert.match(got.stderr, new RegExp(`fresh-container approved-card=${card}`));
  assert.ok(got.stderr.includes(originalPin) && got.stderr.includes(bundle) && got.stderr.includes(label));
  const journal = fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8');
  assert.ok(journal.split('\n').some(line => line.includes('action=fresh-container')
    && line.includes(`approved-card=${card}`) && line.includes(`bundle=${bundle}`)
    && line.includes(`previous-name=${label}`) && line.includes(`previous-sha256=${originalPin}`)));
  assert.ok(journal.split('\n').some(line => line.includes('action=uninstall') && line.includes(`approved-card=${card}`)));
  assert.equal(JSON.parse(fs.readFileSync(registryPath)).devices[id][bundle].installProof.sha256, appPin);

  // A card does not substitute for the registration owner's prepared loan.
  reset('foreign-owner', 'owner-task');
  const prepare = spawnSync(res, ['device-app', 'claim', '--device', id, ...app, ...context,
    '--version', '2.0/2', '--transfer-approved-by', 'foreign-owner', '--reason', 'Fixture owner agreement',
    '--prepare-replacement', appPin], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(prepare.status, 0, prepare.stderr);
  const beforeLoan = mutations().length;
  blocked('WRONG_OWNER', 'install', id, ...approved, '--backup-artifact', backup, '--replace-approved-by', 'wrong-owner');
  assert.equal(mutations().length, beforeLoan);
  const borrowed = pass('install', id, ...approved, '--backup-artifact', backup, '--replace-approved-by', 'foreign-owner');
  removals.push(['pymobiledevice3', 'FAKEIOS8', bundle]);
  assert.equal(borrowed.freshContainer, true);
  const active = JSON.parse(fs.readFileSync(registryPath)).devices[id][bundle];
  assert.equal(active.replacement.phase, 'active');
  assert.equal(active.replacement.owner, 'foreign-owner');
  assert.equal(active.project, project);

  // Waiving restore needs the very same recorded cross-project owner approval.
  const owner = 'lynx-view';
  reset(owner, 'slot-owner-task');
  const transfer = ['--replace-approved-by', owner];
  const beforeWaiver = mutations().length;
  blocked('TRANSFER_REQUIRED', 'install', id, ...approved, ...transfer, ...waiver);
  const preparedWaiver = spawnSync(res, ['device-app', 'claim', '--device', id, ...app, ...context,
    '--version', '2.0/2', '--transfer-approved-by', owner, '--reason', 'Fixture owner agreement',
    '--prepare-replacement', appPin], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(preparedWaiver.status, 0, preparedWaiver.stderr);
  blocked('BACKUP_REQUIRED', 'install', id, ...approved, ...transfer);
  blocked('USAGE', 'install', id, ...approved, ...transfer, '--owner-waived-restore');
  blocked('WRONG_OWNER', 'install', id, ...approved, '--replace-approved-by', 'wrong-owner', ...waiver);
  blocked('PROTECTED_APP', 'install', id, ...install, ...approval('C-wrong-digest'), ...transfer, ...waiver);
  blocked('PROTECTED_APP', 'install', id, ...install, ...approval('C-wrong-device'), ...transfer, ...waiver);
  blocked('PROTECTED_APP', 'install', id, ...install, ...approval('C-wrong-bundle'), ...transfer, ...waiver);
  blocked('FRESH_CONTAINER_FORBIDDEN', 'install', id, ...install, ...transfer, ...waiver);
  update({ iosTeam: 'invalid' });
  blocked('APP_GUARD_REFUSED', 'install', id, ...approved, ...transfer, ...waiver);
  update({ iosTeam: null });
  assert.equal(mutations().length, beforeWaiver, 'waiver refusals must precede any device mutation');
  const waiverFile = path.join(dir, 'waived-fresh.json');
  const waived = command('install', id, ...approved, ...transfer, ...waiver, '--receipt', waiverFile);
  assert.equal(waived.status, 0, waived.stderr);
  removals.push(['pymobiledevice3', 'FAKEIOS8', bundle]);
  const waivedReceipt = JSON.parse(waived.stdout);
  assert.equal(waivedReceipt.freshContainer, true);
  assert.equal(waivedReceipt.approvedCard, card);
  assert.deepEqual(waivedReceipt.restoreWaiver, { owner, ownerWaivedRestore: true, waiverReason });
  assert.deepEqual(waivedReceipt.wipedIdentity, { bundle, name: label, version: '1.0/1', sha256: null,
    digestSource: 'owner-waived-restore' });
  assert.deepEqual(JSON.parse(fs.readFileSync(waiverFile)), waivedReceipt);
  assert.ok(waived.stderr.includes(JSON.stringify(waivedReceipt.restoreWaiver)));
  const waiverJournal = fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8').split('\n')
    .find(line => line.includes('action=fresh-container') && line.includes('owner-waived-restore=true'));
  assert.ok(waiverJournal.includes(`approved-card=${card}`) && waiverJournal.includes(`waiver-owner=${owner}`));
  assert.ok(waiverJournal.endsWith('waiver-reason=' + waiverReason), 'waiver reason must be logged verbatim');
  const waiverActive = JSON.parse(fs.readFileSync(registryPath)).devices[id][bundle];
  assert.equal(waiverActive.replacement.phase, 'active');
  assert.equal(waiverActive.replacement.owner, owner);
}, { bundle, label, removals });

// T502: the stock iPhone 8 profile, a Lynx-owned M-Staff slot, and a legacy .app pin.
const staff = 'com.zhiliaoapp.musically.ep', staffName = 'TikTok M-Staff';
withDeviceFixture(({ app, dir, env, res, by, project, task, packageDir, plist, appPin, sha256,
  lease, register, update, calls, pass, blocked, addCard, approval, registryPath }) => {
  const id = 'iphone8', owner = 'lynx-view', ownerTask = 'lynx-test', reason = 'Fixture owner agreement';
  const ipa = fixtureIPA(dir, 'incoming', plist);
  const ipaPin = sha256(fs.readFileSync(ipa));
  const windowEnd = new Date(Date.now() + 3_600_000).toISOString();
  const claim = (pin, { artifact, caller = project, callerTask = task, approver = owner, window } = {}) => [
    'device-app', 'claim', '--device', id, ...app, '--by', by, '--project', caller, '--task', callerTask,
    '--version', '2.0/2', '--transfer-approved-by', approver, '--reason', reason, '--prepare-replacement', pin,
    ...(artifact ? ['--artifact', artifact] : []), ...(window ? ['--loan-window-ends-at', window] : []),
  ];
  const prepare = (...args) => spawnSync(res, claim(...args), { cwd: dir, env, encoding: 'utf8' });
  const prepared = (...args) => {
    const result = prepare(...args);
    assert.equal(result.status, 0, result.stderr);
  };
  const refused = (message, ...args) => {
    const result = prepare(...args);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, message);
  };
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[id][staff];
  const reset = () => {
    register(id, owner, '1.0/1', ownerTask);
    update({ legacyMissing: false, legacyVersion: '1.0/1', legacyPID: 0, awake: true, locked: false });
  };
  lease(id);
  reset();
  prepared(appPin, { window: windowEnd });
  const pending = row();
  assert.equal(pending.replacement.artifact, undefined);
  lease(id, { project: 'another-project' });
  refused(/recorded recipient project\/task/, ipaPin, { artifact: ipa, caller: 'another-project' });
  lease(id, { task: 'another-task' });
  refused(/recorded recipient project\/task/, ipaPin, { artifact: ipa, callerTask: 'another-task' });
  lease(id);
  refused(/approver does not match the registered owner/, ipaPin, { artifact: ipa, approver: 'wrong-owner' });
  const held = spawnSync('python3', ['-c', `import fcntl, subprocess, sys
with open(sys.argv[1], 'r+') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    sys.exit(subprocess.call(sys.argv[2:]))`, path.join(dir, 'locks', '.device-kit-endpoint-iphone8.lock'),
  res, ...claim(ipaPin, { artifact: ipa })], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(held.status, 2, held.stderr);
  assert.match(held.stderr, /device transport busy.*retry replacement preparation/);
  assert.deepEqual(row(), pending);
  assert.equal(calls().length, 0, 'preparation does not use the device');

  prepared(ipaPin, { artifact: ipa });
  assert.deepEqual(row(), { ...pending, replacement: { ...pending.replacement, sha256: ipaPin, artifact: ipa } });
  const refresh = fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8').split('\n')
    .map(line => line.split('\t')).find(([, event]) => event === 'device-app-loan-refresh');
  assert.deepEqual(refresh.slice(2, 4), [id, project]);
  assert.deepEqual(JSON.parse(refresh[4]), { bundle: staff, task, approvedBy: owner,
    previous: { sha256: appPin, artifact: null }, replacement: { sha256: ipaPin, artifact: ipa } });

  const card = 'C-staff-ipa', legacyCard = 'C-staff-app';
  const cardScope = { devices: [id], deviceTestPackage: staff };
  addCard(card, { ...cardScope, testArtifactSha256: ipaPin });
  addCard(legacyCard, { ...cardScope, testArtifactSha256: appPin });
  const waiverReason = 'Installed test build never logged in; owner waived restore';
  const install = (artifact, sha, cardId) => [...app, '--artifact', artifact, '--sha256', sha,
    '--replace-approved-by', owner, '--fresh-container', '--owner-waived-restore', '--waiver-reason', waiverReason,
    ...(cardId ? approval(cardId) : [])];
  blocked('TRANSFER_REQUIRED', 'install', id, ...install(packageDir, appPin, legacyCard));
  blocked('PROTECTED_APP', 'install', id, ...install(ipa, ipaPin, legacyCard));
  blocked('FRESH_CONTAINER_FORBIDDEN', 'install', id, ...install(ipa, ipaPin));
  assert.ok(!calls().some(({ args }) => args.includes('uninstall') || args.includes('install')));

  const result = pass('install', id, ...install(ipa, ipaPin, card));
  assert.equal(result.freshContainer, true);
  assert.equal(result.approvedCard, card);
  assert.equal(result.artifact, ipa);
  assert.equal(result.sha256, ipaPin);
  assert.deepEqual(result.restoreWaiver, { owner, ownerWaivedRestore: true, waiverReason });
  const active = row();
  assert.equal(active.project, project);
  assert.equal(active.replacement.phase, 'active');
  assert.equal(active.replacement.owner, owner);
  assert.equal(active.replacement.artifact, ipa);
  assert.equal(active.replacement.sha256, ipaPin);
  assert.equal(active.replacement.loanWindowEndsAt, windowEnd);
  assert.deepEqual(calls().find(({ args }) => args.includes('install')).args, ['apps', 'install', '--udid', 'FAKEIOS8', ipa]);
  lease(id, { project: 'another-project' });
  refused(/outstanding loan blocks this claim\/replacement: slot=iphone8\/com\.zhiliaoapp\.musically\.ep, current borrower=webview-followup, original owner=lynx-view/, ipaPin, { artifact: ipa, caller: 'another-project', approver: project });
  assert.deepEqual(row(), active);

  // The already-prepared .app path also works if the card pins that directory digest.
  lease(id);
  reset();
  prepared(appPin);
  const legacy = pass('install', id, ...install(packageDir, appPin, legacyCard));
  assert.equal(legacy.approvedCard, legacyCard);
  assert.equal(legacy.wipedIdentity.digestSource, 'owner-waived-restore');
  assert.equal(row().replacement.sha256, appPin);
}, { project: 'webview-followup', bundle: staff, label: staffName,
  removals: Array.from({ length: 2 }, () => ['pymobiledevice3', 'FAKEIOS8', staff]) });

// Non-account installs still use the existing card-free fresh-container path.
withDeviceFixture(({ app, appPin, packageDir, lease, register, update, pass }) => {
  lease('iphone8'); register('iphone8');
  update({ awake: true, locked: false });
  const receipt = pass('install', 'iphone8', ...app, '--artifact', packageDir, '--fresh-container');
  assert.equal(receipt.freshContainer, true);
  assert.equal(receipt.sha256, appPin);
  assert.equal(receipt.approvedCard, undefined);
  assert.equal(receipt.wipedIdentity, undefined);
}, { removals: [['pymobiledevice3', 'FAKEIOS8', 'com.example.device.fixture']] });

console.log('device-kit fresh card scenarios passed');
