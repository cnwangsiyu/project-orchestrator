#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { git, gitRun } from './lib/landing-git.mjs';
import { currentRelease, prepareRelease, activateRelease, installation } from './lib/kit-releases.mjs';
import { reconcileHubDispatch } from './lib/hub-dispatch.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { isMain } from './lib/is-main.mjs';
import { acquireLock, replaceRegularFile, withLock } from './lib/shared-file.mjs';
import { acquireCheckoutUpdateLock, landingHoldFile } from './skill-autoupdate.mjs';
import { disposeWorkerTask } from './lib/worker-disposition.mjs';
import { parseOptions, publicId } from './lib/task-storage.mjs';
import { devboxSuitePlan, openSuiteHosts, suiteTarget } from './lib/suite-placement.mjs';
import { suiteRegistry, landingSuites } from './lib/suite-registry.mjs';
import { suiteMemoryGiB } from './lib/suite-memory.mjs';
import { RES_SUITE_TIMEOUTS } from './res/test/run.mjs';
import { confirmsUsage, resReadbacks, smokeEntries } from './lib/landing-smoke.mjs';
import { runLandingGate, suiteCancellation } from './lib/suite-lifecycle.mjs';
import { suiteInputSnapshots, findSuiteReceipts, saveSuiteReceipts, passingRemoteRow } from './lib/suite-receipts.mjs';
import { processIdentityActive } from './lib/process-identity.mjs';
import { landingChainFile, followLandingChain, ownLandingChain } from './lib/landing-chain.mjs';
import { registerLanding, claimLandingBatch, finishLandingBatch, isolateLandingBatch,
  landingBatchWarnings, markLandingBatchGating } from './lib/landing-batch.mjs';

import { readBriefContract } from './lib/launch-contract.mjs';
import { readRecords } from './lib/global-rules.mjs';
import { reviewField } from './lib/review-contract.mjs';
import { reviewLaunchHistory, validReviewScope } from './lib/review-policy-data.mjs';
import { checkReviewGrowth } from './lib/review-growth.mjs';

const usage = `Usage: land.mjs --task DIR [--commit SHA] [--suites NAME,... | --changed | --all]
       land.mjs --ready [--tasks A,B,C] [--commit TASK=SHA ...]
       land.mjs --tasks A,B,C [--commit TASK=SHA ...]
       [--message TEXT] [--project SLUG] [--review-scope FEATURE] [--rules-push] [--no-switch] [--reload-hubs] [--dry-run]
       [--explain-failures | --no-explain-failures]
       [--keep-going] [--accept-not-run NAME,...] [--retry]
Runs the kit landing flow against origin/main; the default gate is --changed.
Failed suites are compared with the clean merge base by default.
Use run-all.mjs --list-suites to list names. SWITCH automatically reconciles hub dispatch without restarting running turns. --reload-hubs is a compatibility alias.`;
const mainRef = 'refs/remotes/origin/main';
const fetchMain = ['fetch', '--quiet', '--no-tags', 'origin', `refs/heads/main:${mainRef}`];
const result = (step, state, detail = '') => console.log(`${step} ${state}${detail ? ` ${detail}` : ''}`);
const credentialLine = /storePassword|keyPassword|password|passwd|secret|token|api_?Key|access_?Key|credential|auth|key|账号密码|密码|口令|密钥|令牌/i;
const masked = line => { const match = line.match(credentialLine); return match ? `[MASKED LINE: ${match[0]}]` : line; };

const paths = output => output.split('\0').filter(Boolean);
const head = (cwd, rev = 'HEAD') => git(cwd, 'rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`);
const delta = (cwd, before, after) => paths(git(cwd, 'diff', '--name-only', '-z', '--no-renames', before, after, '--'));
const ancestor = (cwd, before, after) => {
  const r = gitRun(cwd, ['merge-base', '--is-ancestor', before, after]);
  if (r.status === 0 || r.status === 1) return r.status === 0;
  throw Error('could not check revision ancestry');
};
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
    if (tree === live || tree === git(live, 'rev-parse', '--show-toplevel')) throw Error('task cannot be the live kit checkout');
    if (automatic && gitRun(tree, ['remote', 'get-url', 'origin']).stdout.trim() !== origin) continue;
    const commit = request.commit ?? commits.get(task) ?? commits.get(request.task) ?? 'HEAD';
    const sha = head(tree, commit);
    if (!ancestor(tree, sha, head(tree))) throw Error('--commit is not in the task worktree HEAD history');
    if (automatic) {
      if (gitRun(tree, ['cat-file', '-e', `${main}^{commit}`]).status !== 0)
        git(tree, 'fetch', '--quiet', '--no-tags', '--', live, main);
      if (ancestor(tree, sha, main)) continue;
    }
    if (used.has(task)) throw Error(`duplicate task ${task}`);
    used.add(task);
    const project = publicId(opts.project ?? 'orchestrator', 'project');
    const taskId = publicId(task, 'task');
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
  git(target, 'config', '--local', 'core.hooksPath', useHooks);
  // Worktree-local identities in the source repo are not picked up by clone.
  for (const setting of ['user.name', 'user.email']) {
    const value = gitRun(source, ['config', '--get', setting]);
    if (value.status === 0) git(target, 'config', '--local', setting, value.stdout.trim());
  }
  git(target, ...fetchMain);
  return head(target, mainRef);
}

