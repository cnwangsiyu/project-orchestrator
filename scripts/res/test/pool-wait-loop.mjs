#!/usr/bin/env node
// A queued pool waiter is one process that rechecks when something changes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { strict as baseAssert } from 'node:assert';
import { fileURLToPath } from 'node:url';

let assertions = 0;
const assert = new Proxy(baseAssert, { get(target, name) {
  const value = Reflect.get(target, name);
  return typeof value === 'function' ? (...args) => { assertions++; return value.apply(target, args); } : value;
} });
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pool-wait-loop-')));
const source = process.env.RES_SOURCE || fileURLToPath(new URL('../res', import.meta.url));
const bin = path.join(root, 'bin'), spawned = path.join(root, 'spawned'), checks = path.join(root, 'checks');
// Production polling: these cases check when a backed-off waiter wakes.
const { RES_TEST_POOL_FAST_POLL, PAUSE_MARK, SECOND_MARK, ...inherited } = process.env;
const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
const env = { ...inherited, PATH: `${bin}:${process.env.PATH}`, RES_DIR: root, RULES_SHARED: root, RES_WAITER_STALE_SECONDS: '300',
  RES_DEVBOX_RUNNER: path.join(root, 'runner.mjs') };
const host = '192.0.2.1', lease = n => `devbox-cn-fixture-${n}`, queue = path.join(root, 'pool-waiters/devbox-cn');
const args = by => ['--by', by, '--project', 'fixture', '--task', 'loop', '--for', 'test', '--pid', String(process.pid),
  '--cores', '4', '--mem-gib', '4', '--disk-gib', '2'];
const run = (...argv) => spawnSync(source, argv, { env, encoding: 'utf8', timeout: 30_000 });
const children = new Set();
const start = (by, extra = []) => {
  const child = spawn(source, ['wait-pool', 'devbox-cn', ...args(by), '--timeout', '3', ...extra], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  Object.assign(child, { by, out: '', err: '' }); children.add(child);
  child.stdout.on('data', data => child.out += data); child.stderr.on('data', data => child.err += data);
  child.done = new Promise(resolve => child.once('close', (code, signal) => {
    children.delete(child); child.closedAt = performance.now(); resolve(code ?? signal);
  }));
  return child;
};
const until = async (ready, message, seconds = 40) => {
  const deadline = performance.now() + seconds * 1000;
  while (!ready()) {
    if (performance.now() >= deadline) throw Error(`timed out: ${typeof message === 'function' ? message() : message}`);
    await pause(20);
  }
};
const polls = child => child.err.split('retry in ').length - 1;
const queued = () => fs.existsSync(queue) ? fs.readdirSync(queue).filter(name => /^(?:waiter|\.episode)\./.test(name)) : [];
const loops = child => spawnSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).map(Number);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const receipts = () => fs.readdirSync(path.join(root, 'host-samples')).filter(name => /^admission\.\d/.test(name))
  .flatMap(name => fs.readFileSync(path.join(root, 'host-samples', name), 'utf8').trim().split('\n')).length;
const sample = (changes = {}) => {
  const file = path.join(root, 'devbox-metrics', host + '.json');
  fs.writeFileSync(file + '.new', JSON.stringify({ at: Date.now() / 1000, cores: 8, load5: 0, memAvailableGiB: 64,
    freeGiB: 2000, io_some_avg60: 0, io_full_avg10: 0, ...changes }));
  fs.renameSync(file + '.new', file);
};
const slot = child => /^slot=(\S+)$/m.exec(child.out)?.[1];

