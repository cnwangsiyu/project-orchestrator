import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';

const root = fs.mkdtempSync(path.join(process.env.RES_TEST_ROOT || os.tmpdir(), 'devbox-admission-'));
const res = process.env.RES_SOURCE || new URL('../res', import.meta.url).pathname;
const host = '192.0.2.1', other = '192.0.2.2';
const heavy = 'devbox-cn', light = 'devbox-cn-light';
const slot = n => `${heavy}-${n}`;
const env = { ...process.env, RES_DIR: root };
const args = by => ['--by', by, '--project', 'fixture', '--for', 'gate scenario', '--pid', String(process.pid)];
const take = (id, by = id) => run('take', id, ...args(by));
const wait = (by, ...extra) => run('wait-pool', heavy, ...args(by), '--timeout', '0', ...extra);
const release = (id, by = id) => eq(run('return', id, '--by', by).status, 0);
const journal = () => fs.readFileSync(path.join(root, 'log.tsv'), 'utf8');
const ledger = path.join(root, 'devbox-reservations', host + '.json');
const children = new Set();
let count = 0;
function eq(actual, expected, message) { assert.equal(actual, expected, message); count++; }
function match(value, expression) { assert.match(value, expression); count++; }
function run(...argv) {
  const result = spawnSync(res, argv, { env, encoding: 'utf8', timeout: 120000 });
  if (result.error) throw result.error;
  return result;
}
function start(argv, extra) {
  const child = spawn(res, argv, { env: { ...env, ...extra }, stdio: 'ignore' });
  children.add(child);
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', result => { children.delete(child); resolve(result); });
  });
}
async function until(test) {
  const deadline = Date.now() + 60000;
  while (!test()) { assert.ok(Date.now() < deadline, 'fixture synchronization timed out'); await pause(15); }
}
function config(enabled = 1, overrides = '') {
  fs.writeFileSync(path.join(root, 'machine.conf'), `DEVBOX_DYNAMIC_ADMISSION=${enabled}\nDEVBOX_DYNAMIC_HOSTS=${host}\n${overrides}`);
}
function metrics(load5, memAvailableGiB, age = 0, freeGiB = 1000, io = {}) {
  fs.writeFileSync(path.join(root, 'devbox-metrics', host + '.json'),
    JSON.stringify({ at: Date.now() / 1000 - age, cores: 8, load5, memAvailableGiB, freeGiB, load1: 99, ...io }));
}
function expireReservations(age = 901) {
  const entries = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  fs.writeFileSync(ledger, JSON.stringify(entries.map(([, ...cost]) => [Date.now() / 1000 - age, ...cost])));
}
function row(id, box, tags = 'caps=node', policy = 'open') {
  return `${id}\tremote\t${policy}\t-\tfixture runner@${box} ${tags}\n`;
}
function seedHead(pool = heavy) {
  const head = path.join(root, 'pool-waiters', pool, 'waiter.older');
  fs.mkdirSync(head, { recursive: true });
  fs.writeFileSync(path.join(head, 'info'), `holder\tolder\npid\t${process.pid}\nhost\t${os.hostname()}\nheartbeat\t${Math.floor(Date.now() / 1000)}\norder\t00000000000000000001\nneed\tnode\nexclude_hosts\t${other}\n`);
  return head;
}
function seedHold(id, age, pid, recordedHost = os.hostname()) {
  const directory = path.join(root, 'locks', id + '.d');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'info'), `by\told-holder\nproject\tfixture\npid\t${pid}\nhost\t${recordedHost}\nstart\t${Math.floor(Date.now() / 1000) - age}\n`);
}
function ageWaiter(by, agedSeconds, nextLoad, nextMemory) {
  const shim = path.join(root, 'python3');
  const inject = path.join(root, 'age-waiter.py');
  const real = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(shim, `#!/bin/sh
[ "$1" != -B ] || shift
if [ "$1" = -c ] && [ "$4" = wait ]; then
  shift 2
  exec "$REAL_PYTHON" -B -c 'import os
source, step = os.environ["RES_POOL_WAIT_SOURCE"], "    sys.argv[5] = str(delay)\\n"
assert source.count(step) == 1
exec(source.replace(step, step + """    if delay == 2:
        import subprocess
        subprocess.run([os.environ["REAL_PYTHON"], "-B", os.environ["AGE_INJECT"], root, pool, sys.argv[6]], check=True)
"""))' "$@"
fi
exec "$REAL_PYTHON" -B "$@"
`, { mode: 0o755 });
  // Age the records immediately before the second poll, independent of host scheduling.
  fs.writeFileSync(inject, String.raw`import json, os, pathlib, sys, time
root, pool, holder = sys.argv[1:]
root = pathlib.Path(root)
records = [p for p in (root / 'pool-waiters' / pool).glob('*/info')
           if 'holder\t' + holder + '\n' in p.read_text()]
assert len(records) == 2
at = time.time()
for record in records:
    info = dict(line.split('\t', 1) for line in record.read_text().splitlines())
    info.update(load_blocked_since=at-float(os.environ['AGE_SECONDS']), started_at=at-120)
    record.write_text(''.join('%s\t%s\n' % pair for pair in info.items()))
(root / 'devbox-metrics' / (os.environ['AGE_HOST'] + '.json')).write_text(json.dumps(
    dict(at=at, cores=8, load5=float(os.environ['AGE_LOAD']), memAvailableGiB=float(os.environ['AGE_MEMORY']), freeGiB=1000)))
`);
  const result = spawnSync(res, ['wait-pool', heavy, ...args(by), '--timeout', '1', '--exclude-host', other], {
    env: { ...env, PATH: `${root}:${env.PATH}`, REAL_PYTHON: real, AGE_INJECT: inject,
      AGE_SECONDS: String(agedSeconds), AGE_HOST: host, AGE_LOAD: String(nextLoad), AGE_MEMORY: String(nextMemory),
      RES_TEST_POOL_FAST_POLL: '1' }, encoding: 'utf8', timeout: 120000,
  });
  if (result.error) throw result.error;
  if (result.status === 1) throw Error(result.stderr);
  return result.status;
}

