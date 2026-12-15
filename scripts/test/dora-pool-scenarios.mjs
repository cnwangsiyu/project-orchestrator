import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { doraPool, startController } from '../res/dora-pool.mjs';
import { doraDeviceCommand, DoraError, occupiedCount, parseDoraResult } from '../res/dora-common.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dora-pool-test-'));
const context = { by: 'holder', project: 'fixture', task: 'pool' };
const identity = Object.entries(context).flatMap(([k, v]) => ['--' + k, v]);
const cleanup = { release: 'generation absent', packages: 'all absent' };
const count = n => async () => ({ page: 1, page_size: 100, total: n,
  devices: Array.from({ length: n }, (_, i) => ({ serial: 'FAKE-' + i })) });
try {
  const httpTimeout = { code: 'HTTP_ERROR', details: { reason: 'Request timeout; private provider diagnostics' } };
  const readback = (verb, args, errors) => {
    const calls = [];
    const result = doraDeviceCommand(verb, args, {
      async run(exe, argv, _label, { timeout }) {
        assert.equal(exe, 'bytedcli');
        assert.equal(argv[argv.indexOf('--http-retry-count') + 1], '0');
        calls.push([Number(argv[argv.indexOf('--http-timeout-ms') + 1]), timeout]);
        const error = errors.shift();
        if (error instanceof DoraError) throw error;
        return { code: error ? 1 : 0, output: JSON.stringify(error ? { status: 'error', error } : { status: 'success', data: { verified: true } }) };
      },
      async wait(ms) { assert.equal(ms, 500); },
    });
    return { result, calls };
  };
  for (const error of [httpTimeout, { code: 429 }, { status_code: 503 }, Object.assign(new DoraError('Dora get: timed out'), { code: 'TIMEOUT' })]) {
    const { result, calls } = readback('get', ['--serial', 'FAKE-1'], [error]);
    assert.deepEqual(await result, { verified: true });
    assert.deepEqual(calls, [[10_000, 15_000], [18_000, 23_000]]);
  }
  const busy = readback('list', ['--scope', 'occupied'], [{ code: 429 }, { code: 503 }]);
  await assert.rejects(busy.result, /^Error: Dora list: provider HTTP 503$/);
  assert.equal(busy.calls.length, 2);
  for (const [verb, args, error, message] of [
    ['get', [], { code: 403 }, 'provider HTTP 403'], ['get', [], { code: 'DORA_DEVICE_NOT_FOUND' }, 'command failed'],
    ['release', [], httpTimeout, 'provider request timed out'], ['occupy', [], { code: 503 }, 'provider HTTP 503'],
    ['list', ['--scope', 'public'], { code: 503 }, 'provider HTTP 503'],
  ]) {
    const { result, calls } = readback(verb, args, [error]);
    await assert.rejects(result, { message: `Dora ${verb}: ${message}` });
    assert.equal(calls.length, 1);
  }
  assert.equal(await occupiedCount(count(10)), 10);
  assert.throws(() => parseDoraResult('occupy', 1, JSON.stringify({ status: 'error', error: { message: 'Over Max Debugging Device Count: current=10, limit=10' } })), error => error.code === 'QUOTA' && error.current === 10 && error.limit === 10);
  await assert.rejects(occupiedCount(async () => ({ page: 1, page_size: 0, total: 0, devices: [] })), /incomplete/);
  await assert.rejects(occupiedCount(async () => ({ page: 1, page_size: 100, total: 2, devices: [{ serial: 'same' }, { serial: 'same' }] })), /ambiguous/);
  const quota = await doraPool([...identity, '--count', '3', '--platform', 'android'], { dir, call: count(8), start: assert.fail });
  assert.deepEqual(quota, { status: 'QUOTA', current: 8, limit: 10, requested: 3 });
  await assert.rejects(doraPool([...identity, '--count', '1', '--platform', 'android', '--idc', 'fixture'],
    { dir, call: assert.fail }), /iOS only/);
  for (const platform of ['android', 'ios']) {
    const requested = platform === 'ios' ? 10 : 3;
    const active = new Map(), releases = [], stops = [];
    const deps = { dir, call: count(0), start(id, args, publish) {
      const index = active.size, handle = String(index).repeat(32);
      assert.equal(args[args.indexOf('--minutes') + 1], '240');
      if (platform === 'ios') assert.equal(args[args.indexOf('--prefer-idc') + 1], 'fixture');
      const row = { ...(platform === 'ios' && { idc: 'fixture' }), status: id === 'dora-ios' ? 'READY' : 'LEASED', generation: handle, session: handle, receipt: '/unused' };
      let settle;
      const done = new Promise(resolve => { settle = resolve; });
      active.set(handle, settle); publish(row);
      return { ready: Promise.resolve(row), done, stop: () => { stops.push(handle); settle({ status: 'PASS', cleanup }); } };
    }, async release(verb, args) {
      const handle = args.at(-1); releases.push(handle);
      assert.equal(verb, platform === 'android' ? 'dora-release' : 'release');
      active.get(handle)({ status: 'PASS', cleanup });
      return { status: 'PASS', cleanup };
    }, emit(row) {
      assert.equal(row.sessions.length, requested);
      if (platform === 'ios') assert(row.sessions.every(session => session.idc === 'fixture'));
      assert.equal(active.size, requested);
      assert.deepEqual(releases, []);
      void doraPool([...identity, '--release-all'], deps).then(result => assert.equal(result.status, 'PASS'));
    } };
    const result = await doraPool([...identity, '--count', String(requested), '--platform', platform, '--minutes', '240',
      ...(platform === 'ios' ? ['--prefer-idc', 'fixture'] : [])], deps);
    assert.equal(result.status, 'PASS');
    assert.equal(releases.length, requested);
    assert.equal(new Set(releases).size, requested);
    fs.unlinkSync(result.manifest);
  }
  fs.writeFileSync(path.join(dir, 'dora-pool-aaaa.json'), JSON.stringify({ ...context, task: 'other', sessions: [{ generation: 'foreign' }] }));
  assert.equal((await doraPool([...identity, '--release-all'], { dir, release: assert.fail })).status, 'PASS');
  fs.writeFileSync(path.join(dir, 'dora-pool-bbbb.json'), JSON.stringify({ ...context, by: 'previous-holder', sessions: [{ device: 'dora-android', generation: 'a'.repeat(32) }] }));
  let releasedAs;
  const oldHolder = await doraPool([...identity, '--release-all'], { dir, release: async (_, args) => { releasedAs = args[args.indexOf('--by') + 1]; return { status: 'PASS', cleanup }; } });
  assert.equal(oldHolder.status, 'PASS'); assert.equal(releasedAs, 'previous-holder');
  fs.unlinkSync(path.join(dir, 'dora-pool-bbbb.json'));
  let stopped = 0, finishFirst;
  const partial = await doraPool([...identity, '--count', '3', '--platform', 'android'], { dir, call: count(0), start(_, __, publish) {
    if (!finishFirst) {
      const done = new Promise(resolve => { finishFirst = resolve; });
      const ready = { status: 'LEASED', generation: 'a'.repeat(32) }; publish(ready);
      return { ready: Promise.resolve(ready), done, stop() { stopped++; finishFirst({ status: 'PASS', cleanup }); } };
    }
    return { ready: Promise.resolve(null), done: Promise.resolve({ status: 'QUOTA', current: 10, limit: 10 }), stop() {} };
  } });
  assert.equal(partial.status, 'QUOTA'); assert(stopped > 0);

  // The actual device CLI emits pretty JSON, possibly split across chunks.
  const child = new EventEmitter();
  Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kill() { assert.fail('unexpected stop'); } });
  const ready = { status: 'READY', session: 'handle', receipt: '/receipt' }, published = [];
  const controller = startController('dora-ios', [], row => published.push(row), () => child);
  const wire = JSON.stringify(ready, null, 2) + '\n' + JSON.stringify({ status: 'PASS', cleanup }, null, 2) + '\n';
  for (let i = 0; i < wire.length; i += 7) child.stdout.write(wire.slice(i, i + 7));
  child.emit('close', 0);
  assert.deepEqual(await controller.ready, ready);
  assert.equal((await controller.done).status, 'PASS');
  assert.equal(published.length, 1);
  console.log('Dora pool quota, parallel sessions, task-scoped release and failure unwind passed');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
