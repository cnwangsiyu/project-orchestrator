import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { androidQuarantine, beginAndroidQuarantine, requireNoQuarantine } from '../res/dora-android-quarantine.mjs';
import { DoraError } from '../res/dora-common.mjs';
import { doraProjectCli, reconcileAndroid } from '../res/dora-project.mjs';
import { leaseProfiles, profiles } from '../res/device-host.mjs';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dora-quarantine-')));
const orch = path.join(home, '.claude/orchestrator'), root = path.join(orch, '_shared');
const profile = { ...leaseProfiles['dora-android'], host: os.hostname() };
const context = { by: 'operator', project: 'project', task: 'task', generation: 'f'.repeat(32) };
const dir = path.join(orch, context.project, 'tasks', context.task);
const prior = path.join(dir, `dora-${context.generation}-receipt.json`), marker = androidQuarantine(root);
const bundle = 'org.example.project', sha256 = 'a'.repeat(64), card = 'C-project';
const staged = `/data/local/tmp/res-dora-apk-${'a'.repeat(32)}`;
const target = { serial: 'DORA-123', model: 'Pixel 9', sdk: 34 };
// Recovery uses the journaled SHA, not a new marker proof from an APK on the host.
const second = 'com.zhiliaoapp.musically', originalHome = process.env.HOME, originalTaskDir = process.env.CODEX_WORKER_TASK_DIR;
const cleanup = { release: 'generation absent', adb: 'stopped', registration: 'deregistered', disconnect: 'disconnected', packages: 'all absent' };
try {
  for (const folder of [dir, path.join(root, 'board'), path.join(root, 'locks')]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(root, 'resources.tsv'), 's21\tdevice\tnever\tREGISTERED\tregistered phone\n');
  fs.writeFileSync(path.join(root, 'board/cards.ndjson'), [
    { id: card, event: 'asked', at: '2026-12-04T00:00:00Z', project: context.project, devices: ['dora-android'], deviceTestPackage: bundle,
      testApkSha256: sha256, title: 'Test the app' },
    { id: card, event: 'answered', at: '2026-12-04T00:01:00Z', approved: true },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const registry = path.join(root, 'device-apps.json');
  const foreign = { project: 'lynx-view', task: 'T267', name: 'TikTok', version: '1.0/1', at: 1 };
  const claims = { schema: 1, devices: { s21: { [second]: foreign } } };
  fs.writeFileSync(registry, JSON.stringify(claims));
  const pending = beginAndroidQuarantine(root, prior, context, target);
  pending.recordStage(staged);
  assert.throws(() => pending.recordStage(staged), /invalid Dora staging inventory/);
  assert.throws(() => pending.recordStage('/data/local/tmp/unowned'), /invalid Dora staging inventory/);
  pending.record({ bundle, sha256 });
  pending.record({ bundle: second, sha256 });
  const originalMarker = fs.readFileSync(marker, 'utf8');
  assert(!originalMarker.includes(target.serial));
  assert(!fs.existsSync(prior), 'the forced-exit case has no final receipt');
  process.env.HOME = home;
  process.env.CODEX_WORKER_TASK_DIR = dir;
  assert.throws(() => requireNoQuarantine(root, target.serial), /pending cleanup/);
  requireNoQuarantine(root, 'OTHER-123');
  await assert.rejects(doraProjectCli('dora-lease', ['--by', context.by, '--project', context.project, '--task', context.task], {
    root, profile, profiles, emit: assert.fail, select: (_, __, check) => { check(target); return target; },
    lock: () => assert.fail('quarantined phone must be excluded before locking'),
  }), /pending cleanup/);

  let attempts = 0;
  const reconcile = (suffix, { fail, wrongTarget, changed, wrongPrior } = {}) => reconcileAndroid({
    root, dir, context, prior: wrongPrior ? path.join(dir, 'other.json') : prior,
    receipt: path.join(dir, `${suffix}.json`), profile, profiles, assertRunning() {},
    runLease: async ({ serial, model, sdk, session }, { assertRunning }) => {
      attempts++;
      assert.deepEqual({ serial, model, sdk }, target);
      const seen = [];
      try {
        session.checkCandidate(wrongTarget ? { ...target, serial: 'REGISTERED' } : target);
        await session.serve({ checkpoint: async () => assertRunning(), checkedUsers: async () => [0, 10], assertBudget() {},
          async recover(apps, stages) {
            assert.deepEqual(stages, suffix.startsWith('old-') ? [] : [staged]);
            for (const { bundle } of apps) await session.guard(bundle);
            seen.push(...apps.map(app => app.bundle));
            if (fail === 'mismatch') throw new DoraError('journaled APK hash differs');
            if (changed) fs.appendFileSync(marker, '\n');
          } });
      } catch (error) { return { status: 'FAILED', leaseVerified: true, cleanup, failure: error.message }; }
      assert.deepEqual(seen, [bundle, second]);
      return { status: 'PASS', leaseVerified: true, cleanup: { ...cleanup,
        staging: fail === 'stage' ? 'UNVERIFIED' : 'all absent', ...(fail === 'release' && { release: 'UNVERIFIED' }) } };
    },
  });
  await assert.rejects(reconcile('wrong-prior', { wrongPrior: true }), /exact quarantined task and prior receipt/);
  claims.devices[target.serial] = { [second]: foreign };
  fs.writeFileSync(registry, JSON.stringify(claims));
  await assert.rejects(reconcile('foreign-current-phone'), /Dora device-app guard refused/);
  assert.equal(fs.readFileSync(marker, 'utf8'), originalMarker);
  delete claims.devices[target.serial];
  fs.writeFileSync(registry, JSON.stringify(claims));
  assert.equal(attempts, 0);
  for (const [suffix, options] of [['wrong-target', { wrongTarget: true }], ['mismatch', { fail: 'mismatch' }],
    ['release', { fail: 'release' }], ['stage', { fail: 'stage' }]]) {
    assert.equal((await reconcile(suffix, options)).status, 'UNVERIFIED');
    assert.equal(fs.readFileSync(marker, 'utf8'), originalMarker);
  }
  assert.equal((await reconcile('changed', { changed: true })).status, 'UNVERIFIED');
  assert.notEqual(fs.readFileSync(marker, 'utf8'), originalMarker);
  fs.writeFileSync(marker, originalMarker);
  const result = await reconcile('verified');
  assert.equal(result.status, 'PASS');
  assert.equal(result.quarantineCleared, true);
  assert.deepEqual(result.reconciliation.packages, [bundle, second]);
  assert(!fs.existsSync(marker));
  assert(fs.existsSync(path.join(dir, 'verified.json')));
  assert(fs.existsSync(prior.replace('-receipt.json', '-installs.json')));
  assert(!fs.existsSync(prior));

  fs.writeFileSync(marker, JSON.stringify({ generation: context.generation, project: context.project, task: context.task, receipt: prior }), { mode: 0o600 });
  await assert.rejects(reconcile('old-no-receipt'), { code: 'ENOENT' });
  assert(fs.existsSync(marker));
  fs.writeFileSync(prior, JSON.stringify({ kind: 'dora-android', ...context, ...target, leaseVerified: true,
    packages: [{ bundle, sha256 }, { bundle: second, sha256 }] }), { mode: 0o600 });
  assert.equal((await reconcile('old-with-receipt')).status, 'PASS');
  assert(!fs.existsSync(marker));
  assert(fs.existsSync(prior));
  console.log('Dora Android quarantine and same-serial reconciliation scenarios passed');
} finally {
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  if (originalTaskDir === undefined) delete process.env.CODEX_WORKER_TASK_DIR; else process.env.CODEX_WORKER_TASK_DIR = originalTaskDir;
  fs.rmSync(home, { recursive: true, force: true });
}
