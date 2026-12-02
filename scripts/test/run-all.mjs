#!/usr/bin/env node
// Full fixture suite. Isolate account state and keep delivery logs outside the skill.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RES_TEST_BUDGET_MS } from '../res/test/run.mjs';
import { redactLogFile } from '../lib/log-redaction.mjs';
import { suiteTarget, mini2SuiteSource } from '../lib/suite-placement.mjs';
const base = path.dirname(fileURLToPath(import.meta.url)), root = path.dirname(path.dirname(base));
const args = process.argv.slice(2), listFailing = args.includes('--list-failing'), stopOnFailure = args.includes('--stop-on-failure');
const noClaim = args.includes('--no-claim');
const filesAt = args.indexOf('--files'), selected = filesAt < 0 ? null : args[filesAt + 1]?.split(',');
const reportAt = args.indexOf('--report'), report = reportAt < 0 ? null : args[reportAt + 1];
const onAt = args.indexOf('--on'), onArg = onAt < 0 ? null : args[onAt + 1];
if (filesAt >= 0 && (!selected?.length || selected.some(name => !name))) throw Error('--files needs comma-separated suite names');
if (reportAt >= 0 && (!report || report.startsWith('--'))) throw Error('--report needs a new JSON file');
if (report && fs.existsSync(report)) throw Error('--report refuses to overwrite an existing file');
if (onAt >= 0 && !['local', 'devbox'].includes(onArg)) throw Error('--on needs local or devbox');
if (args.some((arg, index) => !['--list-failing', '--stop-on-failure', '--no-claim', '--files', '--report', '--on'].includes(arg) && ![filesAt, reportAt, onAt].some(at => at >= 0 && index === at + 1))) throw Error('usage: run-all.mjs [--list-failing] [--stop-on-failure] [--no-claim] [--on local|devbox] [--files NAME,...] [--report FILE]');
if (report) fs.mkdirSync(path.dirname(path.resolve(report)), { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'project-orchestrator-tests-'));
const home = path.join(tmp, 'fixture-home'); fs.mkdirSync(home, { recursive: true });
const env = { ...process.env, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, PYTHONDONTWRITEBYTECODE: '1',
  PATH: [process.env.PATH, ...(process.platform === 'darwin' ? ['/usr/sbin', '/sbin'] : [])].filter(Boolean).join(path.delimiter),
  RULES_SHARED: path.join(home, '.claude/orchestrator/_shared'), ORCHESTRATOR_OWNER: '' };
// Clear caller overrides rather than inventing a new default route-log name:
// suites must be able to exercise their own RULES_SHARED defaults.
for (const key of Object.keys(env)) if (key.startsWith('CODEX_WORKER_') || ['CODEX_THREAD_ID', 'TRAECLI_THREAD_ID', 'CODEX_HOME', 'CODEX_HUB', 'RULES_DIGEST',
  'CODEX_ACCOUNTS', 'QUOTA_CACHE', 'ROUTE_LOG_FILE', 'QUOTA_LOG_FILE', 'RESOURCE_LOG_FILE', 'RULES_LEDGER_ROOT', 'TRAE_SESSIONS_DIR'].includes(key)) delete env[key];
