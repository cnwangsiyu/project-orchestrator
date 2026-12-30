#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { suiteTarget } from '../lib/suite-placement.mjs';
import { candidateSuites } from '../lib/suite-candidate.mjs';
import { runLandingGate } from '../lib/suite-lifecycle.mjs';
import { selectChangedSuites } from '../lib/suite-selection.mjs';
import { landingSuites, suiteRegistry } from '../lib/suite-registry.mjs';
import { RES_SUITE_TIMEOUTS } from '../res/test/run.mjs';
import { suiteInputSnapshots, findSuiteReceipts, landingReceiptDirectory } from '../lib/suite-receipts.mjs';
import { saveSuiteUsage, suiteMemoryGiB, suiteMemory, suiteCpuProfile } from '../lib/suite-memory.mjs';

const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const runner = path.join(root, 'scripts/test/run-all.mjs');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'run-all-scenarios-')));
const memoryDir = path.join(tmp, 'measured-memory');
const candidateRoot = path.join(tmp, 'candidate');
fs.mkdirSync(path.join(candidateRoot, 'scripts/lib'), { recursive: true });
fs.writeFileSync(path.join(candidateRoot, 'scripts/lib/suite-registry.mjs'), `
import { place } from './placement.mjs';
export const suitePlacements = { 'new-native-scenarios.mjs': { place } };
export const suiteRegistry = () => [{ name: 'new-native-scenarios.mjs', place }];
export const landingSuites = () => ['new-native-scenarios.mjs'];
`);
const candidatePlacement = path.join(candidateRoot, 'scripts/lib/placement.mjs');
fs.writeFileSync(candidatePlacement, "export const place = 'mini2';\n");
let candidate = candidateSuites(candidateRoot, {}, ['scripts/new.mjs']);
assert.equal(candidate.suiteTarget('new-native-scenarios.mjs'), 'mini2');
assert.equal(candidate.registry[0].place, 'mini2');
assert.deepEqual(candidate.selected, ['new-native-scenarios.mjs']);
fs.writeFileSync(candidatePlacement, "export const place = 'devbox';\n");
candidate = candidateSuites(candidateRoot);
assert.equal(candidate.suiteTarget('new-native-scenarios.mjs'), 'devbox', 'advancing checkout reloads registry dependencies');
assert.equal(suiteMemoryGiB(memoryDir, 'devbox', ['unknown']), '2.000000000');
assert.equal(suiteMemoryGiB(memoryDir, 'mini2', ['unknown']), '0.250000000');
saveSuiteUsage(memoryDir, 'mini2', [{ file: 'native', peakRssBytes: 2**28 }]);
assert.equal(suiteMemoryGiB(memoryDir, 'mini2', ['native']), '0.500000000');
assert.equal(suiteMemoryGiB(memoryDir, 'mini2', ['native'], 6), '0.500000000', 'native sizing follows observed RSS rather than a per-core floor');
saveSuiteUsage(memoryDir, 'devbox', [{ file: 'first', peakRssBytes: 2**28 }, { file: 'second', peakRssBytes: 2**29 }]);
assert.equal(suiteMemoryGiB(memoryDir, 'devbox', ['first', 'second'], 1), '0.500000000');
assert.equal(suiteMemoryGiB(memoryDir, 'devbox', ['first', 'second'], 2), '0.750000000');
saveSuiteUsage(memoryDir, 'devbox', [{ file: 'second', peakRssBytes: 1 }]);
assert.equal(suiteMemory(memoryDir, 'devbox', 'second'), 2**29);
saveSuiteUsage(memoryDir, 'devbox', [
  { file: 'first', pass: true, exit: 0, cpuCores: 0.48 },
  { file: 'second', pass: true, exit: 0, cpuCores: 1.13 },
  { file: 'first', pass: true, exit: 0, cpuCores: 0.1 },
  { file: 'second', pass: false, exit: 1, cpuCores: 5 },
]);
const cpuProfile = suiteCpuProfile(memoryDir, 'devbox', ['first', 'second', 'unknown']);
assert.equal(cpuProfile.measured, 2);
assert.equal(cpuProfile.cores(1), 1.13);
assert.equal(cpuProfile.cores(2), 2.13);
assert.equal(cpuProfile.cores(3), 2.61);
assert.equal(suiteCpuProfile(memoryDir, 'mini2', ['first']).measured, 0);
assert.equal(suiteMemory(memoryDir, 'devbox', 'first'), 2**28);
const at = Date.now();
fs.writeFileSync(path.join(memoryDir, 'devbox', 'outlier.json'), JSON.stringify({ suite: 'outlier', samples: [
  { at: at - 15 * 86400_000, cores: 100, memory: 100 * 2**30 },
  ...[50.75, 2, 3, 4].map(cores => ({ at, cores, memory: cores * 2**30 })),
] }));
assert.equal(suiteCpuProfile(memoryDir, 'devbox', ['outlier']).cores(1), 4, 'p75 drops the stale sample and the current outlier');
assert.equal(suiteMemoryGiB(memoryDir, 'devbox', ['outlier']), '4.000000000');
const fake = path.join(tmp, 'res');
const fakeDevbox = path.join(tmp, 'devbox-run.mjs');
const fakeMini2 = path.join(tmp, 'mini2-run.mjs');
const calls = path.join(tmp, 'calls');
const mini2Calls = path.join(tmp, 'mini2-calls.jsonl');
const devboxCalls = path.join(tmp, 'devbox-calls.jsonl');
fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"
case "$1" in
  status)
    if [ -n "$FAKE_MINI2_STATUS" ]; then
      printf '%s\\n' "$FAKE_MINI2_STATUS"
    else
      printf '%s\\n' '{"held":0,"pending":0,"queued":0,"reason":"open","link":"UP"}'
    fi ;;
  place) printf '%s\\n' '{"candidates":[{"machine":"devbox:fixture","eligible":true,"reason":"open","spareCores":48}]}' ;;
  pool-capacity)
    if [ "$2" = devbox-cn ]; then claims=48; held=0; else claims=0; held=1; fi
    printf '{"fixture":{"claims":%s,"held":%s,"gate":"%s"}}\\n' "$claims" "$held" "\${FAKE_RES_GATE:-headroom}" ;;
  wait-lane)
    if [ "\${FAKE_RES_BUSY:-0}" = 1 ]; then
      printf 'res local: local admission busy: load (idle_cores=1 requested_cores=1 margin_cores=1 holders=[])\\n' >&2; exit 2
    fi
    printf 'lane=fixture-lane\\n' ;;
  return) printf 'returned fixture-lane\\n' ;;
