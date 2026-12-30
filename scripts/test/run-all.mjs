#!/usr/bin/env node
// Full fixture suite. Isolate account state and keep delivery logs outside the skill.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { assignUnits } from '../devbox-run.mjs';
import { fileURLToPath } from 'node:url';
import { RES_TEST_BUDGET_MS, RES_SUITE_TIMEOUTS } from '../res/test/run.mjs';
import { candidateSuites } from '../lib/suite-candidate.mjs';
import { redactLogFile } from '../lib/log-redaction.mjs';
import { mini2SuiteSource, devboxSuitePlan, openSuiteHosts, openMini2Slot, suiteWidthLimit, MAX_MINI2_WORKERS } from '../lib/suite-placement.mjs';
import { guardedSuiteCommand } from '../lib/suite-admission.mjs';
import { heavyCommandAllowed } from '../lib/worker-process.mjs';
import { suiteBroker, suiteCancellation } from '../lib/suite-lifecycle.mjs';
import { suiteInputSnapshots, findSuiteReceipts, saveSuiteReceipts, saveSuiteFailures, landingReceiptDirectory } from '../lib/suite-receipts.mjs';
import { suiteCpuProfile, suiteMemoryGiB, saveSuiteUsage } from '../lib/suite-memory.mjs';
import { FIXTURE_EPOCHS } from './fixtures/fixture-clock.mjs';
const coordinator = path.dirname(path.dirname(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)))));
const watchLand = process.env.SUITE_LAND_GATE === '1';
const root = watchLand && process.connected && process.env.SUITE_GATE_SOURCE
  ? fs.realpathSync(process.env.SUITE_GATE_SOURCE) : coordinator;
const base = path.join(root, 'scripts/test');
const sharedState = process.env.RULES_SHARED || path.join(os.homedir(), '.claude/orchestrator/_shared');
const memoryHistory = path.join(sharedState, 'suite-memory');
const args = process.argv.slice(2), listFailing = args.includes('--list-failing'), stopOnFailure = args.includes('--stop-on-failure');
const usage = 'usage: run-all.mjs [--list-suites] [--list-failing] [--stop-on-failure | --stop-after N] [--no-claim] [--no-local-retry] [--priority] [--on local|devbox|mini2] [--files NAME,... | --changed [--base REF]] [--report FILE] [--shards N] [--parallel N] [--receipt-dir DIR] [--fixture-clock night|noon]';
if (args.includes('--help') || args.includes('-h')) { console.log(usage); process.exit(0); }
const noLocalRetry = args.includes('--no-local-retry');
const priority = args.includes('--priority');
const { registry, suiteTarget } = candidateSuites(root, RES_SUITE_TIMEOUTS);
if (args.length === 1 && args[0] === '--list-suites') { console.log(registry.map(s => s.name).join('\n')); process.exit(0); }
const noClaim = args.includes('--no-claim');
const filesAt = args.indexOf('--files');
let selected = filesAt < 0 ? null : args[filesAt + 1]?.split(',');
const changed = args.includes('--changed'), baseAt = args.indexOf('--base'), baseRef = baseAt < 0 ? 'origin/main' : args[baseAt + 1];
const receiptAt = args.indexOf('--receipt-dir'), receiptDir = receiptAt < 0 ? null : args[receiptAt + 1];
const reportAt = args.indexOf('--report'), report = reportAt < 0 ? null : args[reportAt + 1];
const clockAt = args.indexOf('--fixture-clock'), fixtureClock = clockAt < 0 ? null : args[clockAt + 1];
const onAt = args.indexOf('--on'), onArg = onAt < 0 ? null : args[onAt + 1];
const shardsAt = args.indexOf('--shards'), parallelAt = args.indexOf('--parallel'), stopAt = args.indexOf('--stop-after');
const positiveLimit = (at, flag) => {
  if (at < 0) return null;
  const value = args[at + 1];
  if (!/^[1-9]\d*$/.test(value || '') || Number(value) > 64) throw Error(`${flag} needs 1..64`);
  return Number(value);
};
const requestedShards = positiveLimit(shardsAt, '--shards');
const requestedParallel = positiveLimit(parallelAt, '--parallel');
const stopAfter = positiveLimit(stopAt, '--stop-after');
if (stopOnFailure && stopAfter) throw Error('--stop-on-failure and --stop-after are mutually exclusive');
// Suites that have not started when this many have failed are not run. A few
// failures still let the plan finish, so one run finds them all and leaves
// receipts for the rest; a broadly broken change still stops early.
const failureLimit = stopOnFailure ? 1 : stopAfter ?? Infinity;
// Explicit widths are operator caps. A landing gate passes its first estimate
// instead, and lets this runner widen past it.
const widthLimits = process.env.SUITE_WIDEN === '1' ? {} : { shards: requestedShards, parallel: requestedParallel };
const limitsFor = (place, mini2Mode) => place === 'devbox' ? widthLimits
  // A simulator batch owns its simulator set and stays serial.
  : { shards: 1, parallel: mini2Mode === 'simulator' ? 1 : Math.min(MAX_MINI2_WORKERS, suiteWidthLimit(MAX_MINI2_WORKERS, widthLimits)) };
if (filesAt >= 0 && (!selected?.length || selected.some(name => !name))) throw Error('--files needs comma-separated suite names');
if (changed && selected) throw Error('--changed and --files are mutually exclusive');
if (baseAt >= 0 && (!changed || !baseRef || baseRef.startsWith('-'))) throw Error('--base needs a commit or ref and requires --changed');
if (receiptAt >= 0 && (!receiptDir || receiptDir.startsWith('--'))) throw Error('--receipt-dir needs a directory');
if (reportAt >= 0 && (!report || report.startsWith('--'))) throw Error('--report needs a new JSON file');
if (clockAt >= 0 && !Object.hasOwn(FIXTURE_EPOCHS, fixtureClock)) throw Error('--fixture-clock needs night or noon');
if (fixtureClock && receiptDir) throw Error('--fixture-clock cannot reuse suite receipts');
if (report && fs.existsSync(report)) throw Error('--report refuses to overwrite an existing file');
if (onAt >= 0 && !['local', 'devbox', 'mini2'].includes(onArg)) throw Error('--on needs local, devbox or mini2');
// The night run repeats moved suites on a Mac. It decides nothing about their normal place.
const nativeRun = onArg === 'mini2';
if (nativeRun && !selected?.every(name => suiteTarget(name) === 'mini2' || registry.find(suite => suite.name === name)?.alsoNightlyOn === 'mini2'))
  throw Error('--on mini2 needs --files with suites that belong on mini2 or are marked alsoNightlyOn');
