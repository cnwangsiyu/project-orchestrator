import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({
  res, dir, env, context, app, bundle, label, by, project, task, update, calls, lease, pass, blocked,
  register, packageDir, plist, sha256, approval, readOnlyUrl, card, appendCards, addCard, plan,
  registryPath
}) => {
  lease('iphone8');
  update({ awake: true, locked: false, legacyVersion: '2.0/-', legacyPID: 0 });
  const accountBundle = 'com.ss.iphone.ugc.TrillInhouse1', accountName = 'TikTok';
  env.FIXTURE_BUNDLE = accountBundle;
  env.FIXTURE_NAME = accountName;
  const account = ['--bundle', accountBundle, '--name', accountName];
  const approved = [...account, ...approval('C-fixture-approved')];
  const iosScope = { devices: ['iphone8', 'iphone11'], deviceTestPackage: accountBundle, deviceTestReadOnlyUrl: readOnlyUrl };
  appendCards(
    card('C-fixture-open', 'asked'),
    card('C-fixture-other', 'asked', 'another-project'),
    card('C-fixture-other', 'answered', 'another-project'),
    card('C-fixture-withdrawn', 'asked'),
    card('C-fixture-withdrawn', 'answered'),
    card('C-fixture-withdrawn', 'withdrawn'),
    card('C-fixture-approved', 'asked', project, iosScope),
    card('C-fixture-approved', 'answered'));
  update({ legacyVersion: '-/-' });
  register('iphone8', project, 'unknown');
  blocked('FAILED', 'terminate', 'iphone8', ...approved);
  blocked('LEASE_REQUIRED', 'launch', 'iphone11', ...approved);
  lease('iphone11');
  register('iphone11');
  register('iphone8', project, '2.0/2');
  const beforeRefusals = calls().length;
  const accountLog = path.join(dir, 'account.log');
  const accountShot = path.join(dir, 'account.png');
  blocked('PROTECTED_APP', 'logs', 'iphone8', ...account, '--out', accountLog);
  for (const id of ['open', 'other', 'missing', 'withdrawn']) {
    blocked('PROTECTED_APP', 'launch', 'iphone11', ...account, ...approval('C-fixture-' + id));
  }
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...approved, '--arg', 'unexpected');
  blocked('PROTECTED_APP', 'open-url', 'iphone11', ...approved, '--url', 'fixture://view/other-page');
  blocked('PROTECTED_APP', 'terminate', 'iphone11', ...account);
  register('iphone11', 'another-project');
  blocked('WRONG_OWNER', 'launch', 'iphone11', ...approved);
  register('iphone11', project, '1.0/1', 'another-task');
  blocked('OWNER_UNVERIFIED', 'launch', 'iphone11', ...approved);
  register('iphone11');
  assert.equal(calls().length, beforeRefusals);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8'), /approved-card=/);

  assert.equal(pass('preflight', 'iphone11', ...account).ownership.version, '1.0/1');
  update({ legacyUnlocked: true, legacyBlack: false, legacyVersion: '1.0/1' });
  register('iphone8');
  assert.equal(pass('preflight', 'iphone8', ...account).ownership.version, '1.0/1');
  assert.equal(pass('preflight', 'iphone8', ...account, '--wake').screen.capture.image, 'visible');
  assert.equal(pass('wake', 'iphone8', ...account).capture.image, 'visible');
  assert.equal(pass('launch', 'iphone11', '--bundle', accountBundle).bundle, accountBundle);
  update({ iosURLTypes: [{ CFBundleURLSchemes: ['fixture'] }] });
  assert.equal(pass('open-url', 'iphone11', ...account, '--url', readOnlyUrl).bundle, accountBundle);
  assert.equal(pass('screenshot', 'iphone8', ...account, '--out', accountShot + '.card-free.png').image, 'visible');
  assert.equal(pass('launch', 'iphone11', ...approved).bundle, accountBundle);
  assert.equal(pass('open-url', 'iphone11', ...approved, '--url', readOnlyUrl).bundle, accountBundle);
  assert.ok(calls().some(row => row.tool === 'xcrun' && row.args.includes('--payload-url')
    && row.args.includes(readOnlyUrl) && row.args.includes(accountBundle)));
  assert.equal(pass('screenshot', 'iphone8', ...approved, '--out', accountShot).image, 'visible');
  assert.equal(pass('logs', 'iphone8', ...approved, '--out', accountLog).pid, 120);
  pass('terminate', 'iphone11', ...approved);
  const journal = fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8').split('\n')
    .filter(line => line.includes('\tdevice-action\t'));
  const actions = entries => entries.map(line => line.match(/action=([\w-]+)/)[1]);
  const leased = journal.filter(line => line.includes('lease-owned'));
  assert.deepEqual(actions(leased), ['wake', 'wake', 'launch', 'open-url', 'screenshot']);
  assert.ok(leased.every(line => line.includes(`bundle=${accountBundle}`)));
  const approvedJournal = journal.filter(line => line.includes('approved-card=C-fixture-approved'));
  assert.deepEqual(actions(approvedJournal), ['launch', 'open-url', 'screenshot', 'logs', 'terminate']);

  const accountPlist = plist.replace(bundle, accountBundle).replace(label, accountName);
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), accountPlist);
  const plistPin = plist => sha256(JSON.stringify([['Info.plist', 'file', sha256(plist)]]));
  const iosPin = plistPin(accountPlist);
  const originalPlist = accountPlist.replace(accountName, 'VideoAgent')
    .replace('2.0', '1.0').replace('<string>2</string>', '<string>1</string>');
  const iosInstallCard = 'C-fixture-ios-install';
  addCard(iosInstallCard, { ...iosScope, restoreArtifactSha256: plistPin(originalPlist) }, { testArtifactSha256: iosPin });
  const iosInstallApproved = [...account, ...approval(iosInstallCard)];
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...iosInstallApproved);
  const countInstallActions = () => calls().filter(row => row.tool === 'pymobiledevice3'
    && (row.args[1] === 'install' || row.args[2] === 'kill')).length;
  const beforeMismatch = countInstallActions();
  blocked('PROTECTED_APP', 'install', 'iphone8', ...account, '--artifact', packageDir, '--sha256', iosPin);
  blocked('PROTECTED_APP', 'install', 'iphone8', ...approved, '--artifact', packageDir, '--sha256', iosPin);
  blocked('PROTECTED_APP', 'install', 'iphone8', ...iosInstallApproved, '--artifact', packageDir, '--sha256', '0'.repeat(64));
  assert.equal(countInstallActions(), beforeMismatch);
  fs.writeFileSync(plan, JSON.stringify([
    ['install', ...iosInstallApproved, '--artifact', packageDir, '--sha256', '0'.repeat(64)],
    ['launch', ...iosInstallApproved],
  ]));
  const beforeBadPlan = calls().length;
  const badPlan = blocked('PROTECTED_APP', 'run', 'iphone8', '--plan', plan);
  assert.equal(JSON.parse(badPlan.stdout).details.cancelled, 1);
  assert.ok(!calls().slice(beforeBadPlan).some(row => row.args.includes('launch')));
  assert.equal(pass('install', 'iphone8', ...iosInstallApproved, '--artifact', packageDir, '--sha256', iosPin).version, '2.0/2');
  assert.equal(pass('preflight', 'iphone8', ...account).ownership.version, '2.0/2');
  assert.equal(pass('install', 'iphone11', ...iosInstallApproved, '--artifact', packageDir, '--sha256', iosPin).version, '2.0/2');
  assert.equal(pass('preflight', 'iphone11', ...account).ownership.version, '2.0/2');
  assert.equal(pass('launch', 'iphone11', ...iosInstallApproved).bundle, accountBundle);
  update({ coreAppURL: 'file:///private/var/containers/Bundle/Application/different/Fixture.app/' });
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...iosInstallApproved);
  update({ coreAppURL: null });

  const claim = (...args) => spawnSync(res, ['device-app', 'claim', '--device', 'iphone11',
    '--bundle', accountBundle, ...context, ...args], { cwd: dir, env, encoding: 'utf8' });
  const ownership = () => JSON.parse(fs.readFileSync(registryPath)).devices.iphone11[accountBundle];
  env.FIXTURE_NAME = 'VideoAgent';
  register('iphone11', 'video-agent', '1.0 (1)', 'previous-task');
  update({ coreName: 'VideoAgent', coreVersion: '1.0/1', iosPID: 0 });
  const swap = [...account, '--artifact', packageDir, '--sha256', iosPin, '--replace-approved-by', 'video-agent'];
  const mutations = () => calls().filter(row => row.tool === 'xcrun'
    && (row.args[2] === 'install' || row.args[3] === 'terminate')).length;
  const beforeSwap = mutations();
  blocked('WRONG_OWNER', 'install', 'iphone11', ...swap.slice(0, -1), 'wrong-owner');
  blocked('TRANSFER_REQUIRED', 'install', 'iphone11', ...swap);
  const prepared = claim('--name', accountName, '--version', '2.0/2', '--transfer-approved-by', 'video-agent',
    '--reason', 'fixture loan', '--prepare-replacement', iosPin);
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(ownership().project, 'video-agent');
  assert.equal(ownership().replacement.phase, 'pending');
  blocked('PROTECTED_APP', 'install', 'iphone11', ...swap);
  const allowedSwap = [...swap, ...approval(iosInstallCard)];
  update({ candidateTeam: 'ZZZZZZZZZZ' });
  blocked('SIGNATURE_OR_VERSION', 'install', 'iphone11', ...allowedSwap);
  update({ candidateTeam: null, candidatePrefix: 'ZZZZZZZZZZ' });
  blocked('SIGNATURE_OR_VERSION', 'install', 'iphone11', ...allowedSwap);
  update({ candidatePrefix: null, iosPID: 200 });
  blocked('APP_RUNNING', 'install', 'iphone11', ...allowedSwap);
  update({ iosPID: 0 });
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), accountPlist + '\n');
  blocked('ARTIFACT_MISMATCH', 'install', 'iphone11', ...allowedSwap);
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), accountPlist);
  assert.equal(mutations(), beforeSwap);
  const swapReceipt = path.join(dir, 'swap.json');
  const swapped = pass('install', 'iphone11', ...allowedSwap, '--receipt', swapReceipt);
  assert.deepEqual(swapped.replacement, { previousProject: 'video-agent', previousName: 'VideoAgent',
    previousVersion: '1.0/1', project, task, approvedBy: 'video-agent' });
  assert.equal(ownership().replacement.phase, 'active');
  assert.equal(ownership().project, project);
  assert.deepEqual(JSON.parse(fs.readFileSync(swapReceipt)), swapped);
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), originalPlist);
  const restore = ['--bundle', accountBundle, '--name', 'VideoAgent', '--artifact', packageDir,
    '--sha256', plistPin(originalPlist), '--restore-for'];
  blocked('TRANSFER_REQUIRED', 'install', 'iphone11', ...restore, 'wrong-owner', ...approval(iosInstallCard));
  const restoredApp = pass('install', 'iphone11', ...restore, 'video-agent', ...approval(iosInstallCard));
  assert.equal(restoredApp.replacement.previousName, accountName);
  assert.equal(restoredApp.replacement.project, 'video-agent');
  assert.equal(ownership().task, 'previous-task');
  assert.equal(ownership().replacement, undefined);
  assert.equal(mutations(), beforeSwap + 2);

  // A prepared loan pins the IPA bytes while the card pins the extracted app.
  const makeIPA = (name, metadata) => {
    const file = path.join(dir, name + '.ipa');
    const zipped = spawnSync('python3', ['-c', `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('Payload/Test.app/Info.plist', sys.stdin.buffer.read())`, file], { input: metadata });
    assert.equal(zipped.status, 0, zipped.stderr?.toString());
    return { file, pin: sha256(fs.readFileSync(file)) };
  };
  const ipa = makeIPA('candidate', accountPlist);
  const originalIPA = makeIPA('original', originalPlist);
  const claimIPA = claim('--name', accountName, '--version', '2.0/2', '--transfer-approved-by', 'video-agent',
    '--reason', 'fixture IPA loan', '--prepare-replacement', ipa.pin, '--artifact', ipa.file);
  assert.equal(claimIPA.status, 0, claimIPA.stderr);
  const incoming = [...iosInstallApproved, '--artifact', ipa.file, '--replace-approved-by', 'video-agent'];
  const beforeIPA = mutations();
  blocked('ARTIFACT_MISMATCH', 'install', 'iphone11', ...incoming, '--sha256', originalIPA.pin);
  addCard('C-fixture-wrong-app', { ...iosScope, testArtifactSha256: '0'.repeat(64) });
  appendCards({ event: 'artifact-pin-supplement', card: 'C-fixture-wrong-app',
    ipaSha256: ipa.pin, appSha256: '0'.repeat(64), evidence: 'deliberately incorrect fixture' });
  blocked('PROTECTED_APP', 'install', 'iphone11', ...account, ...approval('C-fixture-wrong-app'),
    '--artifact', ipa.file, '--sha256', ipa.pin, '--replace-approved-by', 'video-agent');
  assert.equal(mutations(), beforeIPA);
  const mapping = [{ field: 'testSha256', ipaSha256: ipa.pin, appSha256: iosPin, source: 'verified-ipa' }];
  const stopped = pass('terminate', 'iphone11', '--bundle', accountBundle, '--name', 'VideoAgent',
    '--replace-approved-by', 'video-agent', ...approval(iosInstallCard));
  assert.deepEqual(stopped.artifactEquivalence, mapping);
  const ipaReceipt = path.join(dir, 'ipa-install.json');
  const installed = pass('install', 'iphone11', ...incoming, '--sha256', ipa.pin, '--receipt', ipaReceipt);
  assert.deepEqual(installed.artifactEquivalence, mapping);
  assert.deepEqual(JSON.parse(fs.readFileSync(ipaReceipt)), installed);
  assert.equal(installed.installProof.sha256, ipa.pin);
  assert.equal(installed.installProof.appSha256, iosPin);
  pass('terminate', 'iphone11', ...iosInstallApproved);
  const restoredIPA = pass('install', 'iphone11', '--bundle', accountBundle, '--name', 'VideoAgent',
    '--artifact', originalIPA.file, '--sha256', originalIPA.pin, '--restore-for', 'video-agent', ...approval(iosInstallCard));
  assert.deepEqual(restoredIPA.artifactEquivalence, [{ field: 'restoreSha256', ipaSha256: originalIPA.pin,
    appSha256: plistPin(originalPlist), source: 'verified-ipa' }]);

  console.log('device-kit ios-account scenarios passed');
});

