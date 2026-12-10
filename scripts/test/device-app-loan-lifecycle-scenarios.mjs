import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';
import { defaultLoanDurationMs } from '../res/device-app-state.mjs';

withDeviceFixture(({ res, dir, env, context, project, task, by, lease, register, registryPath, calls }) => {
  const device = 'iphone11', bundle = 'com.example.loan', owner = 'video-agent';
  env.FIXTURE_BUNDLE = bundle;
  env.FIXTURE_NAME = 'Borrower';
  lease(device);
  const now = Date.now(), future = new Date(now + 3600_000).toISOString();
  const loan = { phase: 'active', owner, task: 'owner-task', name: 'Original', approvedBy: owner,
    loanStartedAt: new Date(now - 3600_000).toISOString(), loanExpiresAt: future,
    sha256: 'a'.repeat(64), original: { name: 'Original', version: '1.0/1', sha256: 'b'.repeat(64) } };
  const seed = fields => register(device, project, '2.0/2', 'borrow-task', { replacement: loan, ...fields });
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[device][bundle];
  const run = (action, ...args) => spawnSync(res, ['device-app', action, '--device', device, ...args], { env, encoding: 'utf8' });
  const claim = (...args) => run('claim', '--bundle', bundle, ...context, '--name', 'Next', '--version', '3.0/3', ...args);
  seed();
  const original = fs.readFileSync(registryPath, 'utf8');
  for (const args of [[], ['--transfer-approved-by', owner, '--reason', 'Fixture cross-project preparation', '--prepare-replacement', 'c'.repeat(64)]]) {
    const failed = claim(...args);
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /outstanding loan.*slot=iphone11\/com.example.loan/);
    assert.match(failed.stderr, new RegExp(`current borrower=${project}, original owner=${owner}, loan task=borrow-task`));
    assert.match(failed.stderr, /loan time=\d{4}-/);
    assert.match(failed.stderr, /res device-app loan-settle --device iphone11 --bundle com.example.loan --project video-agent/);
    assert.match(failed.stderr, /Borrower same-project replace.*--approved-card/);
    assert.match(failed.stderr, /Owner reclaim.*--owner-attests-release/);
    assert.doesNotMatch(failed.stderr, /requires the current owner, recipient, reason and SHA-256/);
    assert.equal(fs.readFileSync(registryPath, 'utf8'), original);
  }
  const before = calls();
  seed({ replacement: { ...loan, loanExpiresAt: new Date(now - 1000).toISOString() }, installProof: { fixture: true } });
  const expired = run('list');
  assert.equal(expired.status, 0, expired.stderr);
  assert.equal(JSON.parse(expired.stdout)[0].project, owner);
  assert.equal(row().replacement, undefined);
  assert.equal(row().installProof, undefined);
  assert.equal(row().name, 'Borrower');
  assert.equal(row().version, '2.0/2');
  assert.equal(row().returnedLoan.task, 'owner-task');
  assert.equal(run('list').status, 0);
  const events = () => fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8').split('\n').filter(line => line.includes('device-app-loan-return'));
  assert.equal(events().length, 1, 'expiry logs exactly once across repeated reads');
  assert.equal(claim('--transfer-approved-by', owner, '--reason', 'Fresh loan after automatic return', '--prepare-replacement', 'c'.repeat(64)).status, 0);
  assert.equal(row().replacement.phase, 'pending');
  const end = Date.parse(row().replacement.loanExpiresAt);
  assert.ok(end >= now + defaultLoanDurationMs - 1000 && end <= Date.now() + defaultLoanDurationMs);
  const pendingStart = row().replacement.loanStartedAt;
  const refreshed = claim('--transfer-approved-by', owner, '--reason', 'Refresh the same pending loan', '--prepare-replacement', 'd'.repeat(64));
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.equal(row().replacement.sha256, 'd'.repeat(64));
  assert.equal(row().replacement.loanStartedAt, pendingStart);
  assert.equal(Date.parse(row().replacement.loanExpiresAt), end, 'pending refresh preserves expiry');
  const explicit = claim('--transfer-approved-by', owner, '--reason', 'Refresh with explicit loan deadline', '--prepare-replacement', 'e'.repeat(64), '--loan-window-ends-at', future);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(row().replacement.loanExpiresAt, future);
  seed({ at: Math.floor((now - defaultLoanDurationMs - 10_000) / 1000), replacement: { phase: 'active', owner, task: 'legacy-task', name: 'Original' } });
  assert.equal(run('check', '--bundle', bundle, '--project', owner).status, 0, 'legacy loans expire from their recorded time');
  assert.equal(row().returnedLoan.task, 'legacy-task');
  assert.equal(events().length, 2);
  seed({ replacement: { ...loan, loanExpiresAt: 'invalid' } });
  assert.notEqual(run('list').status, 0, 'invalid loan expiry fails closed');
  seed({ replacement: { phase: 'active', owner: project, task, name: 'Borrower', loanExpiresAt: '2020-01-01T00:00:00Z' } });
  assert.equal(run('list').status, 0);
  assert.equal(row().replacement.phase, 'active', 'same-owner Android restore workflows are unchanged');
  register(device, owner, '1.0/1', 'owner-task', { replacement: { phase: 'pending', project,
    task, approvedBy: owner, name: 'Next', version: '2.0/2', loanExpiresAt: new Date(now - 1000).toISOString() } });
  assert.equal(run('list').status, 0, 'expired pending preparations cannot block a later loan');
  assert.equal(row().replacement, undefined);
  assert.equal(row().project, owner);
  assert.equal(row().returnedLoan.borrower, project);
  const settledAfterExpiry = run('loan-settle', '--bundle', bundle, '--project', project,
    '--reason', 'Borrowing task ended after automatic return');
  assert.equal(settledAfterExpiry.status, 0, settledAfterExpiry.stderr);
  assert.deepEqual(calls(), before, 'registry lifecycle never invokes device tools');
  console.log('PASS outstanding-loan remedies, pending refresh and logged automatic expiry');
});
