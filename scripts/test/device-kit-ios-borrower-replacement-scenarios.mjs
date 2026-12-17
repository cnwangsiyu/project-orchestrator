import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';
import { defaultLoanDurationMs } from '../res/device-app-state.mjs';

// T505 fresh-container-v12 and kit9852-v12: the native fresh install leaves
// the returned loan's IPA-only proof stale; the next in-place install can move
// the data container again. Use the actual sequence, metadata and path IDs.
withDeviceFixture(({ res, env, dir, by, project, task, lease, register, update, calls, pass, blocked,
  packageDir, plist, sha256, addCard, registryPath }) => {
  const bundle = 'com.ss.iphone.ugc.TrillInhouse1', owner = 'video-agent', ownerTask = 'W1429';
  env.FIXTURE_BUNDLE = bundle;
  env.FIXTURE_NAME = 'TikTok T-Staff';
  lease('iphone11');
  register('iphone11');
  const content = plist.replace('com.example.device.fixture', bundle).replace('Device Fixture', 'TikTok T-Staff')
    .replace('<string>2.0</string>', '<string>48.1.0</string>').replace('<string>2</string>', '<string>481000</string>')
    .replace('</dict>', '<key>CFBundleExecutable</key><string>Fixture</string></dict>');
  const executable = 'T505 native fresh reinstall fixture';
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), content);
  fs.writeFileSync(path.join(packageDir, 'Fixture'), executable);
  const appPin = sha256(JSON.stringify([['Fixture', 'file', sha256(executable)], ['Info.plist', 'file', sha256(content)]]));
  const ipa = path.join(dir, 'T508.ipa');
  assert.equal(spawnSync('python3', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("Payload/TikTokInhouse.app/Info.plist",sys.argv[2]); z.writestr("Payload/TikTokInhouse.app/Fixture",sys.argv[3]); z.close()', ipa, content, executable]).status, 0);
  const ipaPin = sha256(fs.readFileSync(ipa)), card = 'C-native-fresh-V12';
  addCard(card, { devices: ['iphone11'], deviceTestPackage: bundle, testArtifactSha256: appPin });
  const flags = ['--bundle', bundle, '--approved-card', card, '--artifact', ipa, '--sha256', ipaPin];
  const consent = ['--transfer-approved-by', owner, '--reason', 'Owner consents to reapply the exact previously borrowed T508 build'];
  const oldURL = 'file:///private/var/containers/Bundle/Application/4E495629-4E55-4F7A-AFD2-3CBE9145188D/TikTokInhouse.app/';
  const freshURL = 'file:///private/var/containers/Bundle/Application/FC4789B6-91DD-4AEF-B213-705F7942EFBE/TikTokInhouse.app/';
  const finalURL = 'file:///private/var/containers/Bundle/Application/reproved/TikTokInhouse.app/';
  const container = name => '/private/var/mobile/Containers/Data/Application/' + name;
  update({ coreAppURL: oldURL, iosContainer: container('recorded') });
  const original = pass('install', 'iphone11', ...flags);
  const legacyProof = { ...original.installProof };
  delete legacyProof.appSha256;
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices.iphone11[bundle];
  const seedLoan = proof => register('iphone11', project, '48.1.0/481000', task, { replacement: {
    phase: 'active', launchOnly: true, owner, task: ownerTask, name: env.FIXTURE_NAME, approvedBy: owner,
    approvedCard: card, installedProof: proof, loanExpiresAt: new Date(Date.now() + defaultLoanDurationMs).toISOString() } });
  const settle = () => {
    const got = spawnSync(res, ['device-app', 'loan-settle', '--device', 'iphone11', '--bundle', bundle,
      '--project', project, '--reason', 'T505 diagnostic ended; metadata-only return to recorded owner'], { env, encoding: 'utf8' });
    assert.equal(got.status, 0, got.stderr);
  };
  seedLoan(legacyProof);
  settle();
  assert.equal(row().returnedLoan.installProof.identity.url, oldURL);
  const native = (...args) => {
    const got = spawnSync('xcrun', ['devicectl', 'device', ...args], { env, encoding: 'utf8' });
    assert.equal(got.status, 0, got.stderr);
    return got.stdout;
  };
  const inventory = name => {
    const output = native('info', 'apps', '--device', 'FAKEIOS11');
    fs.writeFileSync(path.join(dir, name + '.json'), output);
    return JSON.parse(output).result.apps.filter(app => app.bundleIdentifier === bundle);
  };
  // Raw native operations are confined to this fixture's fake tools and state.
  native('uninstall', 'app', '--device', 'FAKEIOS11', bundle);
  assert.deepEqual(inventory('absent'), []);
  update({ coreAppURLAfterInstall: freshURL, iosContainerAfterInstall: container('native-fresh') });
  native('install', 'app', '--device', 'FAKEIOS11', packageDir);
  assert.equal(inventory('native-fresh')[0].url, freshURL);
  assert.equal(row().returnedLoan.installProof.identity.url, oldURL, 'native reinstall leaves the registry proof stale');
  register('iphone11', owner, '47.0.0/470000', ownerTask, { returnedLoan: row().returnedLoan });
  const installedLabel = 'TikTok T-Staff (device label)';
  update({ coreName: 'TikTok stale inventory', coreVersion: '47.0.0/470000', coreNameAfterInstall: installedLabel,
    coreAppURLAfterInstall: finalURL, iosContainerAfterInstall: container('reproved') });
  const start = calls().length;
  const reproved = pass('reprove-own-build', 'iphone11', ...flags, ...consent);
  assert.equal(reproved.previousIdentity.url, freshURL);
  assert.equal(reproved.previousIdentity.container, container('native-fresh'));
  assert.equal(reproved.installProof.identity.url, finalURL);
  assert.equal(reproved.installProof.identity.container, container('reproved'));
  assert.equal(reproved.installProof.identity.name, installedLabel);
  assert.equal(reproved.installProof.identity.version, '48.1.0/481000');
  assert.equal(reproved.installProof.appSha256, appPin);
  assert.equal(reproved.dataContainerPreserved, false, 'in-place reproof accepts and reports a changed container');
  assert.equal(row().name, installedLabel);
  assert.equal(row().version, '48.1.0/481000');
  assert.equal(row().iosInstallPending, undefined);
  assert.ok(!calls().slice(start).some(call => call.args.includes('uninstall') || call.args.includes('launch')));

  const runner = 'org.example.fixture.wda', springboard = { bundleId: 'com.apple.springboard', pid: 150 };
  const withRunner = JSON.parse(fs.readFileSync(registryPath));
  withRunner.devices.iphone11[runner] = { project: 'shared', task, name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(withRunner));
  const localNetwork = { title: `Allow “${installedLabel}” to find devices on local networks?`,
    buttons: ['Don’t Allow', 'Allow'], sourceApp: installedLabel };
  const photos = { title: `"${installedLabel}" Would Like to Access Your Photos`, buttons: ['Select Photos', 'Allow Full Access', 'Don’t Allow'] };
  const launch = ['launch', 'iphone11', '--bundle', bundle, '--approved-card', card];
  const wda = ['--wda-session', 'FWDA', '--wda-bundle', runner];
  const clicks = () => calls().filter(call => call.tool === 'wda' && call.args[1].endsWith('/click')).length;
  update({ wdaTap: true, wdaDefault: 'auto', wdaBundle: runner, wdaRunnerPid: 201,
    wdaActiveAppInfo: springboard, wdaSystemAlerts: [localNetwork, photos] });
  const before = clicks();
  const granted = pass(...launch, ...wda);
  assert.deepEqual(granted.alerts.map(({ button, permissionScope }) => [button, permissionScope]),
    [['Allow', 'borrowed-test-build'], ['Allow Full Access', 'borrowed-test-build']]);
  update({ wdaSystemAlerts: [localNetwork] });
  pass(...launch, '--no-auto-alerts');
  blocked('ALERT_PRESENT', ...launch, ...wda, '--check-alerts-only');
  update({ wdaSystemAlerts: [{ ...localNetwork, title: localNetwork.title.replace(installedLabel, 'Different App') }] });
  blocked('ALERT_PRESENT', ...launch, ...wda);
  assert.equal(clicks(), before + 2);
  // T505 v4: Recorder.VC.presented precedes the mismatch. Model the
  // suspected two permissions; the live run did not retain its WDA source.
  const camera = { title: `“${installedLabel}” Would Like to Access the Camera`, message: 'Record video',
    buttons: ['Don’t Allow', 'Allow'], sourceApp: installedLabel, sourceOnly: true, sheet: true };
  const microphone = { ...camera, title: `“${installedLabel}” Would Like to Access the Microphone`, message: 'Record audio' };
  update({ wdaSystemAlerts: [camera, microphone] });
  const recorder = pass(...launch, ...wda);
  assert.deepEqual(recorder.alerts.map(({ kind, button, permissionScope, title }) => [kind, button, permissionScope, title]),
    [['camera', 'Allow', 'borrowed-test-build', camera.title], ['microphone', 'Allow', 'borrowed-test-build', microphone.title]]);

  const alert = ['alert', 'iphone11', '--bundle', bundle, ...wda];
  const cardFlags = ['--approved-card', card];
  const afterNavigation = calls().length;
  update({ wdaSystemAlerts: [microphone] });
  blocked('PROTECTED_APP', ...alert, '--accept');
  blocked('PROTECTED_APP', ...alert, ...cardFlags, '--dismiss');
  blocked('PROTECTED_APP', ...alert, '--approved-card', 'C-other', '--accept');
  update({ coreAppURL: freshURL });
  blocked('IDENTITY_UNVERIFIED', ...alert, ...cardFlags, '--accept');
  update({ coreAppURL: finalURL, wdaSystemAlerts: [{ ...microphone, reportedButtons: [] }] });
  blocked('ALERT_PRESENT', ...alert, ...cardFlags, '--accept');
  update({ wdaSystemAlerts: [{ ...microphone, appOwned: true }], wdaActiveAppInfo: { bundleId: bundle, pid: 200 } });
  blocked('ALERT_PRESENT', ...alert, ...cardFlags, '--accept');
  assert.equal(clicks(), before + 4);
  update({ wdaActiveAppInfo: springboard, wdaSystemAlerts: [microphone] });
  assert.equal(pass(...alert, ...cardFlags, '--accept').alerts[0].kind, 'microphone');
  blocked('ALERT_NOT_FOUND', ...alert, ...cardFlags, '--accept');
  assert.ok(!calls().slice(afterNavigation).some(({ args }) => args.includes('launch')), 'post-navigation alert handling does not relaunch');
  assert.equal(clicks(), before + 5);
  update({ wdaSystemAlerts: [], wdaTap: false });

  // A failed post-install readback, then metadata-only settlement, reproduces
  // the live 9852 state: pending IPA/card/task pin, returned loan, no installProof.
  update({ coreVersionAfterInstall: '48.1.0/WRONG' });
  const failure = blocked('INSTALL_UNVERIFIED', 'reprove-own-build', 'iphone11', ...flags);
  assert.deepEqual(JSON.parse(failure.stdout).details.differingFields, ['version']);
  assert.ok(row().iosInstallPending);
  settle();
  assert.equal(row().returnedLoan.installProof, undefined);
  const state = JSON.parse(fs.readFileSync(registryPath));
  delete state.devices.iphone11[bundle].iosInstallPending.appSha256; // legacy 9852 marker
  fs.writeFileSync(registryPath, JSON.stringify(state));
  const recoveryStart = calls().length;
  blocked('ARTIFACT_MISMATCH', 'reprove-own-build', 'iphone11', ...flags.slice(0, -2), '--sha256', 'f'.repeat(64), ...consent);
  assert.ok(row().iosInstallPending);
  assert.ok(!calls().slice(recoveryStart).some(call => call.args.includes('install')));

  // The same bundle is blocked even for a different project holding the phone;
  // the device itself remains available for ordinary information readback.
  lease('iphone11', { project: 'lynx-view', task: 'T406' });
  const other = verb => spawnSync(res, ['device', verb, 'iphone11', '--by', by, '--project', 'lynx-view', '--task', 'T406',
    ...(verb === 'alert' ? ['--bundle', bundle, '--name', env.FIXTURE_NAME, '--accept'] : [])], { env, encoding: 'utf8' });
  assert.equal(JSON.parse(other('alert').stdout).status, 'INSTALL_UNVERIFIED');
  assert.equal(other('info').status, 0);
  lease('iphone11');
  update({ coreVersionAfterInstall: null, coreAppURLAfterInstall: freshURL, iosContainerAfterInstall: container('recovered') });
  const recovered = pass('reprove-own-build', 'iphone11', ...flags, ...consent);
  assert.equal(recovered.pendingInstallCleared, true);
  assert.equal(recovered.installProof.appSha256, appPin);
  assert.equal(recovered.installProof.identity.container, container('recovered'));
  assert.equal(row().replacement.owner, owner);
  assert.equal(row().iosInstallPending, undefined);
  assert.equal(row().version, '48.1.0/481000');
  assert.ok(!calls().slice(recoveryStart).some(call => call.args.includes('launch') || call.args.includes('uninstall')));
  console.log('PASS T505 native fresh reinstall → stale IPA proof → refreshed metadata/container; settled pending recovery');
}, { removals: [['xcrun', 'FAKEIOS11', 'com.ss.iphone.ugc.TrillInhouse1']] });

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
  const title = 'Approve both borrower builds';
  const by = '9850afbb-edd7-492b-b885-913ccbf40020';
  const target = { devices: [device], deviceTestPackage: bundle };
  addCard(goodCard, { ...target, title });
  appendCards(card(goodCard, 'scope', project, { by, scopeSource: title, testArtifactSha256: originalPin }),
    card(goodCard, 'scope', project, { by, scopeSource: title, testArtifactSha256: pin }));
  addCard('C-wrong-pin', { ...scope, testArtifactSha256: 'b'.repeat(64) });
  addCard('C-wrong-installed', { ...target, testArtifactSha256: pin });
  addCard('C-ignored-installed', { ...target, testArtifactSha256: pin, title });
  appendCards(card('C-ignored-installed', 'scope', project, { by: 'peer-session', scopeSource: title, testArtifactSha256: originalPin }));
  appendCards(card('C-unanswered', 'asked', project, scope));
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[device][bundle];
  const prepare = (...flags) => spawnSync(res, ['device-app', 'claim', '--device', device, '--bundle', bundle,
    ...context, '--name', 'TikTok', '--version', '2.0/2', '--prepare-replacement', pin, ...flags], { env, encoding: 'utf8' });
  const writes = () => calls().filter(call => call.args.includes('install') || call.args.includes('uninstall'));
  const beforeWrites = writes();
  for (const [flags, message] of [[[]], [approval('C-unanswered')], [approval('C-wrong-pin'), /test artifact SHA-256/],
    [approval('C-wrong-installed'), /installed artifact SHA-256/], [approval('C-ignored-installed'), /installed artifact SHA-256/]]) {
    const result = prepare(...flags);
    assert.notEqual(result.status, 0, result.stdout);
    if (message) assert.match(result.stderr, message);
    assert.deepEqual(row().replacement, parent);
  }
  const prepared = prepare(...approval(goodCard));
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(row().replacement.phase, 'pending');
  assert.equal(row().replacement.task, task, 'new task from current borrower can prepare');
  assert.deepEqual(row().replacement.borrowedLoan, parent);
  assert.equal(row().replacement.original.sha256, originalPin);
  assert.deepEqual(writes(), beforeWrites, 'preparation never installs or uninstalls');
  const slot = ['--bundle', bundle];
  blocked('PROTECTED_APP', 'cancel-replacement', device, ...slot, ...approval('C-wrong-pin'));
  update({ iosContainer: '/changed/container' });
  blocked('IDENTITY_UNVERIFIED', 'cancel-replacement', device, ...slot, ...approval(goodCard));
  update({ iosContainer: null });
  assert.equal(pass('cancel-replacement', device, ...slot, ...approval(goodCard)).appActions, false);
  assert.deepEqual(row().replacement, parent, 'cancelling a pending borrower replacement preserves its parent loan');
  assert.equal(prepare(...approval(goodCard)).status, 0);
  const install = ['--bundle', bundle, '--name', 'TikTok', '--artifact', packageDir, '--sha256', pin];
  blocked('PROTECTED_APP', 'install', device, ...install);
  blocked('PROTECTED_APP', 'install', device, ...install, ...approval('C-wrong-pin'));
  blocked('FRESH_CONTAINER_FORBIDDEN', 'install', device, ...install, ...approval(goodCard), '--fresh-container');
  update({ candidateTeam: 'ZZZZZZZZZZ' });
  blocked('SIGNATURE_OR_VERSION', 'install', device, ...install, ...approval(goodCard));
  update({ candidateTeam: null, iosContainer: '/changed/container' });
  blocked('ARTIFACT_MISMATCH', 'install', device, ...install, ...approval(goodCard));
  update({ iosContainer: null, iosPID: 0, iosExtensionPid: 202 });
  blocked('APP_RUNNING', 'install', device, ...install, ...approval(goodCard));
  assert.equal(row().iosInstallPending, undefined, 'a preflight refusal never marks the install as dispatched');
  update({ iosExtensionPid: 0, coreInstallError: 'fixture native install failure' });
  blocked('COMMAND_FAILED', 'install', device, ...install, ...approval(goodCard));
  assert.ok(row().iosInstallPending);
  blocked('IDENTITY_UNVERIFIED', 'cancel-replacement', device, ...slot, ...approval(goodCard));
  update({ coreInstallError: null });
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
  assert.equal(writes().length - beforeWrites.length, 2);

  const settle = () => spawnSync(res, ['device-app', 'loan-settle', '--device', device, ...slot,
    '--project', project, '--reason', 'Fixture loan finished; metadata only'], { env, encoding: 'utf8' });
  assert.equal(settle().status, 0);
  assert.equal(row().installProof, undefined, 'the returned owner does not inherit the borrower approval');
  const returned = row().returnedLoan;
  assert.deepEqual(returned.installProof, installed.installProof);
  const borrow = [...slot, '--transfer-approved-by', owner, '--reason', 'Fixture owner consents to launch only'];
  blocked('PROTECTED_APP', 'borrow-installed', device, ...borrow, ...approval('C-unanswered'));
  blocked('PROTECTED_APP', 'borrow-installed', device, ...borrow, ...approval('C-wrong-pin'));
  addCard('C-no-pin', { devices: [device], deviceTestPackage: bundle });
  blocked('PROTECTED_APP', 'borrow-installed', device, ...borrow, ...approval('C-no-pin'));
  update({ iosContainer: '/changed/container' });
  blocked('ORIGINAL_UNVERIFIED', 'borrow-installed', device, ...borrow, ...approval(goodCard));
  update({ iosContainer: null });

  const { installProof: _discarded, ...legacyReturn } = returned;
  const pending = { phase: 'pending', project, task, name: 'TikTok', version: '2.0/2',
    sha256: pin, approvedBy: owner, loanStartedAt: new Date().toISOString(), loanExpiresAt: expiry };
  register(device, owner, '2.0/2', parent.task, { replacement: pending, returnedLoan: legacyReturn });
  blocked('ORIGINAL_UNVERIFIED', 'cancel-replacement', device, ...slot, ...approval(goodCard));
  const receipt = path.join(dir, 'legacy-install.json');
  fs.writeFileSync(receipt, JSON.stringify({ installProof: { ...installed.installProof, sha256: 'e'.repeat(64) } }));
  blocked('ORIGINAL_UNVERIFIED', 'cancel-replacement', device, ...slot, ...approval(goodCard), '--install-receipt', receipt);
  fs.writeFileSync(receipt, JSON.stringify(installed));
  assert.equal(pass('cancel-replacement', device, ...slot, ...approval(goodCard), '--install-receipt', receipt).state, 'CANCELLED');
  assert.equal(row().project, owner);
  assert.equal(row().replacement, undefined);
  assert.deepEqual(row().returnedLoan.installProof, installed.installProof);

  assert.equal(pass('borrow-installed', device, ...borrow, ...approval(goodCard)).launchOnly, true);
  blocked('PROTECTED_APP', 'launch', device, ...slot);
  blocked('WDA_UNAVAILABLE', 'launch', device, ...slot, ...approval(goodCard), '--auto-alerts');
  blocked('TRANSFER_REQUIRED', 'install', device, ...install, ...approval(goodCard));
  assert.equal(pass('launch', device, ...slot, ...approval(goodCard)).pids[0], 200);
  update({ iosExtensionPid: 202, iosSiblingPid: 203, dvtBlack: true });
  const sample = path.join(dir, 'black.png');
  blocked('CAPTURE_BLACK', 'screenshot', device, ...slot, ...approval(goodCard), '--out', sample);
  assert.equal(fs.existsSync(sample), false, 'black PNG must not be published');
  update({ coreAppsError: true, wakeOnLaunch: true, requireLaunchActivate: true, rejectVisibleLaunch: true });
  const wake = ['screenshot', device, ...slot, '--dvt', '--wake', '--out', sample];
  const wakeStart = calls().length;
  blocked('PROTECTED_APP', ...wake);
  blocked('PROTECTED_APP', ...wake, ...approval('C-wrong-pin'));
  assert.equal(calls().length, wakeStart, 'launch-only reactivation requires its recorded card');
  const observed = pass(...wake, ...approval(goodCard));
  assert.deepEqual(observed.wake, { bundle, pid: 200, method: 'reactivate' });
  assert.equal(observed.image, 'visible');
  assert.equal(observed.source, 'dvt');
  assert.deepEqual(observed.pids, [200]);
  const repeated = pass('screenshot', device, ...slot, '--dvt', '--wake', '--out', path.join(dir, 'repeat.png'), ...approval(goodCard));
  assert.deepEqual(repeated.wake, { bundle, pid: 200, method: 'already-visible' });
  assert.deepEqual(repeated.pids, [200]);
  assert.equal(repeated.noInput, true);
  const launches = calls().slice(wakeStart).filter(({ tool, args }) => tool === 'xcrun' && args[3] === 'launch');
  assert.equal(launches.length, 1, 'repeated wake of the launch-only loan must not dispatch another launch');
  assert.deepEqual(launches[0].args.slice(3), ['launch', '--device', 'FAKEIOS11', '--activate', bundle]);
  update({ coreAppsError: false, requireLaunchActivate: false, rejectVisibleLaunch: false });
  const beforeStop = calls().length;
  assert.equal(pass('terminate', device, ...slot, ...approval(goodCard)).stopped, true);
  const kills = calls().slice(beforeStop).filter(call => call.args[3] === 'terminate');
  assert.deepEqual(kills.map(({ args }) => args[args.indexOf('--pid') + 1]), ['200', '202']);
  assert.ok(kills.every(({ args }) => args.includes('--kill')));
  const taskDir = path.join(dir, '.claude', 'orchestrator', 'tasks', task);
  fs.mkdirSync(taskDir, { recursive: true });
  update({ emptyCrashListing: true });
  const diagnostic = ['crashes', device, ...slot, '--include-system', '--task-dir', taskDir,
    '--since', '2026-12-12T06:15:00-08:00', '--until', '2026-12-12T06:26:00-08:00', '--out', path.join(taskDir, 'lifecycle.json')];
  const beforeCrash = calls().length;
  blocked('PROTECTED_APP', ...diagnostic);
  blocked('PROTECTED_APP', ...diagnostic, ...approval('C-wrong-pin'));
  assert.equal(calls().length, beforeCrash);
  const diagnosticResult = pass(...diagnostic, ...approval(goodCard));
  assert.equal(diagnosticResult.count, 0);
  assert.equal(diagnosticResult.coverage, 'AVAILABLE_REPORTS_ONLY');
  assert.ok(!calls().slice(beforeCrash).some(({ args }) => args[3] === 'processes' || args.includes('launch')));

  assert.equal(settle().status, 0);
  assert.deepEqual(row().returnedLoan.installProof, installed.installProof);
  assert.equal(row().project, owner);
  assert.equal(writes().length - beforeWrites.length, 2, 'no loan-only or capture command touched the package');

  register(device, project, '2.0/2', task, {
    replacement: { ...parent, sha256: pin },
    reclaim: { project: owner, task: 'owner-reclaim' },
    installProof: installed.installProof,
  });
  assert.equal(settle().status, 0);
  assert.equal(row().returnedLoan.installProof, undefined, 'a prepared reclaim may have replaced the borrower build');
  assert.ok(!calls().some(call => call.args.includes('uninstall') || call.args.some(arg => /\b(?:pm clear|apps pull)\b/.test(arg))));
  console.log('PASS iOS borrower replacement evidence, preserved owner/expiry and in-place install');
});


