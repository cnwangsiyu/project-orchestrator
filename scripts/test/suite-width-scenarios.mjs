#!/usr/bin/env node
// Capacity probes, narrow starts and later widening of a remote suite run.
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { admittedSuiteSlots, devboxSuitePlan, openSuiteHosts, suiteTarget } from '../lib/suite-placement.mjs';
import { suiteRegistry } from '../lib/suite-registry.mjs';

const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const runner = path.join(root, 'scripts/test/run-all.mjs');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'suite-width-scenarios-')));
process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const lines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];

// WIDTH_CAPACITY lists the free cores of each host, one entry per dispatched
// wave. "fail" makes every query fail; "fail-once" only the first one.
const res = path.join(tmp, 'res.mjs');
fs.writeFileSync(res, `#!${process.execPath}
import fs from 'node:fs';
const [action, ...args] = process.argv.slice(2), flag = name => Number(args[args.indexOf(name) + 1]);
const state = process.env.WIDTH_STATE, read = file => fs.existsSync(state + '/' + file) ? fs.readFileSync(state + '/' + file, 'utf8').trim().split('\\n') : [];
if (args.includes('mini2')) {
  // WIDTH_MINI2 lists the free native cores, one entry per native wave.
  const free = JSON.parse(process.env.WIDTH_MINI2 ?? '[10]'), cores = free[Math.min(read('native').length, free.length - 1)];
  console.log(JSON.stringify({ candidates: [{ machine: 'mini2', eligible: true, reason: flag('--cores') <= cores ? 'open' : 'load' }] }));
  process.exit(0);
}
const phases = JSON.parse(process.env.WIDTH_CAPACITY), phase = Math.min(read('calls').length, phases.length - 1);
fs.appendFileSync(state + '/queries', JSON.stringify({ phase, action, cores: flag('--cores') }) + '\\n');
let hosts = phases[phase], reason = 'open';
if (hosts === 'hang') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000); process.exit(1); }
if (hosts === 'fail') process.exit(3);
if (hosts === 'fail-once') { if (read('queries').length === 1) process.exit(3); hosts = [8]; }
if (hosts.stale) { hosts = hosts.stale; reason = 'facts-stale'; }
const claims = hosts.map(free => Math.floor(free / flag('--cores')));
if (action === 'place') console.log(JSON.stringify({ candidates: hosts.map((free, i) => ({ machine: 'devbox:host-' + i,
  eligible: reason === 'open' && claims[i] > 0, reason: claims[i] ? reason : 'load', spareCores: claims[i] ? free - flag('--cores') : null })) }));
else if (action === 'pool-capacity') console.log(JSON.stringify(Object.fromEntries(claims.map((count, i) =>
  ['host-' + i, { claims: count, gate: count ? 'headroom' : 'load' }]))));
else process.exit(9);
`, { mode: 0o700 });