esac
`, { mode: 0o700 });
fs.writeFileSync(fakeDevbox, `
import fs from 'node:fs';
import { execFile } from 'node:child_process';
const at = process.argv.indexOf('--');
fs.appendFileSync(${JSON.stringify(devboxCalls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.env.FAKE_SHARD_RESERVE) {
  const out = process.argv[process.argv.indexOf('--out') + 1];
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(out + '/summary.json', JSON.stringify({ shards: [
    { shard: 1, exit: 75, outcome: 'infra', reason: 'employee_disk_reserve' },
  ] }));
  process.exitCode = 75;
} else if (process.env.FAKE_SHARD_EMPTY) {
  process.exitCode = 0;
} else if (process.env.FAKE_SHARD_PASSES) {
  const results = process.env.FAKE_SHARD_PASSES.split(',').map(file => ({ file, pass: true, exit: 0, error: null, durationSec: 0.1, log: '/remote/fixture.log',
    ...(process.env.FAKE_CPU_CORES ? { cpuCores: Number(process.env.FAKE_CPU_CORES) } : {}) }));
  for (const result of results) console.log('PASS [devbox] ' + result.file + ': duration=0.100s exit=0');
  console.log('SUITE_RESULT_JSON=' + Buffer.from(JSON.stringify(results)).toString('base64'));
} else if (process.env.FAKE_SHARD_FAILURES) {
  const ref = process.argv[process.argv.indexOf('--ref') + 1];
  fs.writeFileSync(process.env.FAKE_SHARD_HEAD, ref);
  const results = process.env.FAKE_SHARD_FAILURES.split(',').map(file => {
    console.log('FAIL [devbox] ' + file + ': duration=0.100s exit=1');
    return { file, pass: false, exit: 1, error: null, durationSec: 0.1, log: '/remote/fixture.log' };
  });
  console.log('SUITE_RESULT_JSON=' + Buffer.from(JSON.stringify(results)).toString('base64'));
  process.exitCode = 1;
} else if (process.env.FAKE_QUEUE_PARTS) {
  const flag = name => process.argv[process.argv.indexOf(name) + 1];
  const out = flag('--out'), count = Number(flag('--shards'));
  const groups = [...process.argv[at + 1].matchAll(/'--files' '([^']+)'/g)].map(match => match[1].split(','));
  if (groups.length !== count) throw Error('unexpected queue shard count');
  fs.mkdirSync(out);
  const shards = groups.map((names, index) => {
    const results = names.map(file => {
      const pass = !file.endsWith(':' + process.env.FAKE_QUEUE_FAIL);
      return { file, pass, exit: pass ? 0 : 1, error: null, durationSec: 1 };
    });
    fs.writeFileSync(out + '/shard-' + (index + 1) + '.log', 'SUITE_RESULT_JSON=' + Buffer.from(JSON.stringify(results)).toString('base64') + '\\n');
    return { shard: index + 1, exit: results.some(row => !row.pass) ? 1 : 0 };
  });
  fs.writeFileSync(out + '/summary.json', JSON.stringify({ shards }));
  process.exitCode = shards.some(row => row.exit) || process.env.FAKE_QUEUE_LOST ? 1 : 0;
} else {
  const flag = name => process.argv[process.argv.indexOf(name) + 1];
  const count = Number(flag('--shards')), out = flag('--out');
  if (count > 1) fs.mkdirSync(out);
  const env = { ...process.env };
  if (env.FAKE_SCHEDULER_PRELOAD) env.NODE_OPTIONS = '--import=' + env.FAKE_SCHEDULER_PRELOAD;
  const shards = await Promise.all(Array.from({ length: count }, (_, index) => new Promise(resolve => {
    const shard = index + 1;
    const command = process.argv[at + 1].replaceAll('{shard}', String(shard));
    execFile('/bin/bash', ['-c', command], { env }, (error, stdout, stderr) => {
      if (count > 1) fs.writeFileSync(out + '/shard-' + shard + '.log', stdout);
      process.stdout.write(stdout);
      process.stderr.write(stderr);
      resolve({ shard, exit: error ? error.code || 1 : 0 });
    });
  })));
  process.exitCode = shards.find(row => row.exit)?.exit ?? 0;
  if (count > 1) fs.writeFileSync(out + '/summary.json', JSON.stringify({ shards }));
}
`);
fs.writeFileSync(fakeMini2, `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2), flag = name => args[args.indexOf(name) + 1];
if (args[0] === 'reconcile') process.exit(process.env.FAKE_MINI2_DOWN || process.env.FAKE_MINI2_LINK_ONCE || process.env.FAKE_MINI2_LINK_REASON ? 0 : 1);
const repo = flag('--repo'), ref = flag('--ref'), out = flag('--out');
const allowed = JSON.parse(fs.readFileSync(flag('--allowlist'), 'utf8'));
assert.ok(!allowed.includes('scripts/test/devbox-run-scenarios.mjs'));
assert.ok(allowed.includes('scripts/test/mini2-scenarios.mjs'));
assert.ok(!fs.existsSync(path.join(repo, 'scripts/test/devbox-run-scenarios.mjs')));
assert.equal(spawnSync('git', ['-C', repo, 'rev-list', '--count', ref], { encoding: 'utf8' }).stdout.trim(), '1');
fs.appendFileSync(${JSON.stringify(mini2Calls)}, JSON.stringify({ args, allowed: allowed.length }) + '\\n');
if (process.env.FAKE_MINI2_UNAVAILABLE) process.exit(2);
const once = file => {
  if (!file || fs.existsSync(file)) return false;
  fs.writeFileSync(file, '');
  return true;
};
if (process.env.FAKE_MINI2_BUSY || once(process.env.FAKE_MINI2_RACE) || once(process.env.FAKE_MINI2_HELD_ONCE)) {
  console.error('mini2-run: mini2 admission closed: mini2-not-idle');
  console.error('mini2-run: NOT RUN reason=resource-busy');
  process.exit(75);
}
fs.mkdirSync(out);
if (process.env.FAKE_MINI2_DOWN || once(process.env.FAKE_MINI2_LINK_ONCE)) {
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify({clean:false,recoveryReason:'host-unreachable'}));
  console.error('mini2-run: mini2 link unavailable');
  process.exit(1);
}
if (process.env.FAKE_MINI2_LINK_REASON) {
  const linkReason = process.env.FAKE_MINI2_LINK_REASON;
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify({clean:false,
    recoveryReason:linkReason === 'identity-check-failed' ? linkReason : 'host-unreachable',linkReason}));
  console.error('mini2-run: mini2 link unavailable (' + linkReason + ')');
  process.exit(1);
}
const wanted = args.at(-1).match(/--files' '([^']+)'/)[1].split(',');
const results = JSON.parse(process.env.FAKE_MINI2_RESULTS || '[{"file":"mini2-scenarios.mjs","pass":true,"exit":0,"error":null,"durationSec":0.1,"log":"/remote/fixture.log"}]');
if (process.env.FAKE_MINI2_UNCLEAN) fs.writeFileSync(path.join(out,'summary.json'),JSON.stringify({clean:false}));
if (process.env.FAKE_MINI2_MATCH_COMMAND) {
  results.length = 0;
  results.push(...wanted.map(file => ({ file, pass: true, exit: 0, error: null, durationSec: 0.1, log: '/remote/fixture.log' })));
}
if (process.env.FAKE_MINI2_LATE) {
  // What mini2-run leaves behind when its first final clean-up fails.
  const runId = '829c85f2-44fa-4321-b7a2-5200c8533426', change = JSON.parse(process.env.FAKE_MINI2_LATE);
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify({ runId, clean: true,
    error: 'mini2 finish failed (remote-operation-failed, exit 1); inspect named masked operation log', ...change.summary,
    receipt: { runId, exit: 0, cleanupReady: true, failure: null, remaining: [], ...change.receipt } }));
  if (change.clean !== null) fs.writeFileSync(path.join(out, 'clean.json'), JSON.stringify({ runId, clean: true, ...change.clean }));
}
fs.writeFileSync(path.join(out, 'build.log'), 'PASS [mini2] mini2-scenarios.mjs: duration=0.100s exit=0\\nSUITE_RESULT_JSON=' + Buffer.from(JSON.stringify(results)).toString('base64') + '\\n');
process.exitCode = Number(process.env.FAKE_MINI2_EXIT || 0);
`);
const repeated = Array(9).fill('resource-scenarios.mjs').join(',');
const runEnv = env => ({ ...process.env, RULES_SHARED: fs.mkdtempSync(path.join(tmp, 'runner-state-')), SUITE_RES_BIN: fake, SUITE_MINI2_RUN_BIN: fakeMini2, SUITE_MINI2_ADMISSION_TIMEOUT_MS: '0', SUITE_NO_CLAIM_REASON: '', SUITE_REMOTE_CHILD: '', SUITE_LOCATION: '', SUITE_RESULT_STDOUT: '', SUITE_ON: '', SUITE_LAND_GATE: '', ...env });
const run = (extra = [], env = {}, imports = [], source = root) => spawnSync(process.execPath,
  [...imports.flatMap(file => ['--import', file]), path.join(source, 'scripts/test/run-all.mjs'), ...extra],
  { cwd: source, env: runEnv(env), encoding: 'utf8', timeout: 30000 });
const mainClaims = () => fs.readFileSync(calls, 'utf8').split('\n').filter(line => line && !line.startsWith('status mini2') && !line.startsWith('place ') && !line.startsWith('pool-capacity '));

// The compatibility coordinator lives outside the candidate. Its planning must
// still discover the new candidate suite and honor its simulator lease mode.
fs.writeFileSync(candidatePlacement, "export const place = 'mini2';\n");
fs.writeFileSync(path.join(candidateRoot, 'scripts/lib/suite-registry.mjs'), `
import { place } from './placement.mjs';
export const suitePlacements = { 'new-native-scenarios.mjs': { place, mini2Mode: 'simulator' } };
export const suiteRegistry = () => ['pipeline-invariants.mjs', 'new-native-scenarios.mjs'].map(name => ({
 name, source: 'scripts/test/' + name, exe: process.execPath, args: ['scripts/test/' + name], ...suitePlacements[name] }));
export const landingSuites = () => ['new-native-scenarios.mjs'];
`);
for (const directory of ['scripts/test', 'scripts/res/test']) fs.mkdirSync(path.join(candidateRoot, directory), { recursive: true });
for (const name of ['pipeline-invariants.mjs', 'mini2-scenarios.mjs', 'new-native-scenarios.mjs'])
  fs.writeFileSync(path.join(candidateRoot, 'scripts/test', name), '');
fs.writeFileSync(path.join(candidateRoot, 'scripts/test/suite-durations.json'), '{}');
const candidateGit = (...args) => {
  const result = spawnSync('git', args, { cwd: candidateRoot, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
};
candidateGit('init', '--quiet');
candidateGit('add', '.');
candidateGit('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'candidate fixture');
const candidateReport = path.join(tmp, 'candidate-placement.json');
const candidateRun = await runLandingGate(runner, ['--on', 'devbox', '--no-local-retry', '--files', 'new-native-scenarios.mjs', '--report', candidateReport], {
  cwd: root, env: runEnv({ SUITE_GATE_SOURCE: candidateRoot, FAKE_MINI2_RESULTS: JSON.stringify([
    { file: 'new-native-scenarios.mjs', pass: true, exit: 0, error: null, durationSec: 0.1 }]) }),
}, new AbortController().signal);
assert.equal(candidateRun.status, 0, candidateRun.stderr);
assert.deepEqual(JSON.parse(fs.readFileSync(candidateReport, 'utf8')).results.map(row => [row.file, row.place]),
  [['new-native-scenarios.mjs', 'mini2']]);
assert.ok(JSON.parse(fs.readFileSync(mini2Calls, 'utf8').trim()).args.includes('--isolated-simulators'));
// A suite that reaches its limit on the devbox is a timeout. The measuring
// parent's own exit code (120) must not hide that.
fs.writeFileSync(path.join(candidateRoot, 'scripts/lib/suite-registry.mjs'), `
export const suitePlacements = {};
export const suiteRegistry = () => ['pipeline-invariants.mjs', 'stuck-scenarios.mjs'].map(name => ({
 name, source: 'scripts/test/' + name, exe: process.execPath, args: ['scripts/test/' + name], timeout: 1500 }));
export const landingSuites = () => ['stuck-scenarios.mjs'];
`);
fs.writeFileSync(path.join(candidateRoot, 'scripts/test/stuck-scenarios.mjs'), "console.log('reached the stuck step'); setTimeout(() => {}, 60_000);");
fs.copyFileSync(path.join(root, 'scripts/lib/suite-measure.py'), path.join(candidateRoot, 'scripts/lib/suite-measure.py'));
candidateGit('add', '.');
candidateGit('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'stuck suite');
const stuckReport = path.join(tmp, 'stuck-suite.json');
const stuckRun = await runLandingGate(runner, ['--on', 'local', '--files', 'stuck-scenarios.mjs', '--report', stuckReport], {
  cwd: root, env: runEnv({ SUITE_GATE_SOURCE: candidateRoot, SUITE_REMOTE_CHILD: '1', SUITE_LOCATION: 'devbox', SUITE_NO_CLAIM_REASON: 'fixture lease' }),
}, new AbortController().signal);
assert.equal(stuckRun.status, 1, stuckRun.stderr);
const [stuckRow] = JSON.parse(fs.readFileSync(stuckReport, 'utf8')).results;
assert.deepEqual([stuckRow.pass, stuckRow.exit, stuckRow.error], [false, null, 'ETIMEDOUT']);
assert.ok(stuckRow.durationSec < 20, `stopped at its limit, not after ${stuckRow.durationSec} s`);
assert.match(fs.readFileSync(stuckRow.log, 'utf8'), /reached the stuck step[\s\S]*the suite did not finish in its 1\.5 s limit and was stopped/);
fs.writeFileSync(calls, '');
fs.writeFileSync(mini2Calls, '');

let result = run(['--on', 'local', '--files', repeated]);
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /waiting for a suite slot: 1 ahead/, 'the claim held now is ahead, not the number still admissible');
assert.match(result.stdout, /suite slot: fixture-lane/);
assert.match(fs.readFileSync(calls, 'utf8'), /wait-lane .*--profile medium .*--cores 1 .*--mem-gib 0\.000000001 .*--wrapper/);
assert.match(fs.readFileSync(calls, 'utf8'), /return fixture-lane/);
fs.writeFileSync(calls, '');
for (const gate of ['memory', 'pressure', 'disk', 'stale']) {
  result = run(['--on', 'local', '--files', repeated], { FAKE_RES_GATE: gate });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing full suite without a memory guard/);
  assert.doesNotMatch(result.stdout, /PASS \[/);
}
assert.doesNotMatch(fs.readFileSync(calls, 'utf8'), /wait-lane/);

fs.writeFileSync(calls, '');
result = run(['--on', 'local', '--files', repeated], { FAKE_RES_BUSY: '1' });
assert.notEqual(result.status, 0);
assert.match(result.stderr, /local admission busy: load \(idle_cores=1 requested_cores=1 margin_cores=1 holders=\[\]\)/);
assert.equal(fs.readFileSync(calls, 'utf8').match(/^pool-capacity local --profile medium --cores 1 --mem-gib 0\.000000001$/gm)?.length, 2);

fs.writeFileSync(calls, '');
result = run(['--on', 'local', '--files', repeated, '--no-claim']);
assert.notEqual(result.status, 0);
assert.match(result.stderr, /refused without a TTY/);
result = run(['--on', 'local', '--files', repeated, '--no-claim'], { SUITE_NO_CLAIM_REASON: 'runner fixture' });
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /suite claim bypassed: reason=runner fixture/);
assert.equal(fs.readFileSync(calls, 'utf8'), '');

result = run(['--files', 'resource-scenarios.mjs']);
assert.equal(result.status, 0, result.stderr);
assert.equal(fs.readFileSync(calls, 'utf8'), '');
result = run(['--files', repeated], { SUITE_DEVBOX_RUN_BIN: fakeDevbox });
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /PASS \[(?:devbox|local)\] resource-scenarios\.mjs/);
assert.equal((result.stdout.match(/Full suite:/g) || []).length, 1);
assert.doesNotMatch(result.stdout, /SUITE_RESULT_JSON=/);

const parallelFiles = 'resource-scenarios.mjs,cleanup-python';
const liveRes = path.join(tmp, 'live-res');
fs.writeFileSync(liveRes, `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2), flag = name => Number(args[args.indexOf(name) + 1]);
if (args[0] === 'pool-capacity') {
  const claims = Math.min(Math.floor(36 / flag('--cores')),
    Math.floor(Number(process.env.FAKE_SUITE_MEMORY) / flag('--mem-gib')));
  console.log(JSON.stringify({ fixture: { claims, gate: claims ? 'headroom' : 'memory' } }));
  process.exit(0);
}
if (args[0] !== 'place') {
  const r = spawnSync(${JSON.stringify(fake)}, args, { stdio: 'inherit' });
  process.exit(r.status);
}
if (flag('--mem-gib') < 0.25) process.exit(2); // res place's cross-pool minimum
const open = flag('--cores') <= Number(process.env.FAKE_SUITE_CORES || 36) && flag('--mem-gib') <= Number(process.env.FAKE_SUITE_MEMORY);
console.log(JSON.stringify({ candidates: [{ machine: 'devbox:fixture', eligible: open,
  reason: open ? 'open' : 'memory', spareCores: process.env.FAKE_SUITE_STALE ? null : 36 - flag('--cores') }] }));
