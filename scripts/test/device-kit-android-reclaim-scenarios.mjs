import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ res, dir, env, context, project, lease, register, update, read, calls, pass, blocked,
  sha256, approval, addCard, card, appendCards, registryPath, setupAndroidAccount }) => {
  const { androidScopes } = setupAndroidAccount();
  const id = 's21', bundle = env.FIXTURE_BUNDLE, owner = 'previous-owner';
  register(id, owner, '2.0/2', 'original-task');
  update({ androidPID: 330 });
  const testAPK = path.join(dir, 'borrower.apk');
  fs.writeFileSync(testAPK, 'version-two|TikTok Q2');
  const testPin = sha256(fs.readFileSync(testAPK));
  const testCard = 'C-android-loan-proof';
  addCard(testCard, { ...androidScopes, testArtifactSha256: testPin, restoreArtifactSha256: sha256('version-two') });
  const named = name => ['--bundle', bundle, '--name', name];
  const claim = (...args) => spawnSync(res, ['device-app', 'claim', '--device', id, '--bundle', bundle,
    ...context, ...args], { env, encoding: 'utf8' });
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[id][bundle];
  blocked('TRANSFER_REQUIRED', 'terminate', id, ...named('TikTok'), '--replace-approved-by', owner);
  const prepare = claim('--name', 'TikTok Q2', '--version', '2.0/2', '--transfer-approved-by', owner,
    '--reason', 'Fixture Android owner approved test loan', '--prepare-replacement', testPin);
  assert.equal(prepare.status, 0, prepare.stderr);
  update({ androidService: 444 });
  const stop = [...named('TikTok'), '--replace-approved-by', owner];
  const scoped = { ...androidScopes, testArtifactSha256: testPin };
  appendCards(card('C-other-project', 'asked', owner, scoped), card('C-other-project', 'answered', owner));
  addCard('C-no-pin', androidScopes);
  addCard('C-wrong-pin', { ...scoped, testArtifactSha256: sha256('other artifact') });
  addCard('C-wrong-device', { ...scoped, devices: ['iphone11'] });
  addCard('C-wrong-package', { ...scoped, deviceTestPackage: 'com.example.other' });
  blocked('PROTECTED_APP', 'terminate', id, ...stop);
  for (const cardId of ['C-other-project', 'C-no-pin', 'C-wrong-pin', 'C-wrong-device', 'C-wrong-package']) {
    blocked('PROTECTED_APP', 'terminate', id, ...stop, ...approval(cardId));
    assert.equal(read().androidPID, 330);
    assert.equal(read().androidService, 444);
    assert.equal(row().project, owner);
  }
  assert.equal(pass('terminate', id, ...stop, ...approval(testCard)).mode, 'prepared-transfer');
  assert.equal(read().androidService, 0);
  assert.equal(row().project, owner);
  pass('install', id, ...named('TikTok Q2'), ...approval(testCard), '--artifact', testAPK, '--sha256', testPin,
    '--replace-approved-by', owner);
  assert.equal(row().replacement.original.sha256, sha256('version-two'));
  lease(id, { start: Math.floor(Date.now() / 1000) - 100 });
  update({ androidPID: 330 });
  assert.equal(pass('terminate', id, ...named('TikTok Q2'), ...approval(testCard)).stopped, true);
  update({ androidPID: 330, androidAPK: 'version-two|TikTok Q2|changed-bytes', androidUpdate: '2026-12-08 00:01:01' });
  blocked('PROTECTED_APP', 'terminate', id, ...named('TikTok Q2'), ...approval(testCard));
  assert.equal(read().androidPID, 330);
  update({ androidAPK: 'version-three|TikTok Q2', androidCode: '3', androidUpdate: '2026-12-08 00:01:02' });
  blocked('APP_GUARD_REFUSED', 'terminate', id, ...named('TikTok Q2'), ...approval(testCard));
  update({ androidAPK: 'version-two|TikTok Q2', androidCode: '2', androidUpdate: '2026-12-08 00:01:03' });

  const ownerAPK = path.join(dir, 'owner.apk');
  fs.writeFileSync(ownerAPK, 'version-three|TikTok Owner');
  const ownerPin = sha256(fs.readFileSync(ownerAPK)), ownerCard = 'C-android-owner-reclaim';
  appendCards(card(ownerCard, 'asked', owner, { devices: [id], deviceTestPackage: bundle, testArtifactSha256: ownerPin }),
    card(ownerCard, 'answered', owner));
  context[3] = owner;
  context[5] = 'owner-reclaim-task';
  lease(id, { project: owner, task: context[5] });
  const reclaim = ['--name', 'TikTok Owner', '--version', '3.0/3', '--prepare-reclaim', ownerPin,
    ...approval(ownerCard), '--reason', 'Fixture Android loan window ended', '--loan-window-ended-at', '2020-01-01T00:00:00Z'];
  const preparedReclaim = claim(...reclaim);
  assert.equal(preparedReclaim.status, 0, preparedReclaim.stderr);
  assert.equal(row().reclaim.loanWindowEndedAt, '2020-01-01T00:00:00.000Z');
  update({ androidAPK: 'version-two|TikTok Q2|changed-bytes' });
  blocked('ARTIFACT_MISMATCH', 'terminate', id, ...named('TikTok Q2'), ...approval(ownerCard), '--reclaim-for', owner);
  update({ androidAPK: 'version-two|TikTok Q2', androidService: 444 });
  const install = [...named('TikTok Owner'), ...approval(ownerCard), '--artifact', ownerAPK, '--sha256', ownerPin, '--reclaim-for', owner];
  blocked('APP_RUNNING', 'install', id, ...install);
  assert.equal(pass('terminate', id, ...named('TikTok Q2'), ...approval(ownerCard), '--reclaim-for', owner).owner, owner);
  assert.equal(read().androidService, 0);
  update({ candidateSignerMismatch: true });
  blocked('SIGNATURE_OR_VERSION', 'install', id, ...install);
  const preparedRow = row();
  update({ candidateSignerMismatch: false, lockRegistryOnInstall: true });
  const unfinished = blocked('INSTALL_UNVERIFIED', 'install', id, ...install);
  assert.match(unfinished.stderr, /registry completion failed/);
  assert.deepEqual(row(), preparedRow);
  assert.equal(read().androidAPK, fs.readFileSync(ownerAPK, 'utf8'));
  const cancelled = blocked('CANCEL_UNVERIFIED', 'cancel-reclaim', id, '--bundle', bundle);
  assert.match(cancelled.stderr, /retry res device install/);
  assert.deepEqual(row(), preparedRow);
  fs.rmdirSync(path.join(dir, 'device-apps.json.lock'));
  update({ lockRegistryOnInstall: false });
  const dispatches = calls().filter(call => call.tool === 'adb' && call.args[2] === 'install').length;
  const installed = pass('install', id, ...install);
  assert.equal(installed.version, '3.0/3');
  assert.equal(installed.replacement.previousName, 'TikTok Q2');
  assert.equal(calls().filter(call => call.tool === 'adb' && call.args[2] === 'install').length, dispatches);
  assert.equal(installed.version, '3.0/3');
  assert.equal(row().project, owner);
  assert.equal(row().task, context[5]);
  assert.equal(row().replacement, undefined);
  assert.equal(row().reclaim, undefined);
  assert.match(fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8'),
    /mode=owner-reclaim owner=previous-owner borrower=fixture release=legacy-window-attestation ended-at=2020-01-01T00:00:00.000Z/);
  console.log('device-kit android-reclaim scenarios passed');
});