if (nativeRun && receiptDir) throw Error('--on mini2 cannot reuse or record suite receipts');
const placeOf = name => nativeRun ? 'mini2' : suiteTarget(name);
if (args.some((arg, index) => !['--list-failing', '--stop-on-failure', '--stop-after', '--no-claim', '--no-local-retry', '--files', '--report', '--on', '--shards', '--parallel', '--changed', '--base', '--receipt-dir', '--priority', '--fixture-clock'].includes(arg) && ![filesAt, reportAt, onAt, shardsAt, parallelAt, baseAt, receiptAt, clockAt, stopAt].some(at => at >= 0 && index === at + 1))) throw Error(usage);
if (report) fs.mkdirSync(path.dirname(path.resolve(report)), { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'project-orchestrator-tests-'));
const fixtureEnv = directory => {
  const home = path.join(directory, 'fixture-home');
  fs.mkdirSync(home, { recursive: true });
  return { ...env, HOME: home, TMPDIR: directory, TMP: directory, TEMP: directory,
    RULES_SHARED: path.join(home, '.claude/orchestrator/_shared') };
};
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', SUITE_RUN_ALL_CHILD: '1',
  PATH: [process.env.PATH, ...(process.platform === 'darwin' ? ['/usr/sbin', '/sbin'] : [])].filter(Boolean).join(path.delimiter),
  ORCHESTRATOR_OWNER: '' };
// Only the explicit option sets the fixture policy time for a suite.
if (fixtureClock) env.SUITE_FIXTURE_CLOCK = fixtureClock;
else delete env.SUITE_FIXTURE_CLOCK;
delete env.SUITE_WIDEN;
// Only the registry selects a part of a suite.
delete env.SUITE_PART;
// Clear caller overrides rather than inventing a new default route-log name:
// suites must be able to exercise their own RULES_SHARED defaults.
for (const key of Object.keys(env)) if (key.startsWith('CODEX_WORKER_') || ['CODEX_THREAD_ID', 'TRAECLI_THREAD_ID', 'CODEX_HOME', 'CODEX_HUB', 'RULES_DIGEST',
  'CODEX_ACCOUNTS', 'QUOTA_CACHE', 'ROUTE_LOG_FILE', 'QUOTA_LOG_FILE', 'RESOURCE_LOG_FILE', 'RULES_LEDGER_ROOT', 'TRAE_SESSIONS_DIR'].includes(key)) delete env[key];
let suites = registry.filter(suite => !suite.targeted || selected?.includes(suite.name));
if (!suites.some(suite => suite.name === 'pipeline-invariants.mjs')) throw Error('pipeline invariant suite is missing');
const resName = 'res-scenarios.mjs';
const queueName = 'queue-decision-scenarios.mjs';
// Coordinators and candidate trees from before the registry had `partOf` use these two parts.
const resParts = {
  'res-scenarios.mjs:build': { RES_TEST_SUITE: 'build.mjs' },
  'res-scenarios.mjs:rest': { RES_TEST_EXCLUDE_SUITES: 'build.mjs' },
};
// Older candidate trees still use one contracts part. New candidates declare
// their independent contract and follower parts in the suite registry.
const legacyQueueParts = { [`${queueName}:contracts`]: null, ...Object.fromEntries(Array.from({ length: 4 }, (_, index) =>
  [`${queueName}:part-${index + 1}`, `${index + 1}/4`])) };
const candidateQueueParts = registry.filter(suite => suite.queueSplit).map(suite => suite.name);
const queueParts = candidateQueueParts.length ? candidateQueueParts : Object.keys(legacyQueueParts);
if (process.env.SUITE_REMOTE_CHILD && process.env.SUITE_LOCATION === 'devbox') {
  const resSuite = suites.find(suite => suite.name === resName);
  for (const [name, overrides] of Object.entries(resParts)) {
    if (selected?.includes(name)) suites.push({ ...resSuite, name, overrides });
  }
  const queueSuite = suites.find(suite => suite.name === queueName);
  for (const [name, batch] of Object.entries(legacyQueueParts)) {
    if (selected?.includes(name) && !suites.some(suite => suite.name === name))
      suites.push({ ...queueSuite, name, args: [...queueSuite.args, ...(batch ? ['--fixture-batch', batch] : ['--contracts-only'])] });
  }
}
const durations = JSON.parse(fs.readFileSync(path.join(base, 'suite-durations.json'), 'utf8'));
// Estimates for the split, seeded from the original res suite's combined time.
durations['res-scenarios.mjs:build'] = durations[resName] * 0.4;
durations['res-scenarios.mjs:rest'] = durations[resName] * 0.6;
for (const name of queueParts) durations[name] = durations[queueName] / 4;
const partNames = name => registry.filter(suite => suite.partOf === name).map(suite => suite.name);
for (const { name, partOf } of registry) if (partOf) durations[name] ??= durations[partOf] / partNames(partOf).length;
const ordered = names => names.toSorted((a, b) => (durations[b] || 0) - (durations[a] || 0));
function git(...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw Error('suite git ' + args[0] + ' failed: ' + (result.error?.message || result.stderr.trim()));
  return result.stdout.trim();
}
if (changed) {
  const base = git('rev-parse', '--verify', '--end-of-options', baseRef + '^{commit}');
  const fork = git('merge-base', base, 'HEAD');
  const files = [...git('diff', '--name-only', '-z', fork, '--').split('\0'),
    ...git('ls-files', '--others', '--exclude-standard', '-z').split('\0')].filter(Boolean);
  selected = candidateSuites(root, RES_SUITE_TIMEOUTS, files).selected ?? suites.map(suite => suite.name);
  console.log(`Changed-suite selection (${fork.slice(0, 12)}): ${selected.join(', ') || 'none'}`);
}
if (selected) {
  for (const name of selected) if (!suites.some(suite => suite.name === name)) throw Error(`unknown suite: ${name}`);
  suites = suites.filter(suite => selected.includes(suite.name));
}
const fullRun = !selected || selected.length > 8;
const explicitOn = nativeRun ? 'devbox' : onArg || process.env.SUITE_ON;
if (explicitOn && !['local', 'devbox'].includes(explicitOn)) throw Error('SUITE_ON must be local or devbox');
const location = process.env.SUITE_LOCATION || 'local';
const originalSuites = suites;
let remoteResults = [];
let snapshots, receiptRevision, receiptRows, receiptStore, finalRows, writeReport;
let remoteHead, mini2Source;
const remoteChild = Boolean(process.env.SUITE_REMOTE_CHILD);
const requireOffload = !remoteChild && (!selected || suites.length > 3);
if (requireOffload && explicitOn === 'local') throw Error('whole-kit and larger selections must be offloaded; choose at most three focused local suites');
const strictRemote = requireOffload || noLocalRetry || nativeRun;
const chosenOn = remoteChild ? 'local' : (explicitOn || (requireOffload || fullRun ? 'devbox' : 'local'));
if ((changed || fixtureClock) && suites.length && chosenOn === 'devbox' && git('status', '--porcelain', '--untracked-files=normal')) {
  throw Error(`${changed ? '--changed' : '--fixture-clock'} remote runs use committed HEAD; commit your changes or use --files for up to three focused local suites`);
}
const claimTimeout = process.env.SUITE_CLAIM_TIMEOUT_MIN || '20';
if (!/^\d+(?:\.\d+)?$/.test(claimTimeout)) throw Error('SUITE_CLAIM_TIMEOUT_MIN must be a non-negative number of minutes');
const notRunResult = (file, place, reason = 'prior-failure') => ({ file, place,
  pass: false, status: 'NOT RUN', reason, exit: null, error: null, durationSec: 0, log: null });