`, { mode: 0o700 });
const plannerState = path.join(tmp, 'planner-memory-state');
saveSuiteUsage(path.join(plannerState, 'suite-memory'), 'devbox',
  parallelFiles.split(',').map(file => ({ file, peakRssBytes: 2**28 })));
for (const [memory, width, stale] of [[72, 2, ''], [0.25, 1, ''], [72, 1, '1']]) {
  result = run(['--on', 'devbox', '--files', parallelFiles], {
    RULES_SHARED: plannerState, SUITE_RES_BIN: liveRes, SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SUITE_MEMORY: String(memory),
    FAKE_SUITE_STALE: stale, FAKE_SHARD_PASSES: parallelFiles,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp('width=' + width + '; reserve=[0-9.]+ core\\(s\\) per slot; ' +
    (stale ? 'no live admitted width' : 'live res CPU/memory/disk admission')));
  const launch = JSON.parse(fs.readFileSync(devboxCalls, 'utf8').trim().split('\n').at(-1));
  assert.equal(launch[launch.indexOf('--cores') + 1], String(width));
  assert.equal(Number(launch[launch.indexOf('--mem-gib') + 1]), 0.25 * width);
}
result = run(['--on', 'devbox', '--files', parallelFiles], {
  SUITE_RES_BIN: liveRes, SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SUITE_MEMORY: '72', FAKE_SHARD_PASSES: parallelFiles,
});
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /width=2;.*live res CPU\/memory\/disk admission/);
const coldLaunch = JSON.parse(fs.readFileSync(devboxCalls, 'utf8').trim().split('\n').at(-1));
assert.equal(coldLaunch[coldLaunch.indexOf('--mem-gib') + 1], '4.000000000');
const measuredPlannerEnv = { RULES_SHARED: plannerState, SUITE_RES_BIN: liveRes,
  SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SUITE_CORES: '1.5', FAKE_SUITE_MEMORY: '72', FAKE_SHARD_PASSES: parallelFiles };
result = run(['--on', 'devbox', '--files', parallelFiles, '--shards', '1', '--parallel', '2'],
  { ...measuredPlannerEnv, FAKE_CPU_CORES: '0.7' });
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /width=1; reserve=1 core\(s\) per slot;.*CPU history unavailable/);
// Repeat the explicit request: the first one-worker wave measured each suite,
// so the same live headroom now admits both workers at 1.4 cores in total.
result = run(['--on', 'devbox', '--files', parallelFiles, '--shards', '1', '--parallel', '2'],
  { ...measuredPlannerEnv, FAKE_CPU_CORES: '0.7' });
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /width=2; reserve=1.4 core\(s\) per slot;.*measured suite CPU/);
result = run(['--on', 'devbox', '--files', parallelFiles], measuredPlannerEnv);
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /1 slot\(s\), up to 2 worker\(s\) per slot; width=2; reserve=1.4 core\(s\) per slot;.*measured suite CPU \(2\/2\)/);
const cpuLaunch = JSON.parse(fs.readFileSync(devboxCalls, 'utf8').trim().split('\n').at(-1));
assert.equal(cpuLaunch[cpuLaunch.indexOf('--cores') + 1], '1.4');
assert.equal(cpuLaunch[cpuLaunch.indexOf('--mem-gib') + 1], '0.500000000');
for (const [options, cores] of [[['--parallel', '2'], 2], [['--shards', '2'], 1]]) {
  const report = path.join(tmp, `parallel-${cores}.json`);
  result = run(['--on', 'devbox', '--files', parallelFiles, '--report', report, ...options],
    { SUITE_DEVBOX_RUN_BIN: fakeDevbox });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Full suite: 2\/2 passed; attempted=2/);
  assert.doesNotMatch(result.stdout, /SUITE_RESULT_JSON=/);
  const rows = JSON.parse(fs.readFileSync(report, 'utf8')).results;
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.pass && row.place === 'devbox'));
  assert.ok(rows.every(row => Number.isFinite(row.peakRssBytes) && row.peakRssBytes > 0));
  assert.ok(rows.every(row => Number.isFinite(row.cpuCores) && row.cpuCores > 0));
  if (cores > 1) assert.equal(new Set(rows.map(row => path.dirname(row.log))).size, 2);
  const launch = JSON.parse(fs.readFileSync(devboxCalls, 'utf8').trim().split('\n').at(-1));
  assert.equal(launch[launch.indexOf('--cores') + 1], String(cores));
  assert.equal(launch[launch.indexOf('--mem-gib') + 1], (2 * cores).toFixed(9));
}

const measuredState = path.join(tmp, 'measured-runner-state');
saveSuiteUsage(path.join(measuredState, 'suite-memory'), 'devbox', [{ file: 'resource-scenarios.mjs', peakRssBytes: 2**28 }]);
result = run(['--on', 'devbox', '--files', 'resource-scenarios.mjs'], {
  RULES_SHARED: measuredState, SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_PASSES: 'resource-scenarios.mjs',
});
assert.equal(result.status, 0, result.stderr);
const measuredLaunch = JSON.parse(fs.readFileSync(devboxCalls, 'utf8').trim().split('\n').at(-1));
assert.equal(measuredLaunch[measuredLaunch.indexOf('--mem-gib') + 1], '0.250000000');

const schedulerPreload = path.join(tmp, 'scheduler-preload.mjs');
const durations = JSON.parse(fs.readFileSync(path.join(root, 'scripts/test/suite-durations.json'), 'utf8'));
const scheduledSuites = ['pipeline-invariants.mjs', 'worker-guards-scenarios.mjs', 'run-all-scenarios.mjs',
  'board-scenarios.mjs', 'resource-scenarios.mjs'].sort((a, b) => durations[b] - durations[a]);
fs.writeFileSync(schedulerPreload, String.raw`
import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const suites = ${JSON.stringify(scheduledSuites)};
const original = cp.execFile;
cp.execFile = (exe, args, options, callback) => {
  const name = args.at(-1)?.split('/').at(-1);
  if (!suites.includes(name)) return original(exe, args, options, callback);
  const events = process.env.FAKE_SCHEDULER_EVENTS;
  const fail = Number(process.env.FAKE_SCHEDULER_INITIAL_WIDTH);
  fs.appendFileSync(events, 'start ' + name + '\n');
  const until = Date.now() + 3000;
  const timer = setInterval(() => {
    const rows = fs.readFileSync(events, 'utf8').trim().split('\n');
    const failing = fail && name === suites[0];
    const ready = !fail || (failing ? rows.filter(row => row.startsWith('start ')).length >= fail
      : rows.includes('fail ' + suites[0]));
    if (!ready && Date.now() < until) return;
    clearInterval(timer);
    if (failing || !ready) {
      callback(Object.assign(Error('scheduled fixture failure'), { code: 1 }), '', '');
      fs.appendFileSync(events, 'fail ' + name + '\n');
    } else {
      fs.appendFileSync(events, 'finish ' + name + '\n');
      callback(null, '', '');
    }
  }, 5);
};
syncBuiltinESMExports();
`);
for (const [label, shards, fail, stop, dispatches] of [
  ['packed', 1, true, true, 1], ['split', 2, true, true, 1], ['split-pass', 2, false, true, 2],
  ['split-keep-going', 2, true, false, 1],
]) {
  const width = shards * 2;
  const events = path.join(tmp, `scheduler-${label}.log`), report = path.join(tmp, `scheduler-${label}.json`);
  const before = fs.readFileSync(devboxCalls, 'utf8').trim().split('\n').length;
  result = run(['--on', 'devbox', '--no-local-retry', '--shards', String(shards), '--parallel', '2',
    '--files', scheduledSuites.join(','), '--report', report, ...(stop ? ['--stop-on-failure'] : [])], {
    SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SCHEDULER_PRELOAD: schedulerPreload,
    FAKE_SCHEDULER_EVENTS: events, FAKE_SCHEDULER_INITIAL_WIDTH: fail ? String(stop ? width : 1) : '',
  });
  assert.equal(result.status, fail ? 1 : 0, result.stderr + result.stdout);
  const calls = fs.readFileSync(devboxCalls, 'utf8').trim().split('\n').slice(before).map(JSON.parse);
  assert.equal(calls.length, dispatches, 'do not dispatch another wave after a failure');
  assert.equal(calls[0][calls[0].indexOf('--shards') + 1], String(shards));
  assert.equal(calls[0][calls[0].indexOf('--cores') + 1], '2');
  const rows = JSON.parse(fs.readFileSync(report, 'utf8')).results;
  assert.equal(rows.length, scheduledSuites.length);
  const history = fs.readFileSync(events, 'utf8').trim().split('\n');
  const attempted = fail && stop ? scheduledSuites.slice(0, width) : scheduledSuites;
  assert.deepEqual(history.filter(line => line.startsWith('start ')).map(line => line.slice(6)).sort(), attempted.toSorted());
  assert.deepEqual(history.filter(line => line.startsWith('finish ')).map(line => line.slice(7)).sort(),
    attempted.slice(fail ? 1 : 0).toSorted(), 'all in-flight siblings finish');
  assert.deepEqual(rows.filter(row => row.pass).map(row => row.file).sort(), attempted.slice(fail ? 1 : 0).toSorted());
  if (fail) assert.equal(rows.find(row => row.file === scheduledSuites[0]).exit, 1);
  assert.deepEqual(rows.filter(row => row.status === 'NOT RUN').map(row => [row.file, row.reason]).sort(),
    (fail && stop ? scheduledSuites.slice(width) : []).map(file => [file, 'prior-failure']).sort());
}
console.log('PASS parallel fail-fast drains in-flight suites and does not start more, across one or multiple slots');

result = run(['--files', repeated, '--list-failing'],
  { SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_EMPTY: '1' });
assert.notEqual(result.status, 0);
assert.match(result.stderr, /devbox suite run failed before returning results \(exit 0\)/);
assert.doesNotMatch(result.stdout, /suite slot:/);

const shardHead = path.join(tmp, 'shard-head');
const retryHeads = path.join(tmp, 'retry-heads');
const shardEnv = { SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_HEAD: shardHead };
const flakyFile = 'resource-scenarios.mjs';
const flakyReport = path.join(tmp, 'flaky.json');
result = run(['--on', 'devbox', '--files', flakyFile, '--report', flakyReport, '--stop-on-failure'], {
  ...shardEnv, FAKE_SHARD_FAILURES: flakyFile,
});
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /^FLAKY-SHARD \[devbox\] resource-scenarios\.mjs: .*exit=0$/m);
assert.doesNotMatch(result.stdout, /^FAIL \[devbox\]/m);
assert.match(result.stdout, /Full suite: 1\/1 passed; attempted=1; FLAKY-SHARD=1/);
const [flaky] = JSON.parse(fs.readFileSync(flakyReport, 'utf8')).results;
assert.equal(flaky.pass, true);
assert.equal(flaky.status, 'FLAKY-SHARD');
assert.equal(flaky.shard.pass, false);

const fakePython = path.join(tmp, 'python3');
fs.writeFileSync(fakePython, `#!/bin/sh
if [ "$1" = -B ] && [ "$3" != python3 ]; then exec /usr/bin/python3 "$@"; fi
git rev-parse HEAD >> "${retryHeads}"
echo fixture-local-failure
exit 7
`, { mode: 0o700 });
const mixedReport = path.join(tmp, 'mixed.json');
const mixedFiles = [flakyFile, 'cleanup-python'].join(',');
result = run(['--on', 'devbox', '--files', mixedFiles, '--report', mixedReport, '--list-failing'], {
  ...shardEnv, FAKE_SHARD_FAILURES: mixedFiles, PATH: tmp + path.delimiter + process.env.PATH,
});
assert.equal(result.status, 1, result.stderr);
assert.match(result.stdout, /^FLAKY-SHARD \[devbox\] resource-scenarios\.mjs:/m);
assert.equal((result.stdout.match(/^FAIL \[devbox\] cleanup-python: .*exit=7$/gm) || []).length, 1);
assert.doesNotMatch(result.stdout, /fixture-local-failure|SUITE_RESULT_JSON=/);
assert.match(result.stdout, /Full suite: 1\/2 passed; attempted=2; FLAKY-SHARD=1/);
const mixed = JSON.parse(fs.readFileSync(mixedReport, 'utf8')).results;
assert.deepEqual(mixed.map(row => [row.file, row.pass, row.status]), [[flakyFile, true, 'FLAKY-SHARD'], ['cleanup-python', false, 'FAIL']]);
const head = fs.readFileSync(shardHead, 'utf8');
assert.match(head, /^[0-9a-f]{40}$/);
assert.equal(fs.readFileSync(retryHeads, 'utf8'), head + '\n', 'persistent failure should retry exactly once at the shard commit');
assert.match(fs.readFileSync(mixed[1].log, 'utf8'), /fixture-local-failure/);

fs.writeFileSync(calls, '');
const formerLocal = ['devbox-run-scenarios.mjs', 'devbox-tree-scenarios.mjs', 'worker-inbox-fix-scenarios.mjs', 'worker-inbox-scenarios.mjs'];
assert.deepEqual(formerLocal.map(suiteTarget), Array(4).fill('devbox'));
assert.equal(suiteTarget('mini2-scenarios.mjs'), 'mini2');
assert.equal(suiteTarget('device-kit-ios-interaction-scenarios.mjs'), 'mini2', 'one device suite keeps the native lsof listener contract');
for (const name of ['device-kit-ios-scenarios.mjs', 'device-kit-ios-alert-scenarios.mjs', 'device-kit-permission-scenarios.mjs'])
  assert.equal(suiteTarget(name), 'devbox', `${name} uses fixture phones and tools only`);
const nativeRegistry = suiteRegistry(root);
const partsOf = name => nativeRegistry.filter(suite => suite.partOf === name).map(suite => suite.name);
const started = names => names.flatMap(name => partsOf(name).length ? partsOf(name) : [name]);
for (const part of nativeRegistry.filter(suite => suite.partOf)) {
  const whole = nativeRegistry.find(suite => suite.name === part.partOf);
  assert.ok(part.targeted && !whole.targeted, `${part.name} runs only as a part of ${whole.name}`);
  assert.equal(part.timeout, whole.timeout, `${part.name} keeps the limit of its suite`);
  assert.ok(durations[part.name], `${part.name} needs a measured duration`);
}
assert.equal(nativeRegistry.find(suite => suite.name === 'device-kit-ios-scenarios.mjs').timeout, 600_000);
assert.equal(nativeRegistry.find(suite => suite.name === 'device-kit-android-replacement-scenarios.mjs').timeout, 600_000);
assert.equal(nativeRegistry.find(suite => suite.name === 'device-kit-ios-alert-scenarios.mjs').timeout, 960_000,
  'the expanded iOS alert and stop replays need headroom over 658s in the parallel Mini2 batch');
const queueSuite = 'queue-decision-scenarios.mjs';
const queueSplits = ['contracts-notices', 'contracts-recovery', 'part-1', 'part-2', 'part-3', 'part-4'];
for (const name of [queueSuite, ...['contracts', ...queueSplits].map(part => `${queueSuite}:${part}`)]) {
  assert.equal(nativeRegistry.find(suite => suite.name === name).timeout, 600_000,
    `${name} must not fall back to the 300s gate watchdog`);
}
const placementsReport = path.join(tmp, 'placements.json');
result = run(['--on', 'devbox', '--files', [...formerLocal, 'mini2-scenarios.mjs'].join(','), '--report', placementsReport], {
  SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_PASSES: started(formerLocal).join(','),
});
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /PASS \[mini2\] mini2-scenarios.mjs/);
assert.match(result.stdout, /Full suite: 5\/5 passed; attempted=5/);
assert.doesNotMatch(result.stdout, /SUITE_RESULT_JSON=|suite slot:/);
assert.deepEqual(mainClaims(), [], 'successful remote batches never reserve main capacity');
assert.deepEqual(JSON.parse(fs.readFileSync(placementsReport, 'utf8')).results.map(row => row.place), ['devbox', 'devbox', 'devbox', 'devbox', 'mini2']);
const nativeCalls = fs.readFileSync(mini2Calls, 'utf8').trim().split('\n').map(JSON.parse);
assert.equal(nativeCalls.length, 1);
assert.match(nativeCalls[0].args.join(' '), /--profile light --need cmake-native --cores 1 --mem-gib 0\.250000000 --disk-gib 2/);
assert.ok(!nativeCalls[0].args.includes('--idle-only'), 'suite runs use queued capacity admission, not an exclusive idle-only claim');
assert.match(nativeCalls[0].args.at(-1), /SUITE_REMOTE_CHILD=1 SUITE_LOCATION=mini2/);
assert.ok(nativeCalls[0].allowed > 0);
const placementCommand = JSON.parse(fs.readFileSync(devboxCalls, 'utf8').trim().split('\n').at(-1)).at(-1);
assert.deepEqual(placementCommand.match(/--files' '([^']+)'/)[1].split(','),
  started(formerLocal).toSorted((a, b) => (durations[b] || 0) - (durations[a] || 0)), 'remote suites start in measured slow-first order');

{
  // The night run repeats a moved suite on mini2; nothing else may go there, and it proves nothing for a gate.
  const report = path.join(tmp, 'native-run.json'), moved = 'device-kit-permission-scenarios.mjs';
  const devboxBefore = fs.readFileSync(devboxCalls, 'utf8');
  result = run(['--on', 'mini2', '--files', moved, '--report', report], { SUITE_DEVBOX_RUN_BIN: fakeDevbox,
    FAKE_MINI2_RESULTS: JSON.stringify([{ file: moved, pass: true, exit: 0, error: null, durationSec: 0.1 }]) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(report, 'utf8')).results.map(row => [row.file, row.place]), [[moved, 'mini2']]);
  assert.equal(fs.readFileSync(devboxCalls, 'utf8'), devboxBefore);
  assert.match(result.stdout, /RECEIPTS NOT RECORDED: not the normal place/);
  assert.match(run(['--on', 'mini2', '--files', 'devbox-tree-scenarios.mjs']).stderr, /marked alsoNightlyOn/);
  assert.match(run(['--on', 'mini2']).stderr, /marked alsoNightlyOn/);
}

const simSuite = 'mini2-isolated-sim-scenarios.mjs';
const mini2History = path.join(tmp, 'mini2-measured-state');
saveSuiteUsage(path.join(mini2History, 'suite-memory'), 'mini2', [
  { file: 'mini2-scenarios.mjs', pass: true, exit: 0, cpuCores: 1.3 },
  { file: simSuite, pass: true, exit: 0, cpuCores: 0.4 },
]);
const policyCalls = fs.readFileSync(mini2Calls, 'utf8').length;
result = run(['--on', 'devbox', '--priority', '--files', `mini2-scenarios.mjs,${simSuite}`, '--no-local-retry'], {
  FAKE_MINI2_MATCH_COMMAND: '1', RULES_SHARED: mini2History,
});
assert.equal(result.status, 0, result.stderr + result.stdout);
const policies = fs.readFileSync(mini2Calls, 'utf8').slice(policyCalls).trim().split('\n').map(line => JSON.parse(line).args);
assert.equal(policies.length, 2);
assert.ok(policies.every(args => args.includes('--priority') && !args.includes('--idle-only')));
const [isolated] = policies.filter(args => args.includes('--isolated-simulators'));
const [ordinary] = policies.filter(args => !args.includes('--isolated-simulators'));
assert.equal(ordinary[ordinary.indexOf('--cores') + 1], '2');
assert.equal(isolated[isolated.indexOf('--cores') + 1], '1');
assert.match(isolated.at(-1), new RegExp(simSuite));
assert.ok(!isolated.at(-1).includes('mini2-scenarios.mjs'));
assert.equal(new Set(policies.map(args => args[args.indexOf('--ref') + 1])).size, 1);

const nativeRepeated = Array(9).fill('mini2-scenarios.mjs').join(',');
result = run(['--files', nativeRepeated, '--list-failing'], { FAKE_MINI2_UNAVAILABLE: '1', FAKE_RES_GATE: 'memory' });
assert.notEqual(result.status, 0);
assert.match(result.stderr, /mini2 suite unavailable; falling back to local/);
assert.match(result.stderr, /refusing full suite without a memory guard/);
fs.writeFileSync(calls, '');
const localExecution = path.join(tmp, 'local-execution.mjs'), localReceipt = path.join(tmp, 'local-execution.json');
// Test dispatch/admission without nesting the entire native suite in this fixture.
fs.writeFileSync(localExecution, `
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const original = cp.spawn;
cp.spawn = (exe, args, options) => {
  if (args.at(-1) !== 'scripts/test/mini2-scenarios.mjs') return original(exe, args, options);
  fs.writeFileSync(${JSON.stringify(localReceipt)}, JSON.stringify({ args, cwd: options.cwd }));
  return original(process.execPath, ['-e', 'console.log("fixture local execution")'], options);
};
syncBuiltinESMExports();
`);
result = run(['--files', nativeRepeated, '--list-failing'], { FAKE_MINI2_UNAVAILABLE: '1' }, [localExecution]);
assert.equal(result.status, 0, result.stderr + result.stdout);
assert.match(result.stdout, /Full suite: 1\/1 passed/);
assert.equal(JSON.parse(fs.readFileSync(localReceipt, 'utf8')).args.at(-1), 'scripts/test/mini2-scenarios.mjs');
assert.match(fs.readFileSync(calls, 'utf8'), /wait-lane .*--profile light .*--cores 1 .*--mem-gib 0\.000000001 .*--wrapper/);
assert.match(fs.readFileSync(calls, 'utf8'), /return fixture-lane/);
result = run(['--on', 'devbox', '--files', 'mini2-scenarios.mjs'], { FAKE_MINI2_UNAVAILABLE: '1' });
assert.equal(result.status, 75, result.stderr);
assert.match(result.stdout, /INFRA RETRYABLE \[mini2\].*reason=transport-no-receipt/);
result = run(['--on', 'devbox', '--files', 'pipeline-invariants.mjs'], {
  SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_RESERVE: '1',
});
assert.equal(result.status, 75, result.stdout + result.stderr);
assert.match(result.stdout, /INFRA RETRYABLE \[devbox\] pipeline-invariants\.mjs:.*reason=employee_disk_reserve/);
assert.doesNotMatch(result.stdout + result.stderr, /FAIL \[devbox\]|falling back to local/);
for (const rows of [[], [{ file: 'foreign', pass: true, durationSec: 1 }], [{ file: 'mini2-scenarios.mjs', pass: true, durationSec: null }], Array(2).fill({ file: 'mini2-scenarios.mjs', pass: true, exit: 0, error: null, durationSec: 1 })]) {
  result = run(['--on', 'devbox', '--files', 'mini2-scenarios.mjs'], { FAKE_MINI2_RESULTS: JSON.stringify(rows) });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /mini2 suite returned duplicate, invalid or incomplete results/);
}
const lostReport = path.join(tmp, 'mini2-lost.json');
result = run(['--on', 'devbox', '--files', 'mini2-scenarios.mjs', '--report', lostReport], { FAKE_MINI2_EXIT: '1' });
assert.equal(result.status, 75, result.stderr);
assert.match(result.stderr, /mini2 suite transport failed after passing results \(exit 1\)/);
assert.match(result.stdout, /INFRA RETRYABLE \[mini2\] mini2-scenarios\.mjs: reason=cleanup-unconfirmed/);
assert.doesNotMatch(result.stdout, /^PASS \[mini2\] mini2-scenarios\.mjs/m);
assert.deepEqual(JSON.parse(fs.readFileSync(lostReport, 'utf8')).results.map(row => [row.file, row.pass, row.status]), [['mini2-scenarios.mjs', false, 'INFRA RETRYABLE']]);
// Suites that never started cannot make a lost place look complete.
result = run(['--on', 'devbox', '--files', 'mini2-scenarios.mjs'], { FAKE_MINI2_EXIT: '1', FAKE_MINI2_RESULTS: JSON.stringify([
  { file: 'mini2-scenarios.mjs', pass: false, status: 'NOT RUN', reason: 'prior-failure', exit: null, error: null, durationSec: 0 }]) });
assert.equal(result.status, 75, result.stderr);
// A second clean-up attempt that succeeded confirms the place, but only with complete evidence.
result = run(['--on', 'devbox', '--files', 'mini2-scenarios.mjs'], { FAKE_MINI2_EXIT: '1', FAKE_MINI2_LATE: '{}' });
assert.equal(result.status, 0, result.stderr);
assert.match(result.stderr, /clean-up succeeded at the second attempt/);
assert.match(result.stdout, /PASS \[mini2\] mini2-scenarios\.mjs/);
for (const change of [{ clean: null }, { clean: { clean: false } }, { clean: { runId: 'other' } }, { receipt: { runId: 'other' } }, { receipt: { exit: 1 } },
  { receipt: { cleanupReady: false } }, { receipt: { failure: 'new-surviving-processes' } }, { receipt: { remaining: [{ pid: 42 }] } },
  { summary: { error: 'mini2 build settings receipt mismatch' } }]) {
  result = run(['--on', 'devbox', '--files', 'mini2-scenarios.mjs'], { FAKE_MINI2_EXIT: '1', FAKE_MINI2_LATE: JSON.stringify(change) });
  assert.equal(result.status, 75, JSON.stringify(change) + result.stderr);
}
const selection = path.join(tmp, 'selection');
const source = (file, text) => {
  const target = path.join(selection, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
};
source('scripts/test/indirect-scenarios.mjs', `import '../lib/outer.mjs';`);
source('scripts/lib/outer.mjs', `export * from './inner.mjs';`);
source('scripts/test/external-scenarios.mjs', `const command = 'scripts/other-driver.py';`);
const names = ['indirect-scenarios.mjs', 'external-scenarios.mjs', 'res-scenarios.mjs', 'mini2-scenarios.mjs', 'cleanup-python'];
assert.deepEqual(selectChangedSuites(selection, names, ['scripts/lib/inner.mjs', 'scripts/other-driver.py',
  'scripts/res/test/test_local_control.py']), names.slice(0, 4));
assert.deepEqual(selectChangedSuites(selection, names, ['references/external.md']), ['external-scenarios.mjs']);
assert.deepEqual(selectChangedSuites(selection, names, ['README.md']), []);
{
  const kitRegistry = suiteRegistry(root, RES_SUITE_TIMEOUTS), sweep = kitRegistry.filter(suite => !suite.targeted).map(suite => suite.name);
  const family = sweep.filter(name => /^(?:devbox-.*-scenarios\.mjs|res-scenarios\.mjs|res:.*)$/.test(name));
  for (const name of ['devbox-reservation-scenarios.mjs', 'devbox-tree-scenarios.mjs', 'res-scenarios.mjs', 'res:test_placement.py']) assert.ok(family.includes(name), name);
  const missing = files => { const selected = landingSuites(kitRegistry, files, root); return selected && family.filter(name => !selected.includes(name)); };
  // The changed code of the two landings that broke main on 2026-12-18:
  // 56b788ac broke devbox-reservation and 96aad0ff broke devbox-tree.
  assert.deepEqual(missing(['scripts/board/page.html', 'scripts/board/sources.mjs', 'scripts/lib/unclaimed-load.mjs', 'scripts/res/res',
    'scripts/res/test/dynamic-leases.mjs', 'scripts/res/test/warm-placement.mjs', 'scripts/test/board-scenarios.mjs', 'scripts/test/unclaimed-load-watch-scenarios.mjs']), []);
  assert.deepEqual(missing(['scripts/devbox-run.mjs', 'scripts/res/devbox_disk.py', 'scripts/res/host-sampler.py', 'scripts/res/host_probe.py', 'scripts/res/host_records.py',
    'scripts/res/res', 'scripts/res/test/test_dynamic_fix.py', 'scripts/test/devbox-run-scenarios.mjs']), []);
  for (const file of ['scripts/devbox-run.mjs', 'scripts/lib/devbox-trees.mjs', 'scripts/lib/devbox_nested_usage.py', 'scripts/res/placement.py',
    'scripts/res/test/build.mjs', 'scripts/res/test/fixtures/ps']) assert.deepEqual(missing([file]), [], file);
  // Everything else keeps its own, smaller selection.
  assert.deepEqual(landingSuites(kitRegistry, ['scripts/res/README.md'], root), ['pipeline-invariants.mjs']);
  assert.deepEqual(landingSuites(kitRegistry, ['scripts/test/devbox-tree-scenarios.mjs'], root), ['devbox-tree-scenarios.mjs']);
  assert.deepEqual(landingSuites(kitRegistry, ['scripts/lib/suite-receipts.mjs'], root).filter(name => family.includes(name)), []);
}
assert.match(run(['--changed', '--files', 'resource-scenarios.mjs']).stderr, /mutually exclusive/);
assert.match(run(['--base', 'main']).stderr, /requires --changed/);
assert.match(run(['--on', 'local']).stderr, /must be offloaded/);
const remoteFailure = formerLocal.join(',');
fs.writeFileSync(calls, '');
result = run(['--on', 'devbox', '--files', remoteFailure, '--list-failing'], {
  SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_FAILURES: started(formerLocal).join(','),
});
assert.equal(result.status, 1, result.stderr);
assert.equal((result.stdout.match(/^FAIL \[devbox\]/gm) ?? []).length, formerLocal.length);
assert.deepEqual(mainClaims(), [], 'broad remote failures never retry on the main mini');
console.log('PASS changed-suite selection and strict remote bulk execution');

const splitSuites = { [queueSuite]: queueSplits.map(part => `${queueSuite}:${part}`), 'devbox-run-scenarios.mjs': partsOf('devbox-run-scenarios.mjs') };
for (const [suite, failing] of [[queueSuite, ''], [queueSuite, 'contracts-notices'], [queueSuite, 'contracts-recovery'], [queueSuite, 'part-3'],
  ['devbox-run-scenarios.mjs', ''], ['devbox-run-scenarios.mjs', 'part-6']]) {
  const report = path.join(tmp, `parts-${suite}-${failing || 'pass'}.json`), parts = splitSuites[suite];
  result = run(['--on', 'devbox', '--files', suite, '--shards', '4', '--parallel', '1', '--no-local-retry', '--report', report], {
    SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_QUEUE_PARTS: '1', FAKE_QUEUE_FAIL: failing,
  });
  assert.equal(result.status, failing ? 1 : 0, result.stderr);
  const [row] = JSON.parse(fs.readFileSync(report)).results;
  assert.equal(row.file, suite);
  assert.equal(row.pass, !failing, 'a failing part fails the original suite');
  assert.equal(row.durationSec, parts.length);
  assert.deepEqual(row.parts.map(part => part.file), parts);
  assert.deepEqual(row.parts.filter(part => !part.pass).map(part => part.file), failing ? [`${suite}:${failing}`] : []);
}
{
  const report = path.join(tmp, 'queue-parts-lost.json');
  result = run(['--on', 'devbox', '--files', queueSuite, '--shards', '4', '--parallel', '1', '--no-local-retry', '--report', report], {
    SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_QUEUE_PARTS: '1', FAKE_QUEUE_LOST: '1' });
  assert.equal(result.status, 75, result.stderr);
  assert.match(result.stderr, /devbox suite transport failed after passing results \(exit 1\)/);
  const [row] = JSON.parse(fs.readFileSync(report)).results;
  assert.deepEqual([row.file, row.pass, row.reason], [queueSuite, false, 'cleanup-unconfirmed']);
}
for (const state of [{held:1,pending:0,queued:0,reason:'open'}, {held:0,pending:1,queued:0,reason:'open'},
  {held:0,pending:0,queued:1,reason:'open'}, {held:0,pending:0,queued:0,reason:'load5'}]) {
  const before = fs.readFileSync(mini2Calls, 'utf8');
  const report = path.join(tmp, `busy-${state.held}-${state.pending}-${state.queued}-${state.reason}.json`);
  result = run(['--on','devbox','--files','mini2-scenarios.mjs','--no-local-retry','--report',report], {FAKE_MINI2_STATUS:JSON.stringify(state)});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(mini2Calls, 'utf8').slice(before.length).trim().split('\n').length, 1,
    'advisory held/pending/queued status does not veto a weighted atomic claim');
  assert.equal(JSON.parse(fs.readFileSync(report)).results[0].pass, true);
}
{
  const report = path.join(tmp, 'busy-native.json');
  result = run(['--on','devbox','--priority','--files','mini2-scenarios.mjs','--no-local-retry','--report',report], { FAKE_MINI2_BUSY: '1' });
  assert.equal(result.status, 75, result.stderr);
  assert.match(result.stdout, /INFRA RETRYABLE \[mini2\].*reason=resource-busy/);
  const call = JSON.parse(fs.readFileSync(mini2Calls, 'utf8').trim().split('\n').at(-1));
  assert.ok(call.args.includes('--priority'), 'priority reaches the native admission controller');
  const [row] = JSON.parse(fs.readFileSync(report)).results;
  assert.equal(row.status,'INFRA RETRYABLE'); assert.equal(row.reason,'resource-busy'); assert.equal(row.pass,false);
}
for (const [name, variable, reason, starts] of [
  ['held', 'FAKE_MINI2_HELD_ONCE', 'resource-busy', 2],
  ['race', 'FAKE_MINI2_RACE', 'resource-busy', 2],
  ['transient-link', 'FAKE_MINI2_LINK_ONCE', 'host-unreachable', 2],
]) {
  const before = fs.readFileSync(mini2Calls, 'utf8').trim().split('\n').length;
  const report = path.join(tmp, `wait-${name}.json`);
  result = run(['--on','devbox','--files','mini2-scenarios.mjs','--no-local-retry','--report',report], {
    SUITE_MINI2_ADMISSION_TIMEOUT_MS:'10000', [variable]:path.join(tmp,`release-${name}`),
  });
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout, new RegExp(`mini2 fixture wait: ${reason}[\\s\\S]*PASS \\[mini2\\]`));
  assert.equal(fs.readFileSync(mini2Calls, 'utf8').trim().split('\n').length - before, starts);
  assert.equal(JSON.parse(fs.readFileSync(report)).results[0].pass,true);
}
const downReport=path.join(tmp,'down.json');
result=run(['--on','devbox','--files','mini2-scenarios.mjs','--no-local-retry','--report',downReport],{
  FAKE_MINI2_STATUS:'{"held":0,"pending":0,"queued":0,"reason":"link-stale-or-down","link":"DOWN"}', FAKE_MINI2_DOWN:'1',
});
assert.equal(result.status,75,result.stderr);
assert.match(result.stdout,/INFRA RETRYABLE \[mini2\].*reason=host-unreachable/);
assert.match(result.stdout,/attempted=0; infra-retryable=1/);
assert.doesNotMatch(result.stdout,/^FAIL \[mini2\]/m);
assert.equal(JSON.parse(fs.readFileSync(downReport)).results[0].error,'REMOTE_UNAVAILABLE');
for (const reason of ['identity-check-failed', 'resolution-timeout']) {
  const before = fs.readFileSync(mini2Calls, 'utf8').trim().split('\n').length;
  const report = path.join(tmp, `link-${reason}.json`);
  result = run(['--on','devbox','--files','mini2-scenarios.mjs','--no-local-retry','--report',report], {
    FAKE_MINI2_LINK_REASON:reason, SUITE_MINI2_ADMISSION_TIMEOUT_MS:'10000',
  });
  assert.equal(result.status,75,result.stderr);
  const expected = reason === 'identity-check-failed' ? reason : `link-${reason}`;
  assert.equal(JSON.parse(fs.readFileSync(report)).results[0].reason,expected);
  assert.equal(fs.readFileSync(mini2Calls, 'utf8').trim().split('\n').length - before,
    reason === 'identity-check-failed' ? 1 : 3, 'identity failures never retry; transient probes stay bounded');
  assert.doesNotMatch(result.stdout,/^FAIL \[mini2\]/m);
}
const failFast = path.join(tmp, 'fail-fast.mjs'), firstFile = 'pipeline-invariants.mjs', laterFile = 'resource-scenarios.mjs';
fs.writeFileSync(failFast, `import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
const original=cp.spawn; cp.spawn=(exe,args,opts)=>{
 if(args.at(-1)?.endsWith('/${firstFile}'))return original(process.execPath,['-e','process.exit(1)'],opts);
 if(args.at(-1)?.endsWith('/${laterFile}'))throw Error('later suite must not execute');
 return original(exe,args,opts);
};syncBuiltinESMExports();`);
const failFastReport=path.join(tmp,'fail-fast.json');
result=run(['--on','local','--files',`${firstFile},${laterFile}`,'--stop-on-failure','--report',failFastReport],{},[failFast]);
assert.equal(result.status,1,result.stderr);
const stopped=JSON.parse(fs.readFileSync(failFastReport)).results;
assert.equal(stopped[0].pass,false); assert.equal(stopped[1].status,'NOT RUN'); assert.equal(stopped[1].reason,'prior-failure');
assert.match(result.stdout,/FAIL with NOT RUN:/);
for (const [args, message] of [[['--stop-after', '0'], /--stop-after needs 1\.\.64/], [['--stop-after'], /--stop-after needs 1\.\.64/],
  [['--stop-after', '2', '--stop-on-failure'], /mutually exclusive/]]) {
  const refused = run(['--on', 'local', '--files', firstFile, ...args], {}, [failFast]);
  assert.notEqual(refused.status, 0); assert.match(refused.stderr, message);
}
// A failure below the limit is still a failure, but the plan finishes.
const limitPreload = path.join(tmp, 'stop-after.mjs');
fs.writeFileSync(limitPreload, `import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
const original=cp.spawn; cp.spawn=(exe,args,opts)=>{
 const name=args.at(-1)?.split('/').at(-1);
 if(name==='${firstFile}')return original(process.execPath,['-e','process.exit(1)'],opts);
 if(name==='${laterFile}')return original(process.execPath,['-e',''],opts);
 return original(exe,args,opts);
};syncBuiltinESMExports();`);
for (const [limit, later] of [['1', 'NOT RUN'], ['2', undefined]]) {
  const limited = path.join(tmp, `stop-after-${limit}.json`);
  result = run(['--on', 'local', '--files', `${firstFile},${laterFile}`, '--stop-after', limit, '--report', limited], {}, [limitPreload]);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  const rows = JSON.parse(fs.readFileSync(limited)).results;
  assert.deepEqual(rows.map(row => [row.file, row.pass, row.status]), [[firstFile, false, undefined], [laterFile, limit === '2', later]]);
}
console.log('PASS --stop-after finishes the plan below its limit and never hides the failure');
console.log('PASS all queue batches are required for a complete suite receipt');
console.log('PASS full-suite claim, release, no-claim guard and small-selection bypass');
console.log('PASS shard retries: pinned commit, flaky and persistent verdicts, list-failing and reports');
console.log('PASS former local suites placed on devbox/mini2, pinned source projection, no main claim, light fallback and fail-closed memory guard');

// The fake transport drains locally but intentionally leaves its remote holds
// behind. Only the UUID-scoped stop entry point can confirm and return them.
const interruptDevbox = path.join(tmp, 'interrupt-devbox.mjs');
fs.writeFileSync(interruptDevbox, String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
const args = process.argv.slice(2), flag = name => args[args.indexOf(name) + 1];
const state = process.env.INTERRUPT_STATE, out = flag('--out');
if (args[0] === 'stop') {
  const runId = flag('--run-id');
  const ready = JSON.parse(fs.readFileSync(path.join(state, 'ready.json'), 'utf8'));
  assert.deepEqual({ out, runId }, { out: ready.out, runId: ready.runId });
  assert.ok(fs.existsSync(path.join(state, 'drained')), 'stop may not race holders creating pending state');
  const results = [];
  for (const dir of ['holds', 'pending']) {
    const folder = path.join(state, dir);
    for (const file of fs.readdirSync(folder)) {
      const record = JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8'));
      if (record.runId !== runId || (process.env.INTERRUPT_UNCONFIRMED && record.shard === 6)) continue;
      fs.unlinkSync(path.join(folder, file));
      if (dir === 'holds') results.push({ ...record, clean: true, returned: true, count: 0 });
    }
  }
  process.exitCode = process.env.INTERRUPT_UNCONFIRMED ? 76 : 0;
  if (process.exitCode) console.error('KEPT LEASE: lease=fixture-s6 host=fixture slot=shard-6');
  fs.writeFileSync(path.join(out, 'stop-result.json'), JSON.stringify({ runId, results, exit: process.exitCode }));
} else {
  const shards = Number(flag('--shards')), runId = randomUUID();
  assert.equal(shards, 6);
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify({ runId }));
  for (const dir of ['holds', 'pending']) {
    for (let shard = 1; shard <= shards; shard++) fs.writeFileSync(path.join(state, dir, 'shard-' + shard + '.json'), JSON.stringify({ runId, shard }));
  }
  const keep = setInterval(() => { console.log('working'); }, 25);
  process.on('SIGTERM', () => {
    fs.writeFileSync(path.join(state, 'drained'), 'local coordinator drained\n');
    clearInterval(keep); process.exitCode = 143;
  });
  fs.writeFileSync(path.join(state, 'ready.tmp'), JSON.stringify({ runId, out }));
  fs.renameSync(path.join(state, 'ready.tmp'), path.join(state, 'ready.json'));
}
`);
const waitFor = async (probe, label) => {
  const until = Date.now() + 10_000;
  do {
    const value = probe();
    if (value) return value;
    await sleep(25);
  } while (Date.now() < until);
  assert.fail(`timed out waiting for ${label}`);
};
for (const [signal, code, uncertain] of [['SIGTERM', 143, false], ['SIGINT', 130, false], ['SIGHUP', 129, false], ['SIGKILL', null, false], ['SIGTERM', 143, true]]) {
  const state = fs.mkdtempSync(path.join(tmp, 'interrupt-'));
  for (const dir of ['holds', 'pending']) {
    fs.mkdirSync(path.join(state, dir));
    fs.writeFileSync(path.join(state, dir, 'other.json'), '{"runId":"other-run"}');
  }
  const child = spawn(process.execPath, [runner, '--on', 'devbox', '--no-local-retry', '--files',
    'res-scenarios.mjs,queue-decision-scenarios.mjs', '--shards', '6', '--parallel', '1'],
  { cwd: root, env: runEnv({ SUITE_DEVBOX_RUN_BIN: interruptDevbox, INTERRUPT_STATE: state, INTERRUPT_UNCONFIRMED: uncertain ? '1' : '' }),
    stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const closed = new Promise(resolve => child.once('close', (status, signal) => resolve({ status, signal })));
  try {
    const ready = path.join(state, 'ready.json');
    await waitFor(() => fs.existsSync(ready), 'all fake shards to start');
    const { out, runId } = JSON.parse(fs.readFileSync(ready, 'utf8'));
    for (const dir of ['holds', 'pending']) assert.equal(fs.readdirSync(path.join(state, dir)).length, 7, output);
    assert.ok(child.kill(signal));
    let result;
    void closed.then(value => { result = value; });
    assert.deepEqual(await waitFor(() => result, 'run-all exit'), { status: code, signal: code === null ? signal : null });
    const cleanup = path.join(path.dirname(out), 'cleanup-status.json');
    await waitFor(() => fs.existsSync(cleanup), 'detached cleanup receipt');
    const [receipt] = JSON.parse(fs.readFileSync(cleanup, 'utf8'));
    assert.equal(receipt.clean, !uncertain);
    assert.equal(output.includes('\nKEPT LEASE: lease=fixture-s6 host=fixture slot=shard-6\n'), uncertain);
    assert.equal(receipt.runId, runId);
    const stop = JSON.parse(fs.readFileSync(path.join(out, 'stop-result.json'), 'utf8'));
    assert.equal(stop.results.length, uncertain ? 5 : 6);
    assert.ok(stop.results.every(row => row.returned && row.count === 0));
    for (const dir of ['holds', 'pending']) assert.deepEqual(fs.readdirSync(path.join(state, dir)).sort(),
      uncertain ? ['other.json', 'shard-6.json'] : ['other.json']);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); }
}
console.log('PASS interrupted six-shard TERM/KILL cleanup returns only confirmed owned holds and pending markers');

const localState = fs.mkdtempSync(path.join(tmp, 'local-interrupt-'));
const localRes = path.join(localState, 'res.mjs'), localShim = path.join(localState, 'intercept.mjs');
fs.writeFileSync(localRes, String.raw`#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
const [action, ...args] = process.argv.slice(2);
const flag = name => args[args.indexOf(name) + 1];
const state = process.env.LOCAL_INTERRUPT_STATE, hold = state + '/hold.json';
if (action === 'pool-capacity') console.log('{"fixture":{"gate":"headroom"}}');
if (action === 'wait-lane') {
  fs.writeFileSync(hold, JSON.stringify({ by: flag('--by'), pid: Number(flag('--pid')) }));
  console.log('lane=fixture-lane');
}
if (action === 'return') {
  const lease = JSON.parse(fs.readFileSync(hold, 'utf8'));
  assert.equal(lease.by, flag('--by'));
  process.kill(lease.pid, 0);
  assert.ok(fs.existsSync(state + '/suite-exited'), 'do not return a claim before the owned suite stops');
  fs.unlinkSync(hold);
}
`, { mode: 0o700 });
fs.writeFileSync(localShim, String.raw`
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = cp.spawn;
cp.spawn = (exe, args, options) => args.at(-1) !== 'scripts/test/resource-scenarios.mjs' ? original(exe, args, options)
  : original(process.execPath, ['--input-type=module', '-e', "import fs from 'node:fs'; const state=process.env.LOCAL_INTERRUPT_STATE; const timer=setInterval(()=>{},50); process.on('SIGTERM',()=>{fs.writeFileSync(state+'/suite-exited','yes');clearInterval(timer);});fs.writeFileSync(state+'/suite-started','yes');"], options);
syncBuiltinESMExports();
`);
{
  const child = spawn(process.execPath, ['--import', localShim, runner, '--on', 'local', '--files', repeated],
    { cwd: root, env: runEnv({ SUITE_RES_BIN: localRes, LOCAL_INTERRUPT_STATE: localState }), stdio: 'ignore' });
  const closed = new Promise(resolve => child.once('close', (_code, signal) => resolve(signal)));
  const hold = path.join(localState, 'hold.json');
  try {
    await waitFor(() => fs.existsSync(path.join(localState, 'suite-started')), 'claimed local suite');
    assert.ok(fs.existsSync(hold));
    assert.ok(child.kill('SIGKILL'));
    assert.equal(await closed, 'SIGKILL');
    await waitFor(() => !fs.existsSync(hold), 'owned local claim return');
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); }
}
console.log('PASS owner death stops the local suite before returning its exact claim');