function splitDisk() {
  const registry = path.join(root, 'resources.tsv');
  const old = fs.readFileSync(registry, 'utf8');
  const diskRoot = '/srv/devbox-run', inputsMount = '/data00';
  const good = { diskRoot, inputsMount, diskTotalGiB: 1000, inputsTotalGiB: 300,
    inputsFreeGiB: 60, load1: 0, io_some_avg10: 0, io_some_avg60: 0, io_full_avg10: 0 };
  const id = 'devbox-cn-split-1';
  const plan = path.join(root, 'input-disks.json');
  const placement = (extra, inputs = extra) => fs.writeFileSync(plan, JSON.stringify({ version: 1,
    at: Date.now()/1000, slots: { [id]: { eligible: true, extraDiskGiB: extra, inputsDiskGiB: inputs,
      waitSec: 0, rebuildSec: 0, hardReasons: [] } } }));
  const dry = (...extra) => JSON.parse(run('place-devboxes', heavy, 'node', ...extra, '--project', 'fixture',
    '--disk-gib', '60').stdout);
  fs.writeFileSync(registry, row('devbox-host-split', host, `caps=node root=${diskRoot} inputs-mount=${inputsMount}`));
  fs.writeFileSync(path.join(root, 'devbox-hosts.json'), JSON.stringify({ [host]: {
    user: 'runner', root: diskRoot, cores: 8, probedAt: new Date().toISOString() } }));
  try {
    config();
    metrics(0, 100, 0, 180);
    match(JSON.stringify(dry()), /closed-disk-layout-metrics/);
    metrics(0, 100, 0, 180, { ...good, inputsMount: '/wrong' });
    match(JSON.stringify(dry()), /closed-disk-layout-metrics/);
    metrics(0, 100, 0, 180, good);
    eq(JSON.parse(run('slot-host', id).stdout).inputsMount, inputsMount);
    eq(wait('workspace', '--disk-gib', '60').status, 0, 'workspace cost stays on runner disk');
    release(id, 'workspace');
    placement(35);
    match(JSON.stringify(dry('--placement-file', plan)), /employee-inputs-disk-reserve/);
    eq(wait('cold-input', '--disk-gib', '60', '--placement-file', plan).status, 2);
    placement(25);
    const taken = wait('seed', '--disk-gib', '60', '--placement-file', plan);
    eq(taken.status, 0, taken.stderr);
    const slotId = taken.stdout.match(/slot=(\S+)/)[1];
    assert.deepEqual(JSON.parse(run('reserved-disk', slotId).stdout), { reservedGiB: 60, inputsReservedGiB: 25 });
    placement(5);
    match(JSON.stringify(dry('--placement-file', plan)), /employee-inputs-disk-reserve/, 'existing claim keeps input reservation');
    release(slotId, 'seed');
    const direct = run('take', id, ...args('prewarm'), '--disk-gib', '60', '--extra-disk-gib', '25', '--extra-inputs-disk-gib', '25');
    eq(direct.status, 0, direct.stderr);
    assert.deepEqual(JSON.parse(run('reserved-disk', id).stdout), { reservedGiB: 60, inputsReservedGiB: 25 });
    release(id, 'prewarm');
    metrics(0, 100, 0, 160, { ...good, inputsFreeGiB: 200 });
    match(JSON.stringify(dry()), /employee-disk-reserve/);
    metrics(0, 100, 0, 180, { ...good, inputsFreeGiB: 30 });
    match(JSON.stringify(dry('--profile', 'browser-cold')), /employee-inputs-disk-reserve/);
    metrics(0, 100, 0, 180, good);
    assert.doesNotMatch(JSON.stringify(dry('--profile', 'browser-cold')), /employee-inputs-disk-reserve|closed-disk-layout/);
    placement(3, 4);
    eq(run('place-devboxes', heavy, 'node', '--placement-file', plan).status, 1);
  } finally {
    fs.writeFileSync(registry, old);
    fs.rmSync(path.join(root, 'devbox-hosts.json'), { force: true });
  }
}