const infraStatus = 'INFRA RETRYABLE';
const isFailure = result => !result.pass && !['NOT RUN', infraStatus].includes(result.status);
const printResult = (result, place, status = result.pass ? 'PASS' : 'FAIL', localLog = true) => {
  if (result.status === 'REUSED') {
    console.log(`REUSED [${place}] ${result.file}: receipt=${result.reusedFrom} revision=${result.reusedRevision}`);
    return;
  }
  if (result.status === 'NOT RUN') {
    console.log(`NOT RUN [${place}] ${result.file}: reason=${result.reason}`);
    return;
  }
  if (result.status === infraStatus) {
    console.log(`${infraStatus} [${place}] ${result.file}: reason=${result.reason}; no verified suite result`);
    return;
  }
  console.log(`${status} [${place}] ${result.file}: duration=${result.durationSec.toFixed(3)}s exit=${result.exit ?? 'unknown'}${result.error ? ' ' + result.error : ''}`);
  if (!result.pass && !listFailing && localLog && result.log) console.log(fs.readFileSync(result.log, 'utf8').slice(-6000));
};
const res = process.env.SUITE_RES_BIN || path.join(root, 'scripts/res/res');
const { signal, stop, dispose } = suiteCancellation({ watchParent: watchLand });
const broker = suiteBroker(signal, tmp);
const execute = (exe, argv, options) => new Promise(resolve => {
  execFile(exe, argv, { encoding: 'utf8', killSignal: 'SIGKILL', ...options },
    (error, stdout, stderr) => {
      // The measuring parent exits by itself after the time limit's signal, so
      // its exit code (120: stdout was already closed) hides the reason.
      if (error?.killed && Number.isInteger(error.code)) error = Object.assign(
        Error(`the suite did not finish in its ${options.timeout / 1000} s limit and was stopped`), { code: 'ETIMEDOUT' });
      resolve({ status: error ? Number.isInteger(error.code) ? error.code : null : 0,
        error: error && !Number.isInteger(error.code) ? error : null, stdout, stderr });
    });
});

// Ask res again for every layout: partitioning, newer measurements and other
// holders all change what an earlier estimate allowed.
const suiteLayout = (place, names, limits) => devboxSuitePlan(names.length, (cores, parallel) => {
  const memory = suiteMemoryGiB(memoryHistory, place, names, parallel);
  return place === 'devbox' ? openSuiteHosts(res, cores, memory) : openMini2Slot(res, Math.ceil(cores), memory);
}, suiteCpuProfile(memoryHistory, place, names), limits);

// A remote command owns its whole suite list, so a narrow run hands out only a
// few minutes of work at a time. Between waves nothing is held: the next claim
// goes through normal res admission and FIFO.
const firstWaveSec = 120, longestWaveSec = 600;
const estimate = name => durations[name] || 10;

function planWave(place, queue, limits, previous) {
  const limit = suiteWidthLimit(queue.length, limits);
  // A single native worker needs no width; its runner already queues for it.
  let layout = place === 'mini2' && limit === 1 ? { shards: 1, parallel: 1, reason: 'one worker' } : suiteLayout(place, queue, limits);
  if (layout.probeFailed && previous && previous.shards * previous.parallel > layout.shards * layout.parallel) {
    // Unknown is not "less". Request the last admitted layout; res still decides.
    const parallel = Math.min(previous.parallel, queue.length);
    layout = { ...layout, parallel, shards: Math.min(previous.shards, Math.floor(limit / parallel)) || 1,
      reason: `capacity probe failed (${layout.probeFailed}); request the last layout again` };
  }
  const width = layout.shards * layout.parallel;
  const before = previous && previous.shards * previous.parallel;
  if (previous && (width !== before || width < limit)) {
    const why = layout.probeFailed ? 'capacity probe failed' : width > before ? 'more capacity admitted'
      : width === before ? 'no more admitted capacity' : width === limit ? 'fewer suites remain' : 'less capacity admitted';
    console.log(`SUITES WIDTH [${place}] ${before} -> ${width}${width === before ? ' (unchanged)' : ''}: ${why}; ${layout.shards} slot(s), ` +
      `${layout.parallel} worker(s) per slot; ${queue.length} suite(s) not started; ${layout.reason}`);
  }
  const waveSec = !previous || width > before ? firstWaveSec : Math.min(longestWaveSec, previous.waveSec * 2);
  // Hold suites back only while width is the limit. Once the longest suite
  // outlasts everything else, more workers cannot finish the run sooner.
  const work = queue.map(estimate), total = work.reduce((sum, seconds) => sum + seconds, 0);
  return { ...layout, waveSec, narrow: width * 2 < limit && total / width > Math.max(...work) };
}

// Remove the next wave from the queue. Every suite leaves the queue once.
function takeWave(queue, { shards, parallel, narrow, waveSec }) {
  const width = shards * parallel;
  // There is no shared queue across devboxes. In fail-fast mode dispatch at
  // most one suite per worker, then check all receipts before the next wave.
  if (stopOnFailure && shards > 1) return queue.splice(0, width);
  if (!narrow) return queue.splice(0);
  // Suites longer than this wave wait for a wider one, unless nothing else is left.
  const wave = [];
  let left = waveSec * width;
  for (const name of queue) if (estimate(name) <= Math.min(waveSec, left)) { wave.push(name); left -= estimate(name); }
  if (!wave.length) wave.push(queue[0]);
  for (const name of wave) queue.splice(queue.indexOf(name), 1);
  return wave;
}