try {
  for (const folder of ['bin', 'devbox-metrics', 'devbox-leases', 'devbox-cleanup-pending']) fs.mkdirSync(path.join(root, folder));
  // Record only this shell's own interpreters; the real one runs unchanged.
  fs.writeFileSync(path.join(bin, 'python3'), `#!/bin/bash\necho "$PPID" >> '${spawned}'\nexec '${python}' "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(env.RES_DEVBOX_RUNNER, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(checks)}, process.argv.at(-1) + '\\n'); process.exit(2);\n`);
  fs.writeFileSync(path.join(root, 'resources.tsv'), `devbox-host-fixture\tremote\topen\t-\trunner@${host} caps=node root=/tmp/runner\n`);
  fs.writeFileSync(path.join(root, 'machine.conf'), 'DEVBOX_MAX_BYPASS=3\n');
  // A long-lived registry has issued far more ordinals than are ever free.
  for (let n = 3; n <= 40; n++) fs.writeFileSync(path.join(root, 'devbox-leases', lease(n) + '.json'),
    JSON.stringify({ slot: lease(n), host, category: 'HEAVY' }));
  sample();
  for (const n of [1, 2]) assert.equal(run('take', lease(n), ...args('holder-' + n)).status, 0);

  // One interpreter serves every poll, and each poll records one refusal per
  // host and cost rather than one per ordinal.
  const first = start('first');
  await until(() => polls(first) >= 1, () => first.err);
  const [loop] = loops(first), interpreters = fs.readFileSync(spawned, 'utf8').split('\n').length, before = receipts();
  await until(() => polls(first) >= 3, () => first.err);
  assert.deepEqual(loops(first), [loop]);
  assert.equal(fs.readFileSync(spawned, 'utf8').split('\n').length, interpreters, 'polling must not start interpreters');
  assert.ok(receipts() - before <= 3, 'equal ordinals share one refusal');

  // Backed-off waiters take returned slots promptly and in FIFO order.
  const second = start('second'); await until(() => polls(second) >= 1, () => second.err);
  const third = start('third'); await until(() => polls(third) >= 4, () => third.err);
  sample();
  for (const [child, n] of [[first, 1], [second, 2]]) {
    const returned = performance.now();
    assert.equal(run('return', lease(n), '--by', 'holder-' + n).status, 0);
    assert.equal(await child.done, 0, child.err);
    // The budget is five seconds; allow a loaded test host twice that. The
    // fallback poll alone could take fifteen.
    assert.ok(child.closedAt - returned < 10_000, `admitted after ${Math.round(child.closedAt - returned)} ms`);
    assert.ok(slot(child));
  }
  assert.equal(third.exitCode, null, 'the youngest waiter still waits');

  // A fresh host sample wakes a waiter that the gate refused.
  await until(() => polls(third) >= 6, () => third.err);
  const sampled = performance.now(); sample({ cores: 16 });
  assert.equal(await third.done, 0, third.err);
  assert.ok(third.closedAt - sampled < 10_000, `admitted after ${Math.round(third.closedAt - sampled)} ms`);
  assert.deepEqual(queued(), []);

  // Stopping either process between polls leaves neither a queue record nor a hold.
  sample(); const holds = fs.readdirSync(path.join(root, 'locks')).sort();
  for (const [target, signal, expected] of [['shell', 'SIGTERM', 143], ['shell', 'SIGINT', 130], ['loop', 'SIGTERM', 143], ['shell', 'SIGKILL', 'SIGKILL']]) {
    const child = start(`${target}-${signal}`); await until(() => polls(child) >= 2, () => child.err);
    const [pid] = loops(child); assert.equal(queued().length, 2);
    process.kill(target === 'shell' ? child.pid : pid, signal);
    assert.equal(await child.done, expected);
    await until(() => !alive(pid), `${target} ${signal}: loop ${pid} survived`);
    assert.deepEqual(queued(), [], `${target} ${signal}`);
  }
  assert.deepEqual(fs.readdirSync(path.join(root, 'locks')).sort(), holds);

  // Later polls of all waiters share one remote cleanup probe per slot.
  fs.writeFileSync(path.join(root, 'devbox-cleanup-pending', lease(5) + '.json'), '{}');
  const pending = [start('pending-one'), start('pending-two')];
  await until(() => pending.every(child => polls(child) >= 4), () => pending.map(child => child.err).join('\n'));
  const probes = fs.readFileSync(checks, 'utf8').trim().split('\n').length;
  assert.ok(probes >= 1 && probes <= 3, `${probes} probes`);
  for (const child of pending) { child.kill('SIGTERM'); assert.equal(await child.done, 143); }

  console.log('PASS pool wait loop: one process, prompt FIFO wake-up, sample wake-up, cancellation, orphan exit, shared cleanup probes');
  console.log(`ALL ${assertions} ASSERTIONS PASSED`);
} finally {
  for (const child of children) child.kill('SIGTERM');
  await Promise.all([...children].map(child => child.done));
  fs.rmSync(root, { recursive: true, force: true });
}
