import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(process.env.RES_TEST_ROOT || os.tmpdir(), 'warm-placement-'));
const res = process.env.RES_SOURCE || fileURLToPath(new URL('../res', import.meta.url));
const env = { ...process.env, RES_DIR: root, RULES_SHARED: root, RES_TEST_POOL_FAST_POLL: '1' };
const box = '192.0.2.8', spill = '192.0.2.9';
const lease = n => `devbox-cn-warm-${n}`;
const nextBox = 'devbox-cn-spill-1';
const placement = path.join(root, 'placement.json');
const children = [];
let assertions = 0;
function eq(actual, expected, message) {
  assert.deepEqual(actual, expected, message);
  assertions++;
}
function run(...args) {
  const result = spawnSync(res, args, { env, encoding: 'utf8', timeout: 15000 });
  if (result.error) throw result.error;
  return result;
}
function sample(host, load5, { cores = 64, freeGiB = 2000 } = {}) {
  fs.writeFileSync(path.join(root, 'devbox-metrics', host + '.json'), JSON.stringify({
    at: Date.now() / 1000, cores, load5, memAvailableGiB: 256, freeGiB,
  }));
}
function setRegistry(withSpill = false) {
  fs.writeFileSync(path.join(root, 'resources.tsv'),
    `devbox-host-warm\tremote\topen\t-\trunner@${box} caps=node\n`
    + (withSpill ? `devbox-host-spill\tremote\topen\t-\trunner@${spill} caps=node\n` : ''));
}
function seedHold(id, elapsed, estimate) {
  const dir = path.join(root, 'locks', id + '.d');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'info'), [
    ['by', id], ['project', 'fixture'], ['pid', process.pid], ['host', os.hostname()],
    ['start', Math.floor(Date.now() / 1000) - elapsed], ['expected_sec', estimate],
  ].map(pair => pair.join('\t')).join('\n') + '\n');
}
function scores(coldCost = 1109, cachedSeed = false, workspaceWarmth = true) {
  const score = rebuildSec => ({ eligible: true, waitSec: 0, rebuildSec, extraDiskGiB: 0, hardReasons: [] });
  const warm = { ...score(0), warm: true, cachedSeed, coldRebuildSec: coldCost };
  fs.writeFileSync(placement, JSON.stringify({ version: 1, at: Date.now() / 1000,
    waitCapSec: 2700, workspaceWarmth,
    slots: { [lease(1)]: warm, [lease(2)]: warm, [lease(3)]: score(coldCost), [nextBox]: score(1000) },
  }));
}
function start(by, timeout = '1') {
  const child = spawn(res, ['wait-pool', 'devbox-cn', '--by', by, '--project', 'fixture', '--task', 'lanes',
    '--for', 'warm wait fixture', '--pid', String(process.pid), '--timeout', timeout, '--need', 'node',
    '--cores', '3', '--expected-seconds', '900', '--placement-file', placement], { env });
  const record = { by, child, stdout: '', stderr: '', done: false };
  child.stdout.on('data', data => { record.stdout += data; });
  child.stderr.on('data', data => { record.stderr += data; });
  record.closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', status => { record.done = true; resolve(status); });
  });
  children.push(record);
  return record;
}
const assigned = record => /^slot=(\S+)$/m.exec(record.stdout)?.[1];
const decisions = record => [...record.stdout.matchAll(/^placement=(\{.*\})$/gm)].map(match => JSON.parse(match[1]));
function release(id, by = id) {
  const result = run('return', id, '--by', by);
  eq(result.status, 0, result.stderr);
}
async function until(predicate) {
  const end = Date.now() + 45000;
  while (!predicate()) {
    assert.ok(Date.now() < end, JSON.stringify(children.map(({ by, stdout, stderr, done }) => ({ by, stdout, stderr, done }))));
    await pause(25);
  }
}