const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const remoteCommand = (place, names, parallel) => {
  const remoteArgs = ['scripts/test/run-all.mjs', '--on', 'local', '--no-claim', '--no-local-retry', '--files', names.join(',')];
  if (fixtureClock) remoteArgs.push('--fixture-clock', fixtureClock);
  if (listFailing) remoteArgs.push('--list-failing');
  if (stopOnFailure) remoteArgs.push('--stop-on-failure');
  if (stopAfter) remoteArgs.push('--stop-after', String(stopAfter));
  if (parallel > 1) remoteArgs.push('--parallel', String(parallel));
  return `SUITE_REMOTE_CHILD=1 SUITE_LOCATION=${place} SUITE_RESULT_STDOUT=1 SUITE_NO_CLAIM_REASON=${quote(place + ' lease owns remote resources')} ${['node', ...remoteArgs].map(quote).join(' ')}`;
};

function readRemoteBatch(place, names, output, status) {
  const markers = [...output.matchAll(/^SUITE_RESULT_JSON=([A-Za-z0-9+/=]+)$/gm)];
  if (!markers.length) return null;
  let rows;
  try {
    const payload = markers[0][1];
    const decoded = /^0x(?:[0-9a-f]{2})+$/.test(payload)
      ? Buffer.from(payload.slice(2), 'hex') : Buffer.from(payload, 'base64');
    rows = JSON.parse(decoded.toString('utf8'));
  } catch { /* Invalid receipt. */ }
  const expected = new Set(names);
  if (markers.length !== 1 || !Array.isArray(rows) ||
      rows.some(result => typeof result?.pass !== 'boolean' || !Number.isFinite(result.durationSec) || result.durationSec < 0 ||
        (result.exit !== null && !Number.isInteger(result.exit)) || (result.error !== null && !/^[A-Z_]+$/.test(result.error)) || !expected.delete(result.file)) ||
      expected.size) throw Error(`${place} suite returned duplicate, invalid or incomplete results`);
  if (rows.some(row => row.status === 'NOT RUN' && (row.pass || row.exit !== null || row.error !== null || row.durationSec !== 0 || row.reason !== 'prior-failure')))
    throw Error(`${place} suite returned invalid NOT RUN results`);
  return rows.map(result => ({ ...result, place }));
}

const noneFailed = rows => rows.every(result => result.pass || result.status === 'NOT RUN');
// A pass counts only when the place that ran it was cleaned up. The suite runs
// again, and the results of the other places stay usable.
const unconfirmedRow = ({ file, place }) => ({ file, place, pass: false, status: infraStatus,
  reason: 'cleanup-unconfirmed', exit: null, error: null, durationSec: 0, log: null });