async function browserCold() {
  const a = 'devbox-cn-cold-a-', b = 'devbox-cn-cold-b-';
  const profile = ['--profile', 'browser-cold'];
  const pinA = ['--hard-exclude-host', other];
  const holdFile = id => path.join(root, 'locks', id + '.d', 'info');
  const publishedWaiter = () => {
    const dir = path.join(root, 'pool-waiters', heavy);
    const name = fs.readdirSync(dir).find(value => value.startsWith('waiter.'));
    return fs.readFileSync(path.join(dir, name, 'info'), 'utf8');
  };
  const quiet = { load1: 0, io_some_avg10: 0, io_some_avg60: 0, io_full_avg10: 0 };
  const batch = path.join(root, 'cold-batch.json');
  fs.writeFileSync(batch, JSON.stringify({ target: 60, critical: [10, 5], overhead: 0, isolated: true, estimate: 'measured' }));
  const batchArgs = ['--batch-file', batch, '--cores', '1', '--mem-gib', '1', '--disk-gib', '1'];
  config(); metrics(0, 100, 0, 1000, quiet);
  eq(wait('legacy', ...profile).status, 1, 'browser-cold does not fall back to numbered slots');
  fs.writeFileSync(path.join(root, 'resources.tsv'), row('devbox-host-cold-a', host, 'caps=node')
    + row('devbox-host-cold-b', other) + row('devbox-cn-light-1', host) + row('devbox-cn-1', host));
  fs.writeFileSync(path.join(root, 'devbox-metrics', other + '.json'), JSON.stringify({ at: Date.now()/1000, cores: 8,
    load5: 0, memAvailableGiB: 100, freeGiB: 1000, ...quiet }));
  eq(run('wait-pool', light, ...args('wrong-pool'), '--timeout', '0', ...profile).status, 1);
  eq(wait('batch-rejected', ...profile, ...batchArgs).status, 1);
  eq(wait('invalid-profile', '--profile', 'unknown').status, 1);
  eq(wait('duplicate-profile', ...profile, ...profile).status, 1);
  eq(wait('maintenance-rejected', ...profile, '--maintenance').status, 1);
  metrics(0, 100, 91, 1000, quiet);
  eq(wait('stale', ...profile, ...pinA).status, 2);
  metrics(0, 100, 0, 1000, { ...quiet, io_full_avg10: null });
  eq(wait('missing-psi', ...profile, ...pinA).status, 2);
  metrics(0, 100, 0, 1000, { ...quiet, io_some_avg10: 5.01 });
  eq(wait('io', ...profile, ...pinA).status, 2);
  metrics(0, 100, 0, 1000, { ...quiet, io_full_avg10: 1.01 });
  eq(wait('full-io', ...profile, ...pinA).status, 2);
  metrics(0, 100, 0, 1000, { ...quiet, load1: 1.01 });
  eq(wait('short-load', ...profile, ...pinA).status, 2);
  metrics(1.01, 100, 0, 1000, quiet);
  eq(wait('sustained-load', ...profile, ...pinA).status, 2);
  metrics(0, 4, 0, 1000, quiet);
  eq(wait('memory', ...profile, ...pinA).status, 2);
  metrics(0, 100, 0, 53, quiet);
  eq(wait('disk', ...profile, ...pinA).status, 2);
  metrics(0, 100, 0, 1000, quiet);

  // A signal can land just after bash reaps the child that won the lease, losing
  // its status. The cancelled caller must not keep that lease. The batch form is
  // in devbox-workers-scenarios.mjs.
  const lostStatus = path.join(root, 'lost-status.sh');
  fs.writeFileSync(lostStatus, `wait() {
  [ "$1" = "\${POOL_CHILD_PID:-}" ] || { builtin wait "$@"; return; }
  [ -z "\${LOST_ONCE:-}" ] || return 127
  LOST_ONCE=1; builtin wait "$1" && : > "$LOST_WON"
  kill -s "$LOST_SIGNAL" "$$"
  return 127
}
`);
  for (const [signal, code] of [['TERM', 143], ['INT', 130]]) {
    const won = path.join(root, `lost-${signal}`);
    eq(await start(['wait-pool', heavy, ...args('lost-status'), '--timeout', '0', ...pinA],
      { BASH_ENV: lostStatus, LOST_WON: won, LOST_SIGNAL: signal }), code);
    eq(fs.existsSync(won), true, 'the child won a lease before the signal');
    eq(fs.readdirSync(path.join(root, 'locks')).filter(name => name.endsWith('.d')).join(), '', `${signal}: no lease left`);
  }

  const barrier = path.join(root, 'cold-claim-barrier');
  fs.mkdirSync(barrier);
  const racing = start(['wait-pool', heavy, ...args('racing'), '--timeout', '0', ...profile, ...pinA],
    { RES_TEST_POOL_CLAIM_BARRIER: barrier });
  await until(() => fs.readdirSync(barrier).length > 0);
  eq(take('devbox-cn-light-1', 'during-provisional').status, 2);
  metrics(0, 100, 0, 1000, { ...quiet, io_full_avg10: 2 });
  fs.writeFileSync(path.join(barrier, 'release'), '');
  eq(await racing, 2, 'recheck rejects new I/O pressure before committing');
  assert.deepEqual(fs.readdirSync(path.join(root, 'locks')), []);
  metrics(0, 100, 0, 1000, quiet);

  // A legacy light slot on the enrolled host is still a peer; the cold waiter
  // drains just that host, then atomically excludes later light and heavy claims.
  eq(take('devbox-cn-light-1', 'existing-light').status, 0);
  eq(take(b + '1', 'existing-other').status, 0);
  const allMark = path.join(root, 'cold-eligible-paused');
  const eligible = start(['wait-pool', heavy, ...args('cold-eligible'), '--timeout', '1', ...profile], { PAUSE_MARK: allMark });
  await until(() => fs.existsSync(allMark));
  assert.ok(publishedWaiter().split('\n').includes(`cold_yield_hosts\t${host},${other}`));
  release(b + '1', 'existing-other');
  fs.writeFileSync(allMark + '.release', '');
  eq(await eligible, 0);
  release(b + '1', 'cold-eligible');
  eq(wait('busy', ...profile, ...pinA).status, 2);
  const pauseMark = path.join(root, 'cold-drain-paused');
  const queued = start(['wait-pool', heavy, ...args('cold'), '--timeout', '1', ...profile, ...pinA], { PAUSE_MARK: pauseMark });
  await until(() => fs.existsSync(pauseMark));
  assert.ok(publishedWaiter().split('\n').includes(`cold_yield_hosts\t${host}`));
  eq(wait('no-refill', ...pinA, '--cores', '0.25').status, 2);
  eq(take(b + '1', 'other-direct').status, 0); release(b + '1', 'other-direct');
  match(wait('other-host').stdout, new RegExp('slot=' + b)); release(b + '1', 'other-host');
  release('devbox-cn-light-1', 'existing-light');
  // Keep draining if load has not yet settled after the last peer leaves.
  metrics(2, 100, 0, 1000, quiet);
  eq(wait('no-refill-after-return', ...pinA, '--cores', '0.25').status, 2);
  metrics(0, 100, 0, 1000, quiet);
  fs.writeFileSync(pauseMark + '.release', '');
  eq(await queued, 0);
  const id = a + '1';
  match(fs.readFileSync(holdFile(id), 'utf8'), /^claim_profile\tbrowser-cold$/m);
  eq(wait('cold', ...pinA).status, 1, 'no idempotent reuse under different profile');
  eq(wait('singleton-peer', ...pinA, '--cores', '0.25').status, 2);
  eq(run('wait-pool', light, ...args('light-peer'), '--timeout', '0', ...pinA).status, 2);
  eq(run('take', 'devbox-cn-1', ...args('alias-peer'), '--maintenance').status, 2);
  eq(wait('batch-peer', ...pinA, ...batchArgs).status, 2);
  const capacity = JSON.parse(run('pool-capacity', heavy).stdout);
  eq(capacity[host].gate, 'browser-cold-active');
  match(wait('spillover').stdout, new RegExp('slot=' + b)); release(b + '1', 'spillover');
  eq(run('retain-remote', id, '--by', 'cold', '--pid', String(process.pid)).status, 0);
  eq(wait('retained-peer', ...pinA).status, 2);
  release(id, 'cold');
  const after = wait('available-again', ...pinA);
  eq(after.status, 0, after.stderr);
  release(/^slot=(\S+)$/m.exec(after.stdout)[1], 'available-again');
  assert.deepEqual(fs.readdirSync(path.join(root, 'locks')), []);
}

