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
  const journal = () => fs.readFileSync(journalFile, 'utf8').trim().split('\n').flatMap(line => {
    try {
      const row = JSON.parse(line);
      return row?.event ? [row] : [];
    } catch { return []; }
  });
  const ageJournal = () => {
    const rows = journal().map(row => {
      for (const key of ['at', 'observedAt']) if (row[key]) row[key] = new Date(Date.parse(row[key]) - 65_000).toISOString();
      return JSON.stringify(row);
    });
    fs.writeFileSync(journalFile, rows.join('\n') + '\n');
  };
  const receipt = result => JSON.parse(result.stdout).details;
  const resFixture = (...args) => spawnSync(res, args, { env, encoding: 'utf8' });
  const iosCommand = (verb, ...args) => resFixture('device', verb, 'iphone11', ...context, ...args);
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
  const unsafe = receipt(blocked('RADIO_BASELINE_MISMATCH', 'safe-state', 'iphone11', '--restore', snapshot));
  assert.match(unsafe.warnings[0].fields[0].manual, /Airplane Mode: set to OFF/);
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
  reminded(/radio\/network readiness unverified/, 'verify-developer', ...app);
  for (const [verb, args] of [['launch', app], ['wake', app], ['open-url', ownedUrlArgs]]) {
    reminded(/proceeding offline as requested/, verb, ...args, '--offline-ok', `Fixture offline ${verb}`);
  }
  assert.deepEqual(journal().filter(row => row.event === 'radio-offline-override').map(row => [row.action, row.reason, row.leaseGeneration]),
    ['launch', 'wake', 'open-url'].map(verb => [verb, `Fixture offline ${verb}`, offline.leaseGeneration]));
  blocked('IOS_OFFLINE_UNEXPLAINED', 'launch', 'iphone11', ...app); // Overrides are per command.
  fs.appendFileSync(journalFile, '{bad line}\nnull\n{"interrupted":');
  assert.equal(pass('info', 'iphone11').radio.warnings[0].kind, 'RADIO_BASELINE_MISMATCH');
  update({ connectedWifiLabel: 'Fixture Saved Network' });
  const wda = pass('safe-state', 'iphone11', '--restore', snapshot, ...wdaArgs);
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
  const finalReadback = pass('safe-state', 'iphone11', ...observe({ bluetooth: true, volume: 0 }), '--receipt', finalState);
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
  reminded(/radio\/network readiness unverified/, 'verify-developer', ...app);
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
