#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sweepDevboxLeases } from '../lib/devbox-lease-sweep.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-lease-sweep-'));
const res = fileURLToPath(new URL('../res/res', import.meta.url));
const bin = path.join(root, 'bin');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const json = file => JSON.parse(read(file));
const lines = file => read(file).trim().split('\n').map(JSON.parse);
const write = (file, data) => {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
};
const store = (file, value) => write(file, JSON.stringify(value));
const now = Date.now(), day = 86400_000;
const owner = 'b0000000-0000-4000-b000-000000000001';
const fallback = '9850afbb-edd7-492b-b885-913ccbf40020';
const host = os.hostname(), dead = '2147483647';
const since = '2026-12-01 01:00';
const row = (id, address, tags = '') => `${id}\tremote\topen\t-\trunner@${address} root=/fixtures/devbox-run ${tags}`;
function hold(slot, by, { pid = dead, ownerHost = host, age = 2 * day, retained = false, project = 'fixture' } = {}) {
  const value = { by, pid, host: ownerHost, project, task: 'sweep', since, for: 'test', start: Math.floor((now - age) / 1000),
    ...(retained ? { remote_cleanup_required: 1 } : {}) };
  write(`locks/${slot}.d/info`, Object.entries(value).map(([k, v]) => `${k}\t${v}\n`).join(''));
}
const exists = slot => fs.existsSync(path.join(root, 'locks', slot + '.d'));
const run = (...args) => spawnSync(res, args, { encoding: 'utf8', timeout: 10000 });
const metrics = age => ({ at: (now - age) / 1000, cores: 8, memAvailableGiB: 20, freeGiB: 100, load5: 1 });
const sampleFile = index => `devbox-metrics/192.0.2.${index}.json`;
const wireFixture = fileURLToPath(new URL('./fixtures/devbox-wire.cjs', import.meta.url));
const sweep = (time = now) => sweepDevboxLeases({ sessions: [{ project: 'fixture', sessionId: owner }], clock: () => time });

