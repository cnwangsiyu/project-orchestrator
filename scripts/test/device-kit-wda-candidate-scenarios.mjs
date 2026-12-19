import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const id = 'iphone11', project = 'lynx-view', task = 'R-iphone11-wda-app-foreground';
const stock = 'com.example.T44WDA.xctrunner', candidate = 'com.example.T44WDA2.xctrunner';
const candidateRow = { project, task, name: 'SpringBoard Readback Candidate', version: '1.0/2', at: 1 };
const stockRow = { project: 'vesdk-mainline', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
const explicit = ['--wda-bundle', candidate];

withDeviceFixture(({ env, lease, register, bundle, registryPath, update, pass, blocked, calls }) => {
  if (process.platform === 'linux') {
    // Verify the fixture listener through /proc instead of Darwin lsof.
    env.PYTHONPATH = fileURLToPath(new URL('./fixtures/linux-wda/', import.meta.url));
    env.PYTHONDONTWRITEBYTECODE = '1';
  }
  lease(id); register(id);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  const rows = registry.devices[id];
  const save = row => {
    Object.assign(rows, { [candidate]: row, [stock]: stockRow });
    fs.writeFileSync(registryPath, JSON.stringify(registry));
  };
  save(candidateRow);
  update({ wdaBundle: candidate, wdaRunnerName: candidateRow.name, wdaBuild: '2' });
  const prepare = ['wda-prepare', id, '--bundle', bundle, ...explicit];
  const prepared = pass(...prepare);
  assert.deepEqual(prepared.runner, { bundle: candidate, name: candidateRow.name, version: candidateRow.version,
    url: 'file:///private/var/containers/Bundle/Application/wda/Runner.app/' });
  assert.deepEqual(prepared.runnerPids, []);
  assert.equal(prepared.targetStopped, true);
  assert.equal(prepared.tapped, false);

  for (const build of ['3', '4']) {
    const rawCandidateRow = { ...candidateRow, version: `1.0/${build}` };
    save(rawCandidateRow);
    update({ wdaBuild: build });
    assert.deepEqual(pass(...prepare).runner, { ...prepared.runner, version: rawCandidateRow.version });
  }

  const reuse = ['wda-status', id, '--reuse-only'];
  update({ wdaBundle: stock, wdaRunnerName: stockRow.name, wdaBuild: '1', wdaTap: true, wdaRunnerPid: 201,
    wdaCreated: true, wdaConfigured: true });
  const stockByDefault = () => {
    const start = calls().length;
    assert.equal(pass(...reuse).reusableSession.bundle, stock);
    assert.ok(!calls().slice(start).some(({ args }) => args.includes(candidate)));
  };
  stockByDefault();
  save({ ...candidateRow, name: 'Other WDA' });
  stockByDefault();
  for (const changes of [{ name: 'Other WDA' }, { project: 'other-project' }, { task: 'other-task' },
    { version: '1.0/1' }, { iosInstallPending: '2026-12-19T00:00:00Z' }]) {
    save({ ...candidateRow, ...changes });
    const start = calls().length;
    blocked('OWNER_UNVERIFIED', ...reuse, ...explicit);
    assert.ok(!calls().slice(start).some(({ tool }) => tool === 'iproxy' || tool === 'wda'));
  }
  save(candidateRow);
  blocked('OWNER_UNVERIFIED', ...reuse, '--wda-name', candidateRow.name);
  assert.ok(!calls().some(({ args }) => args.includes('xcuitest') || args.includes('/wda/tap')));
}, { project, task });

for (const context of [{ project, task: 'other-task' }, { project: 'other-project', task }]) {
  withDeviceFixture(({ lease, register, registryPath, blocked, calls }) => {
    lease(id); register(id);
    const registry = JSON.parse(fs.readFileSync(registryPath));
    registry.devices[id][candidate] = candidateRow;
    fs.writeFileSync(registryPath, JSON.stringify(registry));
    blocked('OWNER_UNVERIFIED', 'wda-status', id, '--reuse-only', ...explicit);
    assert.ok(!calls().some(({ tool }) => tool === 'iproxy' || tool === 'wda'));
  }, context);
}