function installPushHint(root) {
  fs.mkdirSync(root, { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'pre-push'), `#!/bin/sh
[ "$1" = origin ] && [ "$KIT_LAND" != 1 ] || exit 0
while read -r local_ref local_oid remote_ref remote_oid; do
  if [ "$remote_ref" = refs/heads/main ]; then
    printf '%s\\n' 'WARN: use scripts/land.mjs to land on main.' >&2
    break
  fi
done
exit 0
`, { mode: 0o755 });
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

function gatePlanArgs(live, names) {
  const memoryHistory = path.join(process.env.RULES_SHARED || path.join(os.homedir(), '.claude/orchestrator/_shared'), 'suite-memory');
  const linux = names.filter(name => suiteTarget(name) === 'devbox');
  const plan = devboxSuitePlan(linux.length,
    cores => openSuiteHosts(path.join(live, 'scripts/res/res'), cores, suiteMemoryGiB(memoryHistory, 'devbox', linux, cores)));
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

const ranAndFailed = row => row?.pass === false && row.status !== 'NOT RUN' && row.status !== 'INFRA RETRYABLE'
  && ['devbox', 'mini2'].includes(row.place) && suiteTarget(row.file) === row.place && !row.signal
  && (row.exit === null && row.error === 'ETIMEDOUT' || Number.isInteger(row.exit) && row.exit !== 0 && !row.error);
const retryableGate = message => Object.assign(Error(`${message}; retry with --retry after checking gate infrastructure`),
  { code: 'GATE_UNAVAILABLE', exitCode: 75 });
const infraDetail = rows => [...new Set(rows.filter(row => row.status === 'INFRA RETRYABLE' || row.error === 'REMOTE_UNAVAILABLE')
  .map(row => `${suiteTarget(row.file)}: ${typeof row.reason === 'string' && /^[a-z0-9-]+$/.test(row.reason) ? row.reason : 'transport unavailable'}`))].join(', ');

async function explainGateFailures({ root, live, run, base, tip, rows, env, round, signal }) {
  const failed = [...new Set(rows.filter(ranAndFailed).map(row => row.file))];
  if (!failed.length) return;
  const mergeBase = git(root, 'merge-base', base, tip);
  const clean = path.join(run, `baseline-${round}`);
  const report = path.join(run, `baseline-suites-${round}.json`);
  try {
    git(root, 'worktree', 'add', '--quiet', '--detach', clean, mergeBase);
    const argv = ['scripts/test/run-all.mjs', '--on', 'devbox', '--no-local-retry',
      '--files', failed.join(','), ...gatePlanArgs(live, failed), '--report', report];
    result('BASELINE', 'RUN', `${mergeBase} node ${argv.join(' ')}`);
    const checked = await executeGate(clean, argv.slice(1), env, signal);
    signal.throwIfAborted();
    const baseline = readGateRows(report) ?? [];
    if (head(clean) !== mergeBase || git(clean, 'status', '--porcelain')) {
      throw Error(`baseline suite changed its checkout; retained: ${clean}`);
    }
    for (const file of failed) {
      const matches = baseline.filter(row => row.file === file);
      const row = matches.length === 1 ? matches[0] : null;
      const transportConfirmed = !checked.error && !checked.signal && checked.status !== null
        && (checked.status === 0 || checked.status === 1 && baseline.some(ranAndFailed));
      const candidate = rows.find(row => row.file === file);
      const confirmed = transportConfirmed && row && row.place === suiteTarget(file)
        && (passingRemoteRow(row) || ranAndFailed(row));
      let classification = confirmed ? row.pass ? 'UNCONFIRMED' : 'pre-existing' : 'UNCONFIRMED';
      if (confirmed && passingRemoteRow(row) && row.place === suiteTarget(file)) {
        const isolationReport = path.join(run, `isolation-${round}-${failed.indexOf(file)}.json`);
        const isolatedArgs = ['--on', 'devbox', '--no-local-retry', '--files', file,
          '--shards', '1', '--parallel', '1', '--report', isolationReport];
        result('ISOLATION', 'RUN', `${file} on ${tip}; receipt: ${isolationReport}`);
        const isolated = await executeGate(root, isolatedArgs, env, signal);
        signal.throwIfAborted();
        const isolatedRows = readGateRows(isolationReport);
        const isolatedRow = isolatedRows?.length === 1 && isolatedRows[0].file === file ? isolatedRows[0] : null;
        const cleanCandidate = head(root) === tip && !git(root, 'status', '--porcelain');
        const transport = !isolated.error && !isolated.signal && cleanCandidate && ranAndFailed(candidate)
          && isolatedRow?.place === candidate.place;
        if (transport && isolated.status === 0 && passingRemoteRow(isolatedRow)) {
          const original = { ...candidate };
          Object.assign(candidate, isolatedRow, { status: 'FLAKE', isolationReceipt: isolationReport, originalFailure: original });
          classification = 'FLAKE (passed in isolation)';
        } else if (transport && isolated.status === 1 && ranAndFailed(isolatedRow)) classification = 'caused by this change';
      }
      result('BASELINE', 'INFO', `${file}: ${classification}; merge base ${mergeBase}; receipt: ${report}`);
    }
    if (checked.error || checked.signal) result('BASELINE', 'INFO', 'comparison did not finish normally');
    git(root, 'worktree', 'remove', clean);
  } catch (error) {
    for (const file of failed) result('BASELINE', 'INFO', `${file}: UNCONFIRMED; ${error.message}; inspect ${clean}`);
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

async function runGate(root, live, run, base, tip, opts, round, signal) {
  const registry = suiteRegistry(root, Object.fromEntries(Object.entries(RES_SUITE_TIMEOUTS)
    .filter(([file]) => fs.existsSync(path.join(root, 'scripts/res/test', file)))));
  const defaults = registry.filter(s => !s.targeted).map(s => s.name);
  const explicit = opts.suites ? [...new Set(opts.suites.split(','))] : null;
  const list = explicit ?? (opts.all ? null : landingSuites(registry, delta(root, base, tip)));
  const expected = list ?? defaults;
  for (const name of expected) if (!registry.some(s => s.name === name)) throw Error(`unknown suite ${name}; see run-all.mjs --list-suites`);
  const report = path.join(run, `suites-${round}.json`);
  const receipts = path.join(path.dirname(run), 'receipts');
  const snapshots = suiteInputSnapshots(root, tip, registry.filter(suite => expected.includes(suite.name)));
  const reused = opts['fresh-gate'] ? new Map() : findSuiteReceipts(receipts, root, tip, snapshots);
  for (const row of reused.values()) result('SUITES', 'REUSED', `${row.file}; receipt: ${row.reusedFrom}`);
  const pending = expected.filter(name => !reused.has(name));
  const argv = ['scripts/test/run-all.mjs', '--on', 'devbox', '--no-local-retry', '--report', report,
    ...gatePlanArgs(live, pending)];
  if (!opts['keep-going']) argv.push('--stop-on-failure');
  argv.push('--files', pending.join(','));
  if (pending.length) result('SUITES', 'RUN', `node ${argv.join(' ')}`);
  else result('SUITES', 'SKIP', 'all required inputs have passing receipts');
  const env = { ...process.env };
  delete env.KIT_LAND;
  for (const name of Object.keys(env)) if (name.startsWith('SUITE_') && name !== 'SUITE_CLAIM_TIMEOUT_MIN') delete env[name];
  const r = pending.length ? await executeGate(root, argv.slice(1), env, signal) : { status: 0 };
  signal.throwIfAborted();
  if (r.error?.code === 'ETIMEDOUT') throw retryableGate(`run-all timed out; receipt: ${report}`);
  const executed = pending.length ? readGateRows(report) : [];
  if (!executed) throw retryableGate(`run-all returned a missing or invalid suite receipt (expected a results array; exit ${r.status ?? r.signal ?? 'unknown'}): ${report}`);
  const rows = [...reused.values(), ...executed];
  fs.writeFileSync(report, JSON.stringify({ revision: tip, results: rows }, null, 2) + '\n', { mode: 0o600 });
  if (!r.error && !r.signal && (r.status === 0 || r.status === 1 && rows.some(ranAndFailed)) && head(root) === tip && !git(root, 'status', '--porcelain'))
    saveSuiteReceipts(receipts, tip, snapshots, rows);
  const explain = opts['no-explain-failures'] !== true && opts['explain-failures'] !== false;
  const compare = async (failures, gateRound) => {
    await explainGateFailures({ root, live, run, base, tip, rows: failures, env, round: gateRound, signal });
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
      const continuationArgs = argv.slice(1).filter(arg => arg !== '--stop-on-failure');
      continuationArgs[continuationArgs.indexOf('--files') + 1] = skipped.join(',');
      continuationArgs[continuationArgs.indexOf('--report') + 1] = continuationReport;
      result('SUITES', 'CONTINUE', `${skipped.join(', ')}; receipt: ${continuationReport}`);
      const continued = await executeGate(root, continuationArgs, env, signal);
      signal.throwIfAborted();
      const remaining = readGateRows(continuationReport);
      const missing = new Set(skipped);
      const complete = remaining && remaining.every(row => missing.delete(row.file)) && !missing.size;
      if (!complete || continued.error || continued.signal || continued.status === null)
        throw retryableGate(`incomplete or invalid continuation receipt after isolated flakes: ${continuationReport}`);
      const hadFailures = remaining.some(ranAndFailed);
      for (const row of remaining) rows[rows.findIndex(previous => previous.file === row.file)] = row;
      gateStatus = continued.status;
      if (explain && continued.status === 1 && hadFailures) {
        await compare(remaining, `${round}-continuation`);
      }
      fs.writeFileSync(report, JSON.stringify({ revision: tip, results: rows, continuationReceipt: continuationReport }, null, 2) + '\n', { mode: 0o600 });
      flakesOnly = (continued.status === 0 || continued.status === 1 && hadFailures)
        && rows.every(row => row.pass === true || row.status === 'NOT RUN');
    }
    if (!flakesOnly) {
      const outcome = r.error?.code || gateStatus || r.signal || 'unknown';
      if (gateStatus === 1 && !r.error && !r.signal && rows.some(ranAndFailed))
        throw Object.assign(Error(`run-all failed (${outcome}); receipt: ${report}`), { code: 'GATE_FAILED' });
      throw retryableGate(`run-all infrastructure incomplete (${infraDetail(rows) || outcome}); receipt: ${report}`);
    }
  }
  const infrastructure = infraDetail(rows);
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
  saveSuiteReceipts(receipts, tip, snapshots, rows);
  result('SUITES', 'OK', `${rows.length - notRun.length} passing remote receipts${notRun.length ? `; ${notRun.length} accepted NOT RUN` : ''}`);
  result('GATE', notRun.length ? 'PASS with NOT RUN:' : 'OK', notRun.length ? `${notRun.join(', ')}; ${tip}` : tip);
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

function smoke(tree, files, run, stage) {
  const probes = smokeEntries(tree, files);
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
    const pushed = gitRun(tree, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], { KIT_LAND: '1' });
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
  live = fs.realpathSync(live ?? path.join(os.homedir(), '.agents/skills/project-orchestrator'));
  const resolved = resolveLandingTasks(opts, { shared, live });
  if (!resolved.length) { result('READY', 'EMPTY', 'no unlanded DONE kit tasks'); return; }
  const { taskId, message } = resolved[0];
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
    for (const [step, detail] of Object.entries({ LOCK: 'register all members first; batch compatible ready landings; hold only integration and publication', INTEGRATE: 'fetch origin/main; merge the pinned commits in an isolated checkout', SMOKE_PRECHECK: 'probe changed entries in the integrated checkout', ASSERTIONS: 'print removed assertion lines', RULES_LINT: `${rulesMode}; check changed digest on initial and advancing candidates`, SUITES: `run-all.mjs --on devbox ${mode} (explicit placement-sized shards/parallelism; remote receipts only)`, GATE: 'require test receipts and a clean diff', RECHECK: 're-merge moving main; validate each suite input before reusing receipts', PUSH: 'non-force push to origin main', SWITCH: opts['no-switch'] ? 'skip' : `smoke a new immutable release, atomically switch ${live}, then publish the skills pin`, RULES_PUSH: opts['rules-push'] ? 'push the live rules digest' : 'skip', HUBS: opts['no-switch'] ? 'skip' : 'reconcile dispatch automatically; retain running turns', LEDGER: 'append one landing line per passing member', BOARD: `mark ${resolved.map(item => `${item.project}/${item.taskId}`).join(', ')} done with SHA`, DISPOSITION: 'close pending items for each accepted project/task' })) result(step, 'PLAN', detail);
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
      return unlock ? { unlock } : null;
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
    throw error;
  }
  if (completed) {
    const failures = submissions.map(item => item.read()).filter(item => item.status === 'failed');
    if (failures.length) throw Error(failures.map(item => `${item.taskId}: ${item.error}`).join('; '));
    result('BATCH', 'DONE', completed.revision);
    return completed.revision;
  }
  const unlockGate = () => { release?.(); release = null; };
  const relock = async () => {
    release = await waitFor('LOCK', () => acquireLock(path.join(state, 'queue'), { timeoutMs: 0, ownerPid: true }),
      { signal, pause: 100, timeout: 4 * 60 * 60 * 1000 });
  };
  const updateLocks = [];
  const unlockUpdates = async () => { for (const unlock of updateLocks.splice(0).reverse()) await unlock(); };
  let step = 'LOCK', pushed = null, batchFinished = false;
  try {
    items = claimLandingBatch(state, submission);
    if (!submissions.every(own => items.some(item => item.file === own.file))) throw Error('landing submissions were not all claimed');
    warnBatch(items);
    result('BATCH', 'OK', items.map(item => item.taskId).join(', '));
    result(step, 'OK');
    step = 'INTEGRATE';
    const run = fs.mkdtempSync(path.join(state, `${taskId}-`));
    const integration = path.join(run, 'integration');
    const hooks = path.join(run, 'hooks');
    installPushHint(hooks);
    let base = cloneForLanding(git(live, 'rev-parse', '--show-toplevel'), integration, hooks);
    for (const item of items) git(integration, 'fetch', '--quiet', '--no-tags', '--', item.tree, item.sha);
    let previous = head(live), tip, gateRound = 0;
    const mergeItems = group => {
      // A previous failing merge belongs only to this private checkout.
      if (gitRun(integration, ['rev-parse', '--verify', 'MERGE_HEAD']).status === 0) git(integration, 'merge', '--abort');
      git(integration, 'checkout', '--quiet', '--detach', base);
      let current = base;
      for (const item of group) current = integrate(integration, current, item.sha);
      return current;
    };
    const gateOptions = group => {
      const all = group.some(item => item.opts.all);
      const registry = suiteRegistry(integration, Object.fromEntries(Object.entries(RES_SUITE_TIMEOUTS)
        .filter(([file]) => fs.existsSync(path.join(integration, 'scripts/res/test', file)))));
      const selected = group.flatMap(item => item.opts.suites ? item.opts.suites.split(',') : landingSuites(registry, delta(integration, base, item.sha)) ?? []);
      const full = all || group.some(item => !item.opts.suites && landingSuites(registry, delta(integration, base, item.sha)) === null);
      return { ...opts, all: full, suites: full ? undefined : [...new Set(selected)].join(',') };
    };
    const evaluate = async (group, qualifiedTip) => {
      if (!release) await relock();
      step = 'INTEGRATE';
      tip = qualifiedTip ? integrate(integration, base, qualifiedTip) : mergeItems(group);
      const comparisonBase = base === tip && previous !== tip && ancestor(integration, previous, tip) ? previous : base;
      result(step, 'OK', `${tip} on ${base}; ${integration}`);
      step = 'SMOKE_PRECHECK';
      const changed = delta(integration, comparisonBase, tip);
      // Probe what the release smoke will probe: everything since the live
      // release, which may lag main when an earlier switch rolled back.
      smoke(integration, previous !== tip && ancestor(integration, previous, tip) ? delta(integration, previous, tip) : changed, run, step);
      step = 'ASSERTIONS'; auditAssertions(integration, comparisonBase, tip);
      step = 'RULES_LINT'; checkLandingRules(integration, changed, shared, rulesMode);
      unlockGate();
      step = 'GATE';
      warnBatch(group);
      markLandingBatchGating(group, true);
      try { await runGate(integration, live, run, comparisonBase, tip, gateOptions(group), ++gateRound, signal); }
      finally { markLandingBatchGating(group, false); }
    };
    ({ accepted, rejected } = await isolateLandingBatch(items, evaluate));
    for (const item of items.filter(item => rejected.has(item.file))) result('BATCH', 'REJECTED', `${item.taskId}: ${rejected.get(item.file)}`);
    if (!accepted.length) throw Error(rejected.get(submission.file) ?? 'no passing landings remain after batch split');
    // The private candidate is now the passing union. Gates of other callers
    // may have advanced main; acquire the publication lock and check again.
    await relock();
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
        const overlap = delta(integration, base, current).filter(file => touched.has(file));
        result(step, 'OK', `re-merged on ${current}; ${overlap.length ? 'overlap: ' + overlap.join(', ') : 'no overlap'}; checking suite receipts`);
        base = current;
        previous = head(live);
        await evaluate(accepted, tip);
        await relock();
        continue;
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
      const r = gitRun(integration, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], { KIT_LAND: '1' });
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

    if (opts['no-switch']) result('SWITCH', 'SKIP', '--no-switch');
    else {
      step = 'SWITCH';
      requireClean(live, previous);
      git(live, ...fetchMain);
      if (!ancestor(live, pushed, head(live, mainRef)) || !ancestor(live, previous, pushed)) throw Error('refusing a live rewind or unpinned switch');
      const candidate = prepareRelease(install, integration, pushed);
      step = 'SMOKE';
      try { smoke(candidate, delta(integration, previous, pushed), run, step); }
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
    if (submissions.some(item => rejected.has(item.file))) throw Error(`requested landings were rejected; passing peers landed ${pushed}`);
    return pushed;
  } catch (error) {
    result(step, error.code === 'GATE_UNAVAILABLE' ? 'RETRY' : 'FAIL', error.message);
    if (pushed) result('ORIGIN_MAIN', 'PUBLISHED', pushed);
    if (!batchFinished) finishLandingBatch(items.length ? items : submissions.map(item => ({ ...item.read(), file: item.file })), pushed, rejected, error.message);
    if (error.code === 'GATE_UNAVAILABLE') throw Object.assign(error, { published: pushed });
    throw Object.assign(Error(`landing stopped at ${step}`), { published: pushed });
  } finally {
    await unlockUpdates();
    unlockGate();
  }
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
    booleans: ['ready', 'retry', 'changed', 'all', 'rules-push', 'no-switch', 'reload-hubs', 'dry-run', 'explain-failures', 'no-explain-failures', 'keep-going', 'cancel'] });
  if (pos.length || (!opts.task && !opts.ready && !opts.tasks) || (opts.task && (opts.ready || opts.tasks)) ||
      (opts.tasks && opts.tasks.split(',').some(task => !task || task.startsWith('-'))) ||
      [opts.suites, opts.changed, opts.all].filter(Boolean).length > 1 ||
      (opts.commit && !(opts.task ? /^[a-f\d]{4,64}$/i : /^[^=,]+=[a-f\d]{4,64}(?:,[^=,]+=[a-f\d]{4,64})*$/i).test(opts.commit)) ||
      (opts.suites !== undefined && !/^[\w.\/:-]+(?:,[\w.\/:-]+)*$/.test(opts.suites)) ||
      (opts['accept-not-run'] !== undefined && !/^[\w.\/:-]+(?:,[\w.\/:-]+)*$/.test(opts['accept-not-run'])) ||
      (opts['no-switch'] && (opts['rules-push'] || opts['reload-hubs'])) ||
      (opts['explain-failures'] && opts['no-explain-failures']) || (opts.retry && opts.cancel)) throw Error(usage);
  return opts;
}

async function main(argv) {
  if (argv.length === 2 && argv[0] === '--chain-owner') {
    await ownLandingChain(argv[1], (request, signal, attempt) => land({ ...request.opts,
      'fresh-gate': attempt.retry }, { live: request.live, shared: request.shared, signal }));
    return;
  }
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) { console.log(usage); return; }
  const opts = parseLandingOptions(argv);
  const { signal, dispose } = suiteCancellation({ independent: true });
  try {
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
    await followLandingChain(landingChainFile(request.shared, request), request, fileURLToPath(import.meta.url), { cancel: opts.cancel, retry: opts.retry, signal });
  }
  catch (error) { throw signal.aborted ? signal.reason : error; }
  finally { dispose(); }
}
if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => {
  console.error(`land: ${error.message}`);
  process.exitCode = error.exitCode ?? 1;
});
