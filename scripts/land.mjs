#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { git, gitRun, ancestor, pushLandingMain } from './lib/landing-git.mjs';
import { prePushHook } from './lib/tool-guard-git.mjs';
import { landedTaskCheck, recordLandingPublication } from './lib/landing-equivalence.mjs';
import { currentRelease, prepareRelease, activateRelease, installation } from './lib/kit-releases.mjs';
import { reconcileHubDispatch } from './lib/hub-dispatch.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { isMain } from './lib/is-main.mjs';
import { acquireLock, replaceRegularFile, withLock } from './lib/shared-file.mjs';
import { acquireCheckoutUpdateLock, landingHoldFile } from './skill-autoupdate.mjs';
import { disposeWorkerTask } from './lib/worker-disposition.mjs';
import { parseOptions, publicId } from './lib/task-storage.mjs';
import { devboxSuitePlan, openSuiteHosts } from './lib/suite-placement.mjs';
import { candidateSuites } from './lib/suite-candidate.mjs';
import { suiteCpuProfile, suiteMemoryGiB } from './lib/suite-memory.mjs';
import { RES_SUITE_TIMEOUTS } from './res/test/run.mjs';
import { confirmsUsage, resReadbacks, smokeEntries } from './lib/landing-smoke.mjs';
import { runLandingGate, suiteCancellation } from './lib/suite-lifecycle.mjs';
import { suiteInputSnapshots, findSuiteReceipts, lastRecordedPass, saveSuiteReceipts, saveSuiteFailures, passingRemoteRow } from './lib/suite-receipts.mjs';
import { processIdentityActive } from './lib/process-identity.mjs';
import { landingChainFile, followLandingChain, ownLandingChain, watchLandingChain } from './lib/landing-chain.mjs';
import { registerLanding, claimLandingBatch, finishLandingBatch, isolateLandingBatch,
  landingBatchWarnings, markLandingBatchGating, landingTurn, markLandingPublication } from './lib/landing-batch.mjs';

import { landingPriority, landingFailure, landingFlake, landingMainRed } from './lib/landing-notices.mjs';
import { readBriefContract } from './lib/launch-contract.mjs';
import { readRecords } from './lib/global-rules.mjs';
import { reviewField } from './lib/review-contract.mjs';
import { reviewLaunchHistory, validReviewScope } from './lib/review-policy-data.mjs';
import { checkReviewGrowth } from './lib/review-growth.mjs';

const usage = `Usage: land.mjs --task DIR [--commit SHA] [--suites NAME,... | --changed | --all]
       land.mjs --ready [--tasks A,B,C] [--commit TASK=SHA ...]
       land.mjs --tasks A,B,C [--commit TASK=SHA ...]
       land.mjs --preflight [--task DIR] [--commit SHA] [--priority]
       [--message TEXT] [--project SLUG] [--review-scope FEATURE] [--rules-push] [--no-switch] [--reload-hubs] [--dry-run]
       [--explain-failures | --no-explain-failures]
       [--keep-going] [--accept-not-run NAME,...] [--retry] [--priority]
Runs the kit landing flow against origin/main; the default gate is --changed.
Failed suites are compared in isolation on clean main by default.
Use run-all.mjs --list-suites to list names. SWITCH automatically reconciles hub dispatch without restarting running turns. --reload-hubs is a compatibility alias.`;
const mainRef = 'refs/remotes/origin/main';
const fetchMain = ['fetch', '--quiet', '--no-tags', 'origin', `refs/heads/main:${mainRef}`];
const result = (step, state, detail = '') => console.log(`${step} ${state}${detail ? ` ${detail}` : ''}`);
const credentialLine = /storePassword|keyPassword|password|passwd|secret|token|api_?Key|access_?Key|credential|auth|key|账号密码|密码|口令|密钥|令牌/i;
const masked = line => { const match = line.match(credentialLine); return match ? `[MASKED LINE: ${match[0]}]` : line; };

const paths = output => output.split('\0').filter(Boolean);
const head = (cwd, rev = 'HEAD') => git(cwd, 'rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`);
const delta = (cwd, before, after) => paths(git(cwd, 'diff', '--name-only', '-z', '--no-renames', before, after, '--'));
function resolveTask(task) {
  const dir = fs.realpathSync(task);
  const repo = candidate => {
    const r = gitRun(candidate, ['rev-parse', '--show-toplevel']);
    return r.status === 0 && fs.realpathSync(r.stdout.trim()) === candidate;
  };
  if (repo(dir)) {
    const components = dir.split(path.sep);
    const tasks = components.lastIndexOf('tasks');
    const fromTaskRoot = tasks > 0 ? components[tasks + 1] : null;
    return { tree: dir, task: fromTaskRoot ?? (path.basename(dir) === 'worktree' ? path.basename(path.dirname(dir)) : path.basename(dir)) };
  }
  const candidates = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory())
    .map(e => path.join(dir, e.name)).filter(repo);
  const tree = candidates.find(p => path.basename(p) === 'worktree') ?? (candidates.length === 1 ? candidates[0] : null);
  if (!tree) throw Error(`pass one task worktree directly; found ${candidates.length} in ${dir}`);
  return { tree, task: path.basename(dir) };
}

export function resolveLandingTasks(opts, { shared, live }) {
  const tasksRoot = path.join(shared, 'tasks');
  const automatic = opts.ready && !opts.tasks && !opts.entries;
  if (automatic && !opts['dry-run']) git(live, ...fetchMain);
  const requested = opts.entries ?? (opts.task ? [{ task: opts.task, commit: opts.commit }] :
    (opts.tasks ? opts.tasks.split(',') : (fs.existsSync(tasksRoot) ? fs.readdirSync(tasksRoot, { withFileTypes: true }) : [])
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort())
      .map(task => ({ task: path.isAbsolute(task) ? task : path.join(tasksRoot, task) })));
  const commits = new Map();
  if (!opts.task && opts.commit) for (const pair of opts.commit.split(',')) {
    const match = /^([^=,]+)=([a-f\d]{4,64})$/i.exec(pair);
    if (!match || commits.has(match[1])) throw Error('batch --commit needs unique TASK=SHA entries');
    commits.set(match[1], match[2]);
  }
  const main = automatic ? head(live, mainRef) : null;
  const origin = automatic ? git(live, 'remote', 'get-url', 'origin') : null;
  const alreadyLanded = automatic ? landedTaskCheck({ live, main, shared }) : null;
  const liveRoot = git(live, 'rev-parse', '--show-toplevel');
  const entries = [], used = new Set();
  for (const request of requested) {
    if (automatic) {
      const report = path.join(request.task, 'report.md');
      if (!fs.existsSync(report) || fs.readFileSync(report, 'utf8').split(/\r?\n/, 1)[0] !== 'DONE') continue;
    }
    let resolved;
    try { resolved = resolveTask(request.task); }
    catch (error) { if (automatic) continue; throw error; }
    const { tree, task } = resolved;
    if (tree === live || tree === liveRoot) throw Error('task cannot be the live kit checkout');
    if (automatic && gitRun(tree, ['remote', 'get-url', 'origin']).stdout.trim() !== origin) continue;
    const commit = request.commit ?? commits.get(task) ?? commits.get(request.task) ?? 'HEAD';
    const sha = head(tree, commit);
    if (!ancestor(tree, sha, head(tree))) throw Error('--commit is not in the task worktree HEAD history');
    const project = publicId(opts.project ?? 'orchestrator', 'project');
    const taskId = publicId(task, 'task');
    if (alreadyLanded) {
      const reason = alreadyLanded({ tree, sha, project, taskId });
      if (reason) {
        if (opts['dry-run']) console.log(`SKIP ${taskId}: ${reason}`);
        commits.delete(task); commits.delete(request.task);
        continue;
      }
    }
    if (used.has(task)) throw Error(`duplicate task ${task}`);
    used.add(task);
    const message = opts.message ?? git(tree, 'show', '-s', '--format=%s', sha);
    entries.push({ tree, sha, taskId, project, message, taskDir: fs.realpathSync(request.task) });
    commits.delete(task); commits.delete(request.task);
  }
  if (commits.size) throw Error(`--commit names unselected tasks: ${[...commits.keys()].join(', ')}`);
  return entries.sort((a, b) => a.taskId.localeCompare(b.taskId));
}

