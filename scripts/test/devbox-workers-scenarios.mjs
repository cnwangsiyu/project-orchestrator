import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { autoUnitBudget, generousMemoryBytes, parseArgs, serialUnitReason, workerBatch } from '../devbox-run.mjs';

const prefix = ['--task', 'fixture', '--repo', '.', '--units-file', 'units', '--workers', '2',
  '--cores', '1', '--mem-gib', '2', '--disk-gib', '1'];
assert.equal(parseArgs([...prefix, '--', 'test {units}']).workers, 2);
assert.equal(parseArgs([...prefix, '--shards', '2', '--', 'test {units}']).shards, 2);
assert.throws(() => parseArgs([...prefix, '--disk-gib', '', '--', 'test {units}']), /weight/);
const units = ['short', 'medium', 'long', 'tail'];
const timings = Object.fromEntries(units.map((unit, index) => [unit, { durationSec: [2, 4, 6, 2][index] }]));
const options = { workers: 2, timeout: 2, targetSeconds: 12 };
assert.deepEqual(workerBatch(options, units, timings, 3).critical, [14, 8]);
assert.equal(workerBatch(options, units, {}, 3).estimate, 'missing-unit-timing');
assert.deepEqual(workerBatch(options, units, {}, 3).critical, [120]);
const GiB = 1024 ** 3;
assert.equal(generousMemoryBytes(2 * GiB, { memory_available_gib: '480', memory_grant_gib: '470' }), 120 * GiB);
assert.equal(generousMemoryBytes(2 * GiB, { memory_available_gib: '480', memory_grant_gib: '80' }), 80 * GiB);
assert.equal(generousMemoryBytes(150 * GiB, { memory_available_gib: '480', memory_grant_gib: '470' }), 150 * GiB);
assert.equal(generousMemoryBytes(2 * GiB, {}), 2 * GiB);
assert.throws(() => generousMemoryBytes(150 * GiB, { memory_available_gib: '480', memory_grant_gib: '80' }), /admission grant/);
const usage = Object.fromEntries(units.map(unit => [unit, { cpuCores: 0.55, peakRssBytes: GiB / 2 }]));
assert.deepEqual(autoUnitBudget(units, usage, 3, 8 * GiB), { workers: 3, cpu: 1, memory: GiB });
assert.deepEqual(autoUnitBudget(units, usage, 4, 2 * GiB), { workers: 2, cpu: 1, memory: GiB });
assert.equal(autoUnitBudget(units, usage, 1, 8 * GiB).serialReason, 'lease-budget-width-one');
assert.equal(autoUnitBudget(units, {}, 4, 8 * GiB).serialReason, 'missing-unit-usage');
assert.equal(autoUnitBudget(units, usage, 0.1, 8 * GiB), null);
assert.equal(serialUnitReason({ workers: 1 }), 'caller-opt-out');
assert.equal(serialUnitReason({ serialUnits: ['short'] }), 'unit-opt-out');
assert.equal(serialUnitReason({ artifacts: ['test.log'] }), 'workspace-artifacts');
assert.equal(serialUnitReason({ command: 'server --port=8080 {units}' }), 'fixed-port');
assert.equal(serialUnitReason({ command: 'docker run {units}' }), 'host-or-checkout-command');
assert.equal(serialUnitReason({ command: 'server --port=0 {units}' }), null);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-workers-'));
const res = fileURLToPath(new URL('../res/res', import.meta.url));
const env = { ...process.env, RES_DIR: root, RULES_SHARED: root, RES_TEST_POOL_FAST_POLL: '1' };
const [alpha, beta] = ['192.0.2.10', '192.0.2.11'];
const file = path.join(root, 'batch.json');
// Subprocess coverage: scripts/lib/devbox-unit-workers.py and scripts/test/fixtures/test_devbox_unit_workers.py.
const python = fileURLToPath(new URL('fixtures/test_devbox_unit_workers.py', import.meta.url));
function fixtureCapacity(load) {
  for (const host of [alpha, beta]) {
    fs.writeFileSync(path.join(root, 'devbox-metrics', host + '.json'), JSON.stringify({
      at: Date.now()/1000, cores: 8, load5: load, memAvailableGiB: 64, freeGiB: 1000,
      io_some_avg60: 0, io_full_avg10: 0,
    }));
  }
}
function admission(by, batch = true) {
  return ['wait-pool', 'devbox-cn', '--by', by, '--project', 'fixture', '--task', 'fixture',
    '--for', 'batch placement fixture', '--pid', String(process.pid), '--timeout', '0',
    '--need', 'node', '--cores', '2', '--mem-gib', '2', '--disk-gib', '1',
    ...(batch ? ['--batch-file', file] : [])];
}
function result(out) {
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(/^batch=(.*)$/m.exec(out.stdout)[1]);
}
function invoke(...args) {
  return spawnSync(res, args, { env, encoding: 'utf8', timeout: 15000 });
}
function giveBack(slot, by) {
  const out = invoke('return', slot, '--by', by);
  assert.equal(out.status, 0, out.stderr || out.error?.message);
}
const holder = slot => /^by\t(.*)$/m.exec(fs.readFileSync(path.join(root, 'locks', slot + '.d', 'info'), 'utf8'))?.[1];
// Only for a slot nobody is waiting for: a waiter may take it again before
// this looks, and then the directory belongs to the waiter.
function release(leases, by) {
  for (const { slot } of leases) {
    giveBack(slot, by);
    assert.equal(fs.existsSync(path.join(root, 'locks', slot + '.d')), false, `${slot} is still held after ${by} returned it`);
  }
}
try {
  fs.mkdirSync(path.join(root, 'devbox-metrics'));
  fs.writeFileSync(path.join(root, 'resources.tsv'),
    `devbox-host-alpha\tremote\topen\t-\trunner@${alpha} caps=node\ndevbox-host-beta\tremote\topen\t-\trunner@${beta} caps=node\n`);
  fs.writeFileSync(path.join(root, 'devbox-hosts.json'), JSON.stringify(Object.fromEntries(
    [alpha, beta].map(host => [host, { cores: 8, os: 'linux', probedAt: new Date().toISOString() }]))));
  fixtureCapacity(0);
  const request = workerBatch(options, units, timings, 3);
  fs.writeFileSync(file, JSON.stringify(request));
  const packed = result(invoke(...admission('packed')));
  assert.equal(packed.strategy, 'weighted-single');
  assert.equal(packed.leases.length, 1);
  assert.equal(packed.workers, 2);
  assert.match(fs.readFileSync(path.join(root, 'locks', packed.leases[0].slot+'.d', 'info'), 'utf8'), /^claim_cores\t4(?:\.0)?$/m);
  const packedInfo = fs.readFileSync(path.join(root, 'locks', packed.leases[0].slot+'.d', 'info'), 'utf8');
  assert.match(packedInfo, /^claim_mem\t4(?:\.0)?$/m);
  assert.match(packedInfo, /^memory_available_gib\t64(?:\.0)?$/m);
  assert.ok(Number(/^memory_grant_gib\t(.+)$/m.exec(packedInfo)[1]) > 4);
  release(packed.leases, 'packed');

  fs.writeFileSync(file, JSON.stringify({ ...request, isolated: true }));
  const same = result(invoke(...admission('isolated')));
  assert.equal(same.strategy, 'same-host-claims');
  assert.equal(same.leases.length, 2);
  release(same.leases, 'isolated');

  // A signal can land just after bash reaps the child that won the batch, losing
  // its status. The cancelled caller must not keep any of the batch leases.
  const lostStatus = path.join(root, 'lost-status.sh'), lostWon = path.join(root, 'lost-won');
  fs.writeFileSync(lostStatus, `wait() {
  [ "$1" = "\${POOL_CHILD_PID:-}" ] || { builtin wait "$@"; return; }
  [ -z "\${LOST_ONCE:-}" ] || return 127
  LOST_ONCE=1; builtin wait "$1" && ls "$RES_DIR/locks" > "$LOST_WON"
  kill -s TERM "$$"
  return 127
}
`);
  const lost = spawnSync(res, admission('lost'), { env: { ...env, BASH_ENV: lostStatus, LOST_WON: lostWon }, encoding: 'utf8', timeout: 15000 });
  assert.equal(lost.status, 143, lost.stderr);
  assert.equal(fs.readFileSync(lostWon, 'utf8').match(/\.d$/gm).length, 2, 'the child won both leases before the signal');
  assert.deepEqual(fs.readdirSync(path.join(root, 'locks')).filter(name => name.endsWith('.d')), [], 'no batch lease left');

  fs.writeFileSync(file, JSON.stringify(request));
  fixtureCapacity(5);
  const split = result(invoke(...admission('split')));
  assert.equal(split.strategy, 'split-hosts');
  assert.equal(split.hosts, 2);
  release(split.leases, 'split');

  // Two independent controllers observe the same opening. Their completed
  // groups cannot both contain a lease on either one-lane host.
  const concurrent = (by, args = admission(by)) => new Promise((resolve, reject) => {
    const child = spawn(res, args, { env });
    let stdout = '', stderr = '';
    // Longer than any admission wait in this suite; a stuck res fails here.
    const watchdog = setTimeout(() => {
      child.kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy();
      reject(Error(`res ${args[0]} --by ${by} did not finish in 30 s; stdout: ${stdout}; stderr: ${stderr}`));
    }, 30_000);
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', status => { clearTimeout(watchdog); resolve({ status, stdout, stderr, by }); });
  });
  const raced = await Promise.all([concurrent('first'), concurrent('second')]);
  assert.deepEqual(raced.map(out => out.status).sort(), [0, 2], JSON.stringify(raced));
  for (const out of raced.filter(out => !out.status)) release(result(out).leases, out.by);

  fixtureCapacity(3);
  fs.writeFileSync(file, JSON.stringify({ ...request, target: 16 }));
  const older = invoke(...admission('older', false), '--hard-exclude-host', beta, '--expected-seconds', '4');
  assert.equal(older.status, 0, older.stderr);
  const held = /^slot=(.*)$/m.exec(older.stdout)[1];
  const waiting = admission('forecast');
  waiting[waiting.indexOf('--timeout') + 1] = '0.25';
  const pending = concurrent('forecast', [...waiting, '--hard-exclude-host', beta]);
  let ended;
  pending.then(out => { ended = out; }, error => { ended = error; });
  const observationDeadline = Date.now() + 10_000;
  while (!fs.readFileSync(path.join(root, 'log.tsv'), 'utf8').includes('batch-defer')) {
    assert.ok(!ended, `the forecast ended before it deferred: ${ended?.stderr ?? ended}`);
    assert.ok(Date.now() < observationDeadline, 'the forecast did not defer in 10 s');
    await pause(20);
  }
  // The forecast is waiting for exactly this slot and may own it before
  // `return` even exits, so read the new owner instead of an empty lock.
  giveBack(held, 'older');
  const forecast = result(await pending);
  assert.deepEqual(forecast.leases.map(({ slot }) => slot), [held]);
  assert.equal(holder(held), 'forecast', 'the waiter owns the slot that was returned');
  assert.equal(forecast.strategy, 'weighted-single');
  assert.equal(forecast.workers, 2);
  assert.ok(forecast.initialQueueForecast.estimatedQueueSec > 0);
  release(forecast.leases, 'forecast');

  const workers = spawnSync('python3', ['-B', python, root], { encoding: 'utf8', timeout: 15000 });
  assert.equal(workers.status, 0, workers.stderr);
  const estimatedWork = plan => plan.preparationCleanupSec + plan.criticalPathSec;
  assert.deepEqual([packed, same, split].map(estimatedWork), [11, 11, 11]);
  console.log('Fixture batch of 4 units (simulated seconds): serial=%ds, weighted-single=%ds, same-host-claims=%ds, split-hosts=%ds',
    request.critical[0] + request.overhead, ...[packed, same, split].map(estimatedWork));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
