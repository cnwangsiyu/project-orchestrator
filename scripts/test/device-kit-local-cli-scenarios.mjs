import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ res, dir, env, context, lease, calls, blocked, apk, sha256, packageDir, appPin, short }) => {
  const run = (...args) => spawnSync(res, args, { cwd: dir, env, encoding: 'utf8' });
  const digest = (file, expected) => {
    const result = run('device', 'artifact-digest', file);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, `${expected}\n`);
  };
  const id = 'iphone11';
  digest(path.relative(dir, apk), sha256(fs.readFileSync(apk)));
  digest(packageDir, appPin);
  const tree = fs.mkdtempSync(path.join(dir, 'ordering-'));
  fs.mkdirSync(path.join(tree, 'a'));
  fs.writeFileSync(path.join(tree, 'a/z'), 'file contents');
  fs.symlinkSync('a/z', path.join(tree, 'a.bin'));
  digest(tree, sha256(JSON.stringify([['a/z', 'file', sha256('file contents')], ['a.bin', 'link', 'a/z']])));
  const missing = run('device', 'artifact-digest', 'absent.apk');
  assert.notEqual(missing.status, 0);
  assert.doesNotMatch(missing.stdout, /^[a-f0-9]{64}$/m);
  assert.notEqual(run('device', 'artifact-digest', path.join(tree, 'a.bin')).status, 0);
  assert.equal(run('device', 'artifact-digest', apk, '--by', 'unneeded').status, 2);
  assert.deepEqual(calls(), [], 'digest must not touch a device');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'locks')), [], 'digest must not create holds or transport locks');

  const refusal = pattern => assert.match(blocked('LEASE_REQUIRED', 'info', id).stderr, pattern);
  refusal(/no device lease for iphone11/);
  lease(id, { by: 'someone-else' });
  refusal(/holder mismatch/);
  lease(id, { host: 'somewhere-else' });
  refusal(/host mismatch/);
  lease(id, { start: short() - 7201 });
  refusal(/2 h old or older/);
  assert.deepEqual(calls(), [], 'refused leases must not reach the device transport');

  fs.rmSync(path.join(dir, 'locks', id + '.d'), { recursive: true });
  const args = ['take', id, ...context, '--for', 'Fixture lease', '--offline'];
  // Res defaults to its caller PID. The wrapper deliberately exits before the
  // next res device call, as a one-shot shell used to take a lease would.
  const taken = spawnSync('/bin/bash', ['-c', '"$@"; result=$?; exit "$result"', 'lease-wrapper', res, ...args],
    { cwd: dir, env, encoding: 'utf8' });
  assert.equal(taken.status, 0, taken.stderr);
  const warnings = taken.stderr.split('\n').filter(line => line.includes('without --pid'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(`caller pid ${taken.pid}; pass --pid of a long-lived holder`));
  refusal(new RegExp(`holder pid ${taken.pid} not alive`));

  assert.equal(run('return', id, '--by', context[1]).status, 0);
  const explicit = run(...args, '--pid', String(process.pid));
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.doesNotMatch(explicit.stderr, /without --pid/);
  assert.equal(run('device-lease', id, context[1]).status, 0);
  assert.equal(run('return', id, '--by', context[1]).status, 0);
});

console.log('device-kit local CLI scenarios passed');