function cloneForLanding(source, target, useHooks) {
  const origin = git(source, 'remote', 'get-url', 'origin');
  const push = git(source, 'remote', 'get-url', '--push', 'origin');
  const url = value => /^(?:\/|[\w+.-]+:\/\/|[^/]+:)/.test(value) ? value : path.resolve(source, value);
  git(path.dirname(target), 'clone', '--quiet', '--shared', '--no-checkout', '--no-tags', source, target);
  git(target, 'remote', 'set-url', 'origin', url(origin));
  git(target, 'remote', 'set-url', '--push', 'origin', url(push));
  // The clone initially points origin/main at the local source, not the real origin.
  git(target, 'update-ref', '-d', mainRef);
  git(target, 'config', '--local', 'core.hooksPath', useHooks);
  // Worktree-local identities in the source repo are not picked up by clone.
  for (const setting of ['user.name', 'user.email']) {
    const value = gitRun(source, ['config', '--get', setting]);
    if (value.status === 0) git(target, 'config', '--local', setting, value.stdout.trim());
  }
  git(target, ...fetchMain);
  return head(target, mainRef);
}

function installPushGuard(root, shared) {
  fs.mkdirSync(root, { mode: 0o700 });
  const adapter = fileURLToPath(new URL('./hooks/tool-guard.mjs', import.meta.url));
  fs.writeFileSync(path.join(root, 'pre-push'), prePushHook(adapter, { shared }), { mode: 0o755, flag: 'wx' });
}

function integrate(integration, base, sha) {
  git(integration, 'checkout', '--quiet', '--no-overwrite-ignore', '--detach', base);
  const merge = gitRun(integration, ['merge', '--no-edit', '--no-autostash', sha]);
  if (merge.status !== 0) {
    const conflicts = paths(git(integration, 'diff', '--name-only', '--diff-filter=U', '-z'));
    if (conflicts.length) throw Object.assign(Error(`CONFLICT ${conflicts.join(', ')}; inspect ${integration}`), { code: 'BATCH_CONFLICT' });
    throw Error(`merge failed (exit ${merge.status}); inspect ${integration}`);
  }
  return head(integration);
}