withDeviceFixture(({ dir, bundle, label, env, lease, register, update, pass, blocked,
  packageDir, plist, sha256, addCard, calls }) => {
  const accountBundle = 'com.ss.iphone.ugc.TrillInhouse1', accountName = 'TikTok';
  env.FIXTURE_BUNDLE = accountBundle;
  env.FIXTURE_NAME = accountName;
  lease('iphone11');
  register('iphone11');
  const accountPlist = plist.replace(bundle, accountBundle).replace(label, accountName);
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), accountPlist);
  const pin = sha256(JSON.stringify([['Info.plist', 'file', sha256(accountPlist)]]));
  const cardId = 'C-own-launch';
  addCard(cardId, { devices: ['iphone11'], deviceTestPackage: accountBundle }, { testArtifactSha256: pin });
  const app = ['--bundle', accountBundle, '--name', accountName, '--approved-card', cardId];
  const custom = [...app, '--no-auto-alerts', '--env', 'WEBVIEW_STDOUT_LOG=1',
    '--payload-url', 'fixture://view/neutral', '--terminate-existing'];
  const nativeLaunch = row => row.tool === 'xcrun' && row.args[3] === 'launch';
  const nativeStop = row => row.tool === 'xcrun' && row.args[3] === 'terminate';
  const before = calls().length;
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...custom);
  assert.ok(!calls().slice(before).some(row => nativeLaunch(row) || nativeStop(row)));
  const installed = pass('install', 'iphone11', ...app, '--artifact', packageDir, '--sha256', pin);
  assert.equal(installed.installProof.sha256, pin);
  update({ iosPID: 200 });
  const start = calls().length;
  const launch = pass('launch', 'iphone11', ...custom, '--out', path.join(dir, 'own-90.log'), '--seconds', '90');
  assert.equal(launch.consoleSeconds, 90);
  assert.equal(launch.ownBuild.sha256, pin);
  assert.equal(launch.coldStart.stopped, true);
  const dispatched = calls().slice(start), stopIndex = dispatched.findIndex(nativeStop), launchIndex = dispatched.findIndex(nativeLaunch);
  assert.ok(stopIndex >= 0 && launchIndex > stopIndex);
  assert.ok(dispatched[stopIndex].args.includes('--pid'));
  assert.ok(!dispatched[stopIndex].args.includes('--bundle-id'));
  const launchArgs = dispatched[launchIndex].args;
  assert.equal(launchArgs[launchArgs.indexOf('--payload-url') + 1], 'fixture://view/neutral');
  assert.deepEqual(JSON.parse(launchArgs[launchArgs.indexOf('--environment-variables') + 1]), { WEBVIEW_STDOUT_LOG: '1' });
  assert.ok(launchArgs.includes('--console'));
  pass('launch', 'iphone11', ...custom, '--out', path.join(dir, 'own-300.log'), '--seconds', '300');
  const diagnosticStart = calls().length;
  pass('launch', 'iphone11', ...custom, '--env', 'OS_ACTIVITY_DT_MODE=1');
  const diagnosticArgs = calls().slice(diagnosticStart).find(nativeLaunch).args;
  assert.deepEqual(JSON.parse(diagnosticArgs[diagnosticArgs.indexOf('--environment-variables') + 1]),
    { WEBVIEW_STDOUT_LOG: '1', OS_ACTIVITY_DT_MODE: '1' });
  pass('open-url', 'iphone11', ...app, '--env', 'WEBVIEW_STDOUT_LOG=1', '--terminate-existing',
    '--url', 'fixture://view/neutral', '--out', path.join(dir, 'url-90.log'), '--seconds', '90');
  const beforeInvalid = calls().length;
  blocked('USAGE', 'launch', 'iphone11', ...custom, '--out', path.join(dir, 'too-long.log'), '--seconds', '301');
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...app, '--env', 'WEBVIEW_STDOUT_LOG=0');
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...app, '--env', 'UNLISTED=1');
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...app, '--env', 'OS_ACTIVITY_DT_MODE=0');
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...app, '--env', 'DYLD_PRINT_LIBRARIES=1');
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...custom, '--arg', 'unexpected');
  blocked('USAGE', 'launch', 'iphone11', ...custom.slice(0, -3), '--payload-url', 'file:///tmp/input');
  assert.ok(!calls().slice(beforeInvalid).some(row => nativeLaunch(row) || nativeStop(row)));
  update({ coreAppURL: 'file:///private/var/containers/Bundle/Application/replaced/Fixture.app/' });
  const beforeChanged = calls().length;
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...custom);
  assert.ok(!calls().slice(beforeChanged).some(row => nativeLaunch(row) || nativeStop(row)));
  console.log('device-kit installed-own launch scenarios passed');
});


