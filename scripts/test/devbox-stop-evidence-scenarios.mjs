#!/usr/bin/env node
// `stop` must account for every attempt of its own run, including returned slots.
// Recorded runs, a scripted SSH and a scripted res: no live registry or host.
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { processIdentity } from '../lib/process-identity.mjs';
import { runnerSettled, stopBudgetMs } from '../lib/devbox-stop-evidence.mjs';

const script = fileURLToPath(new URL('../devbox-run.mjs', import.meta.url));
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-stop-evidence-')));
const root = '/fixtures/devbox-run', target = 'runner@192.0.2.1';
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const store = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };

// Remote state is one file per control: { launched, live, stuck, unreachable, hang, containers, dockerDown }.
const wireFixture = fileURLToPath(new URL('./fixtures/devbox-wire.cjs', import.meta.url));
const ssh = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const command = process.argv.at(-1), dir = process.env.STOP_FIXTURE;
const op = /^# devbox-run:([\\w-]+)/.exec(command)?.[1];
if (!['cleanup', 'cleanup-pending'].includes(op) || process.argv.at(-2) !== '${target}') process.exit(99);
const { data } = require(${JSON.stringify(wireFixture)})(command);
const run = path.basename(data.control), file = path.join(dir, 'remote', run + '.json');
const log = event => fs.appendFileSync(path.join(dir, 'ssh.ndjson'), JSON.stringify({ event, op, run }) + '\\n');
const job = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : null;
log('start');
setTimeout(() => {
  log('end');
  if (job?.unreachable) { console.error('Connection timed out'); process.exit(255); }
  if (op === 'cleanup') {
    if (job?.stuck) { console.error('DEVBOX_CLEANUP=' + JSON.stringify({ run, pgid: 7, count: 1, ownerAlive: false })); process.exit(70); }
    if (job?.dockerDown) { console.error('DEVBOX_CLEANUP=' + JSON.stringify({ run, pgid: 7, count: 0, ownerAlive: false, containers: null, removedContainers: [], unownedContainers: [], containerError: 'Docker did not answer in time' })); process.exit(70); }
    if (job?.containers) console.error('DEVBOX_CLEANUP=' + JSON.stringify({ run, pgid: 7, count: 0, ownerAlive: false, containers: 0, removedContainers: job.containers, unownedContainers: [{ name: 'not-proven' }] }));
    fs.writeFileSync(file, JSON.stringify({ ...job, live: false, fenced: true, containers: undefined })); console.log('group-gone'); return;
  }
  if (!job && !data.allowMissing) process.exit(1);
  const live = Boolean(job?.live), containers = job?.dockerDown ? null : job?.containers?.length || 0;
  console.log(JSON.stringify({ run, containers, clean: !live && containers === 0, count: live ? 1 : 0, units: 0, pgid: job?.launched ? 7 : null, launched: Boolean(job?.launched) }));
}, job?.hang ? 60000 : Number(process.env.STOP_DELAY || 0));
`;
const res = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const [action, slot, flag, by] = process.argv.slice(2), lock = path.join(process.env.RES_DIR, 'locks', slot + '.d');
if (action !== 'return' || flag !== '--by' || !fs.readFileSync(path.join(lock, 'info'), 'utf8').includes('by\\t' + by + '\\n')) process.exit(9);
fs.appendFileSync(path.join(process.env.STOP_FIXTURE, 'returns'), slot + ' ' + by + '\\n'); fs.rmSync(lock, { recursive: true });
`;

