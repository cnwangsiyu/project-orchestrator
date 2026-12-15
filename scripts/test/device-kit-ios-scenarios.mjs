import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({
  res, dir, env, context, app, bundle, label, project, task, update, calls, lease, pass, blocked,
  register, packageDir, sha256, appPin
}) => {
  update({ awake: true, locked: false });
  const controlUrl = 'fixture://control/props?count=3&label=first%20frame';
  const ownedUrlArgs = [...app, '--url', controlUrl];
  const receipt = result => JSON.parse(result.stdout).details;
  const resFixture = (...args) => {
    const result = spawnSync(res, args, { cwd: dir, env, encoding: 'utf8', timeout: 90_000 });
    if (result.error) throw result.error;
    return result;
  };
  const take = id => resFixture('take', id, ...context, '--for', 'Fixture lease', '--offline', '--pid', String(process.pid));
  const radioJournal = file => fs.readFileSync(file, 'utf8').trim().split('\n').flatMap(line => {
    try {
      const row = JSON.parse(line);
      return row?.event ? [row] : [];
    } catch { return []; }
  });
  lease('iphone8');
  register('iphone8');
  assert.equal(pass('info', 'iphone8').observed, '16.7.10');
  const legacyImage = path.join(dir, 'legacy.png');
  const legacyStart = calls().length;
  const noCore = () => assert.ok(calls().slice(legacyStart).every(({ tool, args }) => tool !== 'xcrun' || args[0] !== 'devicectl'));
  update({ legacyBlack: true, legacyUnlocked: true });
  assert.equal(receipt(blocked('UNLOCK_UNVERIFIED', 'preflight', 'iphone8')).screen.unlockEvidence.reason, 'BLACK_FRAME');
  const legacyLaunches = () => calls().slice(legacyStart).filter(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'launch');
  assert.equal(legacyLaunches().length, 0, 'preflight must be passive');
  blocked('BLACK_CAPTURE', 'wake', 'iphone8', ...app);
  assert.equal(legacyLaunches().length, 1, 'a black frame must not send another launch');
  update({ legacyLaunchError: 'Could not find command' });
  blocked('COMMAND_FAILED', 'wake', 'iphone8', ...app);
  assert.equal(legacyLaunches().length, 2);
  update({ legacyLaunchError: null, wakeOnLaunch: true });
  const woken = pass('wake', 'iphone8', ...app, '--out', legacyImage);
  assert.equal(woken.capture.image, 'visible');
  assert.deepEqual(woken.pids, [120]);
  assert.equal(woken.foreground, 'UNVERIFIED');
  assert.equal(legacyLaunches().length, 3);
  assert.ok(legacyLaunches().every(({ args }) => args.includes('--no-kill-existing')));
  assert.equal(pass('preflight', 'iphone8').screen.unlockState, 'UNLOCKED');
  const unlockedRead = pass('screen-state', 'iphone8');
  assert.equal(unlockedRead.unlockState, 'UNLOCKED');
  assert.equal(unlockedRead.unlockEvidence.reason, 'LOCKDOWN_AND_DVT_AGREE');
  assert.equal(unlockedRead.unlockedSinceBoot, 'UNVERIFIED');
  assert.equal(pass('ensure-unlocked', 'iphone8').locked, false);
  for (const [state, reason, visual] of [
    [{ legacyLockValue: '' }, 'LOCKDOWN_NOT_VERIFIED', 'STATUS_BAR_CLOCK'],
    [{ legacyLockValue: 'not-a-boolean' }, 'LOCKDOWN_NOT_VERIFIED', 'STATUS_BAR_CLOCK'],
    [{ legacyLockUnavailable: true }, 'LOCKDOWN_NOT_VERIFIED', 'STATUS_BAR_CLOCK'],
    [{ legacyFrameClass: 'LOCK_UI' }, 'LOCKDOWN_FRAME_CONFLICT', 'LOCK_UI'],
    [{ legacyFrameClass: 'INCONCLUSIVE' }, 'INCONCLUSIVE', 'INCONCLUSIVE'],
    [{ legacyVisionUnavailable: true }, 'VISION_FAILED', 'VISION_FAILED'],
  ]) {
    update({ legacyLockValue: null, legacyLockUnavailable: false, legacyFrameClass: null, legacyVisionUnavailable: false, ...state });
    const screen = receipt(blocked('UNLOCK_UNVERIFIED', 'preflight', 'iphone8')).screen;
    assert.equal(screen.unlockEvidence.reason, reason);
    assert.equal(screen.unlockEvidence.visual, visual);
  }
  update({ legacyLockValue: 'true', legacyVisionUnavailable: false });
  assert.equal(pass('screen-state', 'iphone8').unlockState, 'LOCKED');
  blocked('NEEDS_HUMAN', 'wake', 'iphone8', ...app);
  assert.equal(legacyLaunches().length, 3, 'a locked device must not launch');
  noCore();
  update({ legacyLockValue: null, legacyUnlocked: false, wakeOnLaunch: false });
  const permissionLines = [
    { text: `“${label}” would like to`, x: 0.49, y: 0.29, height: 0.04 },
    { text: 'find and connect to devices', x: 0.50, y: 0.35, height: 0.04 },
    { text: 'on your local network', x: 0.49, y: 0.41, height: 0.05 },
    { text: 'App-provided body stays private', x: 0.50, y: 0.47, height: 0.04 },
    { text: 'Don’t Allow', x: 0.26, y: 0.63, height: 0.04 },
    { text: 'Allow', x: 0.74, y: 0.63, height: 0.04 },
  ];
  update({ permissionLines });
  const beforeAlert = calls().length;
  const pendingAlert = receipt(blocked('OWN_APP_ALERT_PENDING', 'preflight', 'iphone8', ...app));
  assert.equal(pendingAlert.ready, false);
  assert.equal(pendingAlert.unlockState, 'UNLOCKED_OWN_APP_ALERT_PENDING');
  assert.equal(pendingAlert.nativeLockState, 'UNVERIFIED');
  assert.deepEqual(pendingAlert.alert, { bundle, kind: 'local-network', source: 'dvt-frame-ocr',
    title: `“${label}” would like to find and connect to devices on your local network`, buttons: ['Don’t Allow', 'Allow'] });
  assert.ok(!JSON.stringify(pendingAlert).includes('App-provided body'));
  const alertFrame = path.join(dir, 'pending-permission.png');
  const unlockAlert = receipt(blocked('OWN_APP_ALERT_PENDING', 'ensure-unlocked', 'iphone8', ...app, '--out', alertFrame));
  assert.equal(unlockAlert.capture.out, alertFrame);
  assert.equal(fs.statSync(alertFrame).mode & 0o777, 0o600);
  assert.ok(calls().slice(beforeAlert).every(({ tool, args }) => tool !== 'wda' && !args.includes('xcuitest') && !args.includes('launch')));
  for (const state of [
    { permissionLines: [{ ...permissionLines[0], text: '“Other App” would like to' }, ...permissionLines.slice(1)] },
    { permissionLines: [...permissionLines, { text: 'Extra Control', x: 0.5, y: 0.63, height: 0.04 }] },
    { permissionExtraApps: { 'org.example.other': { CFBundleDisplayName: label, CFBundleShortVersionString: '1.0', CFBundleVersion: '1' } } },
    { permissionOcrUnavailable: true },
    { legacyBlack: true },
  ]) {
    update({ permissionLines, permissionExtraApps: null, permissionOcrUnavailable: false, legacyBlack: false, ...state });
    blocked('UNLOCK_UNVERIFIED', 'preflight', 'iphone8', ...app);
  }
  update({ legacyBlack: false, permissionLines, legacyLockValue: 'true' });
  const lockedAlert = blocked('NEEDS_HUMAN', 'preflight', 'iphone8', ...app);
  assert.equal(receipt(lockedAlert).alert, undefined, 'native lock state wins over pixels');
  update({ permissionLines: null, legacyLockValue: null });
  assert.equal(pass('volume', 'iphone8').value, 'UNVERIFIED');
  assert.match(blocked('NEEDS_HUMAN', 'volume', 'iphone8', '--set', '0').stderr, /^needs human: /);
  const stderr = path.join(dir, 'legacy-stderr.log');
  assert.equal(pass('launch', 'iphone8', ...app, '--env', 'PCM_MODE=zero', '--arg', 'two words', '--out', stderr).pids[0], 120);
  assert.match(fs.readFileSync(stderr, 'utf8'), /legacy stderr receipt/);
  const beforeLegacyUrl = calls().length;
  const transportLaunches = () => calls().slice(beforeLegacyUrl).filter(row =>
    row.tool === 'pymobiledevice3' && row.args[2] === 'launch' || row.tool === 'xcrun' && row.args[3] === 'launch');
  const legacyUrl = "fixture://control/props?label=developer's%20demo&count=3";
  const legacyUrlArgs = [...app, '--url', legacyUrl, '--dvt-url-argument'];
  blocked('URL_SCHEME_UNVERIFIED', 'open-url', 'iphone8', ...legacyUrlArgs);
  register('iphone8', project, '1.0/1', task, { urlSchemes: ['fixture'] });
  blocked('DVT_URL_UNSUPPORTED', 'open-url', 'iphone8', ...app, '--url', legacyUrl);
  blocked('APP_ALREADY_RUNNING', 'open-url', 'iphone8', ...legacyUrlArgs);
  assert.deepEqual(transportLaunches(), []);
  register('iphone8', 'another-project', '1.0/1', task, { urlSchemes: ['fixture'] });
  blocked('WRONG_OWNER', 'open-url', 'iphone8', ...legacyUrlArgs);
  assert.deepEqual(transportLaunches(), []);
  register('iphone8', project, '1.0/1', task, { urlSchemes: ['fixture'] });
  update({ legacyPID: 0 });
  const legacyRoute = pass('open-url', 'iphone8', ...legacyUrlArgs);
  assert.equal(legacyRoute.dispatch, 'dvt-launch-argument');
  assert.equal(legacyRoute.foreground, 'UNVERIFIED');
  assert.deepEqual(legacyRoute.pids, [120]);
  assert.deepEqual(transportLaunches().map(({ tool, args }) => [tool, args]), [['pymobiledevice3', [
    'developer', 'dvt', 'launch', '--no-kill-existing',
    `'${bundle}' '--res-open-url' 'fixture://control/props?label=developer'\\''s%20demo&count=3'`, '--udid', 'FAKEIOS8',
  ]]]);
  update({ legacyPID: 0, legacyLaunchReadback: 121 });
  blocked('LAUNCH_UNVERIFIED', 'open-url', 'iphone8', ...legacyUrlArgs);
  update({ legacyPID: 0, legacyLaunchReadback: 0 });
  blocked('LAUNCH_UNVERIFIED', 'open-url', 'iphone8', ...legacyUrlArgs);
  update({ legacyPID: 0, legacyLaunchReadback: undefined, legacyLaunchError: 'failed: ' + legacyUrl });
  const failedLegacyUrl = blocked('COMMAND_FAILED', 'open-url', 'iphone8', ...legacyUrlArgs);
  assert.ok(!failedLegacyUrl.stdout.includes(legacyUrl) && !failedLegacyUrl.stderr.includes(legacyUrl));
  update({ legacyPID: 120, legacyLaunchError: undefined });
  register('iphone8');
  fs.appendFileSync(stderr, '\noutputVolume=0.25\n');
  assert.equal(pass('volume', 'iphone8', '--app-receipt', stderr).value, 0.25);
  pass('logs', 'iphone8', ...app, '--out', path.join(dir, 'legacy-syslog.log'));
  const mismatch = blocked('ARTIFACT_MISMATCH', 'install', 'iphone8', ...app, '--artifact', packageDir, '--sha256', '0'.repeat(64));
  assert.match(mismatch.stderr, new RegExp(`artifact SHA-256 mismatch \\(computed ${appPin}\\)`));
  const iosInstall = pass('install', 'iphone8', ...app, '--artifact', packageDir, '--sha256', appPin,
    '--signer', sha256('fake-cert'));
  assert.equal(iosInstall.version, '2.0/2');
  const legacyState = pass('safe-state', 'iphone8');
  assert.equal(legacyState.comparison.volume.status, 'UNVERIFIED');
  update({ legacyVersion: '-/-', legacyPID: 120 });
  blocked('APP_GUARD_REFUSED', 'terminate', 'iphone8', ...app);
  register('iphone8', project, 'unknown');
  assert.equal(pass('terminate', 'iphone8', ...app).stopped, true);
  assert.equal(pass('launch', 'iphone8', ...app).installedVersion, '-/-');
  blocked('PREFLIGHT_FAILED', 'preflight', 'iphone8', ...app);
  update({ legacyVersion: '2.0/-' });
  blocked('APP_GUARD_REFUSED', 'launch', 'iphone8', ...app);
  register('iphone8', project, '2.0/-');
  assert.equal(pass('terminate', 'iphone8', ...app).stopped, true);

  // T418: the same-project wake helper was claimed by an earlier task as `unknown`
  // and the iPhone 8 inventory omitted both version fields; there was no install proof.
  const wakeHelperFields = { transferApprovedBy: 'previous-owner', transferReason: 'Fixture helper handoff' };
  register('iphone8', project, 'unknown', 'previous-task', wakeHelperFields);
  update({ legacyVersion: '-/-', legacyBlack: false });
  const helperRegistry = path.join(dir, 'device-apps.json');
  const legacyClaim = fs.readFileSync(helperRegistry, 'utf8');
  const beforeHelperVerify = calls().length;
  const { executedAt, ...helperMetadata } = pass('verify-wake-helper', 'iphone8', ...app);
  assert.ok(Date.parse(executedAt));
  assert.deepEqual(helperMetadata, { bundle, name: label, version: '-/-', registeredVersion: 'unknown',
    metadata: 'legacy-version-fields-missing', installProof: false });
  assert.deepEqual(calls().slice(beforeHelperVerify).map(({ tool, args }) => [tool, args.slice(0, 4)]),
    [['pymobiledevice3', ['apps', 'list', '--type', 'User']]]);
  assert.equal(fs.readFileSync(helperRegistry, 'utf8'), legacyClaim);
  assert.equal(pass('wake', 'iphone8', ...app).installedVersion, '-/-');
  const unlocked = receipt(blocked('UNLOCK_UNVERIFIED', 'ensure-unlocked', 'iphone8', ...app));
  assert.equal(unlocked.capture.image, 'visible', 'legacy metadata does not substitute for positive unlock readback');
  assert.equal(fs.readFileSync(helperRegistry, 'utf8'), legacyClaim);

  register('iphone8', project, '2.0/-', 'previous-task', { ...wakeHelperFields, urlSchemes: ['fixture'] });
  update({ legacyVersion: '2.0/-' });
  assert.equal(pass('wake', 'iphone8', ...app).installedVersion, '2.0/-');
  const beforeHelperRefusal = calls().length;
  update({ legacyVersion: '3.0/-' });
  const conflict = receipt(blocked('WAKE_HELPER_METADATA_MISMATCH', 'wake', 'iphone8', ...app));
  assert.match(conflict.reproofCommand, /^res device verify-wake-helper iphone8 /);
  assert.equal(conflict.repairCommand, undefined, 'do not suggest a metadata claim for conflicting known version fields');
  update({ legacyVersion: '2.0/2' });
  const repair = receipt(blocked('WAKE_HELPER_METADATA_MISMATCH', 'preflight', 'iphone8', ...app, '--wake'));
  assert.equal(repair.repairCommand,
    `res device-app claim --device iphone8 --bundle '${bundle}' --name '${label}' --by '${context[1]}' --project '${project}' --task '${task}' --version '2.0/2' --url-scheme 'fixture'`);
  register('iphone8', 'another-project', 'unknown', 'previous-task', wakeHelperFields);
  blocked('WRONG_OWNER', 'wake', 'iphone8', ...app);
  register('iphone8', project, 'unknown', 'previous-task', { installProof: { fixture: true } });
  update({ legacyVersion: '-/-' });
  blocked('OWNER_UNVERIFIED', 'verify-wake-helper', 'iphone8', ...app);
  const strict = blocked('FAILED', 'wake', 'iphone8', ...app);
  assert.match(strict.stderr, /installed app metadata incomplete/);
  assert.ok(calls().slice(beforeHelperRefusal).every(({ args }) => !args.includes('launch')));
  register('iphone8', project, '2.0/-', 'previous-task', { ...wakeHelperFields, urlSchemes: ['fixture'] });
  update({ legacyVersion: '2.0/2' });
  const repaired = spawnSync('bash', ['-c', repair.repairCommand.replace(/^res /, '"$1" '), '_', res],
    { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(pass('verify-wake-helper', 'iphone8', ...app).metadata, 'complete');
  assert.equal(pass('wake', 'iphone8', ...app).installedVersion, '2.0/2');

  const legacySnapshot = path.join(dir, 'legacy-snapshot.json');
  const legacyJournal = path.join(dir, 'notes', 'iphone8.radio.jsonl');
  const legacyRadio = () => pass('info', 'iphone8').radio;
  const returnRows = () => radioJournal(legacyJournal).filter(row => row.phase === 'return');
  const manualFlag = '--manual-readback', checked = ['--reason', 'Fixture holder checked Settings'];
  const online = [manualFlag, 'airplane=off,wifi=on', ...checked];
  const restoreLegacy = (...args) => receipt(blocked('RADIO_UNVERIFIED', 'safe-state', 'iphone8', '--restore', legacySnapshot, ...args));
  pass('safe-state', 'iphone8', '--snapshot', legacySnapshot);
  const unavailable = restoreLegacy();
  assert.deepEqual(unavailable.warnings.map(note => note.kind), ['RADIO_UNVERIFIED']);
  assert.equal(unavailable.restoredTo, undefined);
  assert.equal(legacyRadio().observation, undefined);
  const legacyStatus = resFixture('status', 'iphone8');
  assert.equal(legacyStatus.stderr.match(/RADIO_UNVERIFIED/g)?.length, 1);
  assert.doesNotMatch(legacyStatus.stderr, /RADIO_BASELINE_MISMATCH/);
  assert.match(take('iphone8').stderr, /RADIO_UNVERIFIED/); // An idempotent take keeps this lease's note.
  const unverifiedReceipt = path.join(dir, 'legacy-unverified.json');
  restoreLegacy('--receipt', unverifiedReceipt);
  const handBackLegacy = resFixture('device', 'hand-back', 'iphone8', ...context, '--state-receipt', unverifiedReceipt,
    '--receipt', path.join(dir, 'legacy-return.json'));
  assert.equal(handBackLegacy.status, 0, handBackLegacy.stderr);
  assert.match(handBackLegacy.stderr, /RADIO_UNVERIFIED/);
  assert.doesNotMatch(handBackLegacy.stderr, /RADIO_BASELINE_MISMATCH/);
  assert.equal(returnRows().length, 0);
  blocked('LEASE_REQUIRED', 'safe-state', 'iphone8', ...online);
  const retakeLegacy = take('iphone8');
  assert.equal(retakeLegacy.status, 0, retakeLegacy.stderr);
  assert.doesNotMatch(retakeLegacy.stderr, /RADIO_UNVERIFIED/);
  assert.equal(legacyRadio().warnings, undefined);

  const manualStart = calls().length;
  for (const values of ['airplane=off,airplane=on', 'wifi=true', 'networkReachable=on', 'wifi=on,']) {
    blocked('USAGE', 'safe-state', 'iphone8', manualFlag, values, ...checked);
  }
  blocked('USAGE', 'safe-state', 'iphone8', manualFlag, 'wifi=on');
  for (const reason of ['x', '12345678901', '            ']) {
    blocked('USAGE', 'safe-state', 'iphone8', manualFlag, 'wifi=on', '--reason', reason);
  }
  pass('safe-state', 'iphone8', manualFlag, 'wifi=on', '--reason', '123456789012');
  blocked('USAGE', 'safe-state', 'iphone8', ...online, '--snapshot', path.join(dir, 'not-a-snapshot.json'));
  const verified = pass('safe-state', 'iphone8', ...online);
  assert.equal(verified.source, 'manual');
  assert.deepEqual(verified.changed, []);
  assert.deepEqual(calls().slice(manualStart), [], 'manual readback must not access a device transport');
  const journaled = radioJournal(legacyJournal).findLast(row => row.source === 'manual');
  assert.deepEqual([journaled.owner, journaled.project, journaled.task, journaled.leaseGeneration, journaled.reason],
    [context[1], project, task, verified.leaseGeneration, checked[1]]);
  assert.deepEqual(journaled.fields, { airplane: false, wifi: true });

  const secondSnapshot = path.join(dir, 'legacy-second-snapshot.json');
  pass('safe-state', 'iphone8', '--snapshot', secondSnapshot);
  const repeatedRestore = receipt(blocked('RESTORE_UNVERIFIED', 'safe-state', 'iphone8', '--restore', secondSnapshot));
  assert.equal(repeatedRestore.warnings, undefined, 'same-lease matching radio readback must not require another manual check');
  assert.equal(repeatedRestore.restoredTo, undefined, 'retained evidence must not claim a new switch readback');
  assert.equal(repeatedRestore.comparison.airplane.status, 'UNVERIFIED');
  assert.equal(repeatedRestore.radioRestoreReadback.airplane.source, 'manual');
  assert.equal(repeatedRestore.radioRestoreReadback.airplane.observedAt, journaled.observedAt);
  assert.deepEqual(legacyRadio().observation.fields, journaled.fields, 'missing readback must not overwrite a match');
  assert.equal(legacyRadio().warnings, undefined);
  const manualMismatch = pass('safe-state', 'iphone8', manualFlag, 'airplane=on', ...checked);
  assert.equal(manualMismatch.warnings[0].kind, 'RADIO_BASELINE_MISMATCH');
  const unmatchedRestore = receipt(blocked('RADIO_UNVERIFIED', 'safe-state', 'iphone8', '--restore', secondSnapshot));
  assert.deepEqual(unmatchedRestore.warnings[0].fields, ['airplane']);
  assert.deepEqual(legacyRadio().warnings[1].fields, ['airplane'], 'a previous mismatch cannot satisfy missing readback');
  assert.equal(radioJournal(legacyJournal).findLast(row => row.phase === 'manual').warning.fields[0].observed, true);

  const hold = fs.openSync(path.join(dir, 'locks', 'iphone8.d'), 'r');
  try {
    const giveBack = resFixture('return', 'iphone8', '--by', context[1]);
    assert.equal(giveBack.status, 0, giveBack.stderr);
    assert.match(giveBack.stderr, /RADIO_BASELINE_MISMATCH/);
    assert.equal(returnRows().length, 1);
    // Exercise the same lease's reporter again with the still-open hold, as
    // with two returns that opened it before one of them released the lease.
    const helper = path.join(dir, 'radio-helper.mjs');
    fs.symlinkSync(fileURLToPath(new URL('../res/device-radio.mjs', import.meta.url)), helper);
    const retry = spawnSync(process.execPath, [helper, 'return', dir, 'iphone8', context[1], project, task,
      String(verified.leaseStart), context[1]], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', ...Array(6).fill('ignore'), hold] });
    assert.equal(retry.status, 0, retry.stderr);
    assert.match(retry.stderr, /RADIO_BASELINE_MISMATCH/);
    assert.equal(returnRows().length, 1);
  } finally { fs.closeSync(hold); }
  const nextLegacy = take('iphone8');
  assert.equal(nextLegacy.status, 0, nextLegacy.stderr);
  assert.match(nextLegacy.stderr, /RADIO_BASELINE_MISMATCH/);
  assert.doesNotMatch(nextLegacy.stderr, /RADIO_UNVERIFIED/);
  const nextReturn = resFixture('return', 'iphone8', '--by', context[1]);
  assert.equal(nextReturn.status, 0, nextReturn.stderr);
  assert.equal(returnRows().length, 2, 'unchanged mismatch must be logged for a different lease');
  assert.equal(take('iphone8').status, 0);
  pass('safe-state', 'iphone8', ...online);
  assert.equal(legacyRadio().warnings, undefined);
  const attributed = line => assert.match(line, /iphone8: last known radios \(\d+s ago, .*\): .*source manual by device-kit-fixture: "Fixture holder checked Settings"/);
  attributed(take('iphone8').stderr);
  attributed(resFixture('status', 'iphone8').stderr);
  const infoResult = resFixture('device', 'info', 'iphone8', ...context);
  assert.equal(infoResult.status, 0, infoResult.stderr);
  attributed(infoResult.stderr);
  attributed(JSON.parse(infoResult.stdout).radio.observation.message);
  const manualReceipt = path.join(dir, 'legacy-manual-final.json');
  pass('safe-state', 'iphone8', ...online, '--receipt', manualReceipt);
  const manualHandBack = resFixture('device', 'hand-back', 'iphone8', ...context, '--state-receipt', manualReceipt,
    '--receipt', path.join(dir, 'legacy-manual-return.json'));
  assert.equal(manualHandBack.status, 0, manualHandBack.stderr);
  attributed(manualHandBack.stderr);
  attributed(JSON.parse(manualHandBack.stdout).radioObservation.message);
  assert.equal(take('iphone8').status, 0);
  const crossLeaseSnapshot = path.join(dir, 'legacy-cross-lease.json');
  pass('safe-state', 'iphone8', '--snapshot', crossLeaseSnapshot);
  blocked('RADIO_UNVERIFIED', 'safe-state', 'iphone8', '--restore', crossLeaseSnapshot);
  assert.deepEqual(legacyRadio().warnings[0].fields, ['airplane', 'wifi'], 'prior-lease matching evidence must not suppress the note');

  // A real backend reading can also satisfy the same-lease hand-back check.
  const legacyObservation = path.join(dir, 'legacy-runner.json');
  const legacyInfo = pass('info', 'iphone8');
  fs.writeFileSync(legacyObservation, JSON.stringify({ device: 'iphone8', project, task, leaseStart: legacyInfo.leaseStart,
    leaseGeneration: legacyInfo.leaseGeneration, observedAt: new Date().toISOString(), source: 'approved-wda',
    fields: { airplane: false, wifi: true } }));
  pass('safe-state', 'iphone8', '--observe', legacyObservation);
  const runnerRestore = receipt(blocked('RESTORE_UNVERIFIED', 'safe-state', 'iphone8', '--restore', crossLeaseSnapshot));
  assert.equal(runnerRestore.warnings, undefined);
  assert.equal(runnerRestore.radioRestoreReadback.airplane.source, 'approved-wda');

  // Manual cellular ON never supplies positive trust readiness or erases old offline evidence.
  update({ iosDeveloperSigned: true, candidateDeveloperSigned: true, legacyVersion: '2.0/2' });
  register('iphone8', project, '2.0/2');
  // A manual reading must leave a reminder even when earlier backend evidence was online.
  const earlierOnline = JSON.parse(fs.readFileSync(legacyObservation));
  earlierOnline.observedAt = new Date().toISOString();
  earlierOnline.fields.networkReachable = true;
  fs.writeFileSync(legacyObservation, JSON.stringify(earlierOnline));
  pass('safe-state', 'iphone8', '--observe', legacyObservation);
  pass('safe-state', 'iphone8', manualFlag, 'cellular=on', ...checked);
  const manualTrust = resFixture('device', 'verify-developer', 'iphone8', ...context, ...app);
  assert.equal(manualTrust.status, 0, manualTrust.stderr);
  assert.match(manualTrust.stderr, /radio\/network readiness unverified/);
  const oldAt = new Date(Date.now() - 65_000).toISOString();
  fs.appendFileSync(legacyJournal, JSON.stringify({ event: 'radio-observation', device: 'iphone8', at: oldAt, observedAt: oldAt,
    source: 'test-app', leaseGeneration: legacyInfo.leaseGeneration, fields: { airplane: false, wifi: false, cellular: false,
      networkReachable: false } }) + '\n');
  // Age the existing same-lease evidence as well; only a manual reading remains fresh.
  const oldRows = radioJournal(legacyJournal).map(row => ({ ...row, at: oldAt, ...(row.observedAt && { observedAt: oldAt }) }));
  fs.writeFileSync(legacyJournal, oldRows.map(row => JSON.stringify(row)).join('\n') + '\n');
  pass('safe-state', 'iphone8', manualFlag, 'airplane=off,wifi=on,cellular=on', ...checked);
  assert.equal(legacyRadio().warnings, undefined);
  for (const [verb, args] of [['verify-developer', app], ['install', [...app, '--artifact', packageDir, '--sha256', appPin]]]) {
    const result = resFixture('device', verb, 'iphone8', ...context, ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /radio\/network readiness unverified; last known offline state \(\d+s ago\): the phone reports no network path/);
  }

  lease('s21');
  assert.match(blocked('MANUAL_READBACK_UNAVAILABLE', 'safe-state', 's21', ...online).stderr, /use --observe/);
  lease('iphone11');
  blocked('DEVICE_UNSUPPORTED', 'verify-wake-helper', 'iphone11', ...app);
  assert.match(blocked('MANUAL_READBACK_UNAVAILABLE', 'safe-state', 'iphone11', ...online).stderr, /use --observe/);

  const beforeOwnedIos = calls().length;
  const isCoreLaunch = row => row.tool === 'xcrun' && row.args[3] === 'launch';
  blocked('USAGE', 'open-url', 'iphone11', ...ownedUrlArgs, '--dvt-url-argument');
  blocked('OWNER_UNVERIFIED', 'open-url', 'iphone11', ...ownedUrlArgs);
  register('iphone11');
  blocked('URL_SCHEME_UNVERIFIED', 'open-url', 'iphone11', ...ownedUrlArgs);
  for (const url of ['intent://control/#Intent;package=com.example.unrelated;end', 'fixture://control/with space',
    'fixture:', 'fixture://operator@example.test/control', 'file:///etc/fixture']) {
    blocked('USAGE', 'open-url', 'iphone11', ...app, '--url', url);
  }
  assert.ok(!calls().slice(beforeOwnedIos).some(isCoreLaunch));
  update({ iosURLTypes: [{ CFBundleURLSchemes: ['Fixture'] }] });
  const declaredIos = pass('open-url', 'iphone11', ...ownedUrlArgs);
  assert.deepEqual(declaredIos.pids, [200]);
  assert.equal(declaredIos.foreground, 'UNVERIFIED');
  const declaredLaunch = calls().slice(beforeOwnedIos).filter(isCoreLaunch);
  assert.equal(declaredLaunch.length, 1);
  assert.deepEqual(declaredLaunch[0].args.slice(-4), ['--activate', '--payload-url', controlUrl, bundle]);
  const schemeClaim = resFixture('device-app', 'claim', '--device', 'iphone11', ...context, ...app,
    '--version', '1.0/1', '--url-scheme', 'Fixture-Alt');
  assert.equal(schemeClaim.status, 0, schemeClaim.stderr);
  const beforeRegisteredIos = calls().length;
  const registeredUrl = 'fixture-alt:background';
  assert.equal(pass('open-url', 'iphone11', ...app, '--url', registeredUrl).bundle, bundle);
  const registeredDispatch = calls().slice(beforeRegisteredIos);
  assert.ok(!registeredDispatch.some(row => row.tool === 'pymobiledevice3' && row.args[1] === 'query'));
  assert.deepEqual(registeredDispatch.find(isCoreLaunch).args.slice(-3), ['--payload-url', registeredUrl, bundle]);
  update({ dropUrlPid: true });
  blocked('LAUNCH_UNVERIFIED', 'open-url', 'iphone11', ...app, '--url', registeredUrl);
  update({ iosURLTypes: undefined, dropUrlPid: undefined });
  register('iphone11');
  assert.equal(pass('preflight', 'iphone11', ...app, '--thermal').thermal.state, 0);
  update({ thermal: 'Serious' });
  blocked('THERMAL_GATE', 'preflight', 'iphone11', ...app, '--thermal');
  assert.equal(pass('ensure-unlocked', 'iphone11').locked, false);
  update({ iOSMode: 'verify' });
  blocked('VERIFY_APP', 'verify-developer', 'iphone11', ...app);
  const trusted = blocked('NEEDS_HUMAN', 'verify-developer', 'iphone11', ...app, '--manual');
  assert.match(trusted.stderr, /ppq\.apple\.com/);
  assert.equal(JSON.parse(trusted.stdout).details.observed, 'VERIFY_APP');
  update({ iOSMode: 'generic' });
  blocked('COREDEVICE_10002', 'launch', 'iphone11', ...app);
  update({ iOSMode: 'contention', dropRead: true });
  const iosBefore = calls().length;
  pass('launch', 'iphone11', ...app, '--env', 'FIXTURE=typed', '--arg', '--run', '--out', path.join(dir, 'core-stderr.log'));
  const retried = calls().slice(iosBefore);
  const coreLaunches = retried.filter(row => row.tool === 'xcrun' && row.args[3] === 'launch');
  assert.equal(coreLaunches.length, 2);
  assert.ok(coreLaunches[1].at - coreLaunches[0].at >= 2400);
  assert.equal(retried.filter(row => row.args[3] === 'apps').length, 2);
  const runner = 'com.example.RadioWDA.xctrunner', radioRegistry = path.join(dir, 'device-apps.json');
  function radioRunner(enabled) {
    const registry = JSON.parse(fs.readFileSync(radioRegistry));
    if (enabled) registry.devices.iphone11[runner] = { project: 'other', task, name: 'Fixture WDA', version: '1.0/1', at: 1 };
    else delete registry.devices.iphone11[runner];
    fs.writeFileSync(radioRegistry, JSON.stringify(registry));
    update({ wdaBundle: enabled ? runner : undefined, wdaRunnerPid: enabled ? 201 : 0 });
  }
  radioRunner(true);
  const wdaArgs = ['--wda-bundle', runner, '--wda-name', 'Fixture WDA', '--wda-session', 'FWDA'];
  const iosInstallArgs = [...app, '--artifact', packageDir, '--sha256', appPin];
  const preset = ['--preset', 'webview-silent', ...wdaArgs];
  const journalFile = path.join(dir, 'notes', 'iphone11.radio.jsonl');
  const journal = () => radioJournal(journalFile);
  const ageJournal = () => {
    const rows = journal().map(row => {
      for (const key of ['at', 'observedAt']) if (row[key]) row[key] = new Date(Date.parse(row[key]) - 65_000).toISOString();
      return JSON.stringify(row);
    });
    fs.writeFileSync(journalFile, rows.join('\n') + '\n');
  };
  const iosCommand = (verb, ...args) => resFixture('device', verb, 'iphone11', ...context, ...args, ...(['launch', 'verify-developer'].includes(verb) ? ['--no-auto-alerts'] : []));
  const reminded = (kind, verb, ...args) => {
    const result = iosCommand(verb, ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.trim().split('\n').filter(line => kind.test(line)).length, 1, result.stderr);
    return JSON.parse(result.stdout);
  };
  const observation = path.join(dir, 'observed.json');
  const observe = (fields, timestamp = new Date().toISOString()) => {
    const { leaseStart, leaseGeneration } = pass('info', 'iphone11');
    fs.writeFileSync(observation, JSON.stringify({ device: 'iphone11', project, task, leaseStart,
      leaseGeneration, observedAt: timestamp, source: 'test-app', fields }));
    return ['--observe', observation];
  };
  // Recording the run-start state never makes it the return target.
  update({ airplane: true, wifi: false, bluetooth: true, iosDeveloperSigned: true, candidateDeveloperSigned: true,
    iosURLTypes: [{ CFBundleURLSchemes: ['Fixture'] }] });
  const snapshot = path.join(dir, 'wda-snapshot.json');
  const offline = pass('safe-state', 'iphone11', '--snapshot', snapshot, ...wdaArgs);
  assert.equal(offline.warnings[0].kind, 'RADIO_BASELINE_MISMATCH');
  assert.deepEqual(offline.warnings[0].fields.map(row => [row.field, row.observed, row.expected]),
    [['airplane', true, false], ['wifi', false, true]]);
  const snapNote = journal().find(row => row.event === 'radio-baseline-mismatch' && row.phase === 'snapshot');
  assert.deepEqual([snapNote.device, snapNote.owner, snapNote.project, snapNote.task, snapNote.leaseGeneration],
    ['iphone11', context[1], project, task, offline.leaseGeneration]);
  assert.ok(snapNote.at && snapNote.observedAt);
  assert.equal(pass('info', 'iphone11').radio.warnings[0].kind, 'RADIO_BASELINE_MISMATCH');
  assert.match(resFixture('status', 'iphone11').stderr, /RADIO_BASELINE_MISMATCH/);
  const savedLegacyJournal = path.join(dir, 'legacy-radio.saved');
  fs.renameSync(legacyJournal, savedLegacyJournal);
  fs.mkdirSync(legacyJournal); // A journal error for the first phone must not hide the next one.
  try {
    const allStatus = resFixture('status');
    assert.equal(allStatus.status, 0, allStatus.stderr);
    assert.match(allStatus.stderr, /iphone8: RADIO_JOURNAL_UNVERIFIED/);
    assert.match(allStatus.stderr, /iphone11: RADIO_BASELINE_MISMATCH/);
  } finally {
    fs.rmdirSync(legacyJournal);
    fs.renameSync(savedLegacyJournal, legacyJournal);
  }
  radioRunner(false); // unavailable readback still reports UNVERIFIED
  const unsafe = receipt(blocked('RADIO_UNVERIFIED', 'safe-state', 'iphone11', '--restore', snapshot));
  assert.deepEqual(unsafe.warnings[0].fields, ['airplane', 'wifi']);
  assert.deepEqual(pass('info', 'iphone11').radio.warnings.map(row => row.kind), ['RADIO_BASELINE_MISMATCH', 'RADIO_UNVERIFIED']);
  assert.equal(unsafe.comparison.airplane.status, 'UNVERIFIED');
  assert.deepEqual(unsafe.radioRestoreExpected, { airplane: false, wifi: true });
  assert.equal(unsafe.restoredTo, undefined);
  const beforeTrustGate = calls().length;
  assert.equal(reminded(/iOS developer trust needs a network/, 'preflight', ...app,
    ...observe({ networkReachable: true })).ready, true);
  blocked('IOS_TRUST_NEEDS_NETWORK', 'verify-developer', 'iphone11', ...app);
  blocked('IOS_TRUST_NEEDS_NETWORK', 'install', 'iphone11', ...iosInstallArgs);
  blocked('USAGE', 'verify-developer', 'iphone11', ...app, '--offline-ok', 'not a trust override');
  blocked('USAGE', 'install', 'iphone11', ...iosInstallArgs, '--offline-ok', 'not a trust override');
  blocked('USAGE', 'launch', 'iphone11', ...app, '--offline-ok', '   ');
  for (const [verb, args] of [['launch', app], ['wake', app], ['open-url', ownedUrlArgs]]) {
    blocked('IOS_OFFLINE_UNEXPLAINED', verb, 'iphone11', ...args);
  }
  ageJournal();
  assert.ok(pass('info', 'iphone11').radio.warnings[0].fields.every(field => field.ageSeconds >= 60));
  blocked('IOS_OFFLINE_UNEXPLAINED', 'launch', 'iphone11', ...app);
  assert.ok(!calls().slice(beforeTrustGate).some(row => isCoreLaunch(row) || row.args[2] === 'install' || row.args[3] === 'terminate'));
  reminded(/last known offline state \(\d+s ago\): Airplane Mode is ON/, 'verify-developer', ...app);
  reminded(/last known offline state \(\d+s ago\): Airplane Mode is ON/, 'install', ...iosInstallArgs);
  for (const [verb, args] of [['launch', app], ['wake', app], ['open-url', ownedUrlArgs]]) {
    reminded(/proceeding offline as requested/, verb, ...args, '--offline-ok', `Fixture offline ${verb}`);
  }
  assert.deepEqual(journal().filter(row => row.event === 'radio-offline-override').map(row => [row.action, row.reason, row.leaseGeneration]),
    ['launch', 'wake', 'open-url'].map(verb => [verb, `Fixture offline ${verb}`, offline.leaseGeneration]));
  blocked('IOS_OFFLINE_UNEXPLAINED', 'launch', 'iphone11', ...app); // Overrides are per command.
  fs.appendFileSync(journalFile, '{bad line}\nnull\n{"interrupted":');
  assert.equal(pass('info', 'iphone11').radio.warnings[0].kind, 'RADIO_BASELINE_MISMATCH');
  update({ connectedWifiLabel: 'Fixture Saved Network' });
  radioRunner(true);
  const wda = pass('safe-state', 'iphone11', '--restore', snapshot);
  assert.equal(journal().find(row => row.event === 'radio-change-intent').reason, 'restore declared baseline');
  assert.equal(pass('info', 'iphone11').radio.warnings, undefined);
  assert.deepEqual([wda.fields.airplane, wda.fields.wifi, wda.fields.bluetooth], [false, true, true]);
  assert.deepEqual(wda.restoredTo, { airplane: false, wifi: true });
  assert.equal(wda.comparison.volume.status, 'VERIFIED');
  assert.deepEqual(pass('info', 'iphone11').radio.pending, []);
  assert.ok(!JSON.stringify(journal()).includes('Fixture Saved Network'));

  // A confirmed absent path is a separate reason; positive Wi-Fi toggles alone are not reachability evidence.
  reminded(/no network path/, 'preflight', ...app, ...observe({ airplane: false, wifi: true, networkReachable: false }));
  assert.match(blocked('IOS_TRUST_NEEDS_NETWORK', 'verify-developer', 'iphone11', ...app).stderr, /no network path/);
  assert.match(blocked('IOS_OFFLINE_UNEXPLAINED', 'launch', 'iphone11', ...app).stderr, /no network path/);
  assert.equal(pass('preflight', 'iphone11', ...app,
    ...observe({ airplane: false, wifi: true, networkReachable: true })).ready, true);
  const onlineObservation = fs.readFileSync(observation, 'utf8');
  const temporary = pass('safe-state', 'iphone11', ...preset, '--reason', 'Silent fixture trial');
  assert.deepEqual(temporary.changed, ['airplane', 'wifi']);
  const [pending] = pass('info', 'iphone11').radio.pending;
  assert.equal(pending.reason, 'Silent fixture trial');
  assert.deepEqual(pending.plannedRestore, { airplane: false, wifi: true, bluetooth: true });
  assert.match(resFixture('status', 'iphone11').stderr, /radio restore pending.*Silent fixture trial/);
  fs.writeFileSync(observation, onlineObservation);
  blocked('OBSERVATION_UNVERIFIED', 'safe-state', 'iphone11', '--observe', observation);

  blocked('IOS_TRUST_NEEDS_NETWORK', 'verify-developer', 'iphone11', ...app);
  blocked('IOS_TRUST_NEEDS_NETWORK', 'install', 'iphone11', ...iosInstallArgs);
  reminded(/intentional offline radio change/, 'launch', ...app);
  ageJournal();
  for (const [verb, args] of [['launch', app], ['wake', app], ['open-url', ownedUrlArgs]]) {
    reminded(/intentional offline radio change/, verb, ...args);
  }

  const finalState = path.join(dir, 'final-state.json');
  // A partial readback does not refresh or erase the known airplane/Wi-Fi mismatch.
  const finalReadback = pass('safe-state', 'iphone11', ...observe({ bluetooth: true, volume: 0, networkReachable: false }), '--receipt', finalState);
  ageJournal();
  finalReadback.observedAt = new Date(Date.parse(finalReadback.observedAt) - 65_000).toISOString();
  fs.writeFileSync(finalState, JSON.stringify(finalReadback));
  const handBack = iosCommand('hand-back', ...app, '--state-receipt', finalState, '--receipt', path.join(dir, 'returned.json'));
  assert.equal(handBack.status, 0, handBack.stderr);
  assert.match(handBack.stderr, /RADIO_BASELINE_MISMATCH/);
  assert.match(handBack.stderr, /radio restore pending.*Silent fixture trial/);
  const released = JSON.parse(handBack.stdout);
  assert.equal(released.lease, 'free');
  assert.ok(released.radioObservation.ageSeconds >= 60);
  assert.equal(released.radioWarnings[0].kind, 'RADIO_BASELINE_MISMATCH');
  assert.ok(released.radioWarnings[0].fields.every(field => field.ageSeconds >= 60));
  assert.equal(released.radioPending[0].change, pending.change);
  const returned = journal().find(row => row.event === 'radio-baseline-mismatch' && row.phase === 'return');
  assert.equal(returned.owner, context[1]);
  assert.equal(returned.task, task);
  assert.deepEqual(returned.observed, { airplane: true, wifi: false });
  const taken = resFixture('take', 'iphone11', ...context, '--for', 'Fixture lease', '--offline', '--pid', String(process.pid));
  assert.equal(taken.status, 0, taken.stderr);
  assert.match(taken.stderr, /RADIO_BASELINE_MISMATCH/);
  assert.match(taken.stderr, /last known: Airplane Mode \d+s ago/);
  assert.match(resFixture('status', 'iphone11').stderr, /RADIO_BASELINE_MISMATCH/);
  blocked('BASELINE_UNVERIFIED', 'safe-state', 'iphone11', '--restore', snapshot, ...wdaArgs);
  blocked('IOS_OFFLINE_UNEXPLAINED', 'launch', 'iphone11', ...app); // Another lease's intent cannot authorize even the same holder.
  reminded(/last known offline state \(\d+s ago\): Airplane Mode is ON/, 'verify-developer', ...app);
  radioRunner(false);
  pass('safe-state', 'iphone11', ...observe({ airplane: false }));
  reminded(/last known offline state \(\d+s ago\): the phone reports no network path/, 'verify-developer', ...app);
  assert.match(blocked('IOS_OFFLINE_UNEXPLAINED', 'launch', 'iphone11', ...app).stderr, /no network path/);
  update({ iosDeveloperSigned: false, candidateDeveloperSigned: false });
  assert.ok(pass('launch', 'iphone11', ...app).pids.length, 'distribution-signed launch is not gated');
  update({ iosDeveloperSigned: true, candidateDeveloperSigned: true });
  pass('safe-state', 'iphone11', ...observe({ airplane: false, wifi: true, bluetooth: true, networkReachable: true }));
  assert.equal(pass('info', 'iphone11').radio.warnings, undefined);
  assert.deepEqual(pass('info', 'iphone11').radio.pending, []);
  assert.ok(pass('launch', 'iphone11', ...app).pids.length);

  const previous = fs.readFileSync(journalFile, 'utf8');
  fs.writeFileSync(journalFile, 'x'.repeat(2 * 1024 * 1024) + '\n' + previous);
  const limited = pass('info', 'iphone11').radio;
  assert.equal(limited.warnings[0].kind, 'RADIO_JOURNAL_UNVERIFIED');
  assert.equal(limited.observation.fields.airplane, false);
  const directReturn = resFixture('return', 'iphone11', '--by', context[1]);
  assert.equal(directReturn.status, 0, directReturn.stderr);
  assert.doesNotMatch(directReturn.stderr, /RADIO_BASELINE_MISMATCH/);
  blocked('LEASE_REQUIRED', 'info', 'iphone11');

  console.log('device-kit ios scenarios passed');
});
