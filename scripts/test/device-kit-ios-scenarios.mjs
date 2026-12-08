import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({
  res, dir, env, context, app, bundle, label, project, task, update, calls, lease, pass, blocked,
  register, packageDir, sha256, appPin
}) => {
  update({ awake: true, locked: false });
  const controlUrl = 'fixture://control/props?count=3&label=first%20frame';
  const ownedUrlArgs = [...app, '--url', controlUrl];
  lease('iphone8');
  register('iphone8');
  assert.equal(pass('info', 'iphone8').observed, '16.7.10');
  const legacyImage = path.join(dir, 'legacy.png');
  update({ legacyBlack: true });
  const woken = pass('wake', 'iphone8', ...app, '--out', legacyImage);
  assert.equal(woken.capture.image, 'visible');
  assert.equal(woken.locked, 'UNVERIFIED');
  assert.ok(calls().some(row => row.tool === 'pymobiledevice3' && row.args[2] === 'launch'));
  assert.ok(calls().some(row => row.tool === 'xcrun' && row.args[3] === 'launch' && row.args.includes('FAKEIOS8')));
  assert.equal(pass('volume', 'iphone8').value, 'UNVERIFIED');
  assert.match(blocked('NEEDS_HUMAN', 'volume', 'iphone8', '--set', '0').stderr, /^needs human: /);
  const stderr = path.join(dir, 'legacy-stderr.log');
  assert.equal(pass('launch', 'iphone8', ...app, '--env', 'PCM_MODE=zero', '--arg', 'two words', '--out', stderr).pids[0], 120);
  assert.match(fs.readFileSync(stderr, 'utf8'), /legacy stderr receipt/);
  fs.appendFileSync(stderr, '\noutputVolume=0.25\n');
  assert.equal(pass('volume', 'iphone8', '--app-receipt', stderr).value, 0.25);
  pass('logs', 'iphone8', ...app, '--out', path.join(dir, 'legacy-syslog.log'));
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

  lease('iphone11');
  const beforeOwnedIos = calls().length;
  const isCoreLaunch = row => row.tool === 'xcrun' && row.args[3] === 'launch';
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
  const schemeClaim = spawnSync(res, ['device-app', 'claim', '--device', 'iphone11', ...context, ...app,
    '--version', '1.0/1', '--url-scheme', 'Fixture-Alt'], { env, encoding: 'utf8' });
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
  const wdaArgs = ['--wda-bundle', bundle, '--wda-name', label, '--wda-session', 'FWDA'];
  const iosInstallArgs = [...app, '--artifact', packageDir, '--sha256', appPin];
  const preset = ['--preset', 'webview-silent', ...wdaArgs];
  const journalFile = path.join(dir, 'notes', 'iphone11.radio.jsonl');
  const journal = () => fs.readFileSync(journalFile, 'utf8').trim().split('\n').map(JSON.parse);
  const receipt = result => JSON.parse(result.stdout).details;
  const resFixture = (...args) => spawnSync(res, args, { env, encoding: 'utf8' });
  const observation = path.join(dir, 'observed.json');
  const observe = (fields, timestamp = new Date().toISOString()) => {
    const { leaseStart, leaseGeneration } = pass('info', 'iphone11');
    fs.writeFileSync(observation, JSON.stringify({ device: 'iphone11', project, task, leaseStart,
      leaseGeneration, observedAt: timestamp, source: 'test-app', fields }));
    return ['--observe', observation];
  };
  // Recording the run-start state never makes it the return target.
  update({ airplane: true, wifi: false, bluetooth: true, iosDeveloperSigned: true, candidateDeveloperSigned: true });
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
  const unsafe = receipt(blocked('RADIO_BASELINE_MISMATCH', 'safe-state', 'iphone11', '--restore', snapshot));
  assert.match(unsafe.warnings[0].fields[0].manual, /Airplane Mode: set to OFF/);
  assert.equal(unsafe.comparison.airplane.status, 'UNVERIFIED');
  assert.deepEqual(unsafe.radioRestoreExpected, { airplane: false, wifi: true });
  assert.equal(unsafe.restoredTo, undefined);
  const beforeTrustGate = calls().length;
  blocked('IOS_TRUST_NEEDS_NETWORK', 'preflight', 'iphone11', ...app);
  blocked('IOS_TRUST_NEEDS_NETWORK', 'preflight', 'iphone11', ...app, ...observe({ networkReachable: true }));
  blocked('IOS_TRUST_NEEDS_NETWORK', 'launch', 'iphone11', ...app);
  blocked('IOS_TRUST_NEEDS_NETWORK', 'install', 'iphone11', ...iosInstallArgs);
  assert.ok(!calls().slice(beforeTrustGate).some(row => isCoreLaunch(row) || row.args[2] === 'install' || row.args[3] === 'terminate'));
  blocked('USAGE', 'safe-state', 'iphone11', '--restore', snapshot, ...wdaArgs);
  update({ connectedWifiLabel: 'Fixture Saved Network' });
  const wda = pass('safe-state', 'iphone11', '--restore', snapshot, ...wdaArgs, '--reason', 'Restore shared phone baseline');
  assert.deepEqual([wda.fields.airplane, wda.fields.wifi, wda.fields.bluetooth], [false, true, true]);
  assert.deepEqual(wda.restoredTo, { airplane: false, wifi: true });
  assert.equal(wda.comparison.volume.status, 'VERIFIED');
  assert.deepEqual(pass('info', 'iphone11').radio.pending, []);
  assert.ok(!JSON.stringify(journal()).includes('Fixture Saved Network'));

  // A confirmed absent path is a separate reason; positive Wi-Fi toggles alone are not reachability evidence.
  assert.match(blocked('IOS_TRUST_NEEDS_NETWORK', 'preflight', 'iphone11', ...app,
    ...observe({ airplane: false, wifi: true, networkReachable: false })).stderr, /no network path/);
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

  const finalState = path.join(dir, 'final-state.json');
  pass('safe-state', 'iphone11', ...observe({ airplane: true, wifi: false, bluetooth: true, volume: 0 }), '--receipt', finalState);
  const released = pass('hand-back', 'iphone11', ...app, '--state-receipt', finalState, '--receipt', path.join(dir, 'returned.json'));
  assert.equal(released.lease, 'free');
  assert.equal(released.radioWarnings[0].kind, 'RADIO_BASELINE_MISMATCH');
  const returned = journal().find(row => row.event === 'radio-baseline-mismatch' && row.phase === 'return');
  assert.equal(returned.owner, context[1]);
  assert.equal(returned.task, task);
  const taken = resFixture('device', 'take', 'iphone11', ...context, '--for', 'Fixture lease', '--offline', '--pid', String(process.pid));
  assert.equal(taken.status, 0, taken.stderr);
  assert.match(taken.stderr, /RADIO_BASELINE_MISMATCH/);
  blocked('BASELINE_UNVERIFIED', 'safe-state', 'iphone11', '--restore', snapshot, ...wdaArgs);
  const noEvidence = resFixture('device', 'launch', 'iphone11', ...context, ...app);
  assert.equal(noEvidence.status, 0, noEvidence.stderr);
  assert.match(noEvidence.stderr, /radio\/network readiness unverified/);
  pass('safe-state', 'iphone11', ...observe({ airplane: true, wifi: false, bluetooth: true }));
  update({ iosDeveloperSigned: false, candidateDeveloperSigned: false });
  assert.ok(pass('launch', 'iphone11', ...app).pids.length, 'distribution-signed launch is not gated');
  const directReturn = resFixture('device', 'return', 'iphone11', '--by', context[1]);
  assert.equal(directReturn.status, 0, directReturn.stderr);
  assert.match(directReturn.stderr, /RADIO_BASELINE_MISMATCH/);
  blocked('LEASE_REQUIRED', 'info', 'iphone11');

  console.log('device-kit ios scenarios passed');
});