// Helper/fixture CLI modules are not suites (some intentionally require args).
let suites = fs.readdirSync(base).filter(f => f.endsWith('-scenarios.mjs') || f === 'pipeline-invariants.mjs').sort().map((f) => ({ name: f, exe: process.execPath, args: [path.join('scripts', 'test', f)] }));
// pipeline-invariants.mjs is intentionally auto-discovered with the other suites.
// Fail visibly if a partial checkout accidentally omits the pure pipeline tests.
if (!suites.some((s) => s.name === 'pipeline-invariants.mjs')) throw Error('pipeline invariant suite is missing');
suites.push({ name: 'cleanup-python', exe: 'python3', args: ['-B', '-m', 'unittest', 'discover', '-s', 'scripts/resource-cleanup', '-p', 'test*.py', '-v'] });
if (selected) {
  for (const name of selected) if (!suites.some(suite => suite.name === name)) throw Error(`unknown suite: ${name}`);
  suites = suites.filter(suite => selected.includes(suite.name));
}
const fullRun = !selected || selected.length > 8;
const explicitOn = onArg || process.env.SUITE_ON;
if (explicitOn && !['local', 'devbox'].includes(explicitOn)) throw Error('SUITE_ON must be local or devbox');
const location = process.env.SUITE_LOCATION || 'local';
const originalSuites = suites;
let remoteResults = [];
let remoteHead;
const git = (...args) => {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw Error('suite git ' + args[0] + ' failed: ' + (result.error?.message || result.stderr.trim()));
  return result.stdout.trim();
};
const chosenOn = process.env.SUITE_REMOTE_CHILD ? 'local' : (explicitOn || (fullRun ? 'devbox' : 'local'));
const claimTimeout = process.env.SUITE_CLAIM_TIMEOUT_MIN || '20';
if (!/^\d+(?:\.\d+)?$/.test(claimTimeout)) throw Error('SUITE_CLAIM_TIMEOUT_MIN must be a non-negative number of minutes');
const printResult = (result, place, status = result.pass ? 'PASS' : 'FAIL') => {
  console.log(`${status} [${place}] ${result.file}: duration=${result.durationSec.toFixed(3)}s exit=${result.exit ?? 'unknown'}${result.error ? ' ' + result.error : ''}`);
  if (!result.pass && !listFailing) console.log(fs.readFileSync(result.log, 'utf8').slice(-6000));
};
if (chosenOn === 'devbox' && suites.length) {
  remoteHead = git('rev-parse', '--verify', 'HEAD');
  const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
  const localSuites = [];
  for (const place of ['devbox', 'mini2']) {
    const remoteSuites = suites.filter(suite => suiteTarget(suite.name) === place);
    if (!remoteSuites.length) continue;
    // Shard failures remain provisional until the pinned local retries finish.
    const remoteArgs = ['scripts/test/run-all.mjs', '--on', 'local', '--no-claim', '--files', remoteSuites.map(suite => suite.name).join(',')];
    if (listFailing) remoteArgs.push('--list-failing');
    const command = `SUITE_REMOTE_CHILD=1 SUITE_LOCATION=${place} SUITE_RESULT_STDOUT=1 SUITE_NO_CLAIM_REASON=${quote(place + ' lease owns remote resources')} ${['node', ...remoteArgs].map(quote).join(' ')}`;
    const out = path.join(tmp, place + '-run');
    let run, output;
    try {
      let transportArgs;
      if (place === 'devbox') {
        const bin = process.env.SUITE_DEVBOX_RUN_BIN || path.join(root, 'scripts/devbox-run.mjs');
        transportArgs = [bin, '--project', 'project-orchestrator', '--task', 'full-suite', '--repo', root, '--ref', remoteHead,
          '--pool', 'devbox-cn', '--need', 'node', '--cores', '1', '--mem-gib', '2', '--disk-gib', '2', '--out', out,
          '--timeout', '120', '--queue-timeout', '30', '--watch-pid', String(process.pid), '--', command];
      } else {
        const source = await mini2SuiteSource(root, remoteHead, path.join(tmp, 'mini2-source'));
        const bin = process.env.SUITE_MINI2_RUN_BIN || path.join(root, 'scripts/mini2-run.mjs');
        transportArgs = [bin, '--project', 'project-orchestrator', '--task', 'full-suite', '--by', `suite-mini2-${process.pid}-${Date.now()}`,
          '--repo', source.repo, '--ref', source.ref, '--allowlist', source.allowlist, '--out', out,
          '--profile', 'light', '--need', 'cmake-native', '--cores', '1', '--mem-gib', '2', '--disk-gib', '2',
          '--timeout', '120', '--claim-timeout', String(Math.min(120, Number(claimTimeout))), '--watch-pid', String(process.pid), '--', command];
      }
      run = spawnSync(process.execPath, transportArgs, { cwd: root, env: process.env, encoding: 'utf8', timeout: 3 * 60 * 60 * 1000, maxBuffer: 32 * 2 ** 20 });
      output = run.stdout ?? '';
      const log = path.join(out, 'build.log');
      if (place === 'mini2' && fs.existsSync(log)) {
        redactLogFile(log, { force: true });
        output += fs.readFileSync(log, 'utf8');
      }
    } catch (error) {
      run = { error, status: null };
      output = '';
    }
    const marker = output.match(/^SUITE_RESULT_JSON=([A-Za-z0-9+/=]+)$/m)?.[1];
    let shardResults = [];
    if (marker) {
      shardResults = JSON.parse(Buffer.from(marker, 'base64').toString('utf8'));
      const expected = new Set(remoteSuites.map(suite => suite.name));
      if (!Array.isArray(shardResults) ||
          shardResults.some(result => typeof result?.pass !== 'boolean' || !Number.isFinite(result.durationSec) || result.durationSec < 0 ||
            (result.exit !== null && !Number.isInteger(result.exit)) || (result.error !== null && !/^[A-Z_]+$/.test(result.error)) || !expected.delete(result.file)) ||
          expected.size) throw Error(`${place} suite returned duplicate, invalid or incomplete results`);
      if (run.status !== 0 && shardResults.every(result => result.pass)) throw Error(`${place} suite transport failed after passing results (exit ${run.status})`);
      remoteResults.push(...shardResults.map(result => ({ ...result, place })));
    }
    process.stdout.write(output.split('\n').filter(line => !line.startsWith('SUITE_RESULT_JSON=') &&
      !shardResults.some(result => line.startsWith(`${result.pass ? 'PASS' : 'FAIL'} [${place}] ` + result.file + ':'))).join('\n'));
    // The strict transport masker may hide PASS lines. Render only validated,
    // expected suite names and numeric verdict fields, never untrusted log text.
    for (const result of shardResults.filter(result => result.pass)) printResult(result, place);
    process.stderr.write(run.stderr ?? '');
    if (!marker) {
      if (explicitOn === 'devbox') throw Error(`${place} suite run failed before returning results (${run.error?.message || `exit ${run.status}`})`);
      console.warn(`WARNING: ${place} suite unavailable; falling back to local (${run.error?.message || `exit ${run.status}`})`);
      localSuites.push(...remoteSuites);
    }
  }
  suites = localSuites;
}
const res = process.env.SUITE_RES_BIN || path.join(root, 'scripts/res/res');
let claim = null;
const releaseClaim = () => {
  if (!claim) return;
  const owned = claim; claim = null;
  const released = spawnSync(res, ['return', owned.lane, '--by', owned.holder, '--note', 'full suite finished'], { encoding: 'utf8' });
  if (released.status !== 0) process.stderr.write(`WARNING: could not return suite slot ${owned.lane}: ${(released.stderr || released.error?.message || `exit ${released.status}`).trim()}\n`);
};
const capacity = () => {
  const result = spawnSync(res, ['pool-capacity', 'local'], { encoding: 'utf8' });
  if (result.error || result.status !== 0) return { result, row: null };
  try { return { result, row: Object.values(JSON.parse(result.stdout))[0] ?? null }; }
  catch { return { result, row: null }; }
};
const shardFailures = remoteResults.filter(result => !result.pass);
// A Darwin-only remainder is a small check, not a full Linux fixture batch.
// Keep a 2 GiB reservation and the same admission/memory guard on main fallback.
const claimProfile = chosenOn === 'devbox' && [...suites, ...shardFailures].every(suite => suiteTarget(suite.name ?? suite.file) === 'mini2') ? 'light' : 'medium';
const darwinFallback = chosenOn === 'devbox' && [...suites, ...shardFailures].some(suite => suiteTarget(suite.name ?? suite.file) === 'mini2');
if ((fullRun || darwinFallback) && (suites.length || shardFailures.length)) {
  if (noClaim) {
    const reason = process.env.SUITE_NO_CLAIM_REASON?.trim();
    if (!process.stdin.isTTY && !reason) throw Error('--no-claim is refused without a TTY unless SUITE_NO_CLAIM_REASON is set');
    console.log(`suite claim bypassed: reason=${reason || 'interactive operator override'}`);
  } else {
    const before = capacity();
    if (!before.row) {
      throw Error('res admission unavailable; refusing full suite without a memory guard');
    } else if (!['headroom', 'load'].includes(before.row.gate)) {
      throw Error(`res admission closed (${before.row.gate}); refusing full suite without a memory guard`);
    } else {
      const ahead = Number(before.row?.claims ?? before.row?.held ?? 0);
      console.log(`waiting for a suite slot: ${Number.isFinite(ahead) ? ahead : 0} ahead`);
      const holder = `suite-${process.pid}-${Date.now()}`;
      const acquired = spawnSync(res, ['wait-lane', '--by', holder, '--project', 'project-orchestrator', '--task', 'full-suite', '--for', 'full project-orchestrator fixture suite', '--timeout', claimTimeout, '--profile', claimProfile, '--cores', '1', '--mem-gib', '2', '--wrapper', '--pid', String(process.pid)], { encoding: 'utf8' });
      const lane = acquired.stdout?.match(/^lane=(.+)$/m)?.[1];
      if (acquired.status === 0 && lane) {
        claim = { lane, holder };
        console.log(`suite slot: ${lane}`);
        process.once('exit', releaseClaim);
        for (const [signal, code] of [['SIGINT', 130], ['SIGHUP', 129], ['SIGTERM', 143]]) process.once(signal, () => { releaseClaim(); process.exit(code); });
      } else {
        const after = capacity();
        throw Error(`suite slot unavailable after ${claimTimeout} minutes (${after.row?.gate ?? 'unknown'}); refusing unguarded fallback`);
      }
    }
  }
}
const runSuite = (suite, cwd = root) => {
  // Six res suites run sequentially, including v1.5 fairness, the build/signal matrix and real backoff.
  // The runner file includes all sixteen selector groups. Keep its individual
  // fixture watchdogs unchanged; macOS process startup makes the full set longer.
  const timeout = suite.name === 'res-scenarios.mjs' ? RES_TEST_BUDGET_MS
    : suite.name === 'devbox-run-scenarios.mjs' ? 3600000 : 300000;
  const started = performance.now();
  const r = spawnSync(suite.exe, suite.args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 16 * 2 ** 20 });
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? '\n' + r.error.message : ''}`;
  const log = path.join(tmp, `${suite.name}.log`);
  fs.writeFileSync(log, output, { mode: 0o600 });
  redactLogFile(log, { force: true });
  return { file: suite.name, pass: r.status === 0 && !r.error, exit: r.status, error: r.error?.code ?? null,
    durationSec: (performance.now() - started) / 1000, log };
};
const results = [...remoteResults];
if (shardFailures.length) {
  // Use a detached checkout so edits or a branch switch during the shard run
  // cannot change the code run by a local retry.
  const retryTree = path.join(tmp, 'shard-retry');
  git('worktree', 'add', '--quiet', '--detach', retryTree, remoteHead);
  try {
    for (const shard of shardFailures) {
      const suite = originalSuites.find(suite => suite.name === shard.file);
      const retry = runSuite(suite, retryTree);
      const status = retry.pass ? 'FLAKY-SHARD' : 'FAIL';
      results[results.indexOf(shard)] = { ...retry, place: location, status, shard };
      printResult(retry, shard.place, status);
    }
  } finally {
    git('worktree', 'remove', '--force', retryTree);
  }
}
const writeResults = () => {
  fs.writeFileSync(path.join(tmp, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  if (report) fs.writeFileSync(report, JSON.stringify({ platform: process.platform, node: process.version, results }, null, 2) + '\n', { mode: 0o600 });
};
let failed = results.filter(result => !result.pass).length;
if (results.length) writeResults();
for (const suite of suites) {
  if (failed && stopOnFailure) break;
  const result = runSuite(suite);
  result.place = location;
  results.push(result);
  if (!result.pass) failed++;
  writeResults();
  printResult(result, location);
}
if (process.env.SUITE_RESULT_STDOUT) console.log(`SUITE_RESULT_JSON=${Buffer.from(JSON.stringify(results)).toString('base64')}`);
const flaky = results.filter(result => result.status === 'FLAKY-SHARD').length;
if (!process.env.SUITE_REMOTE_CHILD) console.log(`Full suite: ${results.length - failed}/${originalSuites.length} passed; attempted=${results.length}${flaky ? `; FLAKY-SHARD=${flaky}` : ''}; fixture logs: ${tmp}`);
process.exitCode = failed ? 1 : 0;