// Receipt reuse needs committed source. Use a private checkout so generated
// files in the enclosing checkout cannot alter the fixture's Git status.
const receiptSource = path.join(tmp, 'receipt-source');
const clone = spawnSync('git', ['clone', '--quiet', '--shared', '--', root, receiptSource], { cwd: tmp, encoding: 'utf8' });
assert.equal(clone.status, 0, clone.stderr);
process.once('exit', () => fs.rmSync(receiptSource, { recursive: true, force: true }));
const runReceipt = (args, env) => run(args, env, [], receiptSource);
const reuseDir = path.join(tmp, 'immutable-receipts');
const reuseOptions = ['--on','devbox','--no-local-retry','--receipt-dir',reuseDir];

// The private source still refuses receipt reuse when it is genuinely dirty.
const generatedReceipt = path.join(receiptSource, 'generated-receipt.json');
fs.writeFileSync(generatedReceipt, '{}\n', { flag: 'wx' });
const beforeDirty = fs.readFileSync(devboxCalls, 'utf8');
result = runReceipt([...reuseOptions,'--files','resource-scenarios.mjs'], { SUITE_DEVBOX_RUN_BIN: fakeDevbox });
assert.equal(result.status, 1, result.stderr);
assert.match(result.stderr, /suite receipt reuse requires a clean committed source/);
assert.equal(fs.readFileSync(devboxCalls, 'utf8'), beforeDirty);
assert.equal(fs.existsSync(reuseDir), false);
fs.unlinkSync(generatedReceipt);

