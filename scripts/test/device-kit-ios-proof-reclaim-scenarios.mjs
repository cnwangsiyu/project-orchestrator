import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ res, dir, env, context, project, task, bundle, label, lease, register, update,
  read, calls, pass, blocked, packageDir, plist, sha256, approval, addCard, card, appendCards, registryPath, readOnlyUrl }) => {
  const id = 'iphone11', accountBundle = 'com.ss.iphone.ugc.TrillInhouse1';
  const borrowerCard = 'C-borrower-proof', ownerCard = 'C-owner-reclaim', owner = 'video-agent';
  env.FIXTURE_BUNDLE = accountBundle;
  env.FIXTURE_NAME = 'VideoAgent';
  lease(id);
  register(id, owner, '0.1.0/322', 'original-task');
  update({ awake: true, locked: false, coreName: 'VideoAgent', coreVersion: '0.1.0/322', iosPID: 200,
    iosContainer: '/fixture/data-container' });
  const base = plist.replace(bundle, accountBundle).replace(label, 'TikTok').replace('2.0', '0.1.0');
  const testPlist = base.replace('<string>2</string>', '<string>323</string>');
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), testPlist);
  const digest = contents => sha256(JSON.stringify([['Info.plist', 'file', sha256(contents)]]));
  const testPin = digest(testPlist);
  const originalPlist = testPlist.replace('TikTok', 'VideoAgent').replace('<string>323</string>', '<string>322</string>');
  const scope = { devices: [id], deviceTestPackage: accountBundle };
  addCard(borrowerCard, { ...scope, testArtifactSha256: testPin, restoreArtifactSha256: digest(originalPlist),
    deviceTestReadOnlyUrl: readOnlyUrl });
  const named = name => ['--bundle', accountBundle, '--name', name];
  const claim = (...args) => spawnSync(res, ['device-app', 'claim', '--device', id, '--bundle', accountBundle,
    ...context, ...args], { env, encoding: 'utf8' });
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[id][accountBundle];
  const editRow = change => {
    const data = JSON.parse(fs.readFileSync(registryPath));
    change(data.devices[id][accountBundle]);
    fs.writeFileSync(registryPath, JSON.stringify(data));
  };
  blocked('TRANSFER_REQUIRED', 'terminate', id, ...named('VideoAgent'), '--replace-approved-by', owner);
  blocked('WRONG_OWNER', 'terminate', id, ...named('VideoAgent'), ...approval(borrowerCard));
  const windowEnd = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const prepared = claim('--name', 'TikTok', '--version', '0.1.0/323', '--transfer-approved-by', owner,
    '--reason', 'Fixture owner approved test replacement', '--prepare-replacement', testPin,
    '--loan-window-ends-at', windowEnd);
  assert.equal(prepared.status, 0, prepared.stderr);
  blocked('TRANSFER_REQUIRED', 'terminate', id, ...named('VideoAgent'), '--replace-approved-by', 'wrong-owner');
  const stoppedOriginal = pass('terminate', id, ...named('VideoAgent'), '--replace-approved-by', owner, ...approval(borrowerCard));
  assert.equal(stoppedOriginal.mode, 'prepared-transfer');
  assert.equal(read().iosPID, 0);
  assert.equal(row().project, owner, 'prepared stop must retain original ownership');
  blocked('WRONG_OWNER', 'launch', id, ...named('VideoAgent'), ...approval(borrowerCard));
  const installed = pass('install', id, ...named('TikTok'), ...approval(borrowerCard), '--artifact', packageDir,
    '--sha256', testPin, '--replace-approved-by', owner);
  assert.equal(installed.installProof.identity.version, '0.1.0/323');
  assert.equal(row().replacement.original.version, '0.1.0/322');
  assert.equal(row().replacement.loanWindowEndsAt, windowEnd);
  const proof = row().installProof;
  const newLease = () => lease(id, { start: Math.floor(Date.now() / 1000) - 100 });
  newLease();
  update({ iosPID: 200 }); // System relaunch; no kit launch in this lease.
  const testApp = [...named('TikTok'), ...approval(borrowerCard)];
  const beforeCrossLease = calls().length;
  blocked('PROTECTED_APP', 'launch', id, ...testApp);
  blocked('PROTECTED_APP', 'wake', id, ...testApp, '--out', path.join(dir, 'wake.png'));
  blocked('PROTECTED_APP', 'open-url', id, ...testApp, '--url', readOnlyUrl);
  blocked('PROTECTED_APP', 'logs', id, ...testApp, '--seconds', '1', '--out', path.join(dir, 'syslog.txt'));
  assert.ok(!calls().slice(beforeCrossLease).some(row => row.tool === 'xcrun' && row.args.includes('launch')));
  pass('screenshot', id, ...testApp, '--out', path.join(dir, 'new-lease.png'));
  assert.equal(pass('terminate', id, ...testApp).stopped, true);
  for (const [change, restore, kind] of [
    [{ coreAppURL: 'file:///different/Fixture.app/' }, { coreAppURL: null }, 'PROTECTED_APP'],
    [{ coreVersion: '0.1.0/324' }, { coreVersion: '0.1.0/323' }, 'APP_GUARD_REFUSED'],
    [{ iosTeam: 'ZZZZZZZZZZ' }, { iosTeam: null }, 'PROTECTED_APP'],
    [{ iosContainer: '/different/container' }, { iosContainer: '/fixture/data-container' }, 'PROTECTED_APP'],
  ]) {
    update({ iosPID: 200, ...change });
    blocked(kind, 'terminate', id, ...named('TikTok'), ...approval(borrowerCard));
    assert.equal(read().iosPID, 200);
    update(restore);
  }
  editRow(value => { delete value.installProof; });
  blocked('PROTECTED_APP', 'terminate', id, ...named('TikTok'), ...approval(borrowerCard));
  const direct = spawnSync(process.execPath, [path.join(path.dirname(res), 'device-apps.mjs'),
    'bind-install-proof', dir, id, accountBundle, JSON.stringify(row()), JSON.stringify(proof)], { env, encoding: 'utf8' });
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, /unknown device-app action/);
  assert.equal(row().installProof, undefined);
  editRow(value => { value.installProof = proof; });
  for (const fields of [{ cdhash: 'old-proof-cdhash' }, { container: 'relative/container' }]) {
    editRow(value => { value.installProof.identity = { ...proof.identity, ...fields }; });
    blocked('PROTECTED_APP', 'terminate', id, ...named('TikTok'), ...approval(borrowerCard));
    assert.equal(read().iosPID, 200);
  }
  editRow(value => { value.installProof = proof; });

  const ownerPlist = originalPlist.replace('<string>322</string>', '<string>325</string>');
  const ownerArtifact = path.join(dir, 'owner.app');
  fs.mkdirSync(ownerArtifact);
  fs.writeFileSync(path.join(ownerArtifact, 'Info.plist'), ownerPlist);
  const ownerPin = digest(ownerPlist);
  appendCards(card(ownerCard, 'asked', owner, { ...scope, testArtifactSha256: ownerPin }), card(ownerCard, 'answered', owner));
  context[3] = owner;
  context[5] = 'owner-reclaim-task';
  lease(id, { project: owner, task: context[5] });
  const reclaimArgs = ['--name', 'VideoAgent', '--version', '0.1.0/325', '--prepare-reclaim', ownerPin,
    ...approval(ownerCard), '--reason', 'Fixture borrower released the loan'];
  assert.notEqual(claim(...reclaimArgs).status, 0);
  assert.notEqual(claim(...reclaimArgs, '--owner-attests-release', 'wrong-borrower').status, 0);
  assert.notEqual(claim(...reclaimArgs, '--loan-window-ended-at', '2999-01-01T00:00:00Z').status, 0);
  const wrongWindow = claim(...reclaimArgs, '--loan-window-ended-at', '2020-01-01T00:00:00Z');
  assert.equal(JSON.parse(wrongWindow.stdout).status, 'TRANSFER_REQUIRED');
  assert.notEqual(claim(...reclaimArgs, '--owner-attests-release', project, '--loan-window-ended-at', '2020-01-02T00:00:00Z').status, 0);
  const older = [...reclaimArgs];
  older[older.indexOf('0.1.0/325')] = '0.1.0/321';
  assert.notEqual(claim(...older, '--owner-attests-release', project).status, 0);
  older[older.indexOf('0.1.0/321')] = '0.0.9/325';
  assert.notEqual(claim(...older, '--owner-attests-release', project).status, 0);
  const activeLoan = row();
  const deprecated = 'res: --release-approved-by is deprecated; use --owner-attests-release';
  const duplicate = claim(...reclaimArgs, '--owner-attests-release', project, '--release-approved-by', project);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /duplicate --owner-attests-release/);
  const preparedReclaim = claim(...reclaimArgs, '--release-approved-by', project);
  assert.equal(preparedReclaim.status, 0, preparedReclaim.stderr);
  assert.equal(preparedReclaim.stderr.trim(), deprecated);
  assert.equal(row().reclaim.ownerAttestsRelease, project);
  context[3] = project;
  context[5] = task;
  lease(id);
  blocked('TRANSFER_REQUIRED', 'cancel-reclaim', id, '--bundle', accountBundle);
  assert.equal(row().reclaim.project, owner);
  context[3] = owner;
  context[5] = 'another-owner-task';
  lease(id, { project: owner, task: context[5] });
  const wrongTask = blocked('TRANSFER_REQUIRED', 'cancel-reclaim', id, '--bundle', accountBundle);
  assert.match(wrongTask.stderr, /task that prepared the reclaim/);
  assert.equal(row().reclaim.task, 'owner-reclaim-task');
  context[5] = 'owner-reclaim-task';
  lease(id, { project: owner, task: context[5] });
  const nativeCalls = calls().length;
  assert.equal(pass('cancel-reclaim', id, '--bundle', accountBundle).cancelled, true);
  assert.deepEqual(calls().slice(nativeCalls).map(call => call.args[3]), ['apps'], 'cancellation should only read inventory');
  assert.deepEqual(row(), activeLoan);
  const directArgs = reclaimArgs.map(value => value === '--prepare-reclaim' ? '--sha256' : value);
  const directPrepare = spawnSync(res, ['device', 'prepare-reclaim', id, ...context, '--bundle', accountBundle,
    ...directArgs, '--release-approved-by', project], { env, encoding: 'utf8' });
  assert.equal(directPrepare.status, 0, directPrepare.stderr);
  assert.equal(directPrepare.stderr.trim(), deprecated);
  assert.equal(row().reclaim.ownerAttestsRelease, project);
  assert.equal(pass('cancel-reclaim', id, '--bundle', accountBundle).cancelled, true);
  blocked('TRANSFER_REQUIRED', 'terminate', id, ...named('TikTok'), ...approval(ownerCard), '--reclaim-for', owner);
  const windowReclaim = claim(...reclaimArgs, '--loan-window-ended-at', '2020-01-01T19:00:00-05:00');
  assert.notEqual(windowReclaim.status, 0, 'an unrelated past time cannot end the future recorded loan');
  const releasedReclaim = claim(...reclaimArgs, '--owner-attests-release', project);
  assert.equal(releasedReclaim.status, 0, releasedReclaim.stderr);
  assert.equal(row().reclaim.ownerAttestsRelease, project);
  assert.equal(row().project, project);
  blocked('WRONG_OWNER', 'terminate', id, ...named('TikTok'), ...approval(ownerCard));
  update({ coreAppURL: 'file:///different/Fixture.app/' });
  blocked('ARTIFACT_MISMATCH', 'terminate', id, ...named('TikTok'), ...approval(ownerCard), '--reclaim-for', owner);
  update({ coreAppURL: null });
  const ownerInstall = [...named('VideoAgent'), ...approval(ownerCard), '--artifact', ownerArtifact, '--sha256', ownerPin, '--reclaim-for', owner];
  blocked('APP_RUNNING', 'install', id, ...ownerInstall);
  editRow(value => { delete value.installProof; }); // Existing loans without persisted proof have the explicit owner stop.
  const reclaimStop = pass('terminate', id, ...named('TikTok'), ...approval(ownerCard), '--reclaim-for', owner);
  assert.equal(reclaimStop.borrower, project);
  assert.equal(reclaimStop.owner, owner);
  assert.equal(read().iosPID, 0);
  update({ candidateTeam: 'ZZZZZZZZZZ' });
  blocked('SIGNATURE_OR_VERSION', 'install', id, ...ownerInstall);
  update({ candidateTeam: null });
  const preparedRow = row();
  const registryLock = path.join(dir, 'device-apps.json.lock');
  update({ lockRegistryOnInstall: true });
  const installedButNotCommitted = blocked('INSTALL_UNVERIFIED', 'install', id, ...ownerInstall);
  assert.match(installedButNotCommitted.stderr, /registry completion failed/);
  assert.equal(read().coreVersion, '0.1.0/325');
  assert.deepEqual(row(), preparedRow);
  const cancel = blocked('CANCEL_UNVERIFIED', 'cancel-reclaim', id, '--bundle', accountBundle);
  assert.match(cancel.stderr, /retry res device install.*--reclaim-for.*--approved-card/);
  assert.deepEqual(row(), preparedRow);
  fs.rmdirSync(registryLock);
  update({ lockRegistryOnInstall: false });
  const reclaimed = pass('install', id, ...ownerInstall);
  assert.equal(reclaimed.version, '0.1.0/325');
  assert.equal(reclaimed.replacement.previousVersion, '0.1.0/323');
  assert.equal(row().project, owner);
  assert.equal(row().task, 'owner-reclaim-task');
  assert.equal(row().replacement, undefined);
  assert.equal(row().reclaim, undefined);
  assert.equal(row().installProof.cardId, ownerCard);
  const ownerProof = row().installProof;
  assert.equal(claim('--name', 'VideoAgent', '--version', '0.1.0/325').status, 0);
  assert.deepEqual(row().installProof, ownerProof, 'matching registration renewal must preserve installed proof');
  const journal = fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8');
  assert.match(journal, /mode=prepared-transfer owner=video-agent borrower=fixture approver=video-agent/);
  assert.match(journal, /release=owner-attestation attested-borrower=fixture/);
  assert.match(journal, /action=cancel-reclaim .*owner=video-agent borrower=fixture/);
  assert.match(journal, /mode=owner-reclaim owner=video-agent borrower=fixture release=owner-attestation/);
  assert.equal(calls().filter(call => call.tool === 'xcrun' && call.args[2] === 'install' && call.args.at(-1) === ownerArtifact).length, 2);
  assert.ok(!calls().some(call => call.args.includes('uninstall')));
  console.log('device-kit ios-proof-reclaim scenarios passed');
});