function auditAssertions(integration, base, tip) {
  const diff = git(integration, 'diff', '--no-ext-diff', '--unified=0', base, tip, '--', 'scripts/test', 'scripts/res/test');
  const lines = [];
  let file = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('--- a/')) file = line.slice(6);
    if (/^-(?!-).*\b(?:assert\b|assert[A-Z_]|\bcheck\s*\(|\bok\s*\(|expect\s*\()/.test(line)) lines.push(`${file}: ${masked(line)}`);
  }
  result('ASSERTIONS', 'INFO', `${lines.length} removed or potentially weakened line(s)`);
  for (const line of lines) console.log(line);
}

async function executeGate(source, args, env, signal) {
  // A legacy pin still runs its own suites and remote fixture entry point,
  // but its local coordinator must not be able to strand those transports.
  const legacy = fs.existsSync(path.join(source, 'scripts/devbox-run.mjs')) &&
    !fs.existsSync(path.join(source, 'scripts/lib/suite-lifecycle.mjs'));
  const file = legacy ? new URL('./test/run-all.mjs', import.meta.url) : path.join(source, 'scripts/test/run-all.mjs');
  return runLandingGate(file, args, { cwd: source, env: { ...env, SUITE_GATE_SOURCE: legacy ? source : '' } }, signal);
}

function gatePlanArgs(live, names, suiteTarget) {
  const memoryHistory = path.join(process.env.RULES_SHARED || path.join(os.homedir(), '.claude/orchestrator/_shared'), 'suite-memory');
  const linux = names.filter(name => suiteTarget(name) === 'devbox');
  const plan = devboxSuitePlan(linux.length,
    (cores, parallel) => openSuiteHosts(path.join(live, 'scripts/res/res'), cores, suiteMemoryGiB(memoryHistory, 'devbox', linux, parallel)),
    suiteCpuProfile(memoryHistory, 'devbox', linux));
  if (linux.length) result('SUITES', 'PLAN', `width=${plan.shards * plan.parallel}; ${plan.shards} slot(s), ${plan.parallel} worker(s) per slot; ${plan.reason}`);
  return ['--shards', String(plan.shards), '--parallel', String(plan.parallel)];
}

function readGateRows(file) {
  try {
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'))?.results;
    if (Array.isArray(rows) && rows.every(row => typeof row?.pass === 'boolean' &&
        typeof row.file === 'string' && /^[\w./:-]+$/.test(row.file))) return rows;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

// Each failure may cost a serial baseline and isolation run, so a broadly
// broken candidate must not finish its plan.
const gateFailureLimit = 3;
const ranAndFailed = (row, suiteTarget) => row?.pass === false && row.status !== 'NOT RUN' && row.status !== 'INFRA RETRYABLE'
  && ['devbox', 'mini2'].includes(row.place) && suiteTarget(row.file) === row.place && !row.signal
  && (row.exit === null && row.error === 'ETIMEDOUT' || Number.isInteger(row.exit) && row.exit !== 0 && !row.error);
const retryableGate = message => Object.assign(Error(`${message}; retry with --retry after checking gate infrastructure`),
  { code: 'GATE_UNAVAILABLE', exitCode: 75 });
const infraDetail = (rows, suiteTarget) => [...new Set(rows.filter(row => row.status === 'INFRA RETRYABLE' || row.error === 'REMOTE_UNAVAILABLE')
  .map(row => `${suiteTarget(row.file)}: ${typeof row.reason === 'string' && /^[a-z0-9-]+$/.test(row.reason) ? row.reason : 'transport unavailable'}`))].join(', ');

async function explainGateFailures({ root, run, base, tip, rows, env, round, signal, opts, shared }) {
  const { suiteTarget } = gateRegistry(root);
  const failed = [...new Set(rows.filter(row => ranAndFailed(row, suiteTarget)).map(row => row.file))];
  if (!failed.length) return;
  const clean = path.join(run, `baseline-${round}`);
  let snapshots;
  const flakeDir = path.join(path.dirname(run), 'flakes');
  fs.mkdirSync(flakeDir, { recursive: true, mode: 0o700 });
  const checkedRow = async (tree, revision, file, report) => {
    const { suiteTarget: target } = gateRegistry(tree);
    // During rollout, clean origin/main may not yet understand the new flag.
    // It still runs its exact suite in isolation rather than failing to parse.
    const priority = opts.priority && (tree === root || /(['"])--priority\1/.test(
      fs.readFileSync(path.join(tree, 'scripts/test/run-all.mjs'), 'utf8')));
    const args = ['--on', 'devbox', '--no-local-retry', '--files', file,
      '--shards', '1', '--parallel', '1', ...(priority ? ['--priority'] : []), '--report', report];
    const checked = await executeGate(tree, args, env, signal);
    signal.throwIfAborted();
    const receipts = readGateRows(report);
    const row = receipts?.length === 1 && receipts[0].file === file && receipts[0].place === target(file) ? receipts[0] : null;
    if (checked.error || checked.signal || head(tree) !== revision || git(tree, 'status', '--porcelain')) return null;
    return checked.status === 0 && passingRemoteRow(row) || checked.status === 1 && ranAndFailed(row, target) ? row : null;
  };
  let baselineAdded = false;
  try {
    git(root, 'worktree', 'add', '--quiet', '--detach', clean, base);
    baselineAdded = true;
    const baselineRegistry = gateRegistry(clean).registry;
    snapshots = suiteInputSnapshots(root, base, baselineRegistry.filter(suite => failed.includes(suite.name)));
    for (const [index, file] of failed.entries()) {
      if (!snapshots.has(file)) {
        result('BASELINE', 'INFO', `${file}: UNCONFIRMED; suite is absent from ${base}`);
        continue;
      }
      let classification = 'UNCONFIRMED';
      let baselineReport = path.join(run, `baseline-suites-${round}-${index}.json`);
      const record = path.join(flakeDir, `${snapshots.get(file).fingerprint}.json`);
      try {
        const known = JSON.parse(fs.readFileSync(record, 'utf8'));
        if (known.file === file && known.baselineReport) baselineReport = path.resolve(known.baselineReport);
      } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
      let baseline;
      if (baselineReport.startsWith(path.dirname(run) + path.sep) && !baselineReport.startsWith(run + path.sep)) {
        const proof = readGateRows(baselineReport);
        if (proof?.length === 1 && proof[0].file === file && proof[0].place === snapshots.get(file).place && passingRemoteRow(proof[0])) baseline = proof[0];
      }
      if (baseline) result('BASELINE', 'REUSED', `${file}; receipt: ${baselineReport}`);
      else {
        baselineReport = path.join(run, `baseline-suites-${round}-${index}.json`);
        if (git(clean, 'status', '--porcelain')) throw Error(`baseline suite changed its checkout; retained: ${clean}`);
        result('BASELINE', 'RUN', `${base}; ${file}; receipt: ${baselineReport}`);
        baseline = await checkedRow(clean, base, file, baselineReport);
      }
      if (baseline?.pass === false) {
        classification = 'pre-existing';
        landingMainRed(shared, { file, base, baselineReport,
          passed: lastRecordedPass(path.join(path.dirname(run), 'receipts'), root, base, file) });
      }
      if (passingRemoteRow(baseline)) {
        const isolationReport = path.join(run, `isolation-${round}-${index}.json`);
        result('ISOLATION', 'RUN', `${file} on ${tip}; receipt: ${isolationReport}`);
        const isolated = await checkedRow(root, tip, file, isolationReport);
        if (passingRemoteRow(isolated)) {
          const candidate = rows.find(row => row.file === file);
          const original = { ...candidate };
          Object.assign(candidate, isolated, { status: 'FLAKE', baselineReceipt: baselineReport, isolationReceipt: isolationReport, originalFailure: original });
          replaceRegularFile(record, JSON.stringify({ file, base, baselineReport, isolationReport }) + '\n');
          landingFlake(shared, { file, base, baselineReport, isolationReport });
          classification = 'FLAKE (passed in isolation)';
        } else if (ranAndFailed(isolated, suiteTarget)) classification = 'caused by this change';
      }
      result('BASELINE', 'INFO', `${file}: ${classification}; base ${base}; receipt: ${baselineReport}`);
    }
  } catch (error) {
    signal.throwIfAborted();
    for (const file of failed) result('BASELINE', 'INFO', `${file}: UNCONFIRMED; ${error.message}; inspect ${clean}`);
  } finally {
    if (baselineAdded && !git(clean, 'status', '--porcelain')) git(root, 'worktree', 'remove', clean);
  }
}

export function landingRulesMode(shared) {
  let config;
  try { config = JSON.parse(fs.readFileSync(path.join(shared, 'kit-landing.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const mode = config?.rulesLint ?? 'advisory';
  if (!['advisory', 'blocking'].includes(mode)) throw Error('kit-landing.json rulesLint must be advisory or blocking');
  return mode;
}

function checkLandingRules(root, changedFiles, shared, mode) {
  if (!changedFiles.includes('references/global-rules.md')) return;
  // The candidate CLI calls checkRulesDigestChange and loads its own policy.
  const check = spawnSync(process.execPath, ['scripts/rules-lint.mjs'], {
    cwd: root, env: { ...process.env, RULES_SHARED: shared }, encoding: 'utf8', timeout: 10_000,
  });
  const findings = (check.stdout ?? '').trim().split('\n').filter(Boolean);
  result('RULES_LINT', mode.toUpperCase(), `${findings.length} finding(s)`);
  for (const line of findings) console.log(masked(line));
  if (check.error || check.signal || ![0, 1].includes(check.status)) {
    result('RULES_LINT', 'ERROR', masked(check.stderr?.trim() || check.error?.code || check.signal || `exit ${check.status}`));
  }
  if (mode === 'blocking' && (check.status !== 0 || check.error || check.signal)) {
    throw Error('global digest lint failed before suite dispatch or push');
  }
}

function gateRegistry(root, files) {
  return candidateSuites(root, Object.fromEntries(Object.entries(RES_SUITE_TIMEOUTS)
    .filter(([file]) => fs.existsSync(path.join(root, 'scripts/res/test', file)))), files);
}

function planGate(root, run, base, tip, opts, evidence) {
  const { registry, selected, suiteTarget } = gateRegistry(root, delta(root, base, tip));
  const list = opts.expected ?? (opts.suites ? [...new Set(opts.suites.split(','))] :
    opts.all ? null : selected);
  const expected = list ?? registry.filter(s => !s.targeted).map(s => s.name);
  const receipts = path.join(path.dirname(run), 'receipts');
  const snapshots = suiteInputSnapshots(root, tip, registry.filter(suite => expected.includes(suite.name)));
  for (const reference of snapshots.unresolved) result('SUITES', 'UNRESOLVED', `${reference}; every production file is an input of each suite`);
  for (const name of expected) if (!snapshots.has(name)) throw Error(`unknown suite ${name}; see run-all.mjs --list-suites`);
  const reused = new Map();
  for (const [name, snapshot] of snapshots) {
    const proof = evidence.get(name);
    if (proof?.fingerprint === snapshot.fingerprint) reused.set(name, { ...proof.row,
      status: ['FLAKE', 'NOT RUN'].includes(proof.row.status) ? proof.row.status : 'REUSED', reusedFrom: proof.report, durationSec: 0 });
  }
  if (expected.some(name => !reused.has(name))) {
    const missing = new Map([...snapshots].filter(([name]) => !reused.has(name)));
    // Accept a preflight for an ancestor of the current task commit too. The
    // candidate still has to contain that revision and match each input set.
    const subjects = [...new Set((opts.subjects ?? []).flatMap(sha => {
      const fork = git(root, 'merge-base', base, sha);
      return [sha, ...git(root, 'rev-list', `${fork}..${sha}`).split('\n').filter(Boolean)];
    }))];
    for (const [name, row] of findSuiteReceipts(receipts, root, tip, missing, subjects)) reused.set(name, row);
  }
  return { expected, receipts, snapshots, reused, suiteTarget, pending: expected.filter(name => !reused.has(name)) };
}

async function runGate(root, live, run, base, tip, opts, round, signal, plan, evidence) {
  const { expected, receipts, snapshots, reused, pending, suiteTarget } = plan;
  const report = path.join(run, `suites-${round}.json`);
  for (const row of reused.values()) result('SUITES', 'REUSED', `${row.file}; receipt: ${row.reusedFrom}`);
  const argv = ['scripts/test/run-all.mjs', '--on', 'devbox', '--no-local-retry', '--report', report,
    ...gatePlanArgs(live, pending, suiteTarget)];
  if (opts.priority) argv.push('--priority');
  if (!opts['keep-going']) argv.push('--stop-after', String(gateFailureLimit));
  argv.push('--files', pending.join(','));
  if (pending.length) result('SUITES', 'RUN', `node ${argv.join(' ')}`);
  else result('SUITES', 'SKIP', 'all required inputs have passing receipts');
  const env = { ...process.env };
  delete env.KIT_LAND;
  for (const name of Object.keys(env)) if (name.startsWith('SUITE_') && name !== 'SUITE_CLAIM_TIMEOUT_MIN') delete env[name];
  const gateEnv = { ...env, SUITE_WIDEN: '1' }; // The planned width is a first estimate, not a cap.
  const r = pending.length ? await executeGate(root, argv.slice(1), gateEnv, signal) : { status: 0 };
  signal.throwIfAborted();
  if (r.error?.code === 'ETIMEDOUT') throw retryableGate(`run-all timed out; receipt: ${report}`);
  const executed = pending.length ? readGateRows(report) : [];
  const expectedExecution = new Set(pending);
  if (!executed || !executed.every(row => expectedExecution.delete(row.file)) || expectedExecution.size) throw retryableGate(`run-all returned a missing or invalid suite receipt (expected a results array; exit ${r.status ?? r.signal ?? 'unknown'}): ${report}`);
  const rows = [...reused.values(), ...executed];
  fs.writeFileSync(report, JSON.stringify({ revision: tip, results: rows }, null, 2) + '\n', { mode: 0o600 });
  // A complete aggregate report can contain verified passes alongside infra
  // skips. Preserve those passes before returning the retryable failure.
  // After an unconfirmed clean-up (exit 70) run-all has withdrawn the passes of
  // that place; a report without such a row comes from a runner that does not.
  const preservePasses = outcome => {
    const withdrawn = rows.some(row => row.status === 'INFRA RETRYABLE' && row.reason === 'cleanup-unconfirmed');
    if (!outcome.error && !outcome.signal && (outcome.status === 0 || outcome.status === 1 || outcome.status === 75 && infraDetail(rows, suiteTarget)
          || outcome.status === 70 && withdrawn)
        && head(root) === tip && !git(root, 'status', '--porcelain')) {
      saveSuiteFailures(receipts, tip, snapshots, rows);
      saveSuiteReceipts(receipts, tip, snapshots, rows, opts.subjects);
    }
  };
  preservePasses(r);
  const explain = opts['no-explain-failures'] !== true && opts['explain-failures'] !== false;
  const compare = async (failures, gateRound) => {
    await explainGateFailures({ root, run, base, tip, rows: failures, env, round: gateRound, signal, opts, shared: opts.shared });
    signal.throwIfAborted();
  };
  let gateStatus = r.status;
  if (r.status !== 0) {
    if (explain && r.status === 1 && !r.signal && !r.error) await compare(rows, round);
    fs.writeFileSync(report, JSON.stringify({ revision: tip, results: rows }, null, 2) + '\n', { mode: 0o600 });
    let flakesOnly = r.status === 1 && !r.error && !r.signal && rows.some(row => row.status === 'FLAKE')
      && rows.every(row => row.pass === true || row.status === 'NOT RUN');
    const skipped = flakesOnly ? rows.filter(row => row.status === 'NOT RUN' && row.reason === 'prior-failure').map(row => row.file) : [];
    if (skipped.length) {
      // A recovered flake must not strand suites stopped by the original fail-fast run.
      const continuationReport = path.join(run, `continuation-${round}.json`);
      const continuationArgs = argv.slice(1);
      const stopAt = continuationArgs.indexOf('--stop-after');
      if (stopAt >= 0) continuationArgs.splice(stopAt, 2);
      continuationArgs[continuationArgs.indexOf('--files') + 1] = skipped.join(',');
      continuationArgs[continuationArgs.indexOf('--report') + 1] = continuationReport;
      result('SUITES', 'CONTINUE', `${skipped.join(', ')}; receipt: ${continuationReport}`);
      const continued = await executeGate(root, continuationArgs, gateEnv, signal);
      signal.throwIfAborted();
      const remaining = readGateRows(continuationReport);
      const missing = new Set(skipped);
      const complete = remaining && remaining.every(row => missing.delete(row.file)) && !missing.size;
      if (!complete || continued.error || continued.signal || continued.status === null)
        throw retryableGate(`incomplete or invalid continuation receipt after isolated flakes: ${continuationReport}`);
      const hadFailures = remaining.some(row => ranAndFailed(row, suiteTarget));
      for (const row of remaining) rows[rows.findIndex(previous => previous.file === row.file)] = row;
      gateStatus = continued.status;
      preservePasses(continued);
      if (explain && continued.status === 1 && hadFailures) {
        await compare(remaining, `${round}-continuation`);
      }
      fs.writeFileSync(report, JSON.stringify({ revision: tip, results: rows, continuationReceipt: continuationReport }, null, 2) + '\n', { mode: 0o600 });
      flakesOnly = (continued.status === 0 || continued.status === 1 && hadFailures)
        && rows.every(row => row.pass === true || row.status === 'NOT RUN');
    }
    if (!flakesOnly) {
      const outcome = r.error?.code || gateStatus || r.signal || 'unknown';
      if (gateStatus === 1 && !r.error && !r.signal && rows.some(row => ranAndFailed(row, suiteTarget)))
        throw Object.assign(Error(`run-all failed (${outcome}); receipt: ${report}`), { code: 'GATE_FAILED' });
      throw retryableGate(`run-all infrastructure incomplete (${infraDetail(rows, suiteTarget) || outcome}); receipt: ${report}`);
    }
  }
  const infrastructure = infraDetail(rows, suiteTarget);
  if (infrastructure) throw retryableGate(`run-all infrastructure incomplete (${infrastructure}); receipt: ${report}`);
  const outstanding = new Set(expected);
  if (rows.some(row => !(passingRemoteRow(row)
      || row.status === 'FLAKE' && row.isolationReceipt && passingRemoteRow({ ...row, status: undefined })
      || row.status === 'NOT RUN' && row.reason === 'resource-busy' && row.place === 'mini2')
      || !['devbox', 'mini2'].includes(row.place) || suiteTarget(row.file) !== row.place || !outstanding.delete(row.file)) || outstanding.size) {
    throw Error(`incomplete or non-remote suite receipt: ${report}`);
  }
  const notRun = rows.filter(row => row.status === 'NOT RUN').map(row => row.file);
  if (notRun.length) {
    result('GATE', 'PASS with NOT RUN:', notRun.join(', '));
    const accepted = new Set(opts['accept-not-run']?.split(',') ?? []);
    if (notRun.some(name => !accepted.has(name))) throw Error(`owner acceptance required: --accept-not-run ${notRun.join(',')}; receipt: ${report}`);
    fs.writeFileSync(path.join(run, `accepted-not-run-${round}.json`), JSON.stringify({ revision: tip, suites: notRun }) + '\n', { mode: 0o600, flag: 'wx' });
    result('NOT_RUN', 'ACCEPTED', notRun.join(', '));
  }
  if (head(root) !== tip || git(root, 'status', '--porcelain')) throw Error('test run changed the integration checkout');
  git(root, 'diff', '--check', base, tip, '--');
  const saved = saveSuiteReceipts(receipts, tip, snapshots, rows, opts.subjects);
  for (const row of rows) if (row.pass || notRun.includes(row.file)) evidence.set(row.file, { fingerprint: snapshots.get(row.file).fingerprint, row, report });
  result('SUITES', 'OK', `${rows.length - notRun.length} passing remote receipts${notRun.length ? `; ${notRun.length} accepted NOT RUN` : ''}`);
  result('GATE', notRun.length ? 'PASS with NOT RUN:' : 'OK', notRun.length ? `${notRun.join(', ')}; ${tip}` : tip);
  return { report, saved, rows, fingerprints: Object.fromEntries([...snapshots].map(([name, snapshot]) => [name, snapshot.fingerprint])) };
}

function requireClean(live, expected) {
  if (head(live) !== expected || git(live, 'status', '--porcelain', '--ignore-submodules=none')) {
    throw Error('live checkout changed or is dirty; leave it untouched');
  }
  if (gitRun(live, ['symbolic-ref', '-q', 'HEAD']).status !== 1) throw Error('live kit must be detached; refusing to switch a branch');
}

async function waitFor(label, probe, { signal, pause = 5000, timeout = 30 * 60 * 1000 } = {}) {
  const until = Date.now() + timeout;
  let queued = false;
  for (;;) {
    signal?.throwIfAborted();
    const value = await probe();
    if (value) return value;
    if (Date.now() >= until) throw Error(`${label} wait timed out`);
    if (!queued) result(label, 'WAIT');
    queued = true;
    await sleep(pause, undefined, { signal });
  }
}

function command(live, file, argv, { shell = false, liveState = false, timeout = 45_000, run } = {}) {
  const target = path.join(live, file);
  const [exe, args] = (shell || file === 'scripts/res/res') ? [target, argv] : file.endsWith('.py') ? ['python3', ['-B', target, ...argv]] : [process.execPath, [target, ...argv]];
  // Help on legacy entries can initialize scratch state; keep it away from
  // the real board, resources, and worker directories.
  const env = liveState ? process.env : Object.fromEntries(['PATH', 'LANG', 'LC_ALL', 'TZ'].filter(n => process.env[n]).map(n => [n, process.env[n]]));
  if (!liveState) Object.assign(env, { HOME: run, TMPDIR: run, ORCH_ROOT: path.join(run, 'orch'), RULES_SHARED: path.join(run, 'orch/_shared'), PYTHONDONTWRITEBYTECODE: '1' });
  return spawnSync(exe, args, { cwd: live, env, timeout, encoding: 'utf8', maxBuffer: 2 * 2 ** 20, stdio: ['ignore', 'pipe', 'pipe'] });
}

function smoke(tree, files, run, stage, base) {
  let previous;
  if (base && files.includes('scripts/landing-cli.json')) {
    const old = gitRun(tree, ['show', `${base}:scripts/landing-cli.json`]);
    if (old.status === 0) previous = JSON.parse(old.stdout);
  }
  const probes = smokeEntries(tree, files, previous);
  if (stage === 'SMOKE') probes.push(...resReadbacks.map(argv => ({ file: 'scripts/res/res', argv, liveState: true })));
  if (!probes.length) return result(stage, 'SKIP', 'no changed entries');
  const home = fs.mkdtempSync(path.join(run, 'smoke-'));
  const failures = [];
  for (const { file, argv, shell, liveState } of probes) {
    const r = command(tree, file, argv, { shell, liveState, run: home });
    if ((liveState && r.status !== 0) || !confirmsUsage(r)) {
      const detail = `${r.stderr ?? ''}\n${r.stdout ?? ''}`.trim().split('\n').slice(0, 12).map(masked).join('\n');
      failures.push(`smoke failed: ${file} ${argv.join(' ')} (${r.error?.code || r.status || r.signal})${detail ? '\n' + detail : ''}`);
    } else result(stage, 'OK', `${file} ${argv.join(' ')}`);
  }
  if (failures.length) throw Error(failures.join('\n'));
}

function publishSkillsPin(parent, live, tip, integration, run, hooks, message) {
  const rel = path.relative(parent, live);
  const tree = path.join(run, 'skills-pin');
  const tracked = git(parent, 'status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all');
  if (tracked) throw Error(`parent skills checkout has tracked edits: ${parent}`);
  let base = cloneForLanding(parent, tree, hooks);
  for (let tries = 0; tries < 5; tries++) {
    git(tree, 'checkout', '--quiet', '--detach', base);
    const pin = git(tree, 'ls-tree', base, '--', rel).match(/^160000 commit ([a-f0-9]+)\t/)?.[1];
    if (!pin || !ancestor(integration, pin, tip)) throw Error('parent gitlink is missing, diverged or ahead of this landing');
    if (pin === tip) break;
    git(tree, 'update-index', '--cacheinfo', `160000,${tip},${rel}`);
    git(tree, 'commit', '--quiet', '--no-gpg-sign', '-m', message);
    const pushed = pushLandingMain(tree);
    if (pushed.status === 0) { base = head(tree); break; }
    git(tree, ...fetchMain);
    const fresh = head(tree, mainRef);
    if (fresh === base || tries === 4) throw Error('parent skills push failed');
    base = fresh;
  }
  // Publish only the gitlink commit made in isolation; never stage the live parent.
  git(parent, ...fetchMain);
  if (head(parent, mainRef) !== base) throw Error('parent main moved after gitlink publication; parent live checkout left untouched');
  git(parent, '-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', base);
  if (head(live) !== tip) throw Error('live kit pin changed during parent update');
  result('SKILLS_PIN', 'OK', base);
}

function refreshDutyBoard() {
  if (process.platform !== 'darwin') return result('DUTY_BOARD', 'SKIP', 'not macOS');
  const domain = `gui/${process.getuid()}`;
  for (const name of ['local.mini-duty-board.collect', 'local.mini-duty-board.serve']) {
    const job = `${domain}/${name}`;
    const options = { stdio: 'ignore', timeout: 15_000 };
    if (spawnSync('launchctl', ['print', job], options).status !== 0) { result('DUTY_BOARD', 'SKIP', `${name} not loaded`); continue; }
    if (spawnSync('launchctl', ['kickstart', '-k', job], options).status !== 0) throw Error(`could not refresh ${name}`);
    result('DUTY_BOARD', 'OK', name);
  }
}

export async function land(opts, { signal = new AbortController().signal, live, shared = process.env.RULES_SHARED ?? path.join(os.homedir(), '.claude/orchestrator/_shared'), refresh = refreshDutyBoard } = {}) {
  const started = performance.now();
  live = fs.realpathSync(live ?? path.join(os.homedir(), '.agents/skills/project-orchestrator'));
  const resolved = resolveLandingTasks(opts, { shared, live });
  if (!resolved.length) { result('READY', 'EMPTY', 'no unlanded DONE kit tasks'); return; }
  const { taskId, message } = resolved[0];
  if (!opts.priority && resolved.some(item => landingPriority(shared, item))) opts = { ...opts, priority: true };
  if (opts.priority && (opts.suites || opts.all || opts['accept-not-run'])) throw Error('--priority requires the changed-suite gate without NOT RUN waivers');
  if (opts.priority) result('PRIORITY', 'OK', 'changed gate, priority suite admission and publication');
  const mode = opts.suites ? `--files ${opts.suites}` : opts.all ? '(full gate)' : '(suites selected from the merged diff)';
  const rulesMode = landingRulesMode(shared);
  for (const { sha, tree } of resolved) result('RESOLVE', 'OK', `${sha} ${tree}`);
  result('BATCH', 'MEMBERS', resolved.map(item => item.taskId).join(', '));
  for (const item of resolved) {
    const { tree, sha, project } = item;
    const taskDir = item.taskDir;
    const brief = readBriefContract(taskDir).text ?? (taskDir === tree && path.basename(path.dirname(tree)) === item.taskId
      ? readBriefContract(path.dirname(tree)).text : undefined);
    const statedScope = reviewField(brief, 'Review scope');
    const scope = opts['review-scope'] ?? statedScope;
    if (scope && (!validReviewScope(scope) || statedScope && statedScope.toLowerCase() !== scope.toLowerCase()))
      throw Error('Invalid or mismatched --review-scope; use the pinned feature key in brief.md.');
    const growth = checkReviewGrowth({ cwd: tree, candidate: sha, task: { project, reviewScope: scope }, brief,
      history: scope ? reviewLaunchHistory(readRecords(process.env.ROUTE_LOG_FILE ?? path.join(shared, 'route-log.jsonl'))) : [] });
    if (growth) {
      result('FIX_GROWTH', growth.exceeded ? 'STOP' : 'OK', growth.text);
      if (growth.exceeded) throw Error('Stop patching; cut scope or simplify before landing');
    }
  }
  if (opts['dry-run']) {
    for (const [step, detail] of Object.entries({ LOCK: 'register all members first; batch compatible ready landings; hold only integration and publication', INTEGRATE: 'fetch origin/main; merge the pinned commits in an isolated checkout', SMOKE_PRECHECK: 'probe changed entries in the integrated checkout', ASSERTIONS: 'print removed assertion lines', RULES_LINT: `${rulesMode}; check changed digest on initial and advancing candidates`, SUITES: `run-all.mjs --on devbox ${mode} (explicit placement-sized shards/parallelism; remote receipts only)`, GATE: 'require test receipts and a clean diff', RECHECK: 're-merge moving main; validate each suite input before reusing receipts', PUSH: 'non-force push to origin main', PUBLICATION_LEDGER: 'record every published task SHA and batch SHA', SWITCH: opts['no-switch'] ? 'skip' : `smoke a new immutable release, atomically switch ${live}, then publish the skills pin`, RULES_PUSH: opts['rules-push'] ? 'push the live rules digest' : 'skip', HUBS: opts['no-switch'] ? 'skip' : 'reconcile dispatch automatically; retain running turns', LEDGER: 'append one landing line per passing member', BOARD: `mark ${resolved.map(item => `${item.project}/${item.taskId}`).join(', ')} done with SHA`, DISPOSITION: 'close pending items for each accepted project/task' })) result(step, 'PLAN', detail);
    return;
  }
  fs.mkdirSync(shared, { recursive: true });
  const state = path.join(fs.realpathSync(shared), 'kit-landings');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const submissions = resolved.map(item => registerLanding(state, { ...item, dispositionThrough: Date.now() }, { live, rulesMode, opts }));
  const submission = submissions[0];
  const warned = new Set();
  const warnBatch = members => {
    for (const warning of landingBatchWarnings(state, submission, members)) if (!warned.has(warning)) {
      warned.add(warning); result('BATCH', 'WARN', warning);
    }
  };
  warnBatch();
  let release, items = [], accepted = [], rejected = new Map();
  const lock = async () => {
    const disposition = await waitFor('LOCK', () => {
      const own = submission.read();
      if (['done', 'failed'].includes(own.status)) return { own };
      if (own.status === 'claimed') {
        if (!processIdentityActive(own.leader)) throw Error(`claimed landing owner exited; inspect ${submission.file}`);
        return null;
      }
      const unlock = acquireLock(path.join(state, 'queue'), { timeoutMs: 0, ownerPid: true });
      if (!unlock) return null;
      if (landingTurn(state, submission)) return { unlock };
      unlock();
      return null;
    }, { signal, pause: 100, timeout: 4 * 60 * 60 * 1000 });
    if (disposition.own) return disposition.own;
    release = disposition.unlock;
    return null;
  };
  // Give callers already ready in this scheduling turn a chance to register.
  let completed;
  try {
    await sleep(100, undefined, { signal });
    completed = await lock();
  } catch (error) {
    const ready = submissions.filter(item => item.read().status === 'ready');
    finishLandingBatch(ready.map(item => ({ ...item.read(), file: item.file })), null, new Map(), error.message);
    throw Object.assign(error, { noticed: landingFailure(shared, resolved, { step: 'LOCK', receipt: submission.file }) });
  }
  if (completed) {
    const failures = submissions.map(item => item.read()).filter(item => item.status === 'failed');
    if (failures.length) throw Error(failures.map(item => `${item.taskId}: ${item.error}`).join('; '));
    result('BATCH', 'DONE', completed.revision);
    return completed.revision;
  }
  const unlockGate = () => { release?.(); release = null; };
  const relock = async (publishing = false) => {
    if (publishing) markLandingPublication(submission, true);
    release = await waitFor(publishing ? 'PUBLICATION' : 'LOCK', () => {
      // Batch split work has already been claimed; publication always gets
      // first refusal of the short lock.
      const unlock = acquireLock(path.join(state, 'queue'), { timeoutMs: 0, ownerPid: true });
      if (unlock && publishing && !landingTurn(state, submission, true)) { unlock(); return null; }
      return unlock;
    }, { signal, pause: 100, timeout: 4 * 60 * 60 * 1000 });
  };
  const updateLocks = [];
  const unlockUpdates = async () => { for (const unlock of updateLocks.splice(0).reverse()) await unlock(); };
  let step = 'LOCK', pushed = null, batchFinished = false, run;
  try {
    items = claimLandingBatch(state, submission);
    if (!submissions.every(own => items.some(item => item.file === own.file))) throw Error('landing submissions were not all claimed');
    warnBatch(items);
    result('BATCH', 'OK', items.map(item => item.taskId).join(', '));
    result(step, 'OK');
    step = 'INTEGRATE';
    run = fs.mkdtempSync(path.join(state, `${taskId}-`));
    const integration = path.join(run, 'integration');
    const hooks = path.join(run, 'hooks');
    installPushGuard(hooks, shared);
    let base = cloneForLanding(git(live, 'rev-parse', '--show-toplevel'), integration, hooks);
    for (const item of items) git(integration, 'fetch', '--quiet', '--no-tags', '--', item.tree, item.sha);
    let previous = head(live), tip, gateRound = 0, qualifiedExpected;
    const evidence = new Map();
    const mergeItems = group => {
      // A previous failing merge belongs only to this private checkout.
      if (gitRun(integration, ['rev-parse', '--verify', 'MERGE_HEAD']).status === 0) git(integration, 'merge', '--abort');
      git(integration, 'checkout', '--quiet', '--detach', base);
      let current = base;
      for (const item of group) current = integrate(integration, current, item.sha);
      return current;
    };
    const gateOptions = (group, comparisonBase, recheck) => {
      const subjects = group.map(item => item.sha);
      const explicit = group.flatMap(item => item.opts.suites?.split(',') ?? []);
      const automatic = group.filter(item => !item.opts.suites && !item.opts.all);
      const automaticFiles = automatic.length === group.length ? delta(integration, comparisonBase, tip) :
        automatic.flatMap(item => delta(integration, git(integration, 'merge-base', comparisonBase, item.sha), item.sha));
      const candidate = gateRegistry(integration, automaticFiles);
      const selected = recheck ? qualifiedExpected : automatic.length ? candidate.selected : [];
      const all = !recheck && (selected === null || group.some(item => item.opts.all));
      const defaults = all ? candidate.registry.filter(s => !s.targeted).map(s => s.name) : selected;
      return { ...opts, shared, subjects, expected: [...new Set([...explicit, ...defaults])], all };
    };
    const evaluate = async (group, { recheck = false, docsOnly = false } = {}) => {
      if (!release) await relock();
      step = 'INTEGRATE';
      tip = mergeItems(group);
      const comparisonBase = base === tip && previous !== tip && ancestor(integration, previous, tip) ? previous : base;
      result(step, 'OK', `${tip} on ${base}; ${integration}`);
      step = 'SMOKE_PRECHECK';
      const changed = delta(integration, comparisonBase, tip);
      // Probe what the release smoke will probe: everything since the live
      // release, which may lag main when an earlier switch rolled back.
      const smokeBase = previous !== tip && ancestor(integration, previous, tip) ? previous : comparisonBase;
      if (!docsOnly) smoke(integration, smokeBase === comparisonBase ? changed : delta(integration, smokeBase, tip), run, step, smokeBase);
      step = 'ASSERTIONS'; auditAssertions(integration, comparisonBase, tip);
      step = 'RULES_LINT'; checkLandingRules(integration, changed, shared, rulesMode);
      step = 'GATE';
      const gateOpts = gateOptions(group, comparisonBase, recheck);
      const plan = planGate(integration, run, comparisonBase, tip, gateOpts, evidence);
      if (plan.pending.length) {
        // Drop the publication ticket only when another remote gate is needed.
        if (recheck) markLandingPublication(submission, false);
        unlockGate();
        warnBatch(group);
        markLandingBatchGating(group, true);
      }
      try {
        await runGate(integration, live, run, comparisonBase, tip, gateOpts, ++gateRound, signal, plan, evidence);
        qualifiedExpected = plan.expected;
      } finally { if (plan.pending.length) markLandingBatchGating(group, false); }
    };
    ({ accepted, rejected } = await isolateLandingBatch(items, evaluate));
    const rejectedItems = items.filter(item => rejected.has(item.file));
    for (const item of rejectedItems) result('BATCH', 'REJECTED', `${item.taskId}: ${rejected.get(item.file)}`);
    const rejectedNoticed = landingFailure(shared, rejectedItems, { step, receipt: run });
    if (!accepted.length) throw Error(rejected.get(submission.file) ?? 'no passing landings remain after batch split');
    // The private candidate is now the passing union. Gates of other callers
    // may have advanced main; acquire the publication lock and check again.
    if (release) unlockGate();
    await relock(true);
    const install = opts['no-switch'] ? null : installation(live);
    const parent = install?.parent;
    const hold = landingHoldFile(fs.realpathSync(shared), live);
    let pushAttempted = false;
    for (let round = 2; round <= 9; round++) {
      step = 'RECHECK';
      git(integration, ...fetchMain);
      const current = head(integration, mainRef);
      if (current !== base) {
        if (!ancestor(integration, base, current)) throw Error('origin/main was rewritten; refusing to land');
        const touched = new Set(delta(integration, base, tip));
        const advanced = delta(integration, base, current);
        const overlap = advanced.filter(file => touched.has(file));
        result(step, 'OK', `re-merged on ${current}; ${overlap.length ? 'overlap: ' + overlap.join(', ') : 'no overlap'}; checking suite receipts`);
        base = current;
        previous = head(live);
        const started = performance.now();
        await evaluate(accepted, { recheck: true, docsOnly: advanced.every(file => /\.md$/i.test(file)) });
        result('RECHECK', release ? 'REUSED' : 'REGATED', `${((performance.now() - started) / 1000).toFixed(2)}s`);
        if (!release) { await relock(true); continue; }
      } else {
        result(step, 'OK', base);
      }
      signal.throwIfAborted();
      if (!opts['no-switch']) {
        step = 'SWITCH_PRECHECK';
        previous = head(live);
        for (const checkout of [live, parent].filter(Boolean)) {
          updateLocks.push(await waitFor(step, () => acquireCheckoutUpdateLock(shared, checkout), { signal }));
        }
        requireClean(live, previous);
        if (parent && git(parent, 'status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all')) throw Error('parent skills checkout has tracked edits');
        if (currentRelease(install) !== previous) throw Error('live release changed');
        result(step, 'OK', previous);
      }
      step = 'PUSH';
      if (!opts['no-switch']) {
        requireClean(live, previous);
        replaceRegularFile(hold, JSON.stringify({ task: taskId, previous, revision: tip, integration }) + '\n');
      }
      const r = pushLandingMain(integration);
      pushAttempted = true;
      if (r.status === 0) { pushed = tip; result(step, 'OK', tip); break; }
      // Non-force push is still the final guard if main moved after the fetch.
      git(integration, ...fetchMain);
      if (head(integration, mainRef) === base) throw Error('push rejected without origin/main advancing; check Git access and branch policy');
      await unlockUpdates();
      if (!opts['no-switch'] && fs.existsSync(hold)) fs.unlinkSync(hold);
      result(step, 'RETRY', 'origin/main advanced before push');
    }
    if (!pushed) throw Error(`origin/main kept moving; stopping without a successful push${pushAttempted && !opts['no-switch'] ? `; check pending hold ${hold}` : ''}`);

    step = 'PUBLICATION_LEDGER';
    result(step, 'OK', recordLandingPublication(fs.realpathSync(shared), accepted, pushed));

    if (opts['no-switch']) result('SWITCH', 'SKIP', '--no-switch');
    else {
      step = 'SWITCH';
      requireClean(live, previous);
      git(live, ...fetchMain);
      if (!ancestor(live, pushed, head(live, mainRef)) || !ancestor(live, previous, pushed)) throw Error('refusing a live rewind or unpinned switch');
      const candidate = prepareRelease(install, integration, pushed);
      step = 'SMOKE';
      try { smoke(candidate, delta(integration, previous, pushed), run, step, previous); }
      catch (error) {
        result('ROLLBACK', 'OK', `live unchanged at ${previous}; candidate never exposed; origin/main was not reverted; updater hold: ${hold}`);
        throw error;
      }
      step = 'SWITCH';
      activateRelease(install, previous, pushed);
      result(step, 'OK', `${previous} -> ${pushed}; atomic release view`);
      const dispatch = reconcileHubDispatch(os.homedir(), live);
      result('HUBS', 'OK', `dispatch=${dispatch.revision}; running turns retained`);
      if (parent) { step = 'SKILLS_PIN'; publishSkillsPin(parent, live, pushed, integration, run, hooks, message); }
      else result('SKILLS_PIN', 'SKIP', 'standalone kit checkout');
      fs.unlinkSync(hold);
      step = 'DUTY_BOARD'; refresh();
    }
    await unlockUpdates();
    markLandingPublication(submission, false);
    unlockGate();
    const runWorker = (name, argv) => {
      const r = command(live, 'scripts/codex-worker.mjs', argv, { liveState: true, timeout: 120_000 });
      if (r.status !== 0) throw Error(`${name} failed (${r.error?.code || r.status || r.signal})`);
      result(name, 'OK', (r.stdout || '').trim().split('\n').slice(-1).map(masked).join(''));
    };
    step = 'RULES_PUSH';
    if (opts['rules-push']) runWorker(step, ['rules-push', '--owner', '9850afbb-edd7-492b-b885-913ccbf40020']);
    else result(step, 'SKIP');
    step = 'HUBS';
    result(step, opts['no-switch'] ? 'SKIP' : 'OK', opts['no-switch'] ? 'live switch skipped' : 'dispatch reconciled; app-servers retained');
    step = 'LEDGER';
    const ledger = path.join(fs.realpathSync(shared), 'rules-owner-ledger.md');
    withLock(ledger, () => {
      const old = fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8') : '';
      for (const item of accepted) if (!old.split('\n').some(line => line.includes(` landed ${pushed} (${item.taskId}) `))) {
        const line = `- ${new Date().toISOString()} landed ${pushed} (${item.taskId}) — ${item.message.replace(/\s+/g, ' ').trim()}; ${opts['no-switch'] ? 'live switch skipped' : 'live smoke passed'}; hubs ${opts['no-switch'] ? 'dispatch unchanged' : 'dispatch reconciled; app-servers retained'}.\n`;
        replaceRegularFile(ledger, (old && !old.endsWith('\n') ? '\n' : '') + line, { append: true });
      }
    }, { ownerPid: true });
    result(step, 'OK', ledger);
    step = 'BOARD';
    for (const item of accepted) {
      const board = command(opts['no-switch'] ? integration : live, 'scripts/board.mjs', ['set', item.taskId, '--project', item.project, '--state', 'done', '--note', `Landed ${pushed}${opts['no-switch'] ? ' (--no-switch)' : ''}`], { liveState: true });
      if (board.status !== 0) throw Error(`board update failed (${board.error?.code || board.status || board.signal})`);
      result(step, 'OK', `${item.project}/${item.taskId} ${pushed}`);
    }
    step = 'DISPOSITION';
    for (const item of accepted) {
      const disposed = disposeWorkerTask(item.project, item.taskId, { as: 'landed', sha: pushed },
        { shared, through: item.dispositionThrough ?? item.createdAt });
      result(step, 'OK', `${disposed.length} item(s) for ${item.project}/${item.taskId} at ${pushed}`);
    }
    finishLandingBatch(items, pushed, rejected);
    batchFinished = true;
    if (submissions.some(item => rejected.has(item.file))) throw Object.assign(Error(`requested landings were rejected; passing peers landed ${pushed}`), { noticed: rejectedNoticed });
    result('LANDING', 'OK', `${((performance.now() - started) / 1000).toFixed(2)}s; ${pushed}`);
    return pushed;
  } catch (error) {
    result(step, error.code === 'GATE_UNAVAILABLE' ? 'RETRY' : 'FAIL', error.message);
    if (pushed) result('ORIGIN_MAIN', 'PUBLISHED', pushed);
    if (!batchFinished) finishLandingBatch(items.length ? items : submissions.map(item => ({ ...item.read(), file: item.file })), pushed, rejected, error.message);
    const noticed = error.noticed || landingFailure(shared, items.length ? items : resolved,
      { step, receipt: run ?? submission.file, published: pushed });
    if (error.code === 'GATE_UNAVAILABLE') throw Object.assign(error, { published: pushed, noticed });
    throw Object.assign(Error(`landing stopped at ${step}`), { published: pushed, noticed });
  } finally {
    await unlockUpdates();
    unlockGate();
  }
}

export async function preflight(opts, { signal = new AbortController().signal,
  shared = process.env.RULES_SHARED ?? path.join(os.homedir(), '.claude/orchestrator/_shared') } = {}) {
  const { tree, task } = resolveTask(opts.task ?? process.cwd());
  const sha = head(tree, opts.commit ?? 'HEAD');
  if (!ancestor(tree, sha, head(tree))) throw Error('--commit is not in the task worktree HEAD history');
  if (!opts.commit && git(tree, 'status', '--porcelain')) throw Error('commit the task changes before --preflight');
  const state = path.join(shared, 'kit-landings');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const run = fs.mkdtempSync(path.join(state, `preflight-${publicId(task, 'task')}-`));
  const integration = path.join(run, 'integration');
  const hooks = path.join(run, 'hooks');
  installPushGuard(hooks, shared);
  const base = cloneForLanding(tree, integration, hooks);
  const tip = integrate(integration, base, sha);
  const changed = delta(integration, base, tip);
  result('INTEGRATE', 'OK', `${tip} on ${base}; ${integration}`);
  // Cheap and certain, so before the suites. The gate repeats it on its own tip.
  git(integration, 'diff', '--check', base, tip, '--');
  smoke(integration, changed, run, 'SMOKE_PRECHECK', base);
  checkLandingRules(integration, changed, shared, landingRulesMode(shared));
  const gateOpts = { ...opts, shared, subjects: [sha] };
  const evidence = new Map(), plan = planGate(integration, run, base, tip, gateOpts, evidence);
  const checked = await runGate(integration, integration, run, base, tip, gateOpts, 1, signal, plan, evidence);
  const receipt = path.join(run, 'preflight.json');
  replaceRegularFile(receipt, JSON.stringify({ version: 1, task, commit: sha, base, tip, smoke: 'pass',
    suiteReport: checked.report, fingerprints: checked.fingerprints,
    receipts: [...checked.saved, ...checked.rows.map(row => row.reusedFrom).filter(Boolean)] }, null, 2) + '\n', { exclusive: true });
  result('PREFLIGHT', 'OK', receipt);
  return receipt;
}

export function parseLandingOptions(argv) {
  const normalized = [], commits = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--commit') { normalized.push(argv[i]); continue; }
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw Error('--commit needs a value');
    if (!commits.length) normalized.push('--commit', value);
    commits.push(value);
  }
  if (commits.length) normalized[normalized.indexOf('--commit') + 1] = commits.join(',');
  const { opts, pos } = parseOptions(normalized, { values: ['task', 'tasks', 'commit', 'suites', 'message', 'project', 'accept-not-run', 'review-scope'],
    booleans: ['ready', 'retry', 'changed', 'all', 'rules-push', 'no-switch', 'reload-hubs', 'dry-run', 'explain-failures', 'no-explain-failures', 'keep-going', 'cancel', 'priority', 'preflight'] });
  if (pos.length || (!opts.task && !opts.ready && !opts.tasks && !opts.preflight) || (opts.task && (opts.ready || opts.tasks)) ||
      (opts.tasks && opts.tasks.split(',').some(task => !task || task.startsWith('-'))) ||
      [opts.suites, opts.changed, opts.all].filter(Boolean).length > 1 ||
      (opts.commit && !(opts.task || opts.preflight ? /^[a-f\d]{4,64}$/i : /^[^=,]+=[a-f\d]{4,64}(?:,[^=,]+=[a-f\d]{4,64})*$/i).test(opts.commit)) ||
      (opts.suites !== undefined && !/^[\w.\/:-]+(?:,[\w.\/:-]+)*$/.test(opts.suites)) ||
      (opts['accept-not-run'] !== undefined && !/^[\w.\/:-]+(?:,[\w.\/:-]+)*$/.test(opts['accept-not-run'])) ||
      ((opts.priority || opts.preflight) && (opts.suites || opts.all || opts['accept-not-run'])) ||
      (opts.preflight && ['ready', 'tasks', 'dry-run', 'cancel', 'retry', 'no-switch', 'rules-push', 'reload-hubs'].some(flag => opts[flag])) ||
      (opts['no-switch'] && (opts['rules-push'] || opts['reload-hubs'])) ||
      (opts['explain-failures'] && opts['no-explain-failures']) || (opts.retry && opts.cancel)) throw Error(usage);
  return opts;
}

async function main(argv) {
  if (argv.length === 3 && argv[0] === '--chain-watch') { await watchLandingChain(argv[1], argv[2]); return; }
  if (argv.length === 2 && argv[0] === '--chain-owner') {
    await ownLandingChain(argv[1], (request, signal) => land(request.opts,
      { live: request.live, shared: request.shared, signal }));
    return;
  }
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) { console.log(usage); return; }
  const opts = parseLandingOptions(argv);
  const { signal, dispose } = suiteCancellation({ independent: true });
  try {
    if (opts.preflight) { await preflight(opts, { signal }); return; }
    if (opts['dry-run']) { await land(opts, { signal }); return; }
    const shared = path.resolve(process.env.RULES_SHARED ?? path.join(os.homedir(), '.claude/orchestrator/_shared'));
    fs.mkdirSync(shared, { recursive: true });
    const live = fs.realpathSync(path.join(os.homedir(), '.agents/skills/project-orchestrator'));
    const entries = resolveLandingTasks(opts, { shared, live });
    if (!entries.length) { result('READY', 'EMPTY', 'no unlanded DONE kit tasks'); return; }
    const tree = entries[0].tree;
    const pinned = opts.task ? { ...opts, task: tree, commit: entries[0].sha } :
      { ...opts, entries: entries.map(item => ({ task: item.tree, commit: item.sha })) };
    if (!opts.task) { delete pinned.tasks; delete pinned.ready; delete pinned.commit; }
    delete pinned.cancel;
    delete pinned.retry;
    const request = { tree, live, shared: fs.realpathSync(shared), opts: pinned };
    await followLandingChain(landingChainFile(request.shared, request), request, fileURLToPath(import.meta.url), { cancel: opts.cancel, retry: opts.retry, signal,
      notices: entries.map(({ taskId, project }) => ({ taskId, project })) });
  }
  catch (error) { throw signal.aborted ? signal.reason : error; }
  finally { dispose(); }
}
if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => {
  console.error(`land: ${error.message}`);
  process.exitCode = error.exitCode ?? 1;
});