// A second invocation reuses the passing receipt without contacting the fake
// transport for the unchanged suite. Missing suites still run.
result = runReceipt([...reuseOptions,'--files','resource-scenarios.mjs'], {
  SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_PASSES: 'resource-scenarios.mjs', FAKE_CPU_CORES: '0.8',
});
assert.equal(result.status,0,result.stderr);
assert.equal(JSON.parse(fs.readFileSync(path.join(reuseDir, fs.readdirSync(reuseDir)[0]), 'utf8')).result.cpuCores, 0.8);
const beforeReuse = fs.readFileSync(devboxCalls,'utf8');
result = runReceipt([...reuseOptions,'--files','resource-scenarios.mjs'], {
  SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_EMPTY: '1',
});
assert.equal(result.status,0,result.stderr);
assert.match(result.stdout,/REUSED \[devbox\] resource-scenarios\.mjs: receipt=/);
assert.equal(fs.readFileSync(devboxCalls,'utf8'),beforeReuse);
result = runReceipt([...reuseOptions,'--files','resource-scenarios.mjs,cleanup-python'], {
  SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_PASSES: 'cleanup-python',
});
assert.equal(result.status,0,result.stderr);
assert.match(result.stdout,/REUSED \[devbox\] resource-scenarios\.mjs/);
assert.match(result.stdout,/PASS \[devbox\] cleanup-python/);