// mini2-run repeats a failed final clean-up once. It still exits 1 when the
// second attempt succeeds, but its receipts then prove a clean, finished run.
function mini2CleanedLate(out) {
  try {
    const [summary, clean] = ['summary.json', 'clean.json'].map(name => JSON.parse(fs.readFileSync(path.join(out, name), 'utf8')));
    const { receipt } = summary;
    return /^(?:mini2 finish failed \(|retained: cleanup unproved)/.test(summary.error) && summary.clean === true && clean.clean === true &&
      typeof summary.runId === 'string' && [clean.runId, receipt.runId].every(id => id === summary.runId) &&
      receipt.exit === 0 && receipt.cleanupReady === true && receipt.failure === null && receipt.remaining.length === 0;
  } catch { return false; }
}

let failedFast = false, remoteFailures = 0;
async function runRemote(place, remoteSuites, mini2Mode = 'shared') {
  const names = remoteSuites.map(suite => suite.name), limits = limitsFor(place, mini2Mode);
  // Split by the width this run may reach, not only by its first layout.
  const splitRes = place === 'devbox' && suiteWidthLimit(names.length, limits) > 1 && names.includes(resName);
  const split = new Map();
  if (splitRes) split.set(resName, Object.keys(resParts));
  // Each part has private state and a bounded workload. Every contract and
  // episode still runs; follower batches do not repeat the contract checks.
  if (names.includes(queueName)) split.set(queueName, queueParts);
  if (place === 'devbox') for (const name of names) {
    const pieces = partNames(name);
    if (pieces.length && suiteWidthLimit(names.length - 1 + pieces.length, limits) > 1) split.set(name, pieces);
  }
  const queue = ordered(names.flatMap(name => split.get(name) ?? [name]));
  const results = new Map();
  const missing = new Set();
  let plan;
  for (let number = 1; queue.length; number++) {
    if (!failedFast) plan = planWave(place, queue, limits, plan);
    await sleep(0); // Deliver a cancellation that arrived during the synchronous probe.
    signal.throwIfAborted();
    if (failedFast) {
      // Either placement can stop the other one's next wave.
      for (const file of queue.splice(0)) results.set(file, notRunResult(file, place));
      break;
    }
    const { shards, parallel, reason } = plan;
    const wave = takeWave(queue, plan);
    const slots = Math.min(shards, Math.ceil(wave.length / (stopOnFailure ? parallel : 1)));
    // Round-robin counts in a wave ensure no shard has more suites than workers.
    const groups = slots === 1 ? [wave] : assignUnits(wave, slots, stopOnFailure ? {} : Object.fromEntries(
      wave.map(name => [name, { durationSec: durations[name] }]))).groups;
    const out = path.join(tmp, place + '-run' + (mini2Mode === 'shared' ? '' : `-${mini2Mode}`) + (number > 1 ? `-${number}` : ''));
    const batch = await runRemoteGroups(place, groups, parallel, out, reason, mini2Mode);
    for (const [file, row] of batch.results) results.set(file, row);
    for (const file of batch.missing) missing.add(file);
    remoteFailures += [...batch.results.values()].filter(isFailure).length;
    if (remoteFailures >= failureLimit) failedFast = true;
    else if (batch.unavailable) {
      // The transport is down for every slot. Do not queue again for the rest.
      const [lost] = batch.results.values();
      for (const file of queue.splice(0)) {
        if (lost) results.set(file, { ...lost, file });
        else missing.add(file);
      }
    }
  }
  for (const [name, pieces] of split) if (pieces.every(name => results.has(name))) {
    const parts = pieces.map(name => results.get(name));
    const verdict = parts.find(isFailure) ?? parts.find(part => !part.pass) ?? parts[0];
    results.set(name, { ...verdict, file: name,
      peakRssBytes: Math.max(...parts.map(part => part.peakRssBytes ?? 0)),
      cpuCores: Math.max(...parts.map(part => part.cpuCores ?? 0)),
      durationSec: parts.reduce((sum, part) => sum + part.durationSec, 0), parts });
  }
  const fallback = remoteSuites.filter(({ name }) => missing.has(name) || (split.has(name) && !results.has(name)));
  const finished = names.filter(name => results.has(name)).map(name => results.get(name));
  saveSuiteUsage(memoryHistory, place, results.values());
  for (const result of finished.filter(result => !isFailure(result) || strictRemote))
    printResult(result, place, undefined, false);
  return { finished, fallback };
}

const mini2Contention = new Set(['held', 'held-or-pending', 'fifo', 'mini2-not-idle', 'exclusive-mini2-run',
  'simulator-boot-exclusive', 'cleanup-pending', 'dynamic-leases-draining', 'load', 'load5', 'memory', 'disk', 'pressure']);

async function runMini2(names, parallel, out, command, mode) {
  const isolated = mode === 'simulator';
  // The Mini2 controller admits whole cores; reserve, but do not cap, this batch.
  const cores = Math.ceil(suiteCpuProfile(memoryHistory, 'mini2', names).cores(parallel));
  const timeout = Number(process.env.SUITE_MINI2_ADMISSION_TIMEOUT_MS ?? 30 * 60_000);
  if (!Number.isFinite(timeout) || timeout < 0 || timeout > 60 * 60_000) throw Error('invalid Mini2 admission timeout');
  const deadline = performance.now() + timeout;
  const unavailable = (reason, run = {}) => ({ ...run, infrastructure: reason });
  const bin = process.env.SUITE_MINI2_RUN_BIN || path.join(coordinator, 'scripts/mini2-run.mjs');
  let attempts = 0, linkFailures = 0, waiting = false, reason, attemptOut = out;
  for (;;) {
    signal.throwIfAborted();
    const source = await (mini2Source ??= mini2SuiteSource(root, remoteHead, path.join(tmp, 'mini2-source')));
    signal.throwIfAborted();
    attemptOut = ++attempts === 1 ? out : `${out}-attempt-${attempts}`;
    const by = `suite-mini2-${process.pid}-${Date.now()}-${attempts}`;
    console.log(`mini2 fixture evidence: ${attemptOut}`);
    const run = await broker.run(process.execPath, [bin, '--project', 'project-orchestrator', '--task', 'full-suite', '--by', by,
      '--repo', source.repo, '--ref', source.ref, '--allowlist', source.allowlist, '--out', attemptOut,
      '--profile', 'light', '--need', 'cmake-native', '--cores', String(cores), '--mem-gib', suiteMemoryGiB(memoryHistory, 'mini2', names, parallel), '--disk-gib', isolated ? '16' : '2',
      '--timeout', '120', '--claim-timeout', String(Math.max(0, deadline - performance.now()) / 60_000),
      ...(priority ? ['--priority'] : []), ...(isolated ? ['--isolated-simulators'] : []),
      '--watch-pid', String(process.pid), '--', command],
      { cwd: root, timeout: 3 * 60 * 60 * 1000, maxBuffer: 32 * 2 ** 20 }, { place: 'mini2', out: attemptOut, by });
    signal.throwIfAborted();
    const refusal = run.stderr?.match(/mini2 admission closed: ([a-z0-9-]+)/)?.[1];
    if (run.status === 75 && !fs.existsSync(path.join(attemptOut, 'intent.json')) &&
        (!refusal || mini2Contention.has(refusal))) reason = 'resource-busy';
    else {
      const summaryFile = path.join(attemptOut, 'summary.json');
      const summary = fs.existsSync(summaryFile) ? JSON.parse(fs.readFileSync(summaryFile, 'utf8')) : null;
      if (run.status !== 0 && ['host-unreachable', 'identity-check-failed'].includes(summary?.recoveryReason)) {
        reason = summary.recoveryReason === 'identity-check-failed' ? 'identity-check-failed'
          : /^[a-z0-9-]+$/.test(summary.linkReason ?? '') ? `link-${summary.linkReason}` : 'host-unreachable';
        // A failed preflight did not touch the remote tree. Do not rerun an
        // already dispatched command or hide an unconfirmed cleanup.
        if (summary.recoveryReason === 'identity-check-failed' || fs.existsSync(path.join(attemptOut, 'intent.json')) ||
            ++linkFailures >= 3 || performance.now() >= deadline)
          return { out: attemptOut, run: unavailable(reason, run) };
      } else return { out: attemptOut, run: run.status === 75 ? unavailable(refusal ?? 'admission-refused', run) : run };
    }
    if (performance.now() >= deadline) return { out: attemptOut, run: unavailable(reason) };
    if (!waiting || reason === 'host-unreachable' || reason.startsWith('link-')) console.log(`mini2 fixture wait: ${reason}; retrying admission`);
    waiting = true;
    await sleep(Math.min(2_000, Math.max(0, deadline - performance.now())), undefined, { signal });
  }
}

async function runRemoteGroups(place, groups, parallel, out, reason, mini2Mode) {
  const shards = groups.length, names = groups.flat();
  const commands = groups.map(group => remoteCommand(place, group, Math.min(parallel, group.length)));
  const command = shards === 1 ? commands[0] : `case '{shard}' in ${commands.map((entry, index) => `${index + 1}) ${entry} ;;`).join(' ')} *) exit 2 ;; esac`;
  let run;
  try {
    let transportArgs;
    if (place === 'devbox') {
      const bin = process.env.SUITE_DEVBOX_RUN_BIN || path.join(coordinator, 'scripts/devbox-run.mjs');
      const workers = Math.min(parallel, Math.max(...groups.map(group => group.length)));
      const cores = Math.max(...groups.map(group => suiteCpuProfile(memoryHistory, place, group).cores(workers)));
      const memory = Math.max(...groups.map(group => Number(suiteMemoryGiB(memoryHistory, place, group, workers))));
      console.log(`Devbox fixture plan: ${shards} slot(s), up to ${workers} worker(s) per slot; width=${Math.min(names.length, shards * workers)}; reserve=${cores} core(s) per slot; ${reason}`);
      transportArgs = [bin, '--project', 'project-orchestrator', '--task', 'full-suite', '--repo', root, '--ref', remoteHead,
        '--pool', 'devbox-cn', '--need', 'node', '--shards', String(shards), '--cores', String(Number(cores.toFixed(6))),
        '--mem-gib', memory.toFixed(9), '--disk-gib', '2', '--out', out,
        '--timeout', '120', '--queue-timeout', process.env.SUITE_DEVBOX_QUEUE_TIMEOUT_MIN ?? '30', ...(priority ? ['--priority', 'high', '--for', 'release:project-orchestrator'] : []), '--watch-pid', String(process.pid), '--', command];
      console.log(`${place} fixture evidence: ${out}`);
      run = await broker.run(process.execPath, transportArgs,
        { cwd: root, timeout: 3 * 60 * 60 * 1000, maxBuffer: 32 * 2 ** 20 }, { place, out });
    } else {
      const workers = Math.min(parallel, names.length);
      console.log(`Mini2 fixture plan: up to ${workers} worker(s) for ${names.length} suite(s); ${reason}`);
      ({ out, run } = await runMini2(names, workers, out, command, mini2Mode));
    }
  } catch (error) {
    run = { error, status: null };
  }
  if (run.error?.code === 'ETIMEDOUT') stop(124, `${place} suite transport timed out`);
  signal.throwIfAborted();
  const readLog = log => {
    if (!fs.existsSync(log)) return '';
    redactLogFile(log, { force: true });
    return fs.readFileSync(log, 'utf8');
  };
  const details = path.join(out, 'summary.json');
  const receipts = place === 'devbox' && fs.existsSync(details) ? JSON.parse(fs.readFileSync(details, 'utf8')).shards ?? [] : [];
  const lostShards = shards > 1 && run.status !== 0 && receipts.length === shards && receipts.every(row => row.exit === 0);
  const results = new Map();
  const missing = new Set();
  let unavailable = true;
  for (const [index, group] of groups.entries()) {
    const receipt = receipts.find(row => row.shard === index + 1);
    const output = shards > 1 ? readLog(path.join(out, `shard-${index + 1}.log`))
      : (run.stdout ?? '') + (place === 'mini2' ? readLog(path.join(out, 'build.log')) : '');
    const status = shards > 1 ? receipt?.exit ?? null : run.status;
    const reserveInfra = place === 'devbox' && receipt?.exit === 75 && receipt.outcome === 'infra' && receipt.reason === 'employee_disk_reserve';
    const rows = reserveInfra ? null : readRemoteBatch(place, group, output, status);
    // A command that failed although no suite did was lost after the suites.
    const lost = rows && noneFailed(rows) && (status !== 0 || lostShards) && !(place === 'mini2' && mini2CleanedLate(out));
    if (lost) console.warn(`WARNING: ${place} suite transport failed after passing results (exit ${status || run.status}); these suites must run again; evidence: ${out}`);
    else if (rows && status !== 0 && noneFailed(rows)) console.warn(`mini2 clean-up succeeded at the second attempt; its results count; evidence: ${out}`);
    if (rows || reserveInfra) unavailable = false;
    if (reserveInfra) {
      for (const file of group) results.set(file, { file, place, pass: false, status: infraStatus, reason: receipt.reason,
        exit: null, error: null, durationSec: 0, log: null });
    } else if (!rows) {
      if (place === 'mini2' && (run.infrastructure === 'resource-busy' || strictRemote || explicitOn === 'devbox')) {
        const reason = run.infrastructure ?? 'transport-no-receipt';
        for (const file of group) results.set(file, { file, place, pass: false, status: infraStatus, reason,
          exit: null, error: reason === 'host-unreachable' ? 'REMOTE_UNAVAILABLE' : null, durationSec: 0, log: null });
        console.warn(`mini2 suite run returned no receipt (${reason}; ${run.error?.message || `exit ${status ?? 'not started'}`}); evidence: ${out}`);
      } else if (strictRemote) {
        console.warn(`${place} suite run returned no receipt (${run.error?.message || `exit ${status}`}); no main-mini retry`);
        for (const file of group) results.set(file, { file, place, pass: false, exit: null, error: 'REMOTE_UNAVAILABLE', durationSec: 0, log: null });
      } else {
        if (explicitOn === 'devbox' || status === 0) throw Error(`${place} suite run failed before returning results (${run.error?.message || `exit ${status}`})`);
        console.warn(`WARNING: ${place} suite unavailable; falling back to local (${run.error?.message || `exit ${status}`})`);
        for (const name of group) missing.add(name);
      }
    }
    for (const result of rows ?? []) results.set(result.file, lost ? unconfirmedRow(result) : result);
    process.stdout.write(output.split('\n').filter(line => !line.startsWith('SUITE_RESULT_JSON=') &&
      !(rows ?? []).some(result => line.startsWith(`${result.status ?? (result.pass ? 'PASS' : 'FAIL')} [${place}] ${result.file}:`))).join('\n'));
  }
  process.stderr.write(run.stderr ?? '');
  return { results, missing, unavailable };
}

