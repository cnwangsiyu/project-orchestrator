import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mainMiniHostname } from '../lib/browser-host.mjs';
import { inbox, readEvents } from '../lib/worker-events.mjs';
import { classifyUnclaimed, indexWorkspaces, loadWatchFile, ownerLoadAlert, publicOffender, workerLoadNudge } from '../lib/unclaimed-load.mjs';
import { installLoadWatch, parseCwds, parseProcessTable, runLoadWatch, sampleProcesses } from '../unclaimed-load-watch.mjs';

const MIN = 60_000, base = Date.parse('2026-12-17T09:00:00Z');
const host = mainMiniHostname, cwd = '/synthetic/repo/task/worktree/src';
const turn = { account: 'trae', thread: 'worker-thread', turn: 'turn-1', runId: 'run-1', event: 'running',
  t: base - MIN, owner: 'orch-owner', project: 'lynx', task: 'T443', taskDir: '/synthetic/repo/task', cwd: path.dirname(cwd) };
const proc = { pid: 48, ppid: 1, name: 'llvm-nm', started: 'one', startedAt: base, cpuSeconds: 0, cpuPct: 0 };
const rootsOf = (...events) => indexWorkspaces(events, () => null, os.homedir());
const evaluate = (now, overrides = {}) => classifyUnclaimed({ now, roots: rootsOf(turn), rows: [proc], cwds: new Map([[proc.pid, cwd]]), leases: [], host, ...overrides });

// CPU is delta(cpu time)/delta(wall time), not the latest instantaneous ps value.
let prior;
for (let m = 0; m <= 30; m += 5) {
  const next = evaluate(base + m * MIN, { previous: prior, rows: [{ ...proc, cpuSeconds: m * 30 }] });
  assert.equal(next.offenders.length, m === 30 ? 1 : 0);
  prior = next;
}
assert.deepEqual(prior.offenders.map(publicOffender), [{ pid: 48, name: 'llvm-nm', project: 'lynx', task: 'T443', cpu: 50, elapsedMinutes: 30, reason: 'cpu' }]);
assert.match(ownerLoadAlert(prior.offenders[0]), /heavy work: PID 48.*res place/);
assert.equal(evaluate(base + 35 * MIN, { previous: prior, rows: [{ ...proc, cpuSeconds: 31 * 30 }] }).offenders.length, 0, 'one low interval resets sustained CPU');
assert.equal(evaluate(base + 45 * MIN, { previous: prior, rows: [{ ...proc, cpuSeconds: 45 * 30 }] }).offenders.length, 0, 'a sleep/missed sampling gap resets sustained CPU');
assert.equal(evaluate(base + 35 * MIN, { previous: prior, rows: [{ ...proc, started: 'reused', startedAt: base + 34 * MIN, cpuSeconds: 10_000 }] }).offenders.length, 0);
const elapsedAt = base + 120 * MIN, elapsedPrior = evaluate(elapsedAt - 5 * MIN);
assert.equal(evaluate(elapsedAt - 1, { previous: elapsedPrior }).offenders.length, 0);
assert.equal(evaluate(elapsedAt).offenders[0].reason, 'elapsed', 'a zero ps reading without an interval does not establish idle');
assert.equal(evaluate(elapsedAt, { previous: prior }).offenders[0].reason, 'elapsed', 'a stale interval does not establish idle');
assert.deepEqual(evaluate(elapsedAt, { previous: elapsedPrior, rows: [{ ...proc, cpuPct: 52 }] }).offenders.map(publicOffender),
  [{ pid: 48, name: 'llvm-nm', project: 'lynx', task: 'T443', cpu: 0, elapsedMinutes: 120, reason: 'idle' }]);
assert.equal(evaluate(elapsedAt, { previous: elapsedPrior, rows: [{ ...proc, cpuSeconds: 15 }] }).offenders[0].reason,
  'elapsed', 'at exactly 5%, an overdue process is not idle or sustained-heavy');

const endedAt = base + MIN;
const terminal = { ...turn, t: endedAt, event: 'finished', status: 'completed' };
const resumed = { ...turn, turn: 'turn-2', runId: 'run-2', t: endedAt + MIN, mayRun: true };
const endedRoots = rootsOf(turn, terminal, resumed);
const orphanAt = endedAt + 10 * MIN;
assert.equal(evaluate(orphanAt - 1, { roots: endedRoots }).offenders.length, 0);
const orphanPrior = evaluate(orphanAt - 5 * MIN, { roots: endedRoots });
const idleOrphan = evaluate(orphanAt, { roots: endedRoots, previous: orphanPrior }).offenders[0];
assert.equal(idleOrphan.reason, 'idle');
assert.equal(idleOrphan.turn, 'turn-1', 'an ended worker cannot be confused with a later turn in the same worktree');
assert.equal(evaluate(orphanAt, { roots: endedRoots }).offenders[0].reason, 'orphan');
assert.equal(evaluate(orphanAt, { roots: endedRoots, previous: orphanPrior, rows: [{ ...proc, cpuSeconds: 150 }] }).offenders[0].reason,
  'orphan', 'one hot interval does not establish sustained CPU');
