#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { platform } from '../res/device-platform.mjs';

const bundle = 'org.example.inspect';
const base = '/data/app/example/base.apk';
const sha256 = 'ab'.repeat(32);
const signer = 'cd'.repeat(32);
const output = (stdout = '', code = 0) => ({ code, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) });
const timeout = { ...output('incomplete SDK output', null), timedOut: true, timeoutReason: 'total' };
const apk = { bundle, sha256, signers: [signer], name: 'Inspect', code: '2', version: '2.0/2' };

function fixture({ bytes = 545_819_527, slowStage, count = 1, deviceSha, change = false } = {}) {
  const stages = [], budgets = [];
  let pulled, packages = 0;
  const result = (stage, value, budget) => {
    stages.push(stage);
    budgets.push(budget);
    return stage === slowStage && count-- > 0 ? timeout : output(value);
  };
  const device = platform({ platform: 'android' }, 'FAKEANDROID', async (tool, args, { timeout: budget } = {}) => {
    if (tool === 'adb' && args[2] === 'pull') {
      pulled = args[4];
      fs.writeFileSync(pulled, 'fixture');
      return result('pull', '', budget);
    }
    if (tool === 'shasum') return result('hash', `${sha256}  ${args.at(-1)}`, budget);
    if (tool === 'sh' && args.at(-1) === 'badging') return result('badging',
      `package: name='${bundle}' versionCode='2' versionName='2.0'\napplication-label:'Inspect'`, budget);
    if (tool === 'sh' && args.at(-1) === 'signer') return result('signer', `Signer #1 certificate SHA-256 digest: ${signer}`, budget);
    assert.equal(tool, 'adb');
    assert.equal(args[2], 'shell');
    const command = args[3];
    if (command.startsWith("'pm' 'list'")) return output(`package:${bundle}`);
    if (command.startsWith("'pm' 'path'")) return output(`package:${base}`);
    if (command.startsWith("'dumpsys' 'package'")) return output(`Packages:\n  Package [${bundle}] (abcd):\n    versionCode=2 minSdk=21\n    lastUpdateTime=2026-12-08 10:00:0${change ? ++packages : 0}`);
    if (command.startsWith("'stat'")) return bytes === null ? output('', 1) : output(String(bytes));
    if (command.includes("'res-installed-sha256'")) return deviceSha ? output(`${deviceSha}  ${base}`) : output('', 1);
    assert.fail(`unexpected command ${command}`);
  });
  return { read: options => device.installed(bundle, { includeInspection: true, ...options }), stages, budgets,
    checkCleanup: () => assert.ok(pulled && !fs.existsSync(pulled)) };
}

const recovered = fixture({ slowStage: 'signer' });
const observed = await recovered.read();
assert.equal(observed.sha256, sha256);
assert.deepEqual(observed.signers, [signer]);
assert.deepEqual(recovered.stages, ['pull', 'hash', 'badging', 'signer', 'signer']);
assert.equal(observed.inspection.timeoutMs, 270_000);
assert.equal(observed.inspection.totalTimeoutMs, 540_000);
assert.ok(recovered.budgets.every(budget => budget > 0 && budget <= 270_000));
assert.deepEqual(observed.inspection.stages.slice(-2).map(({ stage, status, attempt }) => [stage, status, attempt]),
  [['signer', 'TIMEOUT', 1], ['signer', 'PASS', 2]]);
recovered.checkCleanup();

const exhausted = fixture({ slowStage: 'badging', count: 2, bytes: 2_000_000_000 });
await assert.rejects(exhausted.read(), error => {
  assert.equal(error.kind, 'TIMEOUT');
  assert.equal(error.details.stage, 'badging');
  assert.equal(error.details.inspection.timeoutMs, 510_000);
  assert.equal(error.details.inspection.totalTimeoutMs, 600_000);
  assert.doesNotMatch(JSON.stringify(error.details), /incomplete SDK output/);
  return true;
});
assert.deepEqual(exhausted.stages, ['pull', 'hash', 'badging', 'badging']);
exhausted.checkCleanup();

const noProgress = fixture({ slowStage: 'pull' });
await assert.rejects(noProgress.read(), { kind: 'TIMEOUT' });
assert.deepEqual(noProgress.stages, ['pull']);
noProgress.checkCleanup();

const fallback = fixture();
assert.equal((await fallback.read({ knownApks: [apk] })).sha256, sha256);
assert.deepEqual(fallback.stages, ['pull', 'hash']);
fallback.checkCleanup();

const noStat = fixture({ bytes: null });
assert.equal((await noStat.read({ knownApks: [apk] })).inspection.apkSizeBytes, Buffer.byteLength('fixture'));
assert.ok(noStat.budgets[0] <= 90_000);
noStat.checkCleanup();

const oldLoan = [{ ...apk, signers: [] }];
const guard = fixture({ deviceSha: sha256 });
assert.equal((await guard.read({ knownApks: oldLoan, requireSigners: false })).inspection.source, 'device-sha256');
assert.deepEqual(guard.stages, []);
const verifySigner = fixture({ deviceSha: sha256 });
assert.deepEqual((await verifySigner.read({ knownApks: oldLoan })).signers, [signer]);
assert.deepEqual(verifySigner.stages, ['pull', 'hash', 'badging', 'signer']);
verifySigner.checkCleanup();

const stale = fixture({ deviceSha: sha256, change: true });
await assert.rejects(stale.read({ knownApks: [apk] }), /changed during verification/);
assert.deepEqual(stale.stages, []);

const mismatch = fixture({ deviceSha: 'ac'.repeat(32) });
await assert.rejects(mismatch.read(), /SHA-256 could not be verified/);
assert.deepEqual(mismatch.stages, ['pull', 'hash']);
mismatch.checkCleanup();

console.log('device-kit Android inspection scenarios passed');