result = runReceipt([...reuseOptions,'--files','resource-scenarios.mjs,mini2-scenarios.mjs'], {
  SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_EMPTY: '1', FAKE_MINI2_BUSY: '1',
});
assert.equal(result.status,75,result.stderr);
assert.match(result.stdout,/REUSED \[devbox\] resource-scenarios\.mjs/);
assert.match(result.stdout,/INFRA RETRYABLE \[mini2\] mini2-scenarios\.mjs/);
const beforeNativeRetry = fs.readFileSync(devboxCalls,'utf8');
result = runReceipt([...reuseOptions,'--files','resource-scenarios.mjs,mini2-scenarios.mjs'], {
  SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_EMPTY: '1',
});
assert.equal(result.status,0,result.stderr);
assert.match(result.stdout,/REUSED \[devbox\] resource-scenarios\.mjs/);
assert.match(result.stdout,/PASS \[mini2\] mini2-scenarios\.mjs/);
assert.equal(fs.readFileSync(devboxCalls,'utf8'),beforeNativeRetry);

const uncleanCache = path.join(tmp,'unclean-receipts');
result = runReceipt(['--on','devbox','--no-local-retry','--files','mini2-scenarios.mjs','--receipt-dir',uncleanCache], {
  FAKE_MINI2_UNCLEAN:'1',
});
assert.equal(result.status,70,result.stderr);
assert.match(result.stderr,/suite cleanup UNVERIFIED/);
assert.equal(fs.existsSync(uncleanCache),false,'unverified cleanup cannot publish a passing receipt');