assert.equal(evaluate(base + 35 * MIN, { roots: endedRoots, previous: prior, rows: [{ ...proc, cpuSeconds: 35 * 30 }] }).offenders[0].reason,
  'cpu', 'sustained CPU takes precedence over an ended owning turn');
assert.equal(evaluate(endedAt + 10 * MIN, { roots: rootsOf(turn, { ...terminal, mayRun: true }) }).offenders.length, 0, 'a lost follower is not an ended turn');
assert.equal(evaluate(endedAt + 10 * MIN, { roots: rootsOf(turn, terminal, { ...resumed, t: base - MIN }) }).offenders.length, 0, 'overlap does not prove an orphan');
assert.equal(evaluate(base + 120 * MIN, { roots: rootsOf(turn, { ...resumed, t: base - MIN, owner: 'other-owner' }) }).offenders.length, 0, 'never assign a contested worktree across owners');
assert.equal(evaluate(base + 120 * MIN, { cwds: new Map([[proc.pid, '/synthetic/repo/tasks/elsewhere']]) }).offenders.length, 0, 'path component boundaries matter');
const repo = { ...turn, runId: 'parent-run', thread: 'parent-thread', owner: 'parent-owner', task: 'T100', taskDir: null, cwd: '/synthetic/repo' };
assert.equal(evaluate(base + 120 * MIN, { roots: rootsOf(turn, repo) }).offenders[0].task, 'T443');
assert.equal(evaluate(base + 120 * MIN, { roots: rootsOf({ ...repo, t: base + MIN }) }).offenders.length, 0, 'do not attribute a preexisting process to a later worker in a shared checkout');

const parent = { ...proc, ppid: 1, pid: 45, startedAt: base - MIN, started: 'parent' };
const local = { host, pid: parent.pid, startMs: base - 1000 };
const family = [parent, { ...proc, ppid: parent.pid }];
assert.equal(evaluate(base + 120 * MIN, { rows: family, leases: [local] }).offenders.length, 0, 'a real compute wrapper covers descendants');
for (const lease of [{ ...local, host: 'remote' }, { ...local, startMs: base - 2 * MIN }, { ...local, pid: 55 }]) {
  assert.equal(evaluate(base + 120 * MIN, { rows: family, leases: [lease] }).offenders.length, 1, 'foreign, reused and unrelated PIDs do not cover the work');
}

const psRow = (pid, { time = '1:20.25', start = 'Thu Dec  3 04:05:06 2026', state = 'S', uid = 501 } = {}) =>
  `${pid} 1 ${uid} ${state} ${start} ${time} 99.0 nm`;
const table = [psRow(111), psRow(112, { uid: 502 }), psRow(113, { state: 'Z' }), `${psRow(114)} unexpected arguments`].join('\n');
assert.deepEqual(parseProcessTable(table, 501).map(row => [row.pid, row.cpuSeconds, row.name]), [[111, 80.25, 'nm']]);
const cwdFields = `p111\0\nfcwd\0n${cwd}\0\nftxt\0n/should-not-be-read\0\np112\0\nfcwd\0n/synthetic/with\nnewline\0\n`;
assert.deepEqual([...parseCwds(cwdFields)], [[111, cwd], [112, '/synthetic/with\nnewline']]);
const pidStale = process.pid + 1, pidStable = process.pid + 2;
let psCalls = 0;
const probes = sampleProcesses({ now: base, uid: 501, exec: (bin, args) => {
  if (bin === '/bin/ps') {
    assert.match(args.join(' '), /ucomm=/);
    assert.doesNotMatch(args.join(' '), /\b(?:command|args|comm)=/);
    return [psRow(process.pid), psRow(pidStable), psRow(pidStale, psCalls++ > 0 ? { start: 'Fri Dec  4 05:06:07 2026' } : {})].join('\n');
  }
  assert.deepEqual(args.slice(0, 4), ['-nP', '-a', '-d', 'cwd']);
  return [process.pid, pidStable, pidStale].map(pid => `p${pid}\0\nfcwd\0n${cwd}\0\n`).join('');
} });
assert.deepEqual([...probes.cwds], [[pidStable, cwd]], 'reuse between ps and cwd probes is discarded');

