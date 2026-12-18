import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({
  res, rulesOwner, dir, bin, env, context, app, bundle, by, project, task, read, update, calls, pass,
  blocked, blockedAfterForegroundWait, register, sha256, approval, readOnlyUrl, cards, card, appendCards, commandWithEnv, expectBlocked,
  addCard, isAndroidForeground, isUiDump, apk, digest, registryPath, setupAndroid, setupAndroidAccount
}) => {
  setupAndroid();
  const originalFixtureAPK = path.join(dir, 'original.apk');
  const backup = ['--bundle', bundle, '--out', originalFixtureAPK];
  register('s21', 'previous-owner', '2.0/2', 'previous-android-task');
  blocked('WRONG_OWNER', 'backup-apk', 's21', ...backup);
  register('s21', project, '2.0');
  update({ splitApk: true });
  assert.match(blocked('FAILED', 'backup-apk', 's21', ...backup).stderr, /verified single/);
  assert.equal(fs.existsSync(originalFixtureAPK), false);
  update({ splitApk: false });
  const baseline = pass('backup-apk', 's21', ...backup);
  assert.equal(baseline.code, '2');
  assert.equal(baseline.sha256, digest());
  assert.deepEqual(baseline.signers, ['ab'.repeat(32)]);
  assert.equal(fs.readFileSync(originalFixtureAPK, 'utf8'), 'version-two');
  assert.equal(fs.statSync(originalFixtureAPK).mode & 0o777, 0o600);
  blocked('EVIDENCE_PATH', 'backup-apk', 's21', ...backup);

  register('s21', 'previous-owner', baseline.version, 'previous-android-task');
  const candidate = path.join(dir, 'replacement.apk');
  const replacementName = 'Replacement';
  const prepare = (version, pin) => {
    const got = spawnSync(res, ['device-app', 'claim', '--device', 's21', '--bundle', bundle,
      ...context, '--name', replacementName, '--version', version, '--transfer-approved-by', 'previous-owner',
      '--reason', 'Android fixture loan with original APK', '--prepare-replacement', pin], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(got.status, 0, got.stderr);
  };
  const bindBackup = ['--bundle', bundle, '--name', replacementName, '--backup-artifact', originalFixtureAPK,
    '--replace-approved-by', 'previous-owner', '--artifact', candidate, '--no-auto-alerts'];
  update({ androidPID: 0 });
  fs.writeFileSync(candidate, 'version-three|' + replacementName);
  const upgradePin = sha256(fs.readFileSync(candidate));
  prepare('3.0/3', upgradePin);
  const beforeLoan = calls().length;
  blocked('SIGNATURE_OR_VERSION', 'install', 's21', ...bindBackup, '--sha256', upgradePin);
  fs.writeFileSync(candidate, 'version-two|' + replacementName);
  const replacementPin = sha256(fs.readFileSync(candidate));
  prepare('2.0/2', replacementPin);
  update({ androidAPK: 'version-two|' + baseline.name });
  blocked('BACKUP_REQUIRED', 'install', 's21', ...bindBackup, '--sha256', replacementPin);
  assert.ok(!calls().slice(beforeLoan).some(row => row.tool === 'adb' && row.args[2] === 'install'));
  update({ androidAPK: 'version-two' });
  const installed = pass('install', 's21', ...bindBackup, '--sha256', replacementPin);
  assert.equal(installed.sha256, replacementPin);
  assert.equal(JSON.parse(fs.readFileSync(registryPath)).devices.s21[bundle].replacement.original.sha256, baseline.sha256);
  const restored = pass('install', 's21', '--bundle', bundle, '--name', baseline.name,
    '--restore-for', 'previous-owner', '--artifact', originalFixtureAPK, '--sha256', baseline.sha256, '--no-auto-alerts');
  assert.equal(restored.sha256, baseline.sha256);
  assert.equal(restored.version, baseline.version);
  assert.deepEqual(restored.signers, baseline.signers);
  assert.equal(restored.replacement.project, 'previous-owner');
  assert.equal(restored.replacement.task, 'previous-android-task');
  assert.deepEqual(calls().slice(beforeLoan).filter(row => row.tool === 'adb' && row.args[2] === 'install').map(row => row.args.slice(2)),
    [['install', '-r', candidate], ['install', '-r', originalFixtureAPK]]);

  const { accountName, androidAccount, accountCard, androidScopes, androidInstallCard, androidApproved } = setupAndroidAccount();
  const androidEvidence = name => path.join(dir, name + '.log');
  const androidSwapName = 'TikTok Q2';
  const androidLoan = path.join(dir, 'loan.apk');
  fs.writeFileSync(androidLoan, 'version-two|' + androidSwapName);
  const androidLoanSHA = sha256(fs.readFileSync(androidLoan));
  env.FIXTURE_NAME = 'TikTok (trill inhouse, user account)';
  register('s21', 'previous-owner', '2.0 (2)', 'previous-android-task');
  env.FIXTURE_NAME = accountName;
  update({ androidPID: 0, androidService: 444 });
  const androidPrepared = spawnSync(res, ['device-app', 'claim', '--device', 's21', '--bundle', env.FIXTURE_BUNDLE,
    ...context, '--name', androidSwapName, '--version', '2.0/2', '--transfer-approved-by', 'previous-owner',
    '--reason', 'Android fixture loan', '--prepare-replacement', androidLoanSHA], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(androidPrepared.status, 0, androidPrepared.stderr);
  const androidLoanCard = 'C-fixture-android-loan';
  addCard(androidLoanCard, { ...androidScopes, testApkSha256: [androidLoanSHA], restoreApkSha256: digest() });
  const androidSwap = ['--bundle', env.FIXTURE_BUNDLE, '--name', androidSwapName, ...approval(androidLoanCard),
    '--artifact', androidLoan, '--sha256', androidLoanSHA, '--replace-approved-by', 'previous-owner'];
  blocked('APP_RUNNING', 'install', 's21', ...androidSwap);
  update({ androidService: 0 });
  assert.equal(pass('install', 's21', ...androidSwap).name, androidSwapName);
  const androidRestored = pass('install', 's21', ...androidAccount, ...approval(androidLoanCard), '--artifact', apk, '--sha256', digest(),
    '--restore-for', 'previous-owner');
  assert.equal(androidRestored.name, accountName);
  assert.equal(androidRestored.replacement.task, 'previous-android-task');

  env.FIXTURE_BUNDLE = 'com.zhiliaoapp.musically';
  env.FIXTURE_NAME = 'TikTok';
  register('s21', project, '2.0/2');
  const musically = ['--bundle', env.FIXTURE_BUNDLE, '--name', env.FIXTURE_NAME];
  const legacyCard = 'C-legacy-android';
  const title = 'Lynx T267: S21 Musically lifecycle and evidence';
  const legacyScope = { devices: ['s21'], deviceTestPackage: env.FIXTURE_BUNDLE, by: rulesOwner,
    deviceTestReadOnlyUrl: readOnlyUrl, deviceTestKeys: ['POWER'], scopeSource: title };
  // Deliberately order the historical events; creating the answer first with
  // real timestamps could sort it before the ask on a slower host.
  const legacyStart = Date.now() - 1000;
  const legacyEvent = (offset, event, cardProject = project, fields = {}) =>
    card(legacyCard, event, cardProject, { ...fields, at: new Date(legacyStart + offset).toISOString() });
  const oldAnswer = legacyEvent(2, 'answered');
  appendCards(legacyEvent(0, 'asked', project, { title }),
    legacyEvent(1, 'scope', project, legacyScope), oldAnswer,
    legacyEvent(3, 'scope', 'wrong-project', legacyScope),
    legacyEvent(4, 'scope', project, { ...legacyScope, scopeSource: 'different title' }),
    legacyEvent(5, 'scope', project, { ...legacyScope, by: '' }),
    card(legacyCard, 'scope', project, { ...legacyScope, at: '2020-01-01T00:00:00Z' }));
  const legacyApproved = [...musically, ...approval(legacyCard)];
  blocked('PROTECTED_APP', 'launch', 's21', ...legacyApproved);
  appendCards(legacyEvent(6, 'scope', project, { ...legacyScope, by: 'lynx-view' }));
  assert.match(blocked('PROTECTED_APP', 'launch', 's21', ...legacyApproved).stderr,
    /scope change needs a new user card or the rules owner/);
  appendCards(legacyEvent(7, 'scope', project, legacyScope));

  const selfCard = 'C-self-replacement', wrongShaCard = 'C-other-replacement';
  const replacementScope = { devices: ['s21'], deviceTestPackage: env.FIXTURE_BUNDLE, restoreApkSha256: digest() };
  addCard(wrongShaCard, { ...replacementScope, testApkSha256: digest() });
  appendCards(card(selfCard, 'asked', project, { ...replacementScope, testApkSha256: androidLoanSHA,
    deviceTestReadOnlyUrl: readOnlyUrl, deviceTestKeys: ['BACK'] }));
  const selfName = ['--bundle', env.FIXTURE_BUNDLE, '--name', androidSwapName];
  const prepareSelf = (version, ...flags) => spawnSync(res, ['device-app', 'claim', '--device', 's21', ...context,
    ...selfName, '--version', version, '--prepare-replacement', androidLoanSHA, ...flags],
  { cwd: dir, env, encoding: 'utf8', timeout: 45_000 });
  const selfClaim = () => JSON.parse(fs.readFileSync(registryPath)).devices.s21[env.FIXTURE_BUNDLE];
  const selfInstall = [...selfName, '--artifact', androidLoan, '--sha256', androidLoanSHA];
  const selfRestore = [...musically, '--artifact', apk, '--sha256', digest(), '--restore-for', project];
  const selfCancel = ['--bundle', env.FIXTURE_BUNDLE];
  const androidWrites = () => calls().filter(row => row.tool === 'adb' &&
    (['install', 'uninstall', 'install-multiple'].includes(row.args[2])
      || /'(?:uninstall|clear|force-stop)'/.test(row.args.at(-1))));
  const preSelfWrites = androidWrites().length;
  blocked('TRANSFER_REQUIRED', 'install', 's21', ...selfRestore, ...approval(selfCard));
  blocked('TRANSFER_REQUIRED', 'cancel-replacement', 's21', ...selfCancel, ...approval(selfCard));
  assert.notEqual(prepareSelf('2.0/2').status, 0);
  assert.notEqual(prepareSelf('2.0/2', '--transfer-approved-by', project, '--reason', 'not a cross-project loan').status, 0);
  for (const id of ['C-fixture-other', 'C-fixture-missing', accountCard, wrongShaCard, selfCard]) {
    const result = prepareSelf('2.0/2', ...approval(id));
    assert.notEqual(result.status, 0);
    assert.equal(JSON.parse(result.stdout).status, 'PROTECTED_APP', result.stderr);
  }
  appendCards(card(selfCard, 'answered'));
  update({ splitApk: true });
  assert.equal(JSON.parse(prepareSelf('2.0/2', ...approval(selfCard)).stdout).status, 'ORIGINAL_UNVERIFIED');
  update({ splitApk: false });
  assert.equal(JSON.parse(prepareSelf('3.0/3', ...approval(selfCard)).stdout).status, 'SIGNATURE_OR_VERSION');
  assert.equal(selfClaim().replacement, undefined);
  const selfPrepared = prepareSelf('2.0/2', ...approval(selfCard));
  assert.equal(selfPrepared.status, 0, selfPrepared.stderr);
  const original = { name: accountName, version: '2.0/2', sha256: digest(), signers: ['ab'.repeat(32)] };
  assert.deepEqual(selfClaim().replacement, {
    phase: 'pending', owner: project, project, task, name: androidSwapName, version: '2.0/2',
    sha256: androidLoanSHA, approvedBy: project, approvedCard: selfCard, original,
  });
  blocked('ARTIFACT_MISMATCH', 'install', 's21', ...selfRestore, ...approval(selfCard));
  for (const flags of [[], approval('C-fixture-other'), approval(legacyCard)]) {
    blocked('PROTECTED_APP', 'install', 's21', ...selfInstall, ...flags);
  }
  update({ candidateSignerMismatch: true });
  blocked('SIGNATURE_OR_VERSION', 'install', 's21', ...selfInstall, '--replace-approved-by', project, ...approval(selfCard));
  update({ candidateSignerMismatch: false, androidAPK: 'version-two|' + accountName });
  blocked('ARTIFACT_MISMATCH', 'install', 's21', ...selfInstall, ...approval(selfCard));
  update({ androidAPK: 'version-two' });
  assert.equal(androidWrites().length, preSelfWrites);
  // A large registered APK must not run the slow host inspection at all.
  const beforeLarge = calls().length;
  update({ androidApkSize: 545_819_527, pullDelay: 10_000, installedToolDelay: 10_000 });
  const large = pass('install', 's21', ...selfInstall, ...approval(selfCard));
  assert.equal(large.approvedCard, selfCard);
  assert.equal(large.inspection.source, 'device-sha256');
  assert.equal(large.inspection.timeoutMs, 270_000);
  assert.ok(!calls().slice(beforeLarge).some(row => row.tool === 'adb' && row.args[2] === 'pull'
    || ['aapt2', 'apksigner'].includes(row.tool) && path.basename(row.args.at(-1)) === 'base.apk'));
  const registeredBeforeStatus = fs.readFileSync(registryPath, 'utf8');
  assert.equal(pass('replacement-status', 's21', ...selfCancel).deviceSha256, androidLoanSHA);
  update({ androidHashUnavailable: true });
  const fingerprint = pass('replacement-status', 's21', ...selfCancel);
  assert.equal(fingerprint.source, 'fingerprint');
  assert.equal(fingerprint.state, 'TEST_INSTALLED');
  assert.equal(fingerprint.deviceSha256, null);
  assert.equal(fs.readFileSync(registryPath, 'utf8'), registeredBeforeStatus);
  update({ pullDelay: 0, installedToolDelay: 0, androidHashUnavailable: false });
  assert.equal(selfClaim().replacement.phase, 'active');
  assert.deepEqual(selfClaim().replacement.original, original);
  blocked('PROTECTED_APP', 'install', 's21', ...selfRestore);
  blocked('PROTECTED_APP', 'install', 's21', ...selfRestore, ...approval('C-fixture-other'));
  blocked('PROTECTED_APP', 'install', 's21', ...musically, '--artifact', androidLoan, '--sha256', androidLoanSHA,
    '--restore-for', project, ...approval(selfCard));
  assert.equal(androidWrites().length, preSelfWrites + 1);
  assert.equal(pass('install', 's21', ...selfRestore, ...approval(selfCard)).sha256, original.sha256);
  assert.equal(selfClaim().version, original.version);
  assert.equal(selfClaim().project, project);
  assert.equal(selfClaim().task, task);
  assert.equal(selfClaim().replacement, undefined);
  blocked('TRANSFER_REQUIRED', 'install', 's21', ...selfRestore, ...approval(selfCard));
  assert.deepEqual(androidWrites().slice(preSelfWrites).map(row => row.args.slice(2)),
    [['install', '-r', '-g', '--user', '0', androidLoan], ['install', '-r', apk]]);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8').split('\n')
    .filter(line => line.includes(`approved-card=${selfCard} `))
    .map(line => line.match(/action=(\S+).*replacement=(\S+)/)?.slice(1)), [['install', 'replace'], ['install', 'restore']]);

  const restoredApproved = [...musically, ...approval(selfCard)];
  update({ awake: true, locked: false, androidAPK: 'version-two|TikTok', androidUpdate: '2026-12-03 10:07:08' });
  const beforeWrongSha = calls().length;
  assert.match(blocked('PROTECTED_APP', 'launch', 's21', ...restoredApproved).stderr, /SHA-256 is not approved/);
  assert.ok(!calls().slice(beforeWrongSha).some(row => row.tool === 'adb' && row.args.at(-1).includes("'am' 'start'")));
  update({ androidAPK: 'version-two', androidUpdate: '2026-12-03 10:07:09' });
  assert.equal(pass('launch', 's21', ...restoredApproved).foreground, true);
  assert.equal(pass('dumpsys', 's21', ...restoredApproved, '--service', 'package', '--out', androidEvidence('restored-package')).service, 'package');
  assert.ok(pass('screenshot', 's21', ...restoredApproved, '--out', path.join(dir, 'restored-shot.png')));
  const beforeRestoreNavigation = calls().length;
  assert.match(blocked('PROTECTED_APP', 'open-url', 's21', ...restoredApproved, '--url', readOnlyUrl).stderr, /SHA-256 is not approved/);
  assert.match(blocked('PROTECTED_APP', 'keyevent', 's21', ...restoredApproved, '--key', 'BACK').stderr, /SHA-256 is not approved/);
  assert.ok(!calls().slice(beforeRestoreNavigation).some(row => row.tool === 'adb'
    && /'am' 'start'|'input' 'keyevent'/.test(row.args.at(-1))));
  assert.equal(pass('terminate', 's21', ...restoredApproved).stopped, true);

  const originalClaim = selfClaim();
  const preparePending = () => {
    const prepared = prepareSelf('2.0/2', ...approval(selfCard));
    assert.equal(prepared.status, 0, prepared.stderr);
    assert.equal(selfClaim().replacement.phase, 'pending');
  };
  preparePending();
  const beforeRejected = calls().length;
  for (const flags of [[], approval(legacyCard), approval('C-fixture-other')]) {
    blocked('PROTECTED_APP', 'cancel-replacement', 's21', ...selfCancel, ...flags);
    blocked('PROTECTED_APP', 'install', 's21', ...selfRestore, ...flags);
  }
  assert.ok(!calls().slice(beforeRejected).some(row => row.tool === 'adb'));
  const beforeCancel = androidWrites().length;
  update({ androidAPK: 'version-two|' + accountName });
  const beforeUnknownStatus = fs.readFileSync(registryPath, 'utf8');
  assert.equal(pass('replacement-status', 's21', ...selfCancel).state, 'IDENTITY_UNVERIFIED');
  assert.equal(fs.readFileSync(registryPath, 'utf8'), beforeUnknownStatus);
  const unknown = JSON.parse(blocked('IDENTITY_UNVERIFIED', 'cancel-replacement', 's21', ...selfCancel, ...approval(selfCard)).stdout).details;
  assert.equal(unknown.matches, null);
  assert.equal(unknown.retryCommand, `res device cancel-replacement s21 --bundle ${env.FIXTURE_BUNDLE} ${context.join(' ')} --approved-card ${selfCard}`);
  assert.equal(selfClaim().replacement.phase, 'pending');
  assert.equal(selfClaim().replacement.identityUnverified, true);
  update({ androidAPK: 'version-two' });
  assert.equal(pass('cancel-replacement', 's21', ...selfCancel, ...approval(selfCard)).cancelled, true);
  assert.equal(androidWrites().length, beforeCancel);
  assert.deepEqual(selfClaim(), originalClaim);

  preparePending();
  update({ slowInstallReadback: true });
  const receipt = path.join(dir, 'install-timeout.json');
  const clock = fileURLToPath(new URL('./fixtures/device-kit-install-clock.cjs', import.meta.url));
  const expectInstallTimeout = (...args) => expectBlocked('TIMEOUT', commandWithEnv({ ...env, FIXTURE_FAST_APK_INSPECTION: '1',
    NODE_OPTIONS: `--require ${JSON.stringify(clock)}` }, 'install', 's21', ...args, ...approval(selfCard)));
  const timed = expectInstallTimeout(...selfInstall, '--receipt', receipt);
  const details = JSON.parse(timed.stdout).details;
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt, 'utf8')), details);
  assert.equal(details.phase, 'after-install');
  assert.equal(details.stage, 'pull');
  assert.equal(details.inspection.timeoutMs, 270_000);
  assert.deepEqual(details.inspection.stages.map(({ stage, status }) => [stage, status]), [['device-hash', 'UNAVAILABLE'], ['pull', 'TIMEOUT']]);
  update({ slowInstallReadback: false, androidHashUnavailable: false });
  assert.equal(selfClaim().replacement.phase, 'pending');
  assert.equal(read().androidAPK, fs.readFileSync(androidLoan, 'utf8'));
  blocked('PROTECTED_APP', 'terminate', 's21', ...selfName, ...approval(legacyCard));
  const recovered = pass('cancel-replacement', 's21', ...selfCancel, ...approval(selfCard));
  assert.equal(recovered.cancelled, false);
  assert.equal(recovered.state, 'TEST_INSTALLED');
  assert.equal(selfClaim().replacement.phase, 'active');
  update({ pullDelay: 0 });
  update({ androidService: 444 });
  blocked('APP_RUNNING', 'install', 's21', ...selfRestore, ...approval(selfCard));
  assert.equal(pass('terminate', 's21', ...selfName, ...approval(selfCard)).stopped, true);
  update({ candidateSignerMismatch: true });
  blocked('SIGNATURE_OR_VERSION', 'install', 's21', ...selfRestore, ...approval(selfCard));
  update({ candidateSignerMismatch: false });
  assert.equal(pass('install', 's21', ...selfRestore, ...approval(selfCard)).sha256, original.sha256);
  assert.equal(selfClaim().replacement, undefined);
  assert.deepEqual(androidWrites().slice(beforeCancel).map(row => row.args.slice(2)),
    [['install', '-r', '-g', '--user', '0', androidLoan], ['shell', "'am' 'force-stop' '--user' '0' 'com.zhiliaoapp.musically'"], ['install', '-r', apk]]);

  preparePending();
  const beforeContention = androidWrites().length;
  const lockPath = registryPath + '.lock';
  const fixtureNode = path.join(bin, 'node');
  fs.symlinkSync('fixture', fixtureNode);
  const registryCalls = calls().length;
  try {
    update({ lockRegistryOnInstall: true, releaseRegistryOnBusy: true });
    assert.equal(pass('install', 's21', ...selfInstall, ...approval(selfCard)).sha256, androidLoanSHA);
  } finally {
    fs.unlinkSync(fixtureNode);
    update({ lockRegistryOnInstall: false, releaseRegistryOnBusy: false });
  }
  assert.equal(calls().slice(registryCalls).filter(row => row.tool === 'node'
    && path.basename(row.args[0]) === 'device-apps.mjs' && row.args[1] === 'claim').length, 2);
  assert.equal(selfClaim().replacement.phase, 'active');
  assert.equal(pass('cancel-replacement', 's21', ...selfCancel, ...approval(selfCard)).state, 'TEST_INSTALLED');
  update({ slowInstallReadback: true });
  assert.equal(JSON.parse(expectInstallTimeout(...selfRestore).stdout).details.phase, 'after-install');
  update({ slowInstallReadback: false, androidHashUnavailable: false, pullDelay: 0 });
  assert.equal(pass('cancel-replacement', 's21', ...selfCancel, ...approval(selfCard)).state, 'CANCELLED');
  assert.equal(selfClaim().replacement, undefined);

  preparePending();
  update({ lockRegistryOnInstall: true });
  try {
    const exhausted = blocked('INSTALL_UNVERIFIED', 'install', 's21', ...selfInstall, ...approval(selfCard));
    assert.match(exhausted.stderr, /registry completion failed: res: device-app registry is busy/);
    assert.equal(JSON.parse(exhausted.stdout).details.sha256, androidLoanSHA);
    assert.equal(selfClaim().replacement.phase, 'pending');
  } finally {
    fs.rmdirSync(lockPath);
    update({ lockRegistryOnInstall: false });
  }
  assert.equal(pass('install', 's21', ...selfRestore, ...approval(selfCard)).sha256, original.sha256);
  assert.equal(selfClaim().replacement, undefined);
  assert.deepEqual(androidWrites().slice(beforeContention).map(row => row.args.slice(2)),
    [['install', '-r', '-g', '--user', '0', androidLoan], ['install', '-r', apk], ['install', '-r', '-g', '--user', '0', androidLoan], ['install', '-r', apk]]);

  update({ awake: true, locked: false });
  assert.equal(pass('preflight', 's21', ...legacyApproved).ready, true);
  blocked('PROTECTED_APP', 'preflight', 's21', ...androidAccount, ...approval('C-fixture-android-other-package'));
  blocked('USAGE', 'preflight', 's21', ...legacyApproved, '--wake');
  const lifecycleStart = calls().length;
  update({ focusSequence: ['splash-gap', 'main'], dumpMode: 'truncated' });
  assert.deepEqual(pass('launch', 's21', ...legacyApproved).pids, [330]);
  assert.equal(calls().slice(lifecycleStart).filter(isAndroidForeground).length, 2);
  assert.ok(fs.readFileSync(cards, 'utf8').split('\n').includes(JSON.stringify(oldAnswer)));
  update({ background: true });
  blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'screenshot', 's21', ...legacyApproved, '--out', path.join(dir, 'wrong-foreground.png'));
  update({ background: false, dialogFocusSuffix: ':push', dialogFocusBare: true });
  assert.equal(pass('screenshot', 's21', ...legacyApproved, '--out', path.join(dir, 'musically.png')).image, 'visible');
  update({ dialogFocusSuffix: '.lookalike' });
  blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'screenshot', 's21', ...legacyApproved, '--out', path.join(dir, 'lookalike.png'));
  update({ dialogFocusSuffix: null, dialogFocusBare: false, background: true, dialog: 'present' });
  blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'screenshot', 's21', ...legacyApproved, '--out', path.join(dir, 'foreign-focus-owned-dialog.png'));
  update({ background: false, dialogFocusUser: 10 });
  blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'screenshot', 's21', ...legacyApproved, '--out', path.join(dir, 'other-profile.png'));
  assert.ok(!calls().slice(lifecycleStart).some(isUiDump));
  update({ dialogFocusUser: 0, dialog: null, background: false });
  update({ androidPID: 0, androidService: 444, keepService: true });
  blocked('STOP_UNVERIFIED', 'terminate', 's21', ...legacyApproved);
  update({ keepService: false });
  assert.equal(pass('terminate', 's21', ...legacyApproved).stopped, true);
  assert.ok(calls().some(row => row.args.at(-1) === "'am' 'force-stop' '--user' '0' 'com.zhiliaoapp.musically'"));
  appendCards(card('C-fixture-android-other-package', 'scope', project, legacyScope));
  blocked('PROTECTED_APP', 'launch', 's21', ...musically, ...approval('C-fixture-android-other-package'));
  console.log('device-kit android-replacement scenarios passed');
});
