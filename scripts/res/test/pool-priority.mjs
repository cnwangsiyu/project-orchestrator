import strict from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { parseArgs } from '../../devbox-run.mjs';

let assertions = 0;
const assert = new Proxy(strict, { get(target, key) {
  const value = Reflect.get(target, key);
  return typeof value === 'function' ? (...args) => { assertions++; return value.apply(target, args); } : value;
} });
const res = process.env.RES_SOURCE || new URL('../res', import.meta.url).pathname;
const host = '192.0.2.1';
const caller = (by, project = 'video-agent', task = 'W1521-web-gate', purpose = task) =>
  ['--by', by, '--project', project, '--task', task, '--for', purpose, '--pid', String(process.pid)];
const releaseArgs = (by) => [...caller(by, 'video-agent', 'vak-ppe-release', 'release:video-agent'), '--priority', 'high'];
const nightlyArgs = (by) => [...caller(by, 'video-agent', 'vak-web-nightly', 'nightly:video-agent'), '--priority', 'high'];
const kitArgs = (by) => [...caller(by, 'project-orchestrator', 'full-suite', 'release:project-orchestrator'), '--priority', 'high'];

const runnerArgs = ['--project', 'video-agent', '--task', 'vak-ppe-release', '--repo', new URL('../../../', import.meta.url).pathname];
const runner = parseArgs([...runnerArgs, '--priority', 'high', '--for', 'release:video-agent', '--', 'true']);
assert.equal(runner.priority, 'high');
assert.equal(runner.for, 'release:video-agent');
assert.throws(() => parseArgs([...runnerArgs, '--priority', 'high', '--', 'true']), /requires --for/);

for (const [normalPool, priorityPool, resource] of [
  ['devbox-cn', 'devbox-cn', 'devbox-cn-1'],
  ['devbox-cn-light', 'devbox-cn-light', 'devbox-cn-light'],
  ['devbox-cn', 'devbox-cn-light', 'devbox-host-fixture'],
]) {
  const root = fs.mkdtempSync(path.join(process.env.RES_TEST_ROOT || os.tmpdir(), 'pool-priority-'));
  const migrated = resource.startsWith('devbox-host-');
  const weights = migrated ? ['--cores', '1', '--mem-gib', '1', '--disk-gib', '0'] : [];
  const env = { ...process.env, RES_DIR: root };
  const run = (...argv) => {
    const result = spawnSync(res, argv, { env, encoding: 'utf8', timeout: 20000 });
    if (result.error) throw result.error;
    return result;
  };
  const wait = (pool, args) => run('wait-pool', pool, '--timeout', '0', ...weights, ...args);
  const acquired = result => {
    assert.equal(result.status, 0, result.stderr);
    const slot = /^slot=(\S+)$/m.exec(result.stdout)?.[1];
    assert.ok(slot, result.stdout);
    return slot;
  };
  const giveBack = (slot, by) => assert.equal(run('return', slot, '--by', by).status, 0);
  const startNormal = (by) => {
    const marker = path.join(root, by);
    const child = spawn(res, ['wait-pool', normalPool, '--timeout', '2', ...weights, ...caller(by)],
      { env: { ...env, PAUSE_MARK: marker, RES_TEST_POOL_FAST_POLL: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const done = new Promise(resolve => child.on('close', status => resolve({ status, stdout, stderr })));
    return { child, done, marker, resume: () => fs.writeFileSync(marker + '.release', '') };
  };
  const ready = async (waiter) => {
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(waiter.marker)) {
      assert.ok(waiter.child.exitCode === null && Date.now() < deadline, 'normal waiter did not queue');
      await pause(15);
    }
  };
  const waiters = [];
  try {
    fs.writeFileSync(path.join(root, 'resources.tsv'), `${resource}\tremote\topen\t-\trunner@${host} caps=node\n`);
    if (migrated) {
      fs.mkdirSync(path.join(root, 'devbox-metrics'));
      fs.writeFileSync(path.join(root, 'devbox-metrics', host + '.json'), JSON.stringify({
        at: Date.now() / 1000, cores: 1, load5: 0, memAvailableGiB: 64, freeGiB: 100,
      }));
    }
    for (const denied of [
      [...caller('wrong-task', 'video-agent', 'W1521-web-gate', 'release:video-agent'), '--priority', 'high'],
      [...caller('wrong-project', 'fixture', 'vak-ppe-release', 'release:video-agent'), '--priority', 'high'],
      [...caller('wrong-reason', 'video-agent', 'vak-ppe-release', 'nightly:video-agent'), '--priority', 'high'],
    ]) {
      const result = wait(priorityPool, denied);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /requires a registered release\/nightly project, task and --for reason/);
    }
    assert.equal(wait(priorityPool, [...caller('bare'), '--priority']).status, 1);

    const held = acquired(wait(normalPool, caller('current')));
    const info = path.join(root, 'locks', held + '.d', 'info');
    const heldBefore = fs.readFileSync(info, 'utf8');
    const older = startNormal('older'); waiters.push(older); await ready(older);
    const younger = startNormal('younger'); waiters.push(younger); await ready(younger);
    assert.equal(wait(priorityPool, releaseArgs('high-held')).status, 2);
    assert.equal(fs.readFileSync(info, 'utf8'), heldBefore, 'priority must not touch a live hold');
    giveBack(held, 'current');

    for (const [by, high] of [['release', releaseArgs], ['nightly', nightlyArgs], ['kit-gate', kitArgs]]) {
      giveBack(acquired(wait(priorityPool, high(by))), by);
    }
    assert.equal(wait(priorityPool, releaseArgs('fourth')).status, 2, 'normal waiter is protected after three high admissions');
    assert.equal(wait(normalPool, caller('normal-late')).status, 2, 'ordinary FIFO still holds');
    older.resume();
    giveBack(acquired(await older.done), 'older');
    assert.equal(wait(priorityPool, releaseArgs('still-protected')).status, 2, 'another normal that waited through the same burst remains protected');
    younger.resume();
    giveBack(acquired(await younger.done), 'younger');
    giveBack(acquired(wait(priorityPool, releaseArgs('drained'))), 'drained');
    const journal = fs.readFileSync(path.join(root, 'log.tsv'), 'utf8');
    assert.match(journal, /waiter-start\t[^\n]+priority=high reason=release:video-agent/);
    assert.match(journal, /waiter-start\t[^\n]+priority=high reason=nightly:video-agent/);
    assert.doesNotMatch(journal, /waiter-start\t[^\n]+wrong-(?:task|reason|project)/);
    assert.deepEqual(fs.readdirSync(path.join(root, 'locks')), []);
  } finally {
    for (const waiter of waiters) if (waiter.child.exitCode === null) waiter.child.kill('SIGTERM');
    await Promise.all(waiters.map(waiter => waiter.done));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
console.log('PASS registered priority overtakes both devbox FIFOs, keeps live leases, audits reasons, and protects normal waiters across a burst');
console.log(`ALL ${assertions} ASSERTIONS PASSED`);