// Losing mini2 after its suites passed keeps the devbox results, whether the
// clean-up is only unknown (75) or known to be unconfirmed (70). The next run
// repeats mini2 alone.
for (const [name, failure, status] of [['lost', { FAKE_MINI2_EXIT: '1' }, 75], ['unclean', { FAKE_MINI2_EXIT: '1', FAKE_MINI2_UNCLEAN: '1' }, 70]]) {
  const store = path.join(tmp, `${name}-place-receipts`), report = path.join(tmp, `${name}-place.json`);
  const both = ['--on','devbox','--no-local-retry','--files','resource-scenarios.mjs,mini2-scenarios.mjs','--receipt-dir',store];
  result = runReceipt([...both,'--report',report], { SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_PASSES: 'resource-scenarios.mjs', ...failure });
  assert.equal(result.status, status, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(report,'utf8')).results.map(row => [row.file, row.pass, row.reason]),
    [['resource-scenarios.mjs', true, undefined], ['mini2-scenarios.mjs', false, 'cleanup-unconfirmed']]);
  assert.deepEqual(fs.readdirSync(store).map(file => JSON.parse(fs.readFileSync(path.join(store, file), 'utf8')).suite), ['resource-scenarios.mjs']);
  const before = fs.readFileSync(devboxCalls,'utf8');
  result = runReceipt(both, { SUITE_DEVBOX_RUN_BIN: fakeDevbox, FAKE_SHARD_EMPTY: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /REUSED \[devbox\] resource-scenarios\.mjs/);
  assert.match(result.stdout, /PASS \[mini2\] mini2-scenarios\.mjs/);
  assert.equal(fs.readFileSync(devboxCalls,'utf8'), before, 'the devbox suites did not run again');
}
console.log('PASS immutable reuse dispatches only missing suites and excludes unverified cleanup');