const devbox = path.join(tmp, 'devbox-run.mjs');
fs.writeFileSync(devbox, `
import fs from 'node:fs';
const args = process.argv.slice(2), flag = name => args[args.indexOf(name) + 1];
const state = process.env.WIDTH_STATE, out = flag('--out');
if (args[0] === 'stop') {
  const runId = flag('--run-id');
  fs.appendFileSync(state + '/stops', JSON.stringify({ out, runId }) + '\\n');
  fs.writeFileSync(out + '/stop-result.json', JSON.stringify({ runId, exit: 0, results: [{ clean: true, returned: true }] }));
  process.exit(0);
}
const command = args.at(-1), shards = Number(flag('--shards'));
const groups = [...command.matchAll(/'--files' '([^']+)'/g)].map(match => match[1].split(','));
const parallel = Math.max(1, ...[...command.matchAll(/'--parallel' '(\\d+)'/g)].map(match => Number(match[1])));
fs.appendFileSync(state + '/calls', JSON.stringify({ shards, parallel, groups, cores: Number(flag('--cores')), out }) + '\\n');
const call = fs.readFileSync(state + '/calls', 'utf8').trim().split('\\n').length;
if (groups.length !== shards) throw Error('unexpected shard count');
if (call === Number(process.env.WIDTH_DOWN_AT)) process.exit(1);
// With both placements in one run, finish only after the native part started.
if (process.env.WIDTH_OVERLAP) for (const until = Date.now() + 30_000; !fs.existsSync(state + '/native');) {
  if (Date.now() > until) throw Error('the native part did not start alongside');
  await new Promise(resolve => setTimeout(resolve, 20));
}
fs.mkdirSync(out);
if (call === Number(process.env.WIDTH_HANG_AT)) {
  fs.writeFileSync(out + '/run.json', JSON.stringify({ runId: '00000000-0000-4000-8000-00000000000' + call }));
  const keep = setInterval(() => {}, 50);
  process.on('SIGTERM', () => { clearInterval(keep); process.exitCode = 143; });
  fs.writeFileSync(state + '/hanging', out);
} else {
  const bad = (process.env.WIDTH_FAIL ?? '').split(',');
  const summary = groups.map((group, index) => {
    const rows = group.map(file => ({ file, pass: !bad.includes(file), exit: bad.includes(file) ? 1 : 0, error: null, durationSec: 1 }));
    const line = 'SUITE_RESULT_JSON=' + Buffer.from(JSON.stringify(rows)).toString('base64');
    if (shards > 1) fs.writeFileSync(out + '/shard-' + (index + 1) + '.log', line + '\\n');
    else console.log(line);
    return { shard: index + 1, exit: rows.some(row => !row.pass) ? 1 : 0, attempts: [] };
  });
  fs.writeFileSync(out + '/summary.json', JSON.stringify({ shards: summary }));
  process.exitCode = summary.some(row => row.exit) ? 1 : 0;
}
`);

const native = path.join(tmp, 'mini2-run.mjs');
fs.writeFileSync(native, `
import fs from 'node:fs';
const args = process.argv.slice(2), flag = name => args[args.indexOf(name) + 1], state = process.env.WIDTH_STATE, out = flag('--out');
const names = args.at(-1).match(/'--files' '([^']+)'/)[1].split(','), parallel = Number(args.at(-1).match(/'--parallel' '(\\d+)'/)?.[1] ?? 1);
fs.appendFileSync(state + '/native', JSON.stringify({ names, parallel, cores: Number(flag('--cores')), memory: Number(flag('--mem-gib')),
  isolated: args.includes('--isolated-simulators') }) + '\\n');
fs.mkdirSync(out);
const bad = (process.env.WIDTH_FAIL ?? '').split(',');
const rows = names.map(file => ({ file, pass: !bad.includes(file), exit: bad.includes(file) ? 1 : 0, error: null, durationSec: 1 }));
fs.writeFileSync(out + '/build.log', 'SUITE_RESULT_JSON=' + Buffer.from(JSON.stringify(rows)).toString('base64') + '\\n');
fs.writeFileSync(out + '/summary.json', JSON.stringify({ clean: true }));
process.exitCode = rows.some(row => !row.pass) ? 1 : 0;
`);

// Capacity answers: a failed query, no room and expired facts are different.
const query = (capacity, retry = { pauseMs: 1 }) => {
  const state = fs.mkdtempSync(path.join(tmp, 'query-'));
  const saved = { ...process.env };
  Object.assign(process.env, { WIDTH_STATE: state, WIDTH_CAPACITY: JSON.stringify([capacity]) });
  try { return { ...openSuiteHosts(res, 1, '1', retry), queries: lines(path.join(state, 'queries')).length }; }
  finally { process.env = saved; }
};
assert.deepEqual(query([8, 2]), { slots: 10, queries: 2 });
assert.deepEqual(query('fail-once'), { slots: 8, queries: 3 }, 'one failed query is retried');
assert.deepEqual(query('fail'), { failure: 'res place: exit 3 after 3 attempt(s)', queries: 3 });
assert.match(query('hang', { attempts: 2, timeoutMs: 400, pauseMs: 1 }).failure, /^res place: timed out after 2 attempt\(s\)$/);
assert.deepEqual(query([0]), { slots: 0, detail: 'host gates: load', queries: 2 });
assert.deepEqual(query({ stale: [35] }), { slots: 35, detail: 'host gates: facts-stale', queries: 2 },
  'expired hardware facts are not missing capacity when live metrics show headroom');