// jobs: one list per shard of { slot, attempt, held, remote, started, foreign }.
function fixture(shards, { legacy = false, finished = true } = {}) {
  const dir = fs.mkdtempSync(path.join(temp, 'run-')), out = path.join(dir, 'out'), shared = path.join(dir, 'shared'), bin = path.join(dir, 'bin');
  for (const name of [out, bin, path.join(shared, 'locks'), path.join(dir, 'remote')]) fs.mkdirSync(name, { recursive: true });
  fs.writeFileSync(path.join(bin, 'ssh'), ssh, { mode: 0o755 }); fs.writeFileSync(path.join(bin, 'res'), res, { mode: 0o755 });
  fs.writeFileSync(path.join(shared, 'resources.tsv'), Array.from({ length: 40 }, (_, i) =>
    `devbox-cn-${i + 1}\tremote\topen\t-\t${target} caps=node\n`).join(''));
  const runId = randomUUID(), by = shard => `fixture-s${shard}-1`, pid = 2147483000;
  const hold = (slot, holder, holderPid) => {
    const lock = path.join(shared, 'locks', slot + '.d'); fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'info'), `by\t${holder}\npid\t${holderPid}\nhost\t${os.hostname()}\nstart\t1\n`);
  };
  const recorded = shards?.map((items, index) => items.map((item, position) => {
    const run = randomUUID(), control = `${root}/runs/${run}`;
    if (item.remote) store(path.join(dir, 'remote', run + '.json'), item.remote);
    if (item.held) hold(item.slot, by(index + 1), pid + index);
    if (item.foreign) hold(item.slot, 'someone-else', process.pid);
    return { ...item, run, attempt: item.attempt ?? position + 1, record: { control, root, target, by: by(index + 1), pid: pid + index } };
  }));
  store(path.join(out, 'run.json'), legacy ? { runId } : { runId, evidence: 2, runner: processIdentity(process.pid),
    ...(shards ? { shards: shards.length } : {}), ...(finished ? { finished: true } : {}) });
  for (const [index, items] of (recorded || []).entries()) {
    const last = items.at(-1), head = last ? { slot: last.slot, retainedRun: last.record } : {};
    if (!legacy || last) store(path.join(out, `active-${index + 1}.json`), legacy ? { runId, ...head }
      : { runId, shard: index + 1, owner: null, ...head, runs: items.map(({ slot, attempt, record, started = true }) => ({ attempt, slot, ...record, started })) });
  }
  if (recorded && finished) store(path.join(out, 'summary.json'), { runId, shards: recorded.map((items, index) => ({ shard: index + 1,
    attempts: items.length ? [...new Map(items.map(item => [item.attempt, item])).values()].map(item => ({ slot: item.slot, host: '192.0.2.1', returned: !item.held, commandStarted: item.started ?? true }))
      : [{ slot: null, host: null }] })) });
  const lines = name => fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n') : [];
  return { dir, out, shared, runId, jobs: recorded?.flat() || [], by,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RES_DIR: shared, RULES_SHARED: shared, DEVBOX_CACHE_DIR: shared, RES_COMMAND: 'res', STOP_FIXTURE: dir },
    calls: () => lines('ssh.ndjson').map(JSON.parse), returns: () => lines('returns'),
    lock: slot => path.join(shared, 'locks', slot + '.d', 'info'), marker: slot => path.join(shared, 'devbox-cleanup-pending', slot + '.json') };
}
async function stop(f, env = {}) {
  const begun = Date.now();
  const child = spawn(process.execPath, [script, 'stop', '--out', f.out, '--run-id', f.runId], { env: { ...f.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 110_000);
  const code = await new Promise(resolve => child.once('close', resolve)); clearTimeout(watchdog);
  const receipt = fs.existsSync(path.join(f.out, 'stop-result.json')) ? json(path.join(f.out, 'stop-result.json')) : null;
  assert.equal(receipt?.exit, code, stdout + stderr);
  return { code, stdout, stderr, receipt, ms: Date.now() - begun, statuses: receipt.results.map(row => row.status) };
}
const cleaned = f => f.calls().filter(call => call.event === 'start' && call.op === 'cleanup').map(call => call.run);
const gone = { launched: true }, live = { launched: true, live: true };

const cases = {
  async 'all slots returned and clean, across retries and rotated controls'() {
    const f = fixture([[{ slot: 'devbox-cn-1', remote: gone }, { slot: 'devbox-cn-2', remote: gone }],
      [{ slot: 'devbox-cn-3', attempt: 1, remote: gone }, { slot: 'devbox-cn-3', attempt: 1, remote: gone }]]);
    const r = await stop(f);
    assert.equal(r.code, 0, r.stderr); assert.deepEqual(r.statuses, Array(4).fill('confirmed-gone'));
    assert.deepEqual(new Set(r.receipt.results.map(row => row.control)), new Set(f.jobs.map(job => job.record.control)));
    assert.deepEqual(cleaned(f), [], 'a finished job is only read'); assert.equal(r.receipt.nothingLaunched, false);
  },
  async 'a returned slot whose old job still runs is cancelled'() {
    const f = fixture([[{ slot: 'devbox-cn-1', remote: live }], [{ slot: 'devbox-cn-2', remote: gone }]]);
    const r = await stop(f);
    assert.equal(r.code, 0, r.stderr); assert.deepEqual(r.statuses, ['confirmed-gone', 'confirmed-gone']);
    assert.deepEqual(cleaned(f), [f.jobs[0].run]); assert.deepEqual(f.returns(), []);
  },
  async 'a returned slot whose old job cannot be stopped exits 70 and guards the slot'() {
    const f = fixture([[{ slot: 'devbox-cn-1', remote: { ...live, stuck: true } }]]);
    const r = await stop(f);
    assert.equal(r.code, 70); assert.deepEqual(r.statuses, ['unconfirmed']); assert.deepEqual(r.receipt.kept, []);
    assert.doesNotMatch(r.stderr, /KEPT LEASE/); assert.equal(json(f.marker('devbox-cn-1')).runs[0].runId, f.runId);
  },
  async 'a slot now held by someone else is untouched'() {
    for (const remote of [live, { ...live, stuck: true }]) {
      const f = fixture([[{ slot: 'devbox-cn-1', remote, foreign: true }]]), before = fs.readFileSync(f.lock('devbox-cn-1'), 'utf8');
      const r = await stop(f);
      assert.equal(r.code, remote.stuck ? 70 : 0, r.stderr); assert.equal(fs.readFileSync(f.lock('devbox-cn-1'), 'utf8'), before);
      assert.deepEqual(f.returns(), []); assert.deepEqual(r.receipt.kept, []);
      assert.ok(f.calls().every(call => call.run === f.jobs[0].run), 'only this run\'s own control is addressed');
    }
  },
  async 'nothing launched, before or after shards existed'() {
    const early = fixture(null), r = await stop(early);
    assert.equal(r.code, 0, r.stderr); assert.equal(r.receipt.nothingLaunched, true); assert.deepEqual(r.receipt.results, []);
    assert.match(r.stdout, new RegExp(`^nothing launched: run ${early.runId} started no remote job$`, 'm')); assert.deepEqual(early.calls(), []);
    // One shard never got a host; the other was prepared, but its job never started.
    const prepared = fixture([[], [{ slot: 'devbox-cn-1', started: false }]]), p = await stop(prepared);
    assert.equal(p.code, 0, p.stderr); assert.equal(p.receipt.nothingLaunched, true); assert.deepEqual(p.statuses.sort(), ['never-launched', 'never-launched']);
    assert.deepEqual(cleaned(prepared), [prepared.jobs[0].run], 'a late launch is refused'); assert.match(p.stdout, /^nothing launched: /m);
  },
  async 'missing or unreadable evidence is never success'() {
    const two = () => fixture([[{ slot: 'devbox-cn-1', remote: gone }], [{ slot: 'devbox-cn-2', remote: gone }]]);
    for (const damage of [
      f => { fs.unlinkSync(path.join(f.out, 'active-2.json')); fs.unlinkSync(path.join(f.out, 'summary.json')); },
      f => fs.writeFileSync(path.join(f.out, 'active-2.json'), '{'),
      f => store(path.join(f.out, 'active-2.json'), { runId: randomUUID(), runs: [] }),
      f => store(path.join(f.out, 'active-2.json'), { runId: f.runId, shard: 2, owner: null, runs: [] }),
      f => fs.unlinkSync(path.join(f.out, 'active-2.json')),
      f => fs.writeFileSync(path.join(f.out, 'summary.json'), '{'),
      f => fs.unlinkSync(path.join(f.dir, 'remote', f.jobs[1].run + '.json')),
    ]) {
      const f = two(); damage(f); const r = await stop(f);
      assert.equal(r.code, 70, damage + r.stdout); assert.ok(r.statuses.includes('unconfirmed')); assert.match(r.stderr, /^BLOCKED: /m);
      assert.ok(r.receipt.results.some(row => row.slot === 'devbox-cn-1' && row.status === 'confirmed-gone'), 'the other shard is still checked');
      assert.ok(!fs.existsSync(f.marker('devbox-cn-2')), 'no marker that nothing could ever clear');
    }
  },
  async 'runs from an older runner'() {
    const known = fixture([[{ slot: 'devbox-cn-1', remote: gone }]], { legacy: true }), r = await stop(known);
    assert.equal(r.code, 0, r.stderr); assert.deepEqual(r.statuses, ['confirmed-gone']);
    // Only the newest attempt was recorded, so the first one stays unexplained.
    const retried = fixture([[{ slot: 'devbox-cn-1', remote: gone }, { slot: 'devbox-cn-2', remote: gone }]], { legacy: true }), s = await stop(retried);
    assert.equal(s.code, 70); assert.deepEqual(s.statuses.sort(), ['confirmed-gone', 'unconfirmed']);
    const silent = fixture(null, { legacy: true }), n = await stop(silent, { DEVBOX_STOP_BUDGET_SECONDS: '6' });
    assert.equal(n.code, 70, 'no summary and no launch record'); assert.equal(n.receipt.nothingLaunched, false);
  },
  async 'a held lease is returned only when every job on that slot is gone'() {
    const clean = fixture([[{ slot: 'devbox-cn-1', remote: live, held: true }]]), r = await stop(clean);
    assert.equal(r.code, 0, r.stderr); assert.deepEqual(clean.returns(), [`devbox-cn-1 ${clean.by(1)}`]); assert.equal(r.receipt.results[0].returned, true);
    const mixed = fixture([[{ slot: 'devbox-cn-1', attempt: 1, remote: { ...live, stuck: true } }, { slot: 'devbox-cn-1', attempt: 1, remote: gone, held: true }]]);
    const s = await stop(mixed);
    assert.equal(s.code, 76); assert.deepEqual(mixed.returns(), []); assert.match(s.stderr, /^KEPT LEASE: lease=fixture-s1-1 .* slot=devbox-cn-1 /m);
  },
  async 'a container of the run is removed and counted before the lease is returned'() {
    const left = fixture([[{ slot: 'devbox-cn-1', remote: { ...gone, containers: [{ name: 'mine' }] }, held: true }]]), r = await stop(left);
    assert.equal(r.code, 0, r.stderr); assert.deepEqual(cleaned(left), [left.jobs[0].run], 'no process was left, only the container');
    const [row] = r.receipt.results;
    assert.deepEqual([row.status, row.returned, row.containers, row.removedContainers, row.unownedContainers],
      ['confirmed-gone', true, 0, [{ name: 'mine' }], [{ name: 'not-proven' }]]);
    const down = fixture([[{ slot: 'devbox-cn-1', remote: { ...gone, dockerDown: true }, held: true }]]), s = await stop(down, { DEVBOX_STOP_BUDGET_SECONDS: '12' });
    assert.equal(s.code, 76); assert.deepEqual(down.returns(), []); assert.equal(s.receipt.results[0].containers, null);
    assert.match(s.stderr, /^KEPT LEASE: .* slot=devbox-cn-1 /m); assert.match(s.stderr, /containers unconfirmed: Docker did not answer in time/);
  },
  async 'a live runner is waited for, because it may still launch'() {
    const f = fixture([[{ slot: 'devbox-cn-1', remote: live }]], { finished: false }), pending = stop(f, { DEVBOX_STOP_BUDGET_SECONDS: '20' });
    while (!f.calls().some(call => call.op === 'cleanup')) await new Promise(resolve => setTimeout(resolve, 50));
    // The runner records one more job after the first one was already cancelled.
    const file = path.join(f.out, 'active-1.json'), active = json(file), run = randomUUID();
    store(path.join(f.dir, 'remote', run + '.json'), live);
    active.runs.push({ ...active.runs[0], attempt: 2, control: `${root}/runs/${run}` }); store(file, active);
    store(path.join(f.out, 'run.json'), { ...json(path.join(f.out, 'run.json')), finished: true });
    const r = await pending;
    assert.equal(r.code, 0, r.stderr); assert.equal(r.receipt.results.length, 2); assert.ok(cleaned(f).includes(run));
    const alive = fixture([[{ slot: 'devbox-cn-1', remote: gone }]], { finished: false }), s = await stop(alive, { DEVBOX_STOP_BUDGET_SECONDS: '7' });
    assert.equal(s.code, 70); assert.match(s.stderr, /runner is still active/);
    const dead = { pid: 2147483647, started: 'x', name: 'node' };
    store(path.join(alive.out, 'run.json'), { runId: alive.runId, evidence: 2, runner: dead, shards: 1 });
    assert.equal(runnerSettled(alive.out, alive.runId), false, 'a shard that has not signed in may still start');
    store(path.join(alive.out, 'active-1.json'), { ...json(path.join(alive.out, 'active-1.json')), owner: dead });
    assert.equal(runnerSettled(alive.out, alive.runId), true);
  },
  async 'many shards on one host stay within the time and connection limits'() {
    const many = remote => fixture(Array.from({ length: 32 }, (_, i) => [{ slot: `devbox-cn-${i + 1}`, remote }]));
    const quick = many(live), r = await stop(quick, { STOP_DELAY: '100' });
    assert.equal(r.code, 0, r.stderr); assert.equal(r.receipt.counts.confirmedGone, 32); assert.ok(r.ms < 60_000, `${r.ms} ms`);
    let open = 0, peak = 0;
    for (const call of quick.calls()) { open += call.event === 'start' ? 1 : -1; peak = Math.max(peak, open); }
    assert.ok(peak > 1 && peak <= 6, `peak ${peak}`);
    const hung = many({ ...live, hang: true }), s = await stop(hung, { DEVBOX_STOP_BUDGET_SECONDS: '12' });
    assert.equal(s.code, 70); assert.equal(s.receipt.counts.unconfirmed, 32); assert.ok(s.ms < 24_000, `${s.ms} ms`);
    assert.equal(stopBudgetMs('9999'), 80_000); assert.equal(stopBudgetMs(''), 80_000);
  },
};
try {
  // Load-sensitive timing runs alone; the rest wait mostly on retry delays.
  const entries = Object.entries(cases), last = entries.pop();
  const failures = (await Promise.all(entries.map(([name, run]) => run().then(() => console.log('PASS ' + name),
    error => { console.error('FAIL ' + name); return error; })))).filter(Boolean);
  if (failures.length) throw new AggregateError(failures, `${failures.length} stop case(s) failed`);
  await last[1](); console.log('PASS ' + last[0]);
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