// A plain remote run records receipts for the landing gate. The transport is
// committed into a private clone, because a substituted one records nothing.
const plainSource = path.join(tmp, 'plain-source'), gateClone = path.join(tmp, 'gate-clone');
const gitIn = (directory, ...args) => {
  const done = spawnSync('git', args, { cwd: directory, encoding: 'utf8' });
  assert.equal(done.status, 0, done.stderr);
  return done.stdout.trim();
};
process.once('exit', () => { for (const directory of [plainSource, gateClone]) fs.rmSync(directory, { recursive: true, force: true }); });
gitIn(tmp, 'clone', '--quiet', '--shared', '--', root, plainSource);
fs.renameSync(path.join(plainSource, 'scripts/devbox-run.mjs'), path.join(plainSource, 'scripts/devbox-run-original.mjs'));
fs.writeFileSync(path.join(plainSource, 'scripts/devbox-run.mjs'), `
import fs from 'node:fs';
import { isMain } from './lib/is-main.mjs';
export * from './devbox-run-original.mjs';
if (isMain(import.meta.url)) {
  if (process.env.FAKE_EDIT_SOURCE) fs.writeFileSync(process.env.FAKE_EDIT_SOURCE, 'edited during the run');
  await import(${JSON.stringify(new URL(`file://${fakeDevbox}`).href)});
}
`);
gitIn(plainSource, 'add', '-A');
gitIn(plainSource, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture transport');
gitIn(tmp, 'clone', '--quiet', '--shared', '--', plainSource, gateClone);
const plainRevision = gitIn(gateClone, 'rev-parse', 'HEAD'), plainSuite = 'resource-scenarios.mjs';
const plainSnapshots = suiteInputSnapshots(gateClone, plainRevision,
  candidateSuites(gateClone).registry.filter(suite => suite.name === plainSuite));
const plainRun = (env, args = []) => {
  const shared = fs.mkdtempSync(path.join(tmp, 'plain-state-'));
  const again = more => run(['--on','devbox','--no-local-retry','--files',plainSuite,...args],
    { RULES_SHARED: shared, SUITE_MINI2_RUN_BIN: '', FAKE_SHARD_PASSES: plainSuite, ...env, ...more }, [], plainSource);
  return { again, done: again({}), reusable: () => findSuiteReceipts(landingReceiptDirectory(shared), gateClone, plainRevision, plainSnapshots).size };
};
let plain = plainRun({});
assert.equal(plain.done.status, 0, plain.done.stderr);
assert.match(plain.done.stdout, /RECEIPTS RECORDED: 1 passing, 0 failed/);
assert.equal(plain.reusable(), 1, 'a gate checkout reuses a plain run of the same commit');
const beforePlain = fs.readFileSync(devboxCalls, 'utf8').length;
assert.doesNotMatch(plain.again({}).stdout, /REUSED/);
assert.ok(fs.readFileSync(devboxCalls, 'utf8').length > beforePlain, 'a plain run always executes');

// A failure stays on record after a green rerun.
plain = plainRun({ FAKE_SHARD_PASSES: '', FAKE_SHARD_FAILURES: plainSuite, FAKE_SHARD_HEAD: path.join(tmp, 'plain-head') });
assert.equal(plain.done.status, 1);
assert.match(plain.done.stdout, /RECEIPTS RECORDED: 0 passing, 1 failed/);
const green = plain.again({ FAKE_SHARD_PASSES: plainSuite, FAKE_SHARD_FAILURES: '' });
assert.equal(green.status, 0, green.stderr);
assert.equal(plain.reusable(), 0, 'a flaky suite is not reusable');

plain = plainRun({ SUITE_DEVBOX_RUN_BIN: fakeDevbox });
assert.equal(plain.done.status, 0, plain.done.stderr);
assert.match(plain.done.stdout, /RECEIPTS NOT RECORDED: substituted transport/);
assert.equal(plain.reusable(), 0);
plain = plainRun({}, ['--fixture-clock', 'noon']);
assert.equal(plain.done.status, 0, plain.done.stderr);
assert.match(plain.done.stdout, /RECEIPTS NOT RECORDED: fixture clock/);
assert.equal(plain.reusable(), 0);
plain = plainRun({ FAKE_SHARD_PASSES: 'cleanup-python' });
assert.notEqual(plain.done.status, 0);
assert.equal(plain.reusable(), 0, 'an incomplete batch records nothing');

const plainEdit = path.join(plainSource, 'edited.txt');
plain = plainRun({ FAKE_EDIT_SOURCE: plainEdit });
assert.equal(plain.done.status, 0, plain.done.stderr);
assert.match(plain.done.stdout, /RECEIPTS NOT RECORDED: the checkout changed during the run/);
assert.equal(plain.reusable(), 0);
plain = plainRun({});
assert.equal(plain.done.status, 0, plain.done.stderr);
assert.match(plain.done.stdout, /RECEIPTS NOT RECORDED: uncommitted changes/);
assert.equal(plain.reusable(), 0, 'a dirty worktree gives no reusable receipt');
fs.unlinkSync(plainEdit);
console.log('PASS plain remote runs record gate receipts only for clean, complete, passing results');