try {
  fs.mkdirSync(path.join(root, 'devbox-metrics'));
  fs.writeFileSync(path.join(root, 'resources.tsv'), row(slot(1), host) + row(slot(2), host)
    + row(slot(3), host, 'caps=node dynamic-only') + row(slot(4), host, 'caps=node', 'never')
    + row(slot(5), other, 'caps=node,rust') + row(light, host));
  config(); metrics(0, 100);
  const legacyRegistry = fs.readFileSync(path.join(root, 'resources.tsv'), 'utf8');
  await browserCold();
  splitDisk();
  fs.writeFileSync(path.join(root, 'resources.tsv'), legacyRegistry);
  fs.unlinkSync(path.join(root, 'devbox-metrics', other + '.json'));
  config(); metrics(0, 100);
  const ioMetrics = (some, full) => metrics(0, 100, 0, 1000,
    { io_some_avg10: some, io_some_avg60: some, io_full_avg10: full });
  const ioState = path.join(root, 'devbox-metrics', host + '.io-state.json');
  ioMetrics(25, 10);
  eq(take(slot(1)).status, 0, 'inclusive PSI limits admit'); release(slot(1));
  ioMetrics(25.01, 0);
  eq(take(slot(1)).status, 2); match(take(slot(3)).stderr, /devbox gate io-pressure/);
  eq(take(light).status, 0, 'some pressure does not block light'); release(light);
  match(run('status', slot(1)).stdout, /heavy .*gate=CLOSED reason=io-pressure .*io_some_avg60=25.01 io_full_avg10=0 io=known/);
  eq(JSON.parse(fs.readFileSync(ioState)).closed, true);
  ioMetrics(20, 0);
  eq(take(slot(1)).status, 2, 'equality at 80% stays closed across sample replacement');
  ioMetrics(19.99, 8);
  eq(take(slot(1)).status, 2, 'both metrics must be strictly below their reopen threshold');
  ioMetrics(19.99, 7.99);
  eq(take(slot(1)).status, 0, 'both metrics below 80% reopen'); release(slot(1));
  ioMetrics(0, 10.01);
  match(take(slot(1)).stderr, /devbox gate io-pressure/);
  eq(take(light).status, 0, 'full pressure does not block light'); release(light);
  ioMetrics(null, null);
  eq(take(slot(1)).status, 0, 'null PSI allows heavy'); release(slot(1));
  match(run('status', slot(1)).stdout, /io_some_avg60=\? io_full_avg10=\? io=unknown/);
  ioMetrics(null, 90);
  eq(take(slot(1)).status, 0, 'partial PSI is unknown and does not refuse'); release(slot(1));
  metrics(0, 100);
  eq(take(slot(1)).status, 0, 'legacy samples without PSI allow heavy'); release(slot(1));
  ioMetrics(0, 8);
  eq(take(slot(1)).status, 2, 'unknown samples preserve the latch for the next known reading');
  config(1, `DEVBOX_IO_SOME_AVG60_MAX=5\nDEVBOX_IO_SOME_AVG60_MAX.${host}=50\nDEVBOX_IO_FULL_AVG10_MAX=2\nDEVBOX_IO_FULL_AVG10_MAX.${host}=20\n`);
  ioMetrics(30, 10);
  eq(take(slot(1)).status, 0, 'host overrides govern closure and reopening'); release(slot(1));
  ioMetrics(50.01, 0);
  eq(take(slot(1)).status, 2, 'host some threshold is enforced');
  ioMetrics(0, 20.01);
  eq(take(slot(1)).status, 2, 'host full threshold is enforced');
  config(1, 'DEVBOX_IO_SOME_AVG60_MAX=100\nDEVBOX_IO_FULL_AVG10_MAX=100\n');
  ioMetrics(100, 100);
  eq(take(slot(1)).status, 0, '100 disables both signals and clears an existing latch'); release(slot(1));
  config(); ioMetrics(0, 0);
  eq(take(slot(1)).status, 0); release(slot(1));
  ioMetrics(0, 10.01);
  const queued = start(['wait-pool', heavy, ...args('io-waiter'), '--timeout', '1',
    '--exclude-host', other, '--exclude-reason', 'PSI fixture host'], { RES_TEST_POOL_FAST_POLL: '1' });
  await until(() => journal().includes('io-waiter (fixture)\treason=io-pressure')
    && fs.readdirSync(path.join(root, 'pool-waiters', heavy)).some(name => {
      const file = path.join(root, 'pool-waiters', heavy, name, 'info');
      return fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('blocked\tio-pressure\n');
    }));
  ioMetrics(0, 7.99);
  eq(await queued, 0, 'queued waiter acquires through the existing poll path on reopening');
  const acquired = fs.readdirSync(path.join(root, 'locks')).find(name => name.endsWith('.d')).slice(0, -2);
  release(acquired, 'io-waiter');
  match(journal(), /gate-deny\tdevbox-cn-1[^\n]+reason=io-pressure/);
  eq(JSON.parse(run('audit', '--json').stdout).gateDenials24h[host + ':io-pressure'] > 0, true);
  const candidate = path.join(root, 'candidate.conf');
  for (const name of ['DEVBOX_IO_SOME_AVG60_MAX', 'DEVBOX_IO_FULL_AVG10_MAX',
    `DEVBOX_IO_SOME_AVG60_MAX.${host}`, `DEVBOX_IO_FULL_AVG10_MAX.${host}`]) {
    for (const value of ['0', '25.5', '100']) {
      fs.writeFileSync(candidate, `${name}=${value}\n`);
      eq(run('check-config', candidate).status, 0, 'valid PSI config');
    }
    for (const value of ['-1', '100.01', 'NaN', 'Infinity', 'bad']) {
      fs.writeFileSync(candidate, `${name}=${value}\n`);
      eq(run('check-config', candidate).status, 1, 'invalid PSI config');
    }
  }
  metrics(0, 100);
  for (let cycle = 0; cycle < 30; cycle++) { eq(take(slot(1)).status, 0); release(slot(1)); }
  eq(JSON.parse(fs.readFileSync(ledger, 'utf8')).length, 0, '30 quick cycles leave no reservations');
  metrics(0, 100, 0, 53);
  eq(run('take', slot(1), ...args(slot(1)), '--disk-gib', '0').status, 0, 'existing workspace reserves zero disk');
  const reused = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  eq(reused.length, 1); eq(reused[0][3], 0);
  eq(take(slot(1)).status, 0); eq(JSON.parse(fs.readFileSync(ledger, 'utf8')).length, 1, 'one per holder');
  release(slot(1));
  metrics(0,100,0,1);
  eq(run('take',slot(1),...args(slot(1)),'--maintenance').status,0,'maintenance admits cleanup below disk floor'); release(slot(1));
  metrics(99,100,0,1);
  eq(run('take',slot(1),...args(slot(1)),'--maintenance').status,2,'maintenance still checks load');
  metrics(0,0,0,1);
  eq(run('take',slot(1),...args(slot(1)),'--maintenance').status,2,'maintenance still checks memory');
  metrics(0,100,0,1);
  eq(run('take',slot(4),...args(slot(4)),'--maintenance').status,3,'maintenance cannot open forbidden rows');
  const costPlacement=path.join(root,'placement.json');
  const scores = (warmCost,coldCost) => fs.writeFileSync(costPlacement,JSON.stringify({version:1,at:Date.now()/1000,slots:{
    [slot(1)]:{eligible:true,waitSec:600,rebuildSec:warmCost,extraDiskGiB:0,hardReasons:[]},
    [slot(5)]:{eligible:true,waitSec:0,rebuildSec:coldCost,extraDiskGiB:0,hardReasons:[]}
  }}));
  metrics(0,100,0,1000);
  seedHold(slot(1),1,process.pid);
  scores(0,1620);
  eq(wait('warm-busy','--placement-file',costPlacement).status,2,'warm busy slot beats cold 27m build, preserves wait');
  scores(0,45);
  const coldWinner=wait('cold-free','--placement-file',costPlacement);
  eq(coldWinner.status,0);match(coldWinner.stdout,/placement=.*"chosen":"devbox-cn-5"/);release(slot(5),'cold-free');
  release(slot(1),'old-holder');
  scores(0,0);
  const pinned=JSON.parse(fs.readFileSync(costPlacement)); pinned.slots[slot(5)].eligible=false;
  pinned.slots[slot(5)].hardReasons=['missing non-rebuildable input simulator'];fs.writeFileSync(costPlacement,JSON.stringify(pinned));
  eq(wait('input-pin','--placement-file',costPlacement).status,0);release(slot(1),'input-pin');
  metrics(0, 100, 0, 52.99);
  eq(run('take', slot(1), ...args(slot(1)), '--disk-gib', '0').status, 2, 'real free-space floor stays enforced');
  const diskFile = path.join(root, 'disk-costs.json'); fs.writeFileSync(diskFile, JSON.stringify({[slot(1)]: 0}));
  metrics(0, 100, 0, 53);
  eq(wait('per-slot-reuse', '--disk-gib-file', diskFile, '--exclude-host', other).status, 0); release(slot(1), 'per-slot-reuse');
  metrics(0, 100, 0, 1000); fs.rmSync(path.join(root, 'devbox-metrics', host + '.json'));
  eq(take(slot(3)).status, 3, 'missing metrics: floating row stays closed');
  eq(take(slot(1)).status, 0, 'missing metrics: static row remains usable');
  release(slot(1)); expireReservations();
  metrics(5.1, 20);
  const load = take(slot(1));
  eq(load.status, 2); match(load.stderr, /devbox gate load/);
  match(wait('fallback', '--prefer-host', host).stdout, /slot=devbox-cn-5/); release(slot(5), 'fallback');
  match(wait('caps', '--need', 'rust').stdout, /slot=devbox-cn-5/); release(slot(5), 'caps');
  metrics(0, 7.99);
  const memory = take(slot(1)); eq(memory.status, 2); match(memory.stderr, /devbox gate memory/);
  metrics(5, 8);
  eq(take(slot(3)).status, 0, 'inclusive load and memory limits');
  match(run('status', slot(3)).stdout, /heavy admitted=1\/3 gate=CLOSED reason=memory .*load5=5 reserved_cores=3 reserved_gib=4 mem_available_gib=8/);
  release(slot(3));
  eq(JSON.parse(fs.readFileSync(ledger, 'utf8')).length, 0, 'return releases reservation');
  eq(take(slot(1)).status, 0, 'returned starts no longer block admission');
  expireReservations(301);
  eq(take(slot(1)).status, 0, 'same holder take remains idempotent');
  release(slot(1)); expireReservations();
  metrics(0, 100, 0, 72.99);
  match(take(slot(1)).stderr, /devbox gate disk/, 'heavy cost preserves 53 GiB');
  metrics(0, 100, 0, 73);
  eq(take(slot(1)).status, 0, 'inclusive disk floor');
  expireReservations(301);
  match(take(light).stderr, /devbox gate disk/, 'heavy disk reservation still blocks light after five minutes');
  match(run('status', slot(1)).stdout, /free_disk_gib=73 reserved_disk_gib=20/);
  expireReservations();
  eq(take(light).status, 0, 'disk reservation expires at 15 minutes'); release(light); release(slot(1));
  expireReservations();
  config(1, `DEVBOX_HEAVY_DISK_GIB.${host}=15\nDEVBOX_HEAVY_DISK_GIB.project.fixture=50\n`);
  metrics(0, 100, 0, 102.99);
  match(take(slot(1)).stderr, /devbox gate disk/, 'project cost overrides host cost');
  const hostOverride = run('take', slot(1), '--by', 'other-project', '--project', 'different', '--for', 'host cost fixture', '--pid', String(process.pid));
  eq(hostOverride.status, 0, 'different projects can use host override'); release(slot(1), 'other-project');
  expireReservations(); config();
  metrics(99, 0, 301);
  eq(take(slot(1)).status, 0); release(slot(1));
  eq(take(slot(3)).status, 3);
  match(journal(), /gate-admit\tdevbox-cn-1[^\n]+reason=static-stale-or-missing-metrics/);
  metrics(99, 0);
  const samplePath = path.join(root, 'devbox-metrics', host + '.json');
  const oldSample = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
  delete oldSample.freeGiB;
  fs.writeFileSync(samplePath, JSON.stringify(oldSample));
  eq(take(slot(3)).status, 3, 'legacy samples without free disk leave floating rows closed');
  eq(take(slot(1)).status, 0, 'legacy samples use static baseline capacity'); release(slot(1));

  metrics(99, 0); config(0);
  eq(take(slot(1)).status, 0); release(slot(1));
  eq(take(slot(3)).status, 3);
  match(run('status', slot(3)).stdout, /heavy admitted=0\/2 gate=OPEN reason=static-disabled/);

  config(1, `DEVBOX_HEAVY_CORES=8\nDEVBOX_HEAVY_CORES.${host}=1\n`);
  expireReservations(); metrics(0, 100);
  for (const n of [1, 2, 3]) eq(take(slot(n)).status, 0, 'host-specific cost admits up to registered open rows');
  eq(take(slot(4)).status, 3);
  eq(wait('full', '--exclude-host', other).status, 2, 'headroom cannot manufacture slots');
  config(0);
  release(slot(1));
  match(take(slot(1)).stderr, /devbox gate static-cap/, 'a retained floating hold consumes baseline capacity');
  for (const n of [2, 3]) release(slot(n));

  config(); expireReservations(); metrics(5, 100);
  const barrier = path.join(root, 'claims'); fs.mkdirSync(barrier);
  const burstIds = [slot(1), slot(2), light];
  const burst = burstIds.map(id => start(['take', id, ...args(id)], { RES_TEST_POOL_CLAIM_BARRIER: barrier }));
  await until(() => fs.readdirSync(barrier).length === burstIds.length);
  fs.writeFileSync(path.join(barrier, 'release'), '');
  const result = await Promise.all(burst);
  eq(result.filter(code => code === 0).length, 1, 'concurrent heavy and light claims share the same budget');
  eq(result.filter(code => code === 2).length, 2);
  eq(JSON.parse(fs.readFileSync(ledger, 'utf8')).length, 1);
  release(burstIds[result.indexOf(0)]); expireReservations();
  metrics(0, 100, 0, 73);
  fs.rmSync(barrier, { recursive: true }); fs.mkdirSync(barrier);
  const diskBurst = [slot(1), slot(2)].map(id => start(['take', id, ...args(id)], { RES_TEST_POOL_CLAIM_BARRIER: barrier }));
  await until(() => fs.readdirSync(barrier).length === diskBurst.length);
  fs.writeFileSync(path.join(barrier, 'release'), '');
  const diskResults = await Promise.all(diskBurst);
  eq(diskResults.filter(code => code === 0).length, 1, 'serialized disk reservations block a burst');
  eq(diskResults.filter(code => code === 2).length, 1);
  release(burstIds[diskResults.indexOf(0)]); expireReservations();


  const head = seedHead();
  metrics(0, 100);
  eq(wait('younger', '--exclude-host', other).status, 2, 'younger preserves measured headroom across distinct rows');
  match(wait('surplus').stdout, /slot=devbox-cn-5/); release(slot(5), 'surplus');
  metrics(9, 100);
  eq(ageWaiter('not-head', 1205, 9, 100), 2);
  fs.rmSync(head, { recursive: true });
  eq(ageWaiter('under-20', 1100, 9, 100), 2);
  eq(ageWaiter('memory-floor', 1205, 9, 3), 2);
  metrics(9, 100);
  eq(ageWaiter('load-override', 1205, 9, 100), 0);
  eq(journal().split('\n').filter(line => /gate-admit.*reason=load-override/.test(line)).length, 1);
  match(journal(), /gate-deny\tdevbox-cn-1[^\n]+reason=load .*load5=5\.1 reserved_cores=0.*mem_available_gib=20/);
  match(journal(), /gate-deny\tdevbox-cn-1[^\n]+reason=memory .*load5=0 .*mem_available_gib=7\.99/);
  eq(wait('new-waiter', '--exclude-host', other).status, 2, 'override cannot be inherited by another waiter');

  const overrideSlot = fs.readdirSync(path.join(root, 'locks')).find(name => name.endsWith('.d')).slice(0, -2);
  release(overrideSlot, 'load-override');
  const dead = spawnSync('/bin/sh', ['-c', 'exit 0']).pid;
  const waitLight = by => run('wait-pool', light, ...args(by), '--timeout', '0');
  config(0, 'DEVBOX_LIGHT_STALE_RECLAIM=0\n');
  seedHold(light, 901, dead);
  eq(waitLight('reclaim-off').status, 2);
  match(run('status', light).stdout, /light STALE slot=devbox-cn-light holder=old-holder .*reclaim=disabled/);
  config(0, 'DEVBOX_LIGHT_STALE_RECLAIM=1\n');
  eq(take(light, 'direct').status, 2, 'only a pool waiter can reclaim');
  const lightHead = seedHead(light);
  eq(waitLight('light-younger').status, 2, 'a younger waiter cannot reclaim');
  fs.rmSync(lightHead, { recursive: true });
  match(run('status', light).stdout, /light STALE slot=devbox-cn-light holder=old-holder .*reclaim=eligible/);
  match(waitLight('reclaim-head').stdout, /slot=devbox-cn-light/);
  match(journal(), /reclaim-stale\tdevbox-cn-light\told-holder\tby=reclaim-head pid=\d+ age_seconds=\d+/);
  match(run('status', light).stdout, /light reclaimed slot=devbox-cn-light previous_holder=old-holder/);
  release(light, 'reclaim-head');
  for (const [by, age, pid, recordedHost] of [
    ['young', 840, dead, os.hostname()],
    ['live', 1200, process.pid, os.hostname()],
    ['remote', 1200, dead, 'fixture-foreign-host'],
  ]) {
    seedHold(light, age, pid, recordedHost);
    eq(waitLight(by).status, 2, by);
    release(light, 'old-holder');
  }
  seedHold(slot(1), 7200, dead);
  eq(wait('heavy-no-reclaim', '--exclude-host', other, '--exclude-slot', slot(2)).status, 2);
  match(wait('heavy-free-slot', '--exclude-host', other).stdout, /slot=devbox-cn-2/);
  match(run('status', slot(1)).stdout, /STALE old-holder/);
  release(slot(2), 'heavy-free-slot'); release(slot(1), 'old-holder');
  eq(journal().split('\n').filter(line => line.includes('\treclaim-stale\t')).length, 1);
  config(0, 'DEVBOX_LIGHT_STALE_RECLAIM=1\n');
  const protectedHolder = 'protected-fixture';
  eq(take(light, protectedHolder).status, 0);
  eq(run('retain-remote', light, '--by', protectedHolder, '--pid', String(process.pid)).status, 0);
  const heldInfo = path.join(root, 'locks', light + '.d', 'info');
  fs.writeFileSync(heldInfo, fs.readFileSync(heldInfo, 'utf8').replace(/^pid\t.*$/m, 'pid\t2147483647')
    .replace(/^start\t.*$/m, 'start\t' + (Math.floor(Date.now() / 1000) - 901)));
  eq(run('wait-pool', light, ...args('replacement'), '--timeout', '0', '--exclude-host', other, '--exclude-reason', 'fixture binding').status, 2);
  match(run('status', light).stdout, /remote cleanup required/);
  release(light, protectedHolder);
  console.log(`ALL ${count} ASSERTIONS PASSED`);
} finally {
  for (const child of children) child.kill('SIGTERM');
  fs.rmSync(root, { recursive: true, force: true });
}
