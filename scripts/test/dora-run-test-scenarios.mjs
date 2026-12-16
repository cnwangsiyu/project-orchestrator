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
  const simulate = async (args, failureAt, id = 'dora-android', exception = false) => {
    const trace = [], received = [], selectors = [];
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
          await operate(async (action, opts) => {
            assert.equal(opts.bundle, metadata.bundle);
            const forwarded = id === 'dora-android' && (action === 'install' || exception && action === 'launch')
              && args.includes('--approved-card') ? args[args.indexOf('--approved-card') + 1] : undefined;
            assert.equal(opts['approved-card'], forwarded);
            trace.push(action);
            received.push(opts);
            if (action === failureAt) throw new DoraError('fixture action failed');
            return { status: 'PASS', ...(action === 'record' && { out: opts.out }),
              ...(exception && action === 'install' && { markerException: forwarded }) };
          }, {});
        } catch (error) { status = 'FAILED'; failure = error.message; }
        finally { trace.push('uninstall', 'release', 'readback'); }
        return { status, failure, ...(id === 'dora-ios' && { idc: 'fixture' }), cleanup: { packages: 'all absent', release: 'generation absent' } };
      } });
    return { trace, result, received, selectors };
  };
  const success = await simulate([...base, '--approved-card', 'obsolete-card', '--tap', '5,6',
    '--screenshot', path.join(dir, 's.png'), '--record', '5']);
  assert.equal(success.result.status, 'PASS');
  const androidActions = ['install', 'launch', 'tap', 'screenshot', 'record', 'terminate'];
  assert.deepEqual(success.trace, ['occupy', ...androidActions, 'uninstall', 'release', 'readback']);
  const exceptionArgs = [...base, '--approved-card', 'fixture-marker-exception'];
  const logOut = path.join(dir, 'start.log'), anrOut = path.join(dir, 'start.anr.txt');
  const excepted = await simulate([...exceptionArgs, '--log-out', logOut, '--anr-out', anrOut, '--observe-seconds', '20'], undefined, 'dora-android', true);
  assert.equal(excepted.result.actions[0].markerException, exceptionArgs.at(-1));
  assert.deepEqual(excepted.received[1], { bundle: metadata.bundle, 'approved-card': exceptionArgs.at(-1),
    'log-out': logOut, 'anr-out': anrOut, 'observe-seconds': '20' });
  assert.deepEqual(excepted.trace, ['occupy', 'install', 'launch', 'uninstall', 'release', 'readback']);
  const noInput = await simulate([...exceptionArgs, '--tap', '5,6'], undefined, 'dora-android', true);
  assert.match(noInput.result.failure, /allows only install and launch/);
  assert.deepEqual(noInput.trace, ['occupy', 'install', 'uninstall', 'release', 'readback']);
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
  const ios = await simulate([...base.slice(0, -1), '/fixture.ipa', '--idc', 'fixture'], undefined, 'dora-ios');
  assert.deepEqual(ios.selectors, ['--idc', 'fixture']);
  assert.equal(ios.result.idc, 'fixture');
  await assert.rejects(simulate([...base, '--prefer-idc', 'fixture']), /iOS only/);
  assert.deepEqual(ios.trace, ['occupy', 'install', 'launch', 'get-current-app', 'uninstall', 'release', 'readback']);
  const unsupported = await simulate([...base, '--record', '5'], undefined, 'dora-ios');
  assert.equal(unsupported.result.status, 'UNSUPPORTED');
  assert.deepEqual(unsupported.trace, []);
  await assert.rejects(simulate([...base, '--sdk', '34'], undefined, 'dora-ios'), /Android only/);
  await assert.rejects(simulate([...base, '--bundle', 'org.example.wrong']), /differs/);
  await assert.rejects(simulate([...base, '--record', '301']), /1..300/);
  console.log('Dora one-shot derivation, sequencing, failures and cleanup scenarios passed');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