withDeviceFixture(({ dir, env, project, task, lease, register, update, calls, pass, blocked, command,
  fastForegroundCommand, packageDir, plist, sha256, addCard, appendCards, registryPath }) => {
  const bundle = 'com.ss.iphone.ugc.TrillInhouse1', owner = 'video-agent';
  env.FIXTURE_BUNDLE = bundle;
  env.FIXTURE_NAME = 'TikTok';
  lease('iphone11');
  register('iphone11');
  const content = plist.replace('com.example.device.fixture', bundle).replace('Device Fixture', 'TikTok')
    .replace('</dict>', '<key>CFBundleExecutable</key><string>Fixture</string></dict>');
  const executable = 'fixture test executable';
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), content);
  fs.writeFileSync(path.join(packageDir, 'Fixture'), executable);
  const pin = sha256(JSON.stringify([['Fixture', 'file', sha256(executable)], ['Info.plist', 'file', sha256(content)]]));
  const card = 'C-own-reproof';
  addCard(card, { devices: ['iphone11'], deviceTestPackage: bundle, testArtifactSha256: pin });
  const flags = ['--bundle', bundle, '--approved-card', card, '--artifact', packageDir, '--sha256', pin];
  const original = pass('install', 'iphone11', ...flags);
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices.iphone11[bundle];
  const expiry = new Date(Date.now() + defaultLoanDurationMs).toISOString();
  const loan = { phase: 'active', launchOnly: true, owner, task: 'owner-task', name: 'TikTok', approvedBy: owner,
    approvedCard: card, loanExpiresAt: expiry, installedProof: original.installProof };
  register('iphone11', project, '2.0/2', task, { replacement: loan });
  const path2 = 'file:///private/var/containers/Bundle/Application/replaced/Fixture.app/';
  update({ coreAppURL: path2, iosContainer: '/private/var/mobile/Containers/Data/Application/new' });
  const before = calls().length;
  const staleProof = command('fresh-container-reinstall', 'iphone11', ...flags);
  assert.equal(JSON.parse(staleProof.stdout).status, 'PROTECTED_APP', staleProof.stdout);
  const reproof = pass('reprove-own-build', 'iphone11', ...flags);
  assert.equal(reproof.installProof.identity.url, path2);
  assert.equal(reproof.installProof.source, 'reapplied-pinned-artifact');
  assert.equal(reproof.contentRead, false);
  assert.equal(reproof.dataContainerPreserved, true);
  assert.equal(row().replacement.owner, owner);
  assert.equal(row().replacement.loanExpiresAt, expiry);
  assert.ok(!calls().slice(before).some(call => call.args.includes('uninstall') || call.args.includes('launch')));
  pass('launch', 'iphone11', '--bundle', bundle, '--approved-card', card, '--no-auto-alerts', '--env', 'OS_ACTIVITY_DT_MODE=1');
  update({ iosPID: 0 });
  const beforeMismatch = calls().length;
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), content + '\n');
  blocked('ARTIFACT_MISMATCH', 'reprove-own-build', 'iphone11', ...flags);
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), content);
  register('iphone11', project, '2.0/2', task);
  blocked('PROTECTED_APP', 'reprove-own-build', 'iphone11', ...flags);
  blocked('PROTECTED_APP', 'fresh-container-reinstall', 'iphone11', ...flags);
  assert.ok(!calls().slice(beforeMismatch).some(call => call.args.includes('install') || call.args.includes('uninstall')));
  register('iphone11', project, '2.0/2', task, { replacement: { ...loan, installedProof: reproof.installProof } });
  update({ coreInstallError: 'fixture failure' });
  blocked('COMMAND_FAILED', 'reprove-own-build', 'iphone11', ...flags);
  assert.ok(row().iosInstallPending);
  blocked('INSTALL_UNVERIFIED', 'launch', 'iphone11', '--bundle', bundle, '--approved-card', card, '--no-auto-alerts');
  update({ coreInstallError: null });
  pass('reprove-own-build', 'iphone11', ...flags);
  assert.equal(row().iosInstallPending, undefined);

  // A returned loan is re-borrowed only with its recorded owner consent and exact task/card.
  const proof = row().replacement.installedProof;
  register('iphone11', owner, '2.0/2', 'owner-task', { returnedLoan: { owner, task: 'owner-task',
    borrower: project, borrowerTask: task, installProof: proof } });
  update({ coreAppURL: 'file:///private/var/containers/Bundle/Application/returned/Fixture.app/' });
  blocked('PROTECTED_APP', 'reprove-own-build', 'iphone11', ...flags);
  const adopted = pass('reprove-own-build', 'iphone11', ...flags, '--transfer-approved-by', owner,
    '--reason', 'Owner consents to reapply the exact previously borrowed test build');
  assert.equal(row().project, project);
  assert.equal(row().replacement.owner, owner);
  assert.equal(adopted.installProof.identity.url.includes('/returned/'), true);

  const ipa = path.join(dir, 'same-test.ipa');
  // The backup includes the same plist and executable consumed by metadata verification.
  const zip = spawnSync('python3', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("Payload/Fixture.app/Info.plist",sys.argv[2]); z.writestr("Payload/Fixture.app/Fixture",sys.argv[3]); z.close()', ipa, content, executable]);
  assert.equal(zip.status, 0);
  const ipaPin = sha256(fs.readFileSync(ipa));
  const legacyProof = { ...adopted.installProof, sha256: ipaPin };
  delete legacyProof.appSha256;
  const seedLegacy = () => register('iphone11', owner, '2.0/2', 'owner-task', { returnedLoan: {
    owner, task: 'owner-task', borrower: project, borrowerTask: task, installProof: legacyProof } });
  const consent = ['--transfer-approved-by', owner, '--reason', 'Owner consents to reapply the exact legacy IPA test build'];
  const ipaFlags = ['--bundle', bundle, '--approved-card', card, '--artifact', ipa, '--sha256', ipaPin];
  seedLegacy();
  update({ coreAppURL: 'file:///private/var/containers/Bundle/Application/legacy/Fixture.app/' });
  const legacyStart = calls().length;
  blocked('ARTIFACT_MISMATCH', 'reprove-own-build', 'iphone11', ...ipaFlags.slice(0, -2), '--sha256', 'f'.repeat(64), ...consent);
  blocked('PROTECTED_APP', 'reprove-own-build', 'iphone11', ...flags, ...consent);
  assert.equal(row().project, owner, 'an unproven equivalence cannot adopt the slot');
  assert.ok(!calls().slice(legacyStart).some(call => call.args.includes('install') || call.args.includes('uninstall')));
  const legacyIPA = pass('reprove-own-build', 'iphone11', ...ipaFlags, ...consent);
  assert.equal(legacyIPA.installProof.sha256, ipaPin);
  assert.equal(legacyIPA.installProof.appSha256, pin, 'the exact recorded IPA supplies the missing app digest');
  assert.equal(row().replacement.installedProof.appSha256, pin);
  assert.equal(row().replacement.owner, owner);
  assert.equal(legacyIPA.dataContainerPreserved, true);
  assert.ok(!calls().slice(legacyStart).some(call => call.args.includes('uninstall') || call.args.includes('launch')));
  seedLegacy();
  appendCards({ event: 'artifact-pin-supplement', card, ipaSha256: ipaPin, appSha256: pin,
    evidence: 'fixture verified exact IPA to app mapping' });
  const legacyApp = pass('reprove-own-build', 'iphone11', ...flags, ...consent);
  assert.equal(legacyApp.installProof.sha256, pin);
  assert.equal(legacyApp.installProof.appSha256, pin, 'the approved supplement proves the extracted app equivalent');
  assert.equal(row().replacement.owner, owner);
  const freshURL = 'file:///private/var/containers/Bundle/Application/fresh/Fixture.app/';
  update({ coreAppURLAfterInstall: freshURL, iosContainerAfterInstall: '/private/var/mobile/Containers/Data/Application/fresh' });
  blocked('BACKUP_REQUIRED', 'fresh-container-reinstall', 'iphone11', ...flags);
  const freshStart = calls().length;
  const fresh = pass('fresh-container-reinstall', 'iphone11', ...flags, '--backup-artifact', ipa);
  assert.equal(fresh.absence.absent, true);
  assert.equal(fresh.installProof.identity.url, freshURL);
  assert.equal(fresh.freshContainer, true);
  assert.equal(row().replacement.owner, owner);
  const operations = calls().slice(freshStart);
  const removal = operations.findIndex(call => call.args.includes('uninstall'));
  const install = operations.findIndex(call => call.args.includes('install'));
  assert.ok(removal >= 0 && install > removal);
  assert.ok(operations.slice(removal + 1, install).some(call => call.args[3] === 'apps'));
  assert.ok(!calls().some(call => call.args.some(arg => /apps pull|appDataContainer/.test(arg))));
  const runner = 'org.example.fixture.wda';
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices.iphone11[runner] = { project: 'shared', task: 'fixture', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ wdaTap: true, wdaBundle: runner, wdaMismatchFirstLaunch: true,
    wdaMismatchFirstLaunchUnlocked: true, nativeLaunchCount: 0, iosPID: 0 });
  const retryStart = calls().length;
  const launchFlags = ['--bundle', bundle, '--approved-card', card, '--check-alerts-only',
    '--env', 'OS_ACTIVITY_DT_MODE=1', '--wda-bundle', runner, '--wda-session', 'FWDA'];
  // After a real unlocked mismatch, advance the logical settle window in one
  // tick. Do not race a final native WDA probe against a sliver of wall time.
  env.FIXTURE_FOREGROUND_TICK = '40000';
  const recovered = fastForegroundCommand('launch', 'iphone11', ...launchFlags);
  delete env.FIXTURE_FOREGROUND_TICK;
  assert.equal(recovered.status, 0, recovered.stderr || recovered.error?.message);
  const recoveredLaunch = JSON.parse(recovered.stdout);
  assert.equal(recoveredLaunch.foregroundRetry.attempts, 2);
  assert.equal(recoveredLaunch.foreground, true);
  assert.equal(row().freshLaunchPending, undefined);
  const retryCalls = calls().slice(retryStart);
  assert.equal(retryCalls.filter(call => call.tool === 'xcrun' && call.args[3] === 'launch').length, 2);
  assert.ok(retryCalls.some(call => call.args[3] === 'terminate' && call.args.includes('--pid')));
  assert.ok(!retryCalls.some(call => call.tool === 'wda' && /click|tap/.test(call.args[1])));
  update({ nativeLaunchCount: 0, wdaMismatchFirstLaunchUnlocked: false, wdaLocked: false, wdaForeground: bundle });
  const ordinaryStart = calls().length;
  blocked('FOREGROUND_MISMATCH', 'launch', 'iphone11', ...launchFlags);
  assert.equal(calls().slice(ordinaryStart).filter(call => call.tool === 'xcrun' && call.args[3] === 'launch').length, 1);
  update({ wdaMismatchFirstLaunch: false, wdaLocked: false, wdaForeground: bundle });
  update({ keepAfterUninstall: true });
  const beforeUnverified = calls().length;
  blocked('REMOVE_UNVERIFIED', 'fresh-container-reinstall', 'iphone11', ...flags, '--backup-artifact', ipa);
  assert.ok(!calls().slice(beforeUnverified).some(call => call.args.includes('install')),
    'failed absence readback cancels the later install');
  assert.ok(row().iosInstallPending);
  update({ keepAfterUninstall: false });
  pass('reprove-own-build', 'iphone11', ...flags);
  assert.equal(row().iosInstallPending, undefined);
  console.log('PASS own-build reapply, stale path, mismatch/account refusal and guarded fresh-container');
}, { removals: Array.from({ length: 2 }, () => ['xcrun', 'FAKEIOS11', 'com.ss.iphone.ugc.TrillInhouse1']) });
