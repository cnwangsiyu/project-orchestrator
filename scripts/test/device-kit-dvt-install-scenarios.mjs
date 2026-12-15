import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dvtInstallProgress, dvtTimeoutIdentity } from '../res/device-dvt-install.mjs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const progress = dvtInstallProgress('fixture.ipa');
const stderr = value => progress.ingest(1, Buffer.from(value));
assert.equal(stderr('Uploading fixture.ipa...\nfixture.ipa \x1b[31m\u2501\u2501\u2501\x1b[0m 1'), true);
assert.equal(stderr('5% 8.0/50 MiB\r'), true);
assert.equal(stderr('fixture.ipa \u2501\u2501\u2501 15% 8.0/50 MiB\r'), false);
assert.equal(stderr('unrelated status 99%\r'), false);
assert.equal(stderr('Upload complete.\nStage: Verifying'), true);
assert.equal(stderr('Application\n'), true);
assert.equal(progress.idleMs(), 480_000);
assert.equal(stderr('Stage: VerifyingApplication\n'), false);
assert.equal(stderr('install \u2501\u2501\u2501 50%\r'), true);
assert.equal(stderr('install \u2501\u2501\u2501 43%\r'), false);
assert.deepEqual(progress.details(), { stage: 'VerifyingApplication', percent: 50 });

const simulatedApp = { bundle: 'com.example.fixture', name: 'Fixture', version: '2.0/2', url: '/fixture' };
assert.equal(dvtTimeoutIdentity(simulatedApp, simulatedApp, simulatedApp, simulatedApp).installedState, 'UNVERIFIED');
assert.equal(dvtTimeoutIdentity(null, simulatedApp, simulatedApp, null).installedState, 'UNVERIFIED');
assert.equal(dvtTimeoutIdentity(null, simulatedApp, null, null).installedState, 'NOT_INSTALLED');

withDeviceFixture(({ dir, env, lease, register, update, app, packageDir, sha256, command, calls, plan, registryPath }) => {
  env.NODE_OPTIONS = '--require ' + JSON.stringify(fileURLToPath(new URL('./fixtures/device-kit-install-clock.cjs', import.meta.url)));
  lease('iphone8');
  register('iphone8');
  const ipa = path.join(dir, 'fixture.ipa');
  const create = spawnSync('python3', ['-B', '-c', [
    'import plistlib, sys, zipfile',
    'with open(sys.argv[2], "rb") as source: info = plistlib.load(source)',
    'info["CFBundleExecutable"] = "Fixture"',
    'with zipfile.ZipFile(sys.argv[1], "x") as z:',
    '    z.writestr("Payload/Fixture.app/Info.plist", plistlib.dumps(info))',
    '    z.writestr("Payload/Fixture.app/Fixture", b"fixture executable")',
  ].join('\n'),
    ipa, path.join(packageDir, 'Info.plist')], { encoding: 'utf8' });
  assert.equal(create.status, 0, create.stderr || create.error?.message);
  const installing = [...app, '--artifact', ipa, '--sha256', sha256(fs.readFileSync(ipa))];
  update({ legacyInstallFlow: [
    [10, 'Uploading fixture.ipa...\n'], [600, 'fixture.ipa \u2501\u2501 15% 10/70 MiB\r'],
    [600, 'fixture.ipa \u2501\u2501\u2501 45% 31/70 MiB\r'], [600, 'Upload complete.\nStage: VerifyingApplication\n'],
    [2450, 'Stage: InstallingApplication\n'],
  ] });
  const longerThanOldBudget = command('install', 'iphone8', ...installing);
  assert.equal(longerThanOldBudget.status, 0, longerThanOldBudget.stderr + longerThanOldBudget.stdout);
  assert.equal(JSON.parse(longerThanOldBudget.stdout).version, '2.0/2');
  assert.ok(calls().some(({ tool, args }) => tool === 'pymobiledevice3'
    && args.join(' ') === `apps install --udid FAKEIOS8 ${ipa}`));
  assert.ok(!calls().some(({ tool, args }) => tool === 'xcrun' && args[0] === 'devicectl'));

  const timeoutFlow = [[10, 'Upload complete.\nStage: VerifyingApplication\n'], [500, 'install \u2501\u2501 40%\r']];
  for (const [version, inventory, expected] of [
    ['2.0/2', null, 'INSTALLED'], ['1.0/1', null, 'NOT_INSTALLED'], [null, 'absent', 'NOT_INSTALLED'],
    [null, 'error', 'UNVERIFIED'], ['3.0/3', null, 'UNVERIFIED'],
  ]) {
    register('iphone8');
    update({ legacyVersion: '1.0/1', legacyInstallHangs: true, legacyInstallFlow: timeoutFlow, legacyInventoryAfterTimeout: null,
      legacyTimeoutVersion: version, legacyTimeoutInventory: inventory });
    const receipt = path.join(dir, 'timeout-' + calls().length + '.json');
    fs.writeFileSync(plan, JSON.stringify([['install', ...installing, '--receipt', receipt], ['launch', ...app]]));
    const before = calls().length;
    const registry = fs.readFileSync(registryPath, 'utf8');
    const result = command('run', 'iphone8', '--plan', plan);
    assert.equal(result.status, 1, result.stderr);
    const actual = JSON.parse(result.stdout);
    assert.equal(actual.status, 'TIMEOUT');
    assert.equal(actual.details.cancelled, 1);
    assert.equal(actual.details.evidence.timeoutReason, 'idle');
    assert.equal(actual.details.evidence.stage, 'VerifyingApplication');
    assert.equal(actual.details.evidence.percent, 40);
    assert.equal(actual.details.evidence.installedState, expected);
    assert.equal(actual.details.evidence.registryUpdated, false);
    assert.equal(actual.details.evidence.artifactVerified, false);
    assert.equal(JSON.parse(fs.readFileSync(receipt, 'utf8')).installedState, expected);
    const steps = calls().slice(before).filter(row => row.tool === 'pymobiledevice3');
    const dispatch = steps.findIndex(row => row.args[1] === 'install');
    assert.notEqual(dispatch, -1);
    assert.ok(steps.slice(dispatch + 1).every(row => row.args[1] === 'list'));
    assert.equal(steps.slice(dispatch + 1).length, inventory === 'error' ? 1 : 2);
    assert.equal(fs.readFileSync(registryPath, 'utf8'), registry);
  }

  register('iphone8');
  update({ legacyVersion: '1.0/1', legacyInstallHangs: true, legacyTimeoutVersion: null,
    legacyInventoryAfterTimeout: null, legacyTimeoutInventory: null,
    legacyInstallFlow: [[0, 'Stage: VerifyingApplication\n'], ...Array.from({ length: 18 }, (_, i) =>
      [450, 'install \u2501\u2501 ' + (5 + i) + '%\r'])] });
  const total = command('install', 'iphone8', ...installing);
  assert.equal(total.status, 1, total.stderr);
  assert.equal(JSON.parse(total.stdout).details.timeoutReason, 'total');
});
console.log('device-kit dvt-install scenarios passed');
