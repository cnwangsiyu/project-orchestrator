import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

withDeviceFixture(({ res, dir, env, register, registryPath, calls }) => {
  const id = 'iphone11', bundle = 'com.ss.iphone.ugc.TrillInhouse1';
  env.FIXTURE_BUNDLE = bundle;
  env.FIXTURE_NAME = 'Other team T-Staff';
  const loan = { phase: 'active', owner: 'video-agent', task: 'original-task', name: 'VideoAgent',
    approvedBy: 'video-agent', original: { name: 'VideoAgent', version: '0.1/10' } };
  const seed = fields => register(id, 'webview-followup', '2.0/20', 'borrow-task', {
    replacement: loan, reclaim: { project: 'video-agent' }, installProof: { fixture: true },
    unattendedInstallProof: { fixture: true }, ...fields });
  const row = () => JSON.parse(fs.readFileSync(registryPath)).devices[id][bundle];
  const settle = (project, ...extra) => spawnSync(res, ['device-app', 'loan-settle', '--device', id,
    '--bundle', bundle, '--project', project, '--reason', 'Borrowing task ended; metadata return only', ...extra],
  { env, encoding: 'utf8' });
  seed();
  const unchanged = fs.readFileSync(registryPath, 'utf8');
  for (const [project, args] of [['foreign-team', []], ['video-agent', ['--by', 'unneeded-holder']],
    ['video-agent', ['--reason', 'short']]]) {
    const result = settle(project, ...args);
    assert.notEqual(result.status, 0);
    assert.equal(fs.readFileSync(registryPath, 'utf8'), unchanged);
  }
  assert.match(settle('foreign-team').stderr, /current borrower webview-followup or original owner video-agent/);
  for (const project of ['video-agent', 'webview-followup']) {
    seed();
    assert.ok(!fs.existsSync(path.join(dir, 'locks', id + '.d')), 'settlement requires no device lease');
    const before = calls();
    const result = settle(project);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /SETTLED .*metadata only; no app actions/);
    assert.deepEqual(calls(), before, 'settlement invokes no native device tools');
    const settled = row();
    assert.equal(settled.project, 'video-agent');
    assert.equal(settled.task, 'original-task');
    assert.equal(settled.name, 'Other team T-Staff', 'metadata return must preserve the installed identity');
    assert.equal(settled.version, '2.0/20');
    for (const field of ['replacement', 'reclaim', 'installProof', 'unattendedInstallProof']) assert.equal(settled[field], undefined);
    assert.equal(settled.returnedLoan.settledBy, project);
    assert.equal(settled.returnedLoan.borrowerTask, 'borrow-task');
    assert.deepEqual(settled.returnedLoan.original, loan.original);
    assert.notEqual(settle(project).status, 0, 'closed loans cannot be settled twice');
  }
  seed({ replacement: { ...loan, phase: 'pending' } });
  assert.notEqual(settle('video-agent').status, 0);
  const events = fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8').split('\n').filter(line => line.includes('device-app-loan-settle'));
  assert.equal(events.length, 2);
  assert.ok(events.every(line => line.includes('"appActions":false')));
  console.log('PASS metadata-only owner/borrower loan settlement without device actions or leases');
});
