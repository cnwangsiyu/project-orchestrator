import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ res, dir, env, context, bundle, label, lease, update, read, pass, blocked,
  calls, packageDir, plist, sha256, card, appendCards, registryPath, approval }) => {
  const id = 'iphone11', accountBundle = 'com.ss.iphone.ugc.TrillInhouse1';
  const owner = 'video-agent', ownerTask = 'owner-reclaim-task', ownerCard = 'C-owner-legacy-reclaim';
  const ownerName = 'VideoAgent', borrower = 'vesdk-mainline', borrowerName = 'TikTok T-Staff', version = '0.1.0/325';
  env.FIXTURE_BUNDLE = accountBundle;
  env.FIXTURE_NAME = ownerName;
  context[3] = owner;
  context[5] = ownerTask;
  lease(id, { project: owner, task: ownerTask });
  const legacyLoan = { project: borrower, task: 'T493c', name: borrowerName, version: '48.1.0/481000', at: Math.floor(Date.now() / 1000),
    replacement: { phase: 'active', owner, task: 'W1375', name: ownerName,
      approvedBy: owner, reason: 'Fixture pre-proof loan' } };
  fs.writeFileSync(registryPath, JSON.stringify({ schema: 1, devices: { [id]: { [accountBundle]: legacyLoan } } }));
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[id][accountBundle];
  update({ awake: true, locked: false, coreName: borrowerName, coreVersion: legacyLoan.version, iosPID: 200 });
  const ownerPlist = plist.replace(bundle, accountBundle).replace(label, ownerName).replace('2.0', '0.1.0')
    .replace('<string>2</string>', '<string>325</string>');
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), ownerPlist);
  const pin = sha256(JSON.stringify([['Info.plist', 'file', sha256(ownerPlist)]]));
  appendCards(card(ownerCard, 'asked', owner, { devices: [id], deviceTestPackage: accountBundle, testArtifactSha256: pin }),
    card(ownerCard, 'answered', owner));
  const named = name => ['--bundle', accountBundle, '--name', name];
  const cardArgs = approval(ownerCard);
  const prepare = () => spawnSync(res, ['device-app', 'claim', '--device', id, ...context, ...named(ownerName),
    '--version', version, '--prepare-reclaim', pin, ...cardArgs, '--owner-attests-release', borrower,
    '--reason', 'Fixture borrower released its active loan'], { env, encoding: 'utf8' });
  const journal = path.join(dir, 'log.tsv');
  const ledgerLine = (device, project, bundle, version) =>
    `2026-12-07T02:00:00.000Z\tdevice-app-version\t${device}\t${project}\t${JSON.stringify({ bundle, version })}\n`;
  const unrelated = ledgerLine(id, borrower, accountBundle, '99.1/99')
    + ledgerLine('iphone8', owner, accountBundle, '99.1/99') + ledgerLine(id, owner, bundle, '99.1/99');
  fs.writeFileSync(journal, ledgerLine(id, owner, accountBundle, '0.1.0/321')
    + ledgerLine(id, owner, accountBundle, '0.1.0/326') + unrelated);
  const tooOld = prepare();
  assert.notEqual(tooOld.status, 0);
  assert.equal(JSON.parse(tooOld.stdout).status, 'SIGNATURE_OR_VERSION');
  assert.deepEqual(row(), legacyLoan);
  fs.writeFileSync(journal, unrelated);
  const prepared = prepare();
  assert.equal(prepared.status, 0, prepared.stderr);
  const note = 'original not recorded (loan predates proof recording)';
  assert.equal(JSON.parse(prepared.stdout).reclaim.originalNote, note);
  assert.equal(row().reclaim.originalVersionFloor, null);
  assert.equal(read().iosPID, 200);
  const install = [...named(ownerName), ...cardArgs, '--artifact', packageDir, '--sha256', pin, '--reclaim-for', owner,
    '--receipt', path.join(dir, 'owner-reclaim.json')];
  blocked('APP_RUNNING', 'install', id, ...install);
  assert.equal(pass('terminate', id, ...named(borrowerName), '--reclaim-for', owner, ...cardArgs).stopped, true);
  assert.equal(read().iosPID, 0);
  const installed = pass('install', id, ...install);
  assert.equal(installed.version, version);
  assert.equal(installed.replacement.originalNote, note);
  assert.equal(row().project, owner);
  assert.equal(row().task, ownerTask);
  assert.equal(row().replacement, undefined);
  assert.equal(row().reclaim, undefined);
  assert.match(fs.readFileSync(journal, 'utf8'), /original not recorded \(loan predates proof recording\); version-floor=none/);
  assert.ok(fs.readFileSync(journal, 'utf8').includes(`\tdevice-app-version\t${id}\t${owner}\t`));
  assert.ok(!calls().some(call => call.args.includes('uninstall')));
  console.log('device-kit ios-legacy-reclaim scenarios passed');
});