withDeviceFixture(({ dir, bundle, label, env, lease, register, pass, blocked,
  packageDir, plist, sha256, addCard, calls }) => {
  const accountBundle = 'com.ss.iphone.ugc.TrillInhouse1';
  env.FIXTURE_BUNDLE = accountBundle;
  env.FIXTURE_NAME = 'TikTok';
  lease('iphone8');
  register('iphone8');
  const content = plist.replace(bundle, accountBundle).replace(label, 'TikTok');
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), content);
  const pin = sha256(JSON.stringify([['Info.plist', 'file', sha256(content)]]));
  const card = 'C-own-ios8-diagnostic';
  addCard(card, { devices: ['iphone8'], deviceTestPackage: accountBundle, testArtifactSha256: pin });
  const app = ['--bundle', accountBundle, '--approved-card', card];
  blocked('PROTECTED_APP', 'launch', 'iphone8', ...app, '--no-auto-alerts', '--env', 'OS_ACTIVITY_DT_MODE=1');
  pass('install', 'iphone8', ...app, '--artifact', packageDir, '--sha256', pin);
  const start = calls().length;
  pass('launch', 'iphone8', ...app, '--no-auto-alerts', '--env', 'OS_ACTIVITY_DT_MODE=1');
  const dispatched = calls().slice(start).find(call => call.args.includes('launch'));
  assert.ok(dispatched.args.some(arg => arg.includes('OS_ACTIVITY_DT_MODE')));
  blocked('PROTECTED_APP', 'launch', 'iphone8', ...app, '--env', 'OS_ACTIVITY_DT_MODE=0');
  blocked('PROTECTED_APP', 'launch', 'iphone8', ...app, '--env', 'DYLD_PRINT_LIBRARIES=1');
  console.log('PASS iPhone 8 proof-checked diagnostic environment');
});