try {
  fs.mkdirSync(path.join(root, 'devbox-metrics'));
  setRegistry();
  sample(box, 1); // 64 cores minus 1 load, two 3-core holders, and a prospective 3-core claim.
  seedHold(lease(1), 300, 900);
  seedHold(lease(2), 300, 1000);
  scores();
  const single = start('single');
  await until(() => decisions(single).length);
  const first = decisions(single)[0];
  eq(first.chosen, lease(1), 'single lane waits for the sooner warm slot');
  assert.ok(first.table.find(row => row.slot === lease(1)).waitSec > 550, 'use actual holder age and runtime');
  assertions++;

  // Placement is emitted after the waiter's selection is published. Establish
  // both warm waiters before the cold burst so the oracle does not sample an
  // in-flight warm selection while the concurrent controllers settle.
  const second = start('lane-2');
  await until(() => decisions(second).length);
  eq(decisions(second)[0].chosen, lease(2), 'second warm waiter reserves the other warm slot');
  const lanes = [single, second, ...Array.from({ length: 6 }, (_, i) => start('lane-' + (i + 3)))];
  await until(() => lanes.filter(assigned).length === 6 && lanes.every(lane => decisions(lane).length));
  const cold = lanes.filter(assigned);
  const warm = lanes.filter(lane => !assigned(lane));
  eq(warm.map(lane => decisions(lane).at(-1).chosen).sort(), [lease(1), lease(2)]);
  eq(new Set(cold.map(assigned)).size, 6, 'six distinct cold leases overlap on the original host');
  eq(cold.every(lane => /^devbox-cn-warm-[3-9]$/.test(assigned(lane))), true);
  eq(cold.every(lane => decisions(lane).some(({ table }) => table.some(row => row.slot === assigned(lane) && row.rebuildSec === 1109))), true,
    'a newly generated slot inherits cold cost, even when the existing template was warm');
  eq(cold.every(lane => decisions(lane).some(({ table }) => table.some(row => row.queuedAhead && row.waitSec > 1450))), true,
    'the holder remainder includes the duration of the waiting lane');
  const info = fs.readFileSync(path.join(root, 'locks', assigned(cold[0]) + '.d', 'info'), 'utf8');
  eq(info.includes('expected_sec\t900\n'), true, 'claim publishes the current holder estimate');
  for (const lane of cold) release(assigned(lane), lane.by);
  for (const lane of warm) release(decisions(lane).at(-1).chosen);
  for (const lane of warm) {
    eq(await lane.closed, 0, lane.stderr);
    release(assigned(lane), lane.by);
  }

  setRegistry(true);
  sample(spill, 0);
  seedHold(lease(1), 300, 2500);
  seedHold(lease(2), 300, 2600);
  scores();
  const packed = start('packed');
  eq(await packed.closed, 0, packed.stderr);
  eq(assigned(packed), lease(3), 'prefer a cold slot on the warm host even when another host has a cheaper cold start');
  release(assigned(packed), packed.by);
  sample(box, 64);
  scores();
  const overflow = start('overflow');
  eq(await overflow.closed, 0, overflow.stderr);
  eq(assigned(overflow), nextBox, 'a saturated warm host spills to free cores');
  release(assigned(overflow), overflow.by);
  release(lease(1)); release(lease(2));

  // A free cached workspace on a max-claims host cannot pin the FIFO head.
  sample(box,0);sample(spill,0);
  fs.writeFileSync(path.join(root,'machine.conf'),`DEVBOX_MAX_CLAIMS.${box}=1\n`);
  seedHold(lease(2),1,900);scores(1109,true);
  const capped=start('capped-cache');eq(await capped.closed,0,capped.stderr);
  eq(assigned(capped),nextBox,'cached host at max-claims spills immediately');release(assigned(capped),capped.by);

  const waiter=path.join(root,'pool-waiters','devbox-cn','waiter.cached');fs.mkdirSync(waiter,{recursive:true});
  const earlier={holder:'cached-head',pid:process.pid,host:os.hostname(),order:'00000000000000000001',
    heartbeat:Math.floor(Date.now()/1000),claim_kind:'HEAVY',claim_cores:'3',claim_mem:'4',claim_disk:'2',need:'node',
    input_allowed_slots:lease(1),input_eligible_slots:[lease(1),nextBox].join(','),warm_wait_slot:lease(1)};
  fs.writeFileSync(path.join(waiter,'info'),Object.entries(earlier).map(pair=>pair.join('\t')).join('\n')+'\n');
  const younger=run('wait-pool','devbox-cn','--by','younger','--project','fixture','--for','foreign head',
    '--pid',String(process.pid),'--timeout','0','--need','node','--exclude-host',box,'--exclude-reason','fixture target');
  eq(younger.status,0,younger.stderr);eq(/^slot=(\S+)$/m.exec(younger.stdout)?.[1],nextBox,'unavailable cached host does not block other host FIFO');
  release(nextBox,'younger');fs.rmSync(waiter,{recursive:true});release(lease(2));
  fs.writeFileSync(path.join(root,'machine.conf'),'\n');sample(box,1);seedHold(lease(1),1,900);seedHold(lease(2),1,1000);scores();
  const bounded=start('bounded-warm');await until(()=>decisions(bounded).length);
  eq(decisions(bounded)[0].chosen,lease(1));
  const waiters=path.join(root,'pool-waiters','devbox-cn');
  const own=fs.readdirSync(waiters).filter(name=>name.startsWith('waiter.')).map(name=>path.join(waiters,name,'info'))
    .find(file=>fs.readFileSync(file,'utf8').includes('holder\tbounded-warm\n'));
  const content=fs.readFileSync(own,'utf8').replace(/^affinity_blocked_since\t.*\n/m,'');
  fs.writeFileSync(own,content+'affinity_blocked_since\t'+(Date.now()/1000-31)+'\n');
  eq(await bounded.closed,0,bounded.stderr);eq(assigned(bounded),lease(3),'warm wait spills after bounded cache preference');
  release(assigned(bounded),bounded.by);release(lease(1));release(lease(2));

  // A ready warm or seeded workspace is a hint, not permission to spend the
  // last usable cores on an 8-core host when a 64-core host is ready.
  sample(box, 1, { cores: 8 });
  sample(spill, 7);
  for (const cachedSeed of [false, true]) {
    scores(1109, cachedSeed, !cachedSeed);
    const lopsided = start(`lopsided-${cachedSeed}`);
    eq(await lopsided.closed, 0, lopsided.stderr);
    eq(assigned(lopsided), nextBox);
    release(nextBox, lopsided.by);
  }
  scores();
  const pinnedPlan = JSON.parse(fs.readFileSync(placement));
  pinnedPlan.slots[nextBox].hardReasons = ['missing required host-bound input'];
  fs.writeFileSync(placement, JSON.stringify(pinnedPlan));
  const pinned = start('pinned');
  eq(await pinned.closed, 0, pinned.stderr);
  eq(assigned(pinned), lease(1), 'headroom cannot bypass a hard input requirement');
  release(lease(1), pinned.by);

  sample(box, 0, { freeGiB: 49.4 });
  sample(spill, 0, { freeGiB: 49.4 });
  scores();
  const diskBlocked = start('disk-plan', '0');
  eq(await diskBlocked.closed, 2, diskBlocked.stderr);
  const events = fs.readFileSync(path.join(root, 'host-samples/admission.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  eq(events.slice(-2).map(({ gate, sample }) => [gate, sample.freeGiB]), [['disk', 49.4], ['disk', 49.4]],
    'input-denied hosts report the measured gate instead of an empty unavailable receipt');
  console.log('Fixture: single warm=1; eight lanes warm=2 cold-on-warm-host=6; full or far smaller host spills');
  console.log(`ALL ${assertions} ASSERTIONS PASSED`);
} finally {
  for (const record of children) if (!record.done) record.child.kill('SIGTERM');
  await Promise.allSettled(children.map(record => record.closed));
  fs.rmSync(root, { recursive: true, force: true });
}