// Every ordinary remote run records its passes where the landing gate looks, so
// a worker's run on a commit is not repeated for the same inputs. Only an
// explicit --receipt-dir also reads receipts: a plain run always executes.
// The gate saves its own receipts, and a substituted transport proves nothing.
function receiptPlan() {
  if (remoteChild || chosenOn !== 'devbox' || !originalSuites.length) return null;
  const clean = !git('status', '--porcelain', '--untracked-files=normal');
  if (receiptDir) {
    if (!clean) throw Error('suite receipt reuse requires a clean committed source');
    return path.resolve(receiptDir);
  }
  if (watchLand) return null;
  const refusal = nativeRun ? 'not the normal place' : fixtureClock ? 'fixture clock' : !clean ? 'uncommitted changes'
    : process.env.SUITE_DEVBOX_RUN_BIN || process.env.SUITE_MINI2_RUN_BIN ? 'substituted transport' : null;
  if (!refusal) return landingReceiptDirectory(path.resolve(sharedState));
  console.log(`RECEIPTS NOT RECORDED: ${refusal}; the landing gate will run these suites again`);
  return null;
}

function recordReceipts() {
  if (!receiptRows || signal.aborted) return;
  try {
    if (git('rev-parse', 'HEAD') !== receiptRevision || git('status', '--porcelain', '--untracked-files=normal')) {
      console.log('RECEIPTS NOT RECORDED: the checkout changed during the run');
      return;
    }
    if (!receiptDir) {
      fs.mkdirSync(receiptStore, { recursive: true, mode: 0o700 });
      receiptStore = fs.realpathSync(receiptStore);
    }
    // Failures first: an interrupted save must not leave only the passes.
    const failures = saveSuiteFailures(receiptStore, receiptRevision, snapshots, receiptRows);
    const saved = saveSuiteReceipts(receiptStore, receiptRevision, snapshots, receiptRows);
    console.log(`RECEIPTS RECORDED: ${saved.length} passing, ${failures} failed on ${receiptRevision}; ${receiptStore}`);
  } catch (error) {
    if (receiptDir) throw error;
    // Recording is a side effect of a plain run; it cannot change its verdict.
    console.warn(`WARNING: suite receipts not recorded: ${error.message}`);
  }
}

