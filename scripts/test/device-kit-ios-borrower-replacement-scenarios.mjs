import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';
import { defaultLoanDurationMs } from '../res/device-app-state.mjs';

withDeviceFixture(({ res, dir, env, context, project, task, lease, register, update, calls,
  pass, blocked, packageDir, plist, sha256, approval, addCard, card, appendCards, registryPath }) => {
  const device = 'iphone11', bundle = 'com.ss.iphone.ugc.TrillInhouse1', owner = 'video-agent';
  env.FIXTURE_BUNDLE = bundle;
  env.FIXTURE_NAME = 'TikTok';
  lease(device);
  const candidatePlist = plist.replace('com.example.device.fixture', bundle).replace('Device Fixture', 'TikTok');
  const originalPlist = candidatePlist.replace('<string>2.0</string>', '<string>1.0</string>').replace('<string>2</string>', '<string>1</string>');
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), candidatePlist);
  const digest = value => sha256(JSON.stringify([['Info.plist', 'file', sha256(value)]]));
  const pin = digest(candidatePlist), originalPin = digest(originalPlist);
  const expiry = new Date(Date.now() + defaultLoanDurationMs).toISOString();
  const parent = { phase: 'active', owner, task: 'owner-task', name: 'VideoAgent', approvedBy: owner,
    reason: 'Original task loan', sha256: originalPin, loanExpiresAt: expiry,
    original: { name: 'VideoAgent', version: '0.1/10', sha256: 'a'.repeat(64) } };
  const seed = () => register(device, project, '1.0/1', 'T494', { replacement: parent });
  seed();
  update({ awake: true, locked: false, coreName: 'TikTok', coreVersion: '1.0/1', iosPID: 0 });
  const scope = { devices: [device], deviceTestPackage: bundle, testArtifactSha256: pin, restoreArtifactSha256: originalPin };
  const goodCard = 'C-ios-borrower-replacement';
  addCard(goodCard, scope);
  addCard('C-wrong-pin', { ...scope, testArtifactSha256: 'b'.repeat(64) });
  addCard('C-wrong-restore', { ...scope, restoreArtifactSha256: 'b'.repeat(64) });
  appendCards(card('C-unanswered', 'asked', project, scope));
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[device][bundle];
  const prepare = (...flags) => spawnSync(res, ['device-app', 'claim', '--device', device, '--bundle', bundle,
    ...context, '--name', 'TikTok', '--version', '2.0/2', '--prepare-replacement', pin, ...flags], { env, encoding: 'utf8' });
  const writes = () => calls().filter(call => call.args.includes('install') || call.args.includes('uninstall'));
  const beforeWrites = writes();
  for (const flags of [[], approval('C-unanswered'), approval('C-wrong-pin'), approval('C-wrong-restore')]) {
    const result = prepare(...flags);
    assert.notEqual(result.status, 0, result.stdout);
    assert.deepEqual(row().replacement, parent);
  }
  const prepared = prepare(...approval(goodCard));
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(row().replacement.phase, 'pending');
  assert.equal(row().replacement.task, task, 'new task from current borrower can prepare');
  assert.deepEqual(row().replacement.borrowedLoan, parent);
  assert.equal(row().replacement.original.sha256, originalPin);
  assert.deepEqual(writes(), beforeWrites, 'preparation never installs or uninstalls');
  const install = ['--bundle', bundle, '--name', 'TikTok', '--artifact', packageDir, '--sha256', pin];
  blocked('PROTECTED_APP', 'install', device, ...install);
  blocked('PROTECTED_APP', 'install', device, ...install, ...approval('C-wrong-pin'));
  blocked('FRESH_CONTAINER_FORBIDDEN', 'install', device, ...install, ...approval(goodCard), '--fresh-container');
  update({ candidateTeam: 'ZZZZZZZZZZ' });
  blocked('SIGNATURE_OR_VERSION', 'install', device, ...install, ...approval(goodCard));
  update({ candidateTeam: null, iosContainer: '/changed/container' });
  blocked('ARTIFACT_MISMATCH', 'install', device, ...install, ...approval(goodCard));
  update({ iosContainer: null, iosPID: 200 });
  blocked('APP_RUNNING', 'install', device, ...install, ...approval(goodCard));
  update({ iosPID: 0 });
  const installed = pass('install', device, ...install, ...approval(goodCard));
  assert.equal(installed.version, '2.0/2');
  assert.equal(row().project, project);
  assert.equal(row().task, task);
  assert.equal(row().replacement.phase, 'active');
  assert.equal(row().replacement.owner, owner);
  assert.equal(row().replacement.task, parent.task);
  assert.deepEqual(row().replacement.original, parent.original);
  assert.equal(row().replacement.loanExpiresAt, expiry, 'replacement cannot extend the loan');
  assert.equal(row().replacement.sha256, pin);
  assert.equal(row().replacement.approvedCard, goodCard);
  assert.equal(row().installProof.cardId, goodCard);
  assert.equal(writes().length - beforeWrites.length, 1);
  assert.ok(!calls().some(call => call.args.includes('uninstall') || call.args.some(arg => /\b(?:pm clear|apps pull)\b/.test(arg))));
  console.log('PASS iOS borrower replacement evidence, preserved owner/expiry and in-place install');
});
