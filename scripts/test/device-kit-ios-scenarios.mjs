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
  const wdaFile = path.join(dir, 'wda-state.json');
  update({ airplane: false, wifi: true, bluetooth: false });
  const wda = pass('safe-state', 'iphone11', '--preset', 'webview-silent', '--wda-bundle', bundle,
    '--wda-name', label, '--wda-session', 'FWDA', '--receipt', wdaFile);
  assert.deepEqual(wda.changed, ['airplane', 'wifi', 'bluetooth']);
  assert.equal(wda.comparison.volume.status, 'VERIFIED');
  assert.deepEqual(pass('terminate', 'iphone11', ...app).pids, []);
  const observation = path.join(dir, 'observed.json');
  const info = pass('info', 'iphone11');
  assert.equal(info.profile.host, 'main-mini');
  fs.writeFileSync(observation, JSON.stringify({ device: 'iphone11', project, task, leaseStart: info.leaseStart,
    observedAt: new Date().toISOString(), source: 'approved-wda', fields: { airplane: true, wifi: false, bluetooth: true, volume: 0 } }));
  const finalState = path.join(dir, 'final-state.json');
  assert.equal(pass('safe-state', 'iphone11', '--preset', 'webview-silent', '--observe', observation,
    '--receipt', finalState).comparison.volume.status, 'VERIFIED');
  const released = pass('hand-back', 'iphone11', ...app, '--state-receipt', finalState, '--receipt', path.join(dir, 'returned.json'));
  assert.equal(released.lease, 'free');
  blocked('LEASE_REQUIRED', 'info', 'iphone11');

  console.log('device-kit ios scenarios passed');
});
