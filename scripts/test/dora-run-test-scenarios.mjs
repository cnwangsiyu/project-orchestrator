import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { doraRunTest, tapOptions } from '../res/dora-run-test.mjs';
import { stageApk } from '../res/dora-project.mjs';
import { createHash } from 'node:crypto';
import { DoraError } from '../res/dora-common.mjs';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dora-run-test-')));
const base = ['--by', 'fixture', '--project', 'project', '--task', 'task', '--artifact', '/fixture.apk'];
const metadata = { bundle: 'org.example.fixture', name: 'Fixture', sha256: 'a'.repeat(64) };
try {
  const apk = path.join(dir, 'fixture.apk'), bytes = Buffer.from('fixture APK bytes');
  fs.writeFileSync(apk, bytes);
  const pin = createHash('sha256').update(bytes).digest('hex');
  const staged = await stageApk(apk, undefined, async () => metadata);
  assert.equal(staged.sha256, pin);
  staged.dispose();
  await assert.rejects(stageApk(apk, 'b'.repeat(64), async () => metadata), /expected SHA-256/);
  assert.deepEqual(tapOptions('12,30'), { x: '12', y: '30' });
  assert.deepEqual(tapOptions('text:Start'), { 'element-text': 'Start' });
  assert.throws(() => tapOptions('12'), /--tap/);
  const simulate = async (args, failureAt, id = 'dora-android', exception = false, respond = () => {}) => {
    const trace = [], received = [], selectors = [], links = [];
    const result = await doraRunTest(id, args, { dir, root: dir, inspect: async () => metadata,
      leaseCli: async (verb, leaseArgs, { operate }) => {
        assert.equal(verb, 'dora-lease');
        assert(!leaseArgs.includes('--approved-card'));
        assert(!leaseArgs.includes('--sha256'));
        const idc = leaseArgs.indexOf('--idc');
        if (idc >= 0) selectors.push(...leaseArgs.slice(idc, idc + 2));
        trace.push('occupy');
        let status = 'PASS', failure;
        try {
          await operate(async (action, opts, urls) => {
            assert.equal(opts.bundle, metadata.bundle);
            const forwarded = id === 'dora-android' && (action === 'install' || exception && ['launch', 'cold-start', 'region'].includes(action))
              && args.includes('--approved-card') ? args[args.indexOf('--approved-card') + 1] : undefined;
            assert.equal(opts['approved-card'], forwarded);
            trace.push(action);
            received.push(opts);
            if (urls) links.push(urls);
            if (action === failureAt) throw new DoraError('fixture action failed');
            return respond(action, opts) ?? { status: 'PASS', ...(action === 'region' && { bundle: opts.bundle, verdict: 'MISMATCH', expectedRegion: opts['expect-region'], fields: {} }), ...(action === 'record' && { out: opts.out }),
              ...(exception && action === 'install' && { markerException: forwarded }) };
          }, {});
        } catch (error) { status = 'FAILED'; failure = error.message; }
        finally { trace.push('uninstall', 'release', 'readback'); }
        return { status, failure, ...(id === 'dora-ios' && { idc: 'fixture' }), cleanup: { packages: 'all absent', release: 'generation absent' } };
      } });
    return { trace, result, received, selectors, links };
  };
  const success = await simulate([...base, '--approved-card', 'obsolete-card', '--tap', '5,6',
    '--screenshot', path.join(dir, 's.png'), '--record', '5']);
  assert.equal(success.result.status, 'PASS');
  const androidActions = ['install', 'launch', 'tap', 'screenshot', 'record', 'terminate'];
  assert.deepEqual(success.trace, ['occupy', ...androidActions, 'uninstall', 'release', 'readback']);
  const exceptionArgs = [...base, '--approved-card', 'fixture-marker-exception'];
  const logOut = path.join(dir, 'start.log'), anrOut = path.join(dir, 'start.anr.txt');
  const ownedLog = await simulate([...base, '--log-out', logOut, '--observe-seconds', '0']);
  assert.equal(ownedLog.result.status, 'PASS');
  assert.deepEqual(ownedLog.trace, ['occupy', 'install', 'launch', 'terminate', 'uninstall', 'release', 'readback']);
  assert.deepEqual(ownedLog.received[1], { bundle: metadata.bundle, 'log-out': logOut, 'observe-seconds': '0' });
  await assert.rejects(simulate([...base, '--anr-out', anrOut]), /ANR evidence requires an Android marker exception card/);
  const deniedAnr = await simulate([...exceptionArgs, '--anr-out', anrOut]);
  assert.deepEqual(deniedAnr.trace, ['occupy', 'install', 'uninstall', 'release', 'readback']);
  const excepted = await simulate([...exceptionArgs, '--log-out', logOut, '--anr-out', anrOut, '--observe-seconds', '20'], undefined, 'dora-android', true);
  assert.equal(excepted.result.actions[0].markerException, exceptionArgs.at(-1));
  assert.deepEqual(excepted.received[1], { bundle: metadata.bundle, 'approved-card': exceptionArgs.at(-1),
    'log-out': logOut, 'anr-out': anrOut, 'observe-seconds': '20' });
  assert.deepEqual(excepted.trace, ['occupy', 'install', 'launch', 'uninstall', 'release', 'readback']);
  const noInput = await simulate([...exceptionArgs, '--tap', '5,6'], undefined, 'dora-android', true);
  assert.match(noInput.result.failure, /allows only install and launch/);
  assert.deepEqual(noInput.trace, ['occupy', 'install', 'uninstall', 'release', 'readback']);
  const coldArgs = ['--cold-starts', '10', '--observe-seconds', '0'];
  const cold = await simulate([...exceptionArgs, ...coldArgs, '--url', 'fixture://one', '--url', 'fixture://two'], undefined, 'dora-android', true);
  assert.deepEqual(cold.trace, ['occupy', 'install', ...Array(10).fill('cold-start'), 'uninstall', 'release', 'readback']);
  assert.deepEqual(cold.result.actions.slice(1).map(action => action.iteration), Array.from({ length: 10 }, (_, i) => i + 1));
  assert.equal(new Set(cold.received.slice(1).map(options => options.out)).size, 10);
  assert.deepEqual(cold.links, Array(10).fill(['fixture://one', 'fixture://two']));
  const coldFailure = await simulate([...base, ...coldArgs], 'cold-start');
  assert.deepEqual(coldFailure.trace, ['occupy', 'install', 'cold-start', 'uninstall', 'release', 'readback']);
  assert.equal(coldFailure.result.failedStep, 'cold-start');
  assert.equal(coldFailure.result.failedIteration, 1);
  for (const args of [['--cold-starts', '11', '--observe-seconds', '0'], ['--cold-starts', '0'],
    ['--cold-starts', '2'], ['--cold-starts', '2', '--observe-seconds', '61']]) {
    await assert.rejects(simulate([...base, ...args]), /1\.\.10 launches/);
  }
  await assert.rejects(simulate([...base, '--url', 'fixture://one']), /requires --cold-starts/);
  await assert.rejects(simulate([...base, ...coldArgs, '--url', 'intent://invalid']), /non-login app URL/);
  await assert.rejects(simulate([...base, ...coldArgs, '--tap', '5,6']), /read-only evidence/);
  await assert.rejects(simulate([...base, ...coldArgs, '--screenshot', path.join(dir, 's.png')]), /read-only evidence/);
  await assert.rejects(simulate([...base.slice(0, -1), '/fixture.ipa', ...coldArgs], undefined, 'dora-ios'), /Dora Android/);
  for (const action of androidActions) {
    const failed = await simulate([...base, '--tap', 'id:start', '--screenshot', path.join(dir, 's.png'), '--record', '5'], action);
    assert.equal(failed.result.failedStep, action);
    assert.equal(failed.result.status, 'FAILED');
    assert.deepEqual(failed.trace.slice(-3), ['uninstall', 'release', 'readback']);
    assert.equal(failed.result.actions.length, androidActions.indexOf(action));
  }
  const reference = ['--coverage-reference', '/approved.apk', '--coverage-reference-sha', 'c'.repeat(64)];
  const matching = await simulate([...base, ...reference]);
  assert.equal(matching.result.status, 'PASS');
  assert.equal(matching.received[0]['coverage-reference'], '/approved.apk');
  assert.equal(matching.received[0]['coverage-reference-sha'], reference.at(-1));
  assert(matching.received.slice(1).every(opts => !Object.hasOwn(opts, 'coverage-reference')));
  await assert.rejects(simulate([...base, ...reference.slice(0, 2)]), /coverage requires/);
  await assert.rejects(simulate([...base, ...reference.slice(2)]), /coverage requires/);
  await assert.rejects(simulate([...base, ...reference.slice(0, -1), 'bad-sha']), /coverage requires/);
  await assert.rejects(simulate([...base.slice(0, -1), '/fixture.ipa', ...reference], undefined, 'dora-ios'), /Android only/);
  const iosBase = [...base.slice(0, -1), '/fixture.ipa'];
  const ios = await simulate([...iosBase, '--idc', 'fixture'], undefined, 'dora-ios');
  assert.deepEqual(ios.received[0], { bundle: metadata.bundle, artifact: '/fixture.ipa', sha256: metadata.sha256 });
  const urlFile = path.join(dir, 'ipa-url'), urlReceipt = path.join(dir, 'ipa-proof.json');
  const urlArgs = ['--url-file', urlFile, '--url-receipt', urlReceipt];
  await assert.rejects(simulate([...base, ...urlArgs]), /Dora iOS only/);
  for (const bad of [urlArgs.slice(0, 2), urlArgs.slice(2), ['--transport', 'edge'], [...urlArgs, '--transport', 'unknown']]) {
    await assert.rejects(simulate([...iosBase, ...bad], undefined, 'dora-ios'), /Dora (?:install transport|URL install) requires/);
  }
  assert.deepEqual(ios.selectors, ['--idc', 'fixture']);
  assert.equal(ios.result.idc, 'fixture');
  assert.equal((await simulate([...base, '--prefer-idc', 'fixture'])).result.status, 'PASS');
  assert.deepEqual((await simulate([...base, '--idc', 'fixture'])).selectors, ['--idc', 'fixture']);
  assert.deepEqual(ios.trace, ['occupy', 'install', 'launch', 'get-current-app', 'uninstall', 'release', 'readback']);
  const iosArgs = [...base.slice(0, -1), '/fixture.ipa'];
  const observedIos = await simulate([...iosArgs, '--observe-seconds', '30', '--tap', '5,6'], undefined, 'dora-ios');
  assert.equal(observedIos.result.status, 'PASS');
  assert.equal(observedIos.received[1]['observe-seconds'], '30');
  assert.deepEqual(observedIos.trace, ['occupy', 'install', 'launch', 'get-current-app', 'tap', 'alert', 'uninstall', 'release', 'readback']);
  assert.deepEqual(observedIos.received[4], { bundle: metadata.bundle, accept: 'true', 'observe-seconds': '30' });
  const failedTapIos = await simulate([...iosArgs, '--observe-seconds', '30', '--tap', '5,6'], 'tap', 'dora-ios');
  assert(!failedTapIos.trace.includes('alert'));
  for (const seconds of ['0', '301', 'bad']) await assert.rejects(simulate([...iosArgs, '--observe-seconds', seconds], undefined, 'dora-ios'), /1..300/);
  const iosRegion = await simulate([...base.slice(0, -1), '/fixture.ipa', '--region-check', '--expect-region', 'sg'], undefined, 'dora-ios');
  assert.deepEqual(iosRegion.trace, ['occupy', 'install', 'launch', 'region', 'get-current-app', 'uninstall', 'release', 'readback']);
  assert.equal(iosRegion.received[1]['region-check'], true);
  assert.equal(iosRegion.result.region.expectedRegion, 'SG');
  assert.equal(iosRegion.result.status, 'PASS');
  const retryArgs = [...base.slice(0, -1), '/fixture.ipa', '--region-check', '--expect-region', 'SG'];
  const regionFlow = (first, { stopVerified = true, unattended = true, retryRegion = { loggedIn: true, accountRegion: 'SG' } } = {}) => {
    let last;
    return (action, opts) => {
      if (action === 'install') return { install: { unattendedMarker: unattended && 'TTK_UNATTENDED_TEST' } };
      if (action === 'launch') {
        last = opts['region-retry'] ? retryRegion : first.capture?.markers?.region;
        return opts['region-retry'] ? { capture: { status: 'PARTIAL', markers: { region: last } }, alerts: first.alerts } : first;
      }
      if (action === 'terminate') return { running: stopVerified ? false : true };
      if (action === 'region') {
        assert.equal(opts['launch-only'], true);
        return { bundle: opts.bundle, expectedRegion: opts['expect-region'], verdict: last?.loggedIn ? 'MATCH' : 'UNVERIFIED', fields: last };
      }
    };
  };
  const signedOut = { capture: { status: 'PARTIAL', markers: { region: { loggedIn: false } } },
    alerts: [{ permission: 'local-network', clearance: 'UNVERIFIED' }] };
  const retryTrace = ['occupy', 'install', 'launch', 'terminate', 'launch', 'region', 'get-current-app', 'uninstall', 'release', 'readback'];
  const recovered = await simulate(retryArgs, undefined, 'dora-ios', false, regionFlow(signedOut));
  assert.deepEqual(recovered.trace, retryTrace);
  assert.equal(recovered.received[3]['region-retry'], true);
  assert.equal(recovered.result.actions[1].capture.markers.region.loggedIn, false);
  assert.equal(recovered.result.region.verdict, 'MATCH');
  const stillSignedOut = await simulate(retryArgs, undefined, 'dora-ios', false, regionFlow(signedOut, { retryRegion: { loggedIn: false } }));
  assert.deepEqual(stillSignedOut.trace, retryTrace);
  assert.equal(stillSignedOut.result.region.verdict, 'UNVERIFIED');
  for (const respond of [regionFlow({ ...signedOut, alerts: [{ permission: 'camera' }] }),
    regionFlow({ ...signedOut, capture: { status: 'UNVERIFIED' } }),
    regionFlow({ ...signedOut, capture: { markers: { region: { loggedIn: true, accountRegion: 'SG' } } } }),
    regionFlow(signedOut, { unattended: false })]) {
    const noRetry = await simulate(retryArgs, undefined, 'dora-ios', false, respond);
    assert.deepEqual(noRetry.trace, iosRegion.trace);
  }
  const failedStop = await simulate(retryArgs, undefined, 'dora-ios', false, regionFlow(signedOut, { stopVerified: false }));
  assert.deepEqual(failedStop.trace, ['occupy', 'install', 'launch', 'terminate', 'uninstall', 'release', 'readback']);
  assert.equal(failedStop.result.failedStep, 'terminate');
  assert.equal(failedStop.result.status, 'FAILED');
  assert.equal(failedStop.result.region, undefined);
  const androidRegion = await simulate([...exceptionArgs, '--region-check', '--expect-region', 'SG'], undefined, 'dora-android', true);
  assert.deepEqual(androidRegion.trace, ['occupy', 'install', 'launch', 'region', 'uninstall', 'release', 'readback']);
  assert.equal(androidRegion.result.region.verdict, 'MISMATCH');
  const coldRegion = await simulate([...base, '--region-check', '--cold-starts', '2', '--observe-seconds', '0']);
  assert.deepEqual(coldRegion.result.actions.filter(action => action.action === 'region').map(action => action.iteration), [1, 2]);
  const noLaunch = await simulate([...base, '--region-check'], 'launch');
  assert(!noLaunch.trace.includes('region'));
  await assert.rejects(simulate([...base, '--expect-region', 'SG']), /requires --region-check/);
  await assert.rejects(simulate([...base, '--region-check', '--expect-region', 'Singapore']), /two-letter/);
  const unsupported = await simulate([...base, '--record', '5'], undefined, 'dora-ios');
  assert.equal(unsupported.result.status, 'UNSUPPORTED');
  assert.deepEqual(unsupported.trace, []);
  await assert.rejects(simulate([...base, '--sdk', '34'], undefined, 'dora-ios'), /Android only/);
  await assert.rejects(simulate([...base, '--bundle', 'org.example.wrong']), /differs/);
  await assert.rejects(simulate([...base, '--record', '301']), /1..300/);
  console.log('Dora one-shot derivation, sequencing, failures and cleanup scenarios passed');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