try {
  assert.throws(() => process.kill(Number(dead), 0), { code: 'ESRCH' });
  Object.assign(process.env, { RES_DIR: root, RULES_SHARED: root, DEVBOX_CACHE_DIR: root, PATH: `${bin}:${process.env.PATH}` });
  fs.mkdirSync(bin);
  write('bin/ssh', `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), command = args.at(-1), target = args.at(-2);
const op = /^# devbox-run:([^\\n]+)/.exec(command)?.[1];
if (!op || !args.includes('BatchMode=yes') || !args.includes('ConnectTimeout=15') || !/^runner@192\\.0\\.2\\.[1-4]$/.test(target)) process.exit(99);
const { data } = require(${JSON.stringify(wireFixture)})(command);
fs.appendFileSync(path.join(process.env.RES_DIR, 'ssh.ndjson'), JSON.stringify({ op, target, slot: data.slot }) + '\\n');
if (op === 'metrics') {
  if (target.endsWith('.3')) process.exit(255);
  console.log(JSON.stringify({ cores: 16, load5: 2, memAvailableGiB: 32, freeGiB: 123 }));
} else if (op === 'dead-slot') {
  const clean = data.slot !== 'devbox-cn-7';
  console.log(JSON.stringify({ clean, count: clean ? 0 : 1 }));
} else if (op === 'cleanup-pending') {
  console.log(JSON.stringify({ clean: !data.control.endsWith('2') }));
} else if (op === 'probe') {
  console.log(JSON.stringify({ root: '/fixtures/devbox-run', user: data.user, cores: 16, probedAt: new Date().toISOString() }));
} else process.exit(98);
`);
  fs.chmodSync(path.join(bin, 'ssh'), 0o755);
  const catalog = [
    row('devbox-host-fixture', '192.0.2.1', 'aliases=devbox-cn-1,devbox-cn-2,devbox-cn-light'),
    row('devbox-cn-3', '192.0.2.2'), row('devbox-cn-4', '192.0.2.3'), row('devbox-cn-5', '192.0.2.4'),
    row('devbox-cn-6', '192.0.2.1'), row('devbox-cn-7', '192.0.2.1'), row('devbox-cn-8', '192.0.2.1'),
  ];
  const registry = (extra = []) => write('resources.tsv', [...catalog, ...extra].join('\n') + '\n');
  registry();
  for (const i of [1, 2, 3]) store(sampleFile(i), metrics(2 * day));
  store(sampleFile(4), metrics(5000));
  hold('devbox-cn-1', 'dead-holder');
  hold('devbox-cn-2', 'live-holder', { pid: process.pid });
  hold('devbox-cn-light', 'retained-holder', { retained: true });
  hold('devbox-cn-4', 'foreign-holder', { ownerHost: 'other-host' });
  hold('devbox-cn-5', 'young-holder', { age: 10_000 });
  hold('devbox-cn-6', 'unmapped-holder', { project: 'unknown', retained: true });
  hold('devbox-cn-7', 'remote-active');
  hold('devbox-cn-8', 'pending-holder');
  store('devbox-cleanup-pending/devbox-cn-8.json', { runs: [] });
  hold('devbox-cn-fixture-2', 'dynamic-retained', { retained: true, age: 18 * 3600_000 });

  const retainedInfo = read('locks/devbox-cn-light.d/info');
  store('devbox-stale-confirmations/devbox-cn-light.json', { slot: 'devbox-cn-light', clean: true, at: Date.now() / 1000,
    target: 'runner@192.0.2.1', digest: createHash('sha256').update(retainedInfo).digest('hex') });
  const refused = run('release-dead-unretained', 'devbox-cn-light', '--by', 'retained-holder', '--pid', dead);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /remote cleanup was retained/);

  await sweep();
  assert.equal(exists('devbox-cn-1'), false);
  for (const slot of ['devbox-cn-2', 'devbox-cn-light', 'devbox-cn-4', 'devbox-cn-5',
    'devbox-cn-6', 'devbox-cn-7', 'devbox-cn-8', 'devbox-cn-fixture-2']) assert.ok(exists(slot), slot);
  assert.match(read('log.tsv'), /reclaim-stale\tdevbox-cn-1\tdead-holder\texplicit release-dead pid=2147483647 age_seconds=\d+ remote-confirmed/);
  const probes = lines('ssh.ndjson');
  assert.deepEqual(probes.filter(r => r.op === 'metrics').map(r => r.target).sort(),
    ['runner@192.0.2.1', 'runner@192.0.2.3']);
  assert.deepEqual(probes.filter(r => r.op === 'dead-slot').map(r => r.slot).sort(), ['devbox-cn-1', 'devbox-cn-7']);
  assert.ok(json(sampleFile(1)).at >= now / 1000);
  assert.equal(json(sampleFile(1)).cores, 16);
  assert.deepEqual(json(sampleFile(2)), metrics(2 * day));
  assert.deepEqual(json(sampleFile(4)), metrics(5000));
  const { sampleFailedAt, ...failed } = json(sampleFile(3));
  assert.ok(sampleFailedAt >= now / 1000);
  assert.deepEqual(failed, metrics(2 * day));
  const status = run('status', 'devbox-cn');
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /devbox-cn-6 .*STALE unmapped-holder.*remote cleanup required/);
  const alerts = () => lines('worker-events.jsonl').filter(r => r.alertId?.startsWith('devbox-retained-lease:'));
  assert.equal(alerts().length, 2);
  assert.deepEqual(new Set(alerts().map(r => r.owner)), new Set([owner, fallback]));
  assert.match(alerts().find(r => r.owner === owner).text, /devbox-cn-light: dead local holder retained-holder .*lease age 48h.*release-dead --slot devbox-cn-light/);
  const observed = () => json('session-health/devbox-dead-holders.json').holders['devbox-cn-light'].observedAt;
  assert.equal(observed(), new Date(now).toISOString());
  await sweep(now + 1);
  assert.equal(alerts().length, 2);
  await sweep(now + 25 * 3600_000);
  assert.equal(alerts().length, 5); // The younger dynamic retained lease is now also older than a day.
  assert.equal(observed(), new Date(now).toISOString());

  const batch = Array.from({ length: 6 }, (_, i) => `devbox-cn-${10 + i}`);
  registry(batch.map(slot => row(slot, '192.0.2.1')));
  for (const slot of batch) hold(slot, slot);
  await sweep(now + 26 * 3600_000);
  assert.equal(batch.filter(exists).length, 2);
  await sweep(now + 27 * 3600_000);
  assert.equal(batch.some(exists), false);

  // Retained leases need their own recorded run confirmed gone; a live one stays held.
  const retained = [['devbox-cn-20', 1], ['devbox-cn-21', 2]];
  registry(retained.map(([slot]) => row(slot, '192.0.2.1')));
  for (const [slot, id] of retained) {
    hold(slot, slot, { retained: true, age: 3600_000 });
    const holder = Object.fromEntries(read(`locks/${slot}.d/info`).trim().split('\n').map(line => line.split('\t')));
    store(`devbox-run-holds/${slot}.json`, { slot, holder, control: `/fixtures/devbox-run/runs/00000000-0000-4000-8000-00000000000${id}` });
  }
  await sweep(now + 28 * 3600_000);
  assert.deepEqual(retained.map(([slot]) => exists(slot)), [false, true]);
  console.log('PASS periodic devbox sweep: bounded confirmed recovery, retained notices and stale metrics with scratch-only SSH');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