const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'unclaimed-load-'));
const previousShared = process.env.RULES_SHARED;
process.env.RULES_SHARED = shared;
try {
  const home = path.join(shared, 'home with &'), commands = [];
  fs.mkdirSync(home);
  let loaded = false, bootstrapAllowed = false;
  const install = { home, host, platform: 'darwin', uid: 501, run: (bin, args) => {
    commands.push([bin, ...args]);
    if (args[0] === 'print') return loaded;
    if (args[0] === 'bootstrap') return (loaded = bootstrapAllowed);
    return true;
  } };
  assert.throws(() => installLoadWatch({ ...install, host: 'mini2' }), /main-mini user/);
  assert.throws(() => installLoadWatch({ ...install, uid: 0 }), /without sudo/);
  assert.deepEqual(commands, []);
  assert.throws(() => installLoadWatch(install), /launchctl bootstrap failed/);
  assert.deepEqual(commands.map(([, action]) => action), ['-lint', 'enable', 'print', 'bootstrap']);
  const plist = commands[0][2];
  assert.match(fs.readFileSync(plist, 'utf8'), /home with &amp;/);
  assert.match(fs.readFileSync(plist, 'utf8'), /StartInterval<\/key><integer>300/);
  assert.equal(fs.statSync(plist).mode & 0o777, 0o600);
  bootstrapAllowed = true;
  commands.length = 0;
  assert.equal(installLoadWatch(install), 'gui/501/dev.project-orchestrator.unclaimed-load-watch');
  assert.deepEqual(commands.map(([, action]) => action), ['-lint', 'enable', 'print', 'bootstrap', 'print']);
  commands.length = 0;
  installLoadWatch(install);
  assert.deepEqual(commands.map(([, action]) => action), ['-lint', 'enable', 'print', 'print'], 'rerunning does not bootstrap a second job');
  commands.length = 0;
  fs.writeFileSync(plist, 'owner custom plist');
  assert.throws(() => installLoadWatch(install), /plist differs/);
  assert.equal(fs.readFileSync(plist, 'utf8'), 'owner custom plist');
  assert.deepEqual(commands, []);

  if (process.platform === 'darwin') {
    fs.mkdirSync(path.join(shared, 'locks'));
    fs.writeFileSync(path.join(shared, 'resources.tsv'), 'heavy-build\tslot\topen\t-\tlocal\n');
    const config = { shared, resRoot: shared, host, sample: () => ({ rows: [proc], cwds: new Map([[proc.pid, cwd]]) }), history: () => [turn, terminal, resumed] };
    const now = endedAt + 10 * MIN;
    assert.equal(runLoadWatch({ ...config, host: 'non-main', write: true, now }).status, 'not-main-mini');
    assert.equal(runLoadWatch({ ...config, now }).offenders[0].reason, 'orphan');
    assert.equal(fs.existsSync(loadWatchFile(shared)), false, 'preview never writes the incident snapshot');
    assert.equal(readEvents().length, 0, 'preview never appends an alert');
    assert.deepEqual(runLoadWatch({ ...config, write: true, now: now - 5 * MIN }).offenders, []);
    assert.equal(runLoadWatch({ ...config, write: true, now }).offenders[0].reason, 'idle');
    runLoadWatch({ ...config, write: true, now: now + MIN });
    const pending = inbox(readEvents(), turn.owner).pending;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].kind, 'unclaimed-load');
    assert.match(pending[0].text, /Idle leftover on the main mini: PID 48 \(llvm-nm\).*lynx\/T443.*CPU 0%.*elapsed 11m.*stop your own process by PID/);
    assert.doesNotMatch(pending[0].text, /heavy|res place|worktree\/src|worker-thread/);
  } else fs.writeFileSync(loadWatchFile(shared), JSON.stringify({ schema: 1, at: orphanAt, tracks: {}, offenders: [idleOrphan] }));
  const now = endedAt + 11 * MIN;
  const { ids, message } = workerLoadNudge(shared, turn, { now, exactTurn: true });
  assert.equal(ids.length, 1);
  assert.match(message, /Main-mini res reminder.*\n- PID 48.*idle.*\n.*stop your own process by PID/);
  assert.doesNotMatch(message, /heavy|res place/);
  assert.equal(workerLoadNudge(shared, turn, { now, exactTurn: true, seen: ids }).message, null);
  assert.equal(workerLoadNudge(shared, resumed, { now, exactTurn: true }).message, null);
  assert.match(workerLoadNudge(shared, resumed, { now }).message, /PID 48/, 'next turn in the same thread may see the prior-turn leftover');
  assert.equal(workerLoadNudge(shared, { ...turn, owner: 'other-owner' }, { now }).message, null);
  assert.equal(workerLoadNudge(shared, turn, { now: now + 13 * MIN }).message, null);
} finally {
  if (previousShared === undefined) delete process.env.RULES_SHARED; else process.env.RULES_SHARED = previousShared;
  fs.rmSync(shared, { recursive: true, force: true });
}
console.log('unclaimed main-mini load fixtures passed');
