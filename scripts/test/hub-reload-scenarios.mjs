#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { admitHubTurn, readHubStarts, tryHubDrain } from '../lib/hub-admission.mjs';
import { hubActivity, reloadHub } from '../lib/hub-reload.mjs';
import { HUB_STALE_MS, hubCodeStatus, hubCodeWarning, readHubLiveCode, recordHubSwitch, writeHubRuntime } from '../lib/hub-revision.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-reload-'));
const script = path.join(tmp, 'kit/scripts/codex-worker.mjs');
const hub = 'ws://127.0.0.1:1', alias = 'ws://localhost:1', account = 'main';
const previous = 'a'.repeat(40), desired = 'b'.repeat(40);
const startedAt = Date.now() - 10_000;
const startedTick = process.hrtime.bigint().toString();
const old = { pid: 10, childPid: 11, revision: previous, startedAt, startedTick, entry: script, hub };
const replacement = { ...old, pid: 20, childPid: 21, startedAt: Date.now(), revision: desired };
const report = message => console.log(`ok   ${message}`);

function fixture(name, active = [], { healthy = true, runtime = old, maxWaitMs = 200_000 } = {}) {
  const home = path.join(tmp, name), lines = [], seen = [];
  fs.mkdirSync(home);
  let row = runtime, clock = 0, kicks = 0;
  const tick = async ms => { clock += ms; };
  const fake = { home, account, hub, script, maxWaitMs, log: line => lines.push(line),
    now: () => clock, pause: tick, read: () => row, live: () => ({ revision: desired }), alive: () => true,
    activity: async () => { seen.push(kicks); return active.shift() ?? null; },
    platform: {
      service: async () => ({ pid: row?.pid ?? old.pid }),
      kickstart: async () => {
        const blocked = await admitHubTurn(home, alias, 'racing', () => assert.fail('submitted while draining'), () => {}).catch(e => e);
        assert.equal(blocked.code, 'HUB_DRAINING');
        kicks++;
        row = replacement;
      },
      healthy: async () => {
        await assert.rejects(admitHubTurn(home, alias, 'health-race', () => assert.fail('submitted before health'), () => {}), { code: 'HUB_DRAINING' });
        return healthy;
      },
    },
  };
  return { fake, home, lines, seen, kicks: () => kicks, clock: () => clock };
}