const stale = [{ machine: 'devbox:old', eligible: false, reason: 'facts-stale', spareCores: 30 }];
assert.equal(admittedSuiteSlots(stale), 0, 'expired facts need a live headroom answer');
assert.equal(admittedSuiteSlots(stale, { old: { gate: 'load', claims: 3 } }), 0);
assert.equal(admittedSuiteSlots([{ ...stale[0], spareCores: null }], { old: { gate: 'headroom', claims: 3 } }), 0);
assert.equal(admittedSuiteSlots([{ ...stale[0], reason: 'quarantined' }], { old: { gate: 'headroom', claims: 3 } }), 0);

const failedPlan = devboxSuitePlan(40, () => ({ failure: 'res place: timed out after 2 attempt(s)' }));
assert.deepEqual([failedPlan.shards, failedPlan.parallel, failedPlan.probeFailed], [1, 1, 'res place: timed out after 2 attempt(s)']);
assert.match(failedPlan.reason, /^capacity probe failed \(res place: timed out/);
assert.doesNotMatch(failedPlan.reason, /no live admitted width/);
const closedPlan = devboxSuitePlan(40, () => ({ slots: 0, detail: 'host gates: load' }));
assert.equal(closedPlan.probeFailed, undefined);
assert.match(closedPlan.reason, /^no live admitted width \(host gates: load\)/);
const partial = devboxSuitePlan(40, (_cores, parallel) => parallel > 20 ? 0 : parallel > 10 ? { failure: 'late' } : 1);
assert.deepEqual([partial.shards, partial.parallel, partial.probeFailed], [1, 1, 'late'], 'only a confirmed slot is used');
let probes = 0;
assert.deepEqual((({ shards, parallel }) => [shards, parallel])(devboxSuitePlan(230, (_cores, parallel) => { probes++; return parallel <= 3 ? 1 : 0; })), [1, 3]);
assert.ok(probes <= 10, `a narrow answer needs few queries, used ${probes}`);
console.log('PASS probe retry, timeout, no capacity and expired facts are reported separately');

const durations = JSON.parse(fs.readFileSync(path.join(root, 'scripts/test/suite-durations.json'), 'utf8'));
const special = ['res-scenarios.mjs', 'queue-decision-scenarios.mjs'];
const registry = suiteRegistry(root);
const measured = registry.filter(suite => !suite.targeted && !registry.some(part => part.partOf === suite.name) && suiteTarget(suite.name) === 'devbox' &&
  !special.includes(suite.name) && durations[suite.name]).map(suite => suite.name).sort((a, b) => durations[b] - durations[a]);
// Four long suites and twenty of about 30 seconds: too much for one worker,
// while eight workers finish the rest before the longest suite ends.
const files = [...measured.slice(0, 4), ...measured.slice(4).sort((a, b) => Math.abs(durations[a] - 30) - Math.abs(durations[b] - 30)).slice(0, 20)];
assert.equal(files.length, 24);
function start(capacity, { names = files, args = [], env = {} } = {}) {
  const state = fs.mkdtempSync(path.join(tmp, 'run-')), report = path.join(state, 'report.json');
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SUITE_')));
  return { state, report, argv: [runner, '--on', 'devbox', '--no-local-retry', '--files', names.join(','), '--report', report, ...args],
    options: { cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...inherited, TMPDIR: state, RULES_SHARED: path.join(state, 'shared'),
      SUITE_RES_BIN: res, SUITE_DEVBOX_RUN_BIN: devbox, SUITE_MINI2_RUN_BIN: native, WIDTH_STATE: state, WIDTH_CAPACITY: JSON.stringify(capacity), ...env } } };
}
function run(capacity, options) {
  const { state, report, argv, options: spawnOptions } = start(capacity, options);
  const r = spawnSync(process.execPath, argv, spawnOptions);
  const calls = lines(path.join(state, 'calls')).map(JSON.parse);
  return { ...r, calls, native: lines(path.join(state, 'native')).map(JSON.parse), started: calls.flatMap(call => call.groups.flat()), widths: calls.map(call => call.shards * call.parallel),
    logged: [...r.stdout.matchAll(/^SUITES WIDTH \[(?:devbox|mini2)\] (\d+) -> (\d+)(?: \(unchanged\))?: ([^;]+);/gm)].map(match => [Number(match[1]), Number(match[2]), match[3]]),
    rows: fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')).results : null };
}
const once = (result, names = files) => {
  assert.deepEqual(result.started.toSorted(), names.toSorted(), 'every suite starts exactly once');
  assert.deepEqual(result.rows.map(row => row.file).sort(), names.toSorted(), 'every suite is reported exactly once');
};
// A landing passes its first estimate as explicit widths.
const landing = { args: ['--shards', '1', '--parallel', '1', '--stop-after', '3'], env: { SUITE_WIDEN: '1' } };
const failFast = { args: [...landing.args.slice(0, -2), '--stop-on-failure'], env: landing.env };

let result = run([[1], [40]], landing);
assert.equal(result.status, 0, result.stderr + result.stdout);
once(result);
assert.equal(result.calls.length, 2);
assert.equal(result.widths[0], 1);
assert.equal(result.widths[1], result.calls[1].groups.flat().length, 'the rest starts together on the wider slot');
assert.deepEqual(result.logged, [[1, result.widths[1], 'more capacity admitted']]);
assert.ok(result.calls[0].groups[0].reduce((sum, name) => sum + (durations[name] || 10), 0) <= 120, 'a narrow wave is short');
assert.equal(new Set(result.calls.map(call => call.out)).size, 2, 'each wave keeps its own evidence');

result = run(['fail', [40]], landing);
assert.equal(result.status, 0, result.stderr + result.stdout);
once(result);
assert.match(result.stdout, /width=1;.*capacity probe failed \(res place: exit 3 after 3 attempt\(s\)\)/);
assert.doesNotMatch(result.stdout, /no live admitted width/);
assert.equal(result.logged[0][2], 'more capacity admitted');
console.log('PASS a narrow or failed first probe widens for the suites that have not started');

result = run([[0]], landing);
assert.equal(result.status, 0, result.stderr + result.stdout);
once(result);
assert.ok(result.widths.every(width => width === 1), 'no capacity never raises the request');
assert.ok(result.calls.every(call => call.cores === 1));
assert.ok(result.calls.length > 1 && result.calls.length <= 10, `waves grow without new capacity, used ${result.calls.length}`);
assert.match(result.stdout, /no live admitted width \(host gates: load\); queue a guarded one-worker reservation/);
assert.ok(result.logged.every(([before, after]) => before === 1 && after === 1));
assert.equal(result.logged[0][2], 'no more admitted capacity');
console.log('PASS a run without capacity finishes with one-worker reservations');

result = run([[1], [40]], { args: ['--shards', '1', '--parallel', '1'] });
assert.equal(result.status, 0, result.stderr + result.stdout);
once(result);
assert.deepEqual(result.widths, [1], 'an operator cap is never widened');
assert.deepEqual(result.logged, []);

result = run([[8], [40]]);
assert.equal(result.status, 0, result.stderr + result.stdout);
once(result);
assert.deepEqual(result.widths, [8], 'suites are not held back when the longest one decides the end');

// Two hosts admit three workers each; later the run fits one wide slot.
result = run([[3, 3], 'fail', [3, 3], [40]], failFast);
assert.equal(result.status, 0, result.stderr + result.stdout);
once(result);
assert.deepEqual(result.widths, [6, 6, 6, 6]);
result = run([[3, 3], 'fail', [40]], failFast);
assert.equal(result.status, 0, result.stderr + result.stdout);
once(result);
assert.deepEqual(result.widths, [6, 6, 12]);
assert.deepEqual(result.logged, [[6, 6, 'capacity probe failed'], [6, 12, 'more capacity admitted']]);
assert.deepEqual(result.calls.map(call => call.shards), [2, 2, 1]);
console.log('PASS a failed later probe keeps the last layout, and freed cores widen a sharded run');

const [failing] = files.filter(name => durations[name] > 120);
// One failure leaves the gate's plan running, and it is still the verdict.
result = run([[1], [3, 3]], { ...landing, env: { ...landing.env, WIDTH_FAIL: failing } });
assert.equal(result.status, 1, result.stderr + result.stdout);
once(result);
assert.deepEqual(result.rows.filter(row => !row.pass).map(row => [row.file, row.exit]), [[failing, 1]]);
// The third failure, counted across waves, stops the suites that have not started.
result = run([[1], [1], [1], [40]], { ...landing, env: { ...landing.env, WIDTH_FAIL: files.slice(4).join(',') } });
assert.equal(result.status, 1, result.stderr + result.stdout);
assert.equal(new Set(result.started).size, result.started.length);
assert.ok(result.rows.filter(row => row.exit === 1).length >= 3);
assert.deepEqual(result.rows.filter(row => row.status === 'NOT RUN').map(row => row.file).sort(),
  files.filter(name => !result.started.includes(name)).sort());
assert.ok(result.rows.some(row => row.status === 'NOT RUN'), 'a broadly broken change does not finish its plan');
console.log('PASS the gate finishes its plan after one failure and stops after three');

result = run([[1], [3, 3]], { ...failFast, env: { ...failFast.env, WIDTH_FAIL: failing } });
assert.equal(result.status, 1, result.stderr + result.stdout);
assert.deepEqual(result.widths, [1, 6]);
assert.equal(new Set(result.started).size, result.started.length);
assert.deepEqual(result.rows.map(row => row.file).sort(), files.toSorted());
assert.equal(result.rows.find(row => row.file === failing).exit, 1);
assert.deepEqual(result.rows.filter(row => row.pass).map(row => row.file).sort(), result.started.filter(name => name !== failing).sort(),
  'passes from both waves are kept');
assert.deepEqual(result.rows.filter(row => row.status === 'NOT RUN').map(row => row.file).sort(),
  files.filter(name => !result.started.includes(name)).sort());
assert.ok(result.rows.some(row => row.status === 'NOT RUN'), 'fail-fast stops the next wave');

for (const stop of [true, false]) {
  result = run([[1], [3, 3]], { args: stop ? failFast.args : failFast.args.slice(0, -1), env: { ...landing.env, WIDTH_DOWN_AT: '2' } });
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.equal(result.calls.length, 2, 'a lost transport is not queued again for the rest');
  assert.deepEqual(result.rows.map(row => row.file).sort(), files.toSorted());
  assert.deepEqual(result.rows.filter(row => row.pass).map(row => row.file).sort(), result.calls[0].groups.flat().sort());
  assert.deepEqual(new Set(result.rows.filter(row => !row.pass).map(row => row.status ?? row.error)),
    new Set(stop && result.started.length < files.length ? ['REMOTE_UNAVAILABLE', 'NOT RUN'] : ['REMOTE_UNAVAILABLE']));
}
console.log('PASS a failed or lost shard in an added wave keeps verified receipts and starts nothing else');

result = run([[1], [40]], { ...landing, names: [...files.slice(0, 6), ...special] });
assert.equal(result.status, 0, result.stderr + result.stdout);
assert.equal(new Set(result.started).size, result.started.length, 'each split part starts once');
assert.ok(registry.filter(suite => suite.partOf === special[0]).every(part => result.started.includes(part.name)), 'a narrow start still splits for a later wide wave');
assert.deepEqual(result.rows.map(row => row.file).sort(), [...files.slice(0, 6), ...special].sort());
assert.ok(result.rows.every(row => row.pass));
console.log('PASS split suites keep one verdict across waves');

// The native batch runs beside the devbox batch, in one lease that reserves
// the measured CPU and memory of every worker.
const nativeSuites = suiteRegistry(root).filter(suite => !suite.targeted && suiteTarget(suite.name) === 'mini2').map(suite => suite.name);
const everything = [...files, ...nativeSuites];
result = run([[40]], { ...landing, names: everything, env: { ...landing.env, WIDTH_OVERLAP: '1' } });
assert.equal(result.status, 0, result.stderr + result.stdout);
assert.deepEqual(result.native.map(({ parallel, cores, memory, isolated }) => ({ parallel, cores, memory, isolated })),
  [{ parallel: 5, cores: 5, memory: 0.25, isolated: false }]);
assert.deepEqual(result.native[0].names.toSorted(), nativeSuites.toSorted());
assert.equal(result.native[0].names[0], nativeSuites.toSorted((a, b) => durations[b] - durations[a])[0], 'the longest native suite starts first');
assert.deepEqual(result.rows.map(row => row.file).sort(), everything.toSorted());

result = run([[40]], { ...landing, names: nativeSuites, env: { ...landing.env, WIDTH_MINI2: '[0, 3, 10]' } });
assert.equal(result.status, 0, result.stderr + result.stdout);
assert.deepEqual(result.native.map(call => [call.parallel, call.cores]).slice(0, 2), [[1, 1], [3, 3]]);
assert.deepEqual(result.native.flatMap(call => call.names).sort(), nativeSuites.toSorted(), 'each native suite starts once');
assert.match(result.stdout, /Mini2 fixture plan: up to 1 worker\(s\).*no live admitted width \(mini2 gate: load\)/);

result = run([[40]], { names: nativeSuites, args: ['--shards', '1', '--parallel', '2'] });
assert.equal(result.status, 0, result.stderr + result.stdout);
assert.ok(result.native.every(call => call.parallel <= 2), 'an operator cap also limits native workers');

const simulator = suiteRegistry(root).filter(suite => suite.mini2Mode === 'simulator').map(suite => suite.name);
result = run([[40]], { ...landing, names: [...nativeSuites, ...simulator] });
assert.equal(result.status, 0, result.stderr + result.stdout);
assert.deepEqual(result.native.filter(call => call.isolated).map(call => [call.names, call.parallel]), [[simulator, 1]],
  'a simulator suite keeps its own serial lease');
assert.ok(result.native.filter(call => !call.isolated).every(call => !call.names.some(name => simulator.includes(name))));

result = run([[3, 3]], { ...landing, names: everything, env: { ...landing.env, WIDTH_OVERLAP: '1', WIDTH_FAIL: nativeSuites[0] } });
assert.equal(result.status, 1, result.stderr + result.stdout);
assert.deepEqual(result.rows.map(row => row.file).sort(), everything.toSorted());
assert.equal(result.rows.find(row => row.file === nativeSuites[0]).exit, 1);
assert.ok(result.calls.length < 4, 'a native failure stops later devbox waves');
assert.deepEqual(result.rows.filter(row => row.place === 'devbox' && row.pass).map(row => row.file).sort(), result.started.toSorted());
assert.ok(result.rows.filter(row => row.place === 'devbox' && !row.pass).every(row => row.status === 'NOT RUN'));
console.log('PASS native suites share one measured lease beside the devbox part and fail fast together');

{
  const { state, argv, options } = start([[1], [3, 3]], { ...landing, env: { ...landing.env, WIDTH_HANG_AT: '2' } });
  const child = spawn(process.execPath, argv, { cwd: options.cwd, env: options.env, stdio: 'ignore' });
  const closed = new Promise(resolve => child.once('close', resolve));
  const hanging = path.join(state, 'hanging');
  try {
    for (const until = Date.now() + 60_000; !fs.existsSync(hanging); await sleep(25)) assert.ok(Date.now() < until, 'second wave did not start');
    child.kill('SIGTERM');
    assert.equal(await closed, 143);
    const out = fs.readFileSync(hanging, 'utf8');
    assert.deepEqual(lines(path.join(state, 'stops')).map(JSON.parse), [{ out, runId: '00000000-0000-4000-8000-000000000002' }],
      'only the active wave has holds to return');
    const receipts = JSON.parse(fs.readFileSync(path.join(path.dirname(out), 'cleanup-status.json'), 'utf8'));
    assert.deepEqual(receipts.map(row => [row.out, row.clean]), [[out, true]]);
    assert.equal(lines(path.join(state, 'calls')).length, 2);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
}
console.log('PASS cancelling an added wave returns its holds and starts nothing else');