async function runAll() {
  receiptStore = receiptPlan();
  if (receiptStore) {
    receiptRevision = git('rev-parse', '--verify', 'HEAD');
    snapshots = suiteInputSnapshots(root, receiptRevision, originalSuites);
  }
  if (receiptStore && receiptDir) {
    const reused = findSuiteReceipts(receiptStore, root, receiptRevision, snapshots);
    remoteResults.push(...reused.values());
    for (const row of reused.values()) printResult(row, row.place);
    suites = suites.filter(suite => !reused.has(suite.name));
  }
  if (chosenOn === 'devbox' && suites.length) {
    remoteHead = receiptRevision ?? git('rev-parse', '--verify', 'HEAD');
    const places = [['devbox', suites.filter(suite => placeOf(suite.name) === 'devbox')],
      ...['shared', 'simulator'].map(mode => ['mini2', suites.filter(suite =>
        placeOf(suite.name) === 'mini2' && (suite.mini2Mode ?? 'shared') === mode), mode])];
    // The placements use different machines. In fail-fast mode a failure stops
    // every wave that has not started; a running command still finishes.
    const batches = await Promise.allSettled(places.filter(([, batch]) => batch.length)
      .map(([place, batch, mode]) => runRemote(place, batch, mode)));
    suites = [];
    for (const batch of batches) {
      if (batch.status === 'rejected') throw batch.reason;
      remoteResults.push(...batch.value.finished);
      suites.push(...batch.value.fallback);
    }
  }
  let claimed = false, claimId;
  const suiteCost = profile => ['--profile', profile, '--cores', '1', '--mem-gib',
    suiteMemoryGiB(memoryHistory, 'local', [...suites.map(suite => suite.name), ...remoteResults.filter(row => !row.pass).map(row => row.file)])];
  const capacity = profile => {
    const result = spawnSync(res, ['pool-capacity', 'local', ...suiteCost(profile)], { encoding: 'utf8' });
    if (result.error || result.status !== 0) return { result, row: null };
    try { return { result, row: Object.values(JSON.parse(result.stdout))[0] ?? null }; }
    catch { return { result, row: null }; }
  };
  const shardFailures = strictRemote ? [] : remoteResults.filter(isFailure);
  // A Darwin-only remainder is a small check, not a full Linux fixture batch.
  // Keep measured memory admission on main fallback.
  const claimProfile = chosenOn === 'devbox' && [...suites, ...shardFailures].every(suite => suiteTarget(suite.name ?? suite.file) === 'mini2') ? 'light' : 'medium';
  const darwinFallback = chosenOn === 'devbox' && [...suites, ...shardFailures].some(suite => suiteTarget(suite.name ?? suite.file) === 'mini2');
  if ((fullRun || darwinFallback) && (suites.length || shardFailures.length)) {
    if (noClaim) {
      const reason = process.env.SUITE_NO_CLAIM_REASON?.trim();
      if (!process.stdin.isTTY && !reason) throw Error('--no-claim is refused without a TTY unless SUITE_NO_CLAIM_REASON is set');
      console.log(`suite claim bypassed: reason=${reason || 'interactive operator override'}`);
    } else {
      const before = capacity(claimProfile);
      if (!before.row) {
        throw Error('res admission unavailable; refusing full suite without a memory guard');
      } else if (!['headroom', 'load'].includes(before.row.gate)) {
        throw Error(`res admission closed (${before.row.gate}${before.row.reason ? ': ' + before.row.reason : ''}); refusing full suite without a memory guard`);
      } else {
        const ahead = Number(before.row.held ?? 0);
        console.log(`waiting for a suite slot: ${Number.isFinite(ahead) ? ahead : 0} ahead`);
        const holder = `suite-${process.pid}-${Date.now()}`;
        const acquired = await broker.run(res, ['wait-lane', '--by', holder, '--project', 'project-orchestrator', '--task', 'full-suite', '--for', 'full project-orchestrator fixture suite', '--timeout', claimTimeout, ...suiteCost(claimProfile), '--wrapper', '--pid', String(process.pid)],
          { cwd: root }, { claimHolder: holder });
        signal.throwIfAborted();
        const lane = acquired.stdout?.match(/^lane=(.+)$/m)?.[1];
        if (acquired.status === 0 && lane) {
          claimed = true;
          claimId = lane;
          console.log(`suite slot: ${lane}`);
        } else {
          const after = capacity(claimProfile);
          const verdict = acquired.stderr?.split('\n').findLast(line => /^res local: (?:local admission busy|METRICS_UNAVAILABLE|invalid-config): /.test(line));
          throw Error(`suite slot refused (${verdict ?? after.row?.gate ?? 'unknown'}; timeout ${claimTimeout} min); refusing unguarded fallback`);
        }
      }
    }
  }
  if (!remoteChild && suites.length && !claimed && process.env.KIT_WORKER_HYGIENE === '1'
      && !heavyCommandAllowed('kit test runner')) return 75;
  const runSuite = async (suite, cwd = root) => {
    signal.throwIfAborted();
    const whole = suite.partOf ?? suite.name; // a part keeps the limit of its suite
    const timeout = suite.timeout ?? (whole === resName || (suite.overrides && !suite.partOf) ? RES_TEST_BUDGET_MS
      : whole === 'devbox-run-scenarios.mjs' ? 3600000 : 300000);
    const started = performance.now();
    const directory = concurrent ? fs.mkdtempSync(path.join(tmp, 's-')) : tmp;
    const measureArgs = ['-B', path.join(root, 'scripts/lib/suite-measure.py'), suite.exe, ...suite.args];
    const command = guardedSuiteCommand('python3', measureArgs, { name: suite.name, timeout });
    const options = { cwd, env: { ...fixtureEnv(directory), ...(claimId && { RES_CLAIM_ID: claimId }), ...suite.overrides }, encoding: 'utf8', timeout: command.timeout, maxBuffer: 16 * 2 ** 20 };
    const r = !remoteChild || claimed ? await broker.run(command.exe, command.args, options, { guarded: command.args !== measureArgs })
      : await execute(command.exe, command.args, { ...options, signal, killSignal: 'SIGTERM' });
    signal.throwIfAborted();
    const output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? '\n' + r.error.message : ''}`;
    const log = path.join(directory, `${suite.name.replaceAll('/', '-')}.log`);
    fs.writeFileSync(log, output, { mode: 0o600 });
    redactLogFile(log, { force: true });
    const usage = [...(r.stdout ?? '').matchAll(/^SUITE_USAGE_JSON=(.+)$/gm)].at(-1);
    let peakRssBytes, cpuCores;
    try { ({ peakRssBytes, cpuCores } = JSON.parse(usage?.[1])); } catch { /* Failed setup has no measurement. */ }
    return { file: suite.name, peakRssBytes, cpuCores, pass: r.status === 0 && !r.error, exit: r.status, error: r.error?.code ?? null,
      durationSec: (performance.now() - started) / 1000, log };
  };
  const parallelism = process.env.SUITE_REMOTE_CHILD && ['devbox','mini2'].includes(location)
    ? requestedParallel ?? 1 : 1;
  const concurrent = parallelism > 1;
  const results = [...remoteResults];
  if (shardFailures.length) {
    // Use a detached checkout so edits or a branch switch during the shard run
    // cannot change the code run by a local retry.
    const retryTree = path.join(tmp, 'shard-retry');
    git('worktree', 'add', '--quiet', '--detach', retryTree, remoteHead);
    try {
      for (const shard of shardFailures) {
        const suite = originalSuites.find(suite => suite.name === shard.file);
        const retry = await runSuite(suite, retryTree);
        const status = retry.pass ? 'FLAKY-SHARD' : 'FAIL';
        results[results.indexOf(shard)] = { ...retry, place: location, status, shard };
        printResult(retry, shard.place, status);
      }
    } finally {
      git('worktree', 'remove', '--force', retryTree);
    }
  }
  const writeResults = writeReport = () => {
    fs.writeFileSync(path.join(tmp, 'results.json'), JSON.stringify(results, null, 2) + '\n');
    if (report) fs.writeFileSync(report, JSON.stringify({ platform: process.platform, node: process.version, revision: receiptRevision ?? (fixtureClock ? remoteHead : undefined), ...(fixtureClock ? { fixtureClock } : {}), results }, null, 2) + '\n', { mode: 0o600 });
  };
  let failed = results.filter(isFailure).length;
  saveSuiteUsage(memoryHistory, location, results.filter(row => row.place === location));
  writeResults();
  const record = result => {
    result.place = location;
    saveSuiteUsage(memoryHistory, location, [result]);
    results.push(result);
    if (isFailure(result)) failed++;
    writeResults();
    printResult(result, location);
  };
  if (concurrent) {
    const byName = new Map(suites.map(suite => [suite.name, suite]));
    const queue = ordered([...byName.keys()]);
    let next = 0;
    const worker = async () => {
      while (next < queue.length && failed < failureLimit) record(await runSuite(byName.get(queue[next++])));
    };
    await Promise.all(Array.from({ length: Math.min(parallelism, queue.length) }, worker));
  } else {
    for (const suite of suites) {
      if (failed >= failureLimit) break;
      record(await runSuite(suite));
    }
  }
  for (const suite of suites) if (!results.some(row => row.file === suite.name)) record(notRunResult(suite.name, location));
  // The strict transport redactor scans receipt lines, too. Hex avoids
  // accidental credential words that can appear in an opaque base64 payload.
  if (process.env.SUITE_RESULT_STDOUT) console.log(`SUITE_RESULT_JSON=0x${Buffer.from(JSON.stringify(results)).toString('hex')}`);
  const flaky = results.filter(result => result.status === 'FLAKY-SHARD').length;
  const notRun = results.filter(row => row.status === 'NOT RUN');
  const unavailable = results.filter(row => row.status === infraStatus).length;
  const reusedCount = results.filter(row => row.status === 'REUSED').length;
  if (!process.env.SUITE_REMOTE_CHILD) {
    console.log(`Full suite: ${results.filter(row => row.pass).length}/${originalSuites.length} passed; attempted=${results.length - notRun.length - unavailable - reusedCount}${unavailable ? `; infra-retryable=${unavailable}` : ''}${reusedCount ? `; reused=${reusedCount}` : ''}${flaky ? `; FLAKY-SHARD=${flaky}` : ''}; fixture logs: ${tmp}`);
    if (notRun.length) console.log(`${failed ? 'FAIL' : 'PASS'} with NOT RUN: ${notRun.map(row => row.file).join(', ')}`);
  }
  finalRows = results;
  if (snapshots) receiptRows = results;
  return failed ? 1 : unavailable ? 75 : 0;
}

// The broker could not confirm that a remote place is clean. Withdraw the
// passes of that place only; without a full list of places, withdraw them all.
function withdrawUnclean() {
  if (!finalRows) return;
  let unclean = null;
  try {
    const places = JSON.parse(fs.readFileSync(path.join(tmp, 'cleanup-status.json'), 'utf8')).filter(row => row.clean !== true).map(row => row.place);
    if (places.length && places.every(place => ['devbox', 'mini2'].includes(place))) unclean = new Set(places);
  } catch { /* No usable list. */ }
  for (const [index, row] of finalRows.entries())
    if (row.pass && row.status !== 'REUSED' && (!unclean || unclean.has(row.place))) finalRows[index] = unconfirmedRow(row);
  writeReport();
  if (finalRows.some(row => row.pass && row.status !== 'REUSED')) recordReceipts();
}

try {
  process.exitCode = await runAll();
} catch (error) {
  if (!signal.aborted) throw error;
  process.exitCode = signal.reason.exitCode;
  console.error(`suite run cancelled: ${signal.reason.message}; evidence: ${tmp}`);
} finally {
  try {
    try { await broker.close(); }
    catch (error) { withdrawUnclean(); throw error; }
    recordReceipts();
  }
  catch (error) {
    console.error(error.message);
    process.exitCode = 70;
  } finally {
    if (signal.aborted) process.exitCode = signal.reason.exitCode;
    dispose();
  }
}