try {
  const f = fixture('drain', ['running or queued turns', null, 'new launch won the first race', null, null]);
  await reloadHub(f.fake);
  assert.equal(f.kicks(), 1);
  assert.deepEqual(f.seen, [0, 0, 0, 0, 0]);
  assert.ok(f.clock() >= 30_000);
  assert.match(f.lines.join('\n'), /waiting: running or queued turns\nwaiting: new launch won the first race/);
  assert.match(f.lines.at(-1), new RegExp(`reloaded: old pid=10 child=11 revision=${previous}; new pid=20 child=21 revision=${desired}`));
  await reloadHub(f.fake);
  assert.match(f.lines.at(-1), /unchanged/);
  assert.equal(f.kicks(), 1);
  const same = fixture('same', [], { runtime: replacement });
  await reloadHub(same.fake);
  assert.equal(same.kicks(), 0);
  assert.deepEqual(same.seen, []);
  report('stale busy hub waits; second census catches a racing launch; owned idle hub restarts once; current revision is a no-op');

  const failure = fixture('failure', [], { healthy: false });
  await assert.rejects(reloadHub(failure.fake), /health failed after kickstart.*old pid=10.*new pid=20/);
  assert.equal(failure.kicks(), 1);
  assert.equal(failure.clock(), 45_000);
  let afterHealthFailure;
  await admitHubTurn(failure.home, hub, 'after', async () => ({ turnId: 'new' }), (_, clear) => { afterHealthFailure = clear; });
  afterHealthFailure();
  report('health failure is reported without a second kick; the fence remains active through health checks and releases at the deadline');

  const legacy = fixture('legacy', [], { runtime: null });
  await assert.rejects(reloadHub(legacy.fake), /owner must bootstrap/);
  const standby = fixture('standby', [], { runtime: { ...old, childPid: null } });
  await assert.rejects(reloadHub(standby.fake), /does not own/);
  const unknown = fixture('unknown', [], { maxWaitMs: 40 });
  unknown.fake.activity = async () => { throw Error('unavailable'); };
  await assert.rejects(reloadHub(unknown.fake), /deadline exceeded \(hub activity unconfirmed\)/);
  assert.equal(legacy.kicks() + standby.kicks() + unknown.kicks(), 0);
  report('legacy revision, unmanaged standby, or an unavailable census cannot authorize kickstart');

  const home = path.join(tmp, 'receipts');
  fs.mkdirSync(home);
  const calls = [];
  let active = true, terminal = false;
  const probe = { home, hub, runtime: old, timeoutMs: 100, connect: async () => ({ close() {}, async call(method, params) {
    calls.push({ method, params });
    if (method === 'thread/loaded/list') return params.cursor == null ? { data: ['idle'], nextCursor: 'next' } : { data: ['later'] };
    return { thread: { id: params.threadId, status: { type: active && params.threadId === 'later' ? 'active' : 'idle' },
      turns: params.includeTurns && terminal ? [{ id: 'acknowledged', status: 'completed' }] : [] } };
  }}) };
  assert.equal(await hubActivity(probe), 'running or queued turns');
  assert.ok(calls.some(c => c.params.cursor === 'next'));
  assert.equal(calls.filter(c => c.method === 'thread/read').every(c => c.params.includeTurns === false), true);
  active = false;
  assert.equal(await hubActivity(probe), null);
  let ack, clear;
  const submit = admitHubTurn(home, alias, 'submitted', () => new Promise(resolve => { ack = resolve; }), (_, remove) => { clear = remove; });
  assert.equal(await hubActivity(probe), 'turn start awaiting acknowledgement or unconfirmed');
  const release = tryHubDrain(home, hub, 5000);
  assert.equal(tryHubDrain(home, alias, 5000), null);
  ack({ turn: { id: 'acknowledged' } });
  await submit;
  assert.equal(await hubActivity(probe), 'acknowledged turn not confirmed terminal');
  terminal = true;
  assert.equal(await hubActivity(probe), null);
  clear(); // This is idempotent if census already removed it.
  release();
  await assert.rejects(admitHubTurn(home, alias, 'rejected', async () => {
    throw Object.assign(Error('rejected'), { rpcError: { code: -1 } });
  }, () => {}), /rejected/);
  assert.equal(readHubStarts(home, hub, startedTick).length, 0);
  await assert.rejects(admitHubTurn(home, alias, 'lost', async () => { throw Error('connection lost'); }, () => {}), /connection lost/);
  assert.equal(await hubActivity(probe), 'turn start awaiting acknowledgement or unconfirmed');
  report('all loaded pages are checked; aliases share exclusion; pending, just-acknowledged and lost starts are fenced');

  const checkout = path.dirname(path.dirname(script));
  fs.mkdirSync(checkout);
  const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture');
  const rev = git('rev-parse', 'HEAD');
  recordHubSwitch(home, checkout);
  const stamp = readHubLiveCode(home, checkout);
  assert.equal(stamp.revision, rev);
  assert.ok(stamp.changedAt >= startedAt);
  recordHubSwitch(home, checkout);
  assert.deepEqual(readHubLiveCode(home, checkout), stamp);
  writeHubRuntime(home, account, old);
  const code = now => hubCodeStatus(home, account, { live: stamp, now, alive: () => true });
  assert.equal(code(stamp.changedAt + HUB_STALE_MS).stale, false);
  assert.match(hubCodeWarning(account, code(stamp.changedAt + HUB_STALE_MS + 1)), /stale code for over 1 h/);
  assert.equal(hubCodeStatus(home, 'legacy', { live: stamp }).loadedRevision, null);
  report('revision age follows the live switch; duplicate scheduling does not reset the warning clock');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
