#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { isMain } from './lib/is-main.mjs';
import { acquireLock, replaceRegularFile, withLock } from './lib/shared-file.mjs';
import { acquireCheckoutUpdateLock, landingHoldFile } from './skill-autoupdate.mjs';
import { parseOptions, publicId } from './lib/task-storage.mjs';
import { devboxSuitePlan, openSuiteHosts, suiteTarget } from './lib/suite-placement.mjs';
import { suiteRegistry, landingSuites } from './lib/suite-registry.mjs';
import { RES_SUITE_TIMEOUTS } from './res/test/run.mjs';
import { confirmsUsage, resReadbacks, smokeEntries } from './lib/landing-smoke.mjs';
import { runLandingGate, suiteCancellation } from './lib/suite-lifecycle.mjs';

const usage = `Usage: land.mjs --task DIR [--commit SHA] [--suites NAME,... | --changed | --all]
       [--message TEXT] [--project SLUG] [--rules-push] [--no-switch] [--reload-hubs] [--dry-run]
       [--explain-failures | --no-explain-failures]
       [--keep-going] [--accept-not-run NAME,...]
Runs the kit landing flow against origin/main; the default gate is --changed.
Failed suites are compared with the clean merge base by default.
Use run-all.mjs --list-suites to list names. --reload-hubs: tell VAK first.`;
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'KIT_LAND', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete gitEnv[name];
const mainRef = 'refs/remotes/origin/main';
const fetchMain = ['fetch', '--quiet', '--no-tags', 'origin', `refs/heads/main:${mainRef}`];
const result = (step, state, detail = '') => console.log(`${step} ${state}${detail ? ` ${detail}` : ''}`);
const credentialLine = /storePassword|keyPassword|password|passwd|secret|token|api_?Key|access_?Key|credential|auth|key|账号密码|密码|口令|密钥|令牌/i;
const masked = line => { const match = line.match(credentialLine); return match ? `[MASKED LINE: ${match[0]}]` : line; };

function gitRun(cwd, args, env = {}) {
  return spawnSync('git', ['-c', 'submodule.recurse=false', '-c', 'commit.gpgSign=false', '-C', cwd, ...args], {
    env: { ...gitEnv, ...env }, encoding: 'utf8', timeout: 180_000, maxBuffer: 32 * 2 ** 20,
  });
}
function git(cwd, ...args) {
  const r = gitRun(cwd, args);
  if (r.status !== 0 || r.error) throw Error(`git ${args[0]} failed (${r.error?.code || r.status || r.signal}); check Git access and state in ${cwd}`);
  return r.stdout.replace(/\n$/, '');
}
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
    if (conflicts.length) throw Error(`CONFLICT ${conflicts.join(', ')}; inspect ${integration}`);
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

async function explainGateFailures(root, run, base, tip, rows, env, round, signal) {
  const failed = [...new Set(rows.filter(row => row.pass === false && row.status !== 'NOT RUN').map(row => row.file))];
  if (!failed.length) return;
  const mergeBase = git(root, 'merge-base', base, tip);
  const clean = path.join(run, `baseline-${round}`);
  const report = path.join(run, `baseline-suites-${round}.json`);
  try {
    git(root, 'worktree', 'add', '--quiet', '--detach', clean, mergeBase);
    const argv = ['scripts/test/run-all.mjs', '--on', 'devbox', '--no-local-retry',
      '--files', failed.join(','), '--shards', '1', '--parallel', '1', '--report', report];
    result('BASELINE', 'RUN', `${mergeBase} node ${argv.join(' ')}`);
    const checked = await executeGate(clean, argv.slice(1), env, signal);
    signal.throwIfAborted();
    const baseline = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')).results : [];
    if (head(clean) !== mergeBase || git(clean, 'status', '--porcelain')) {
      throw Error(`baseline suite changed its checkout; retained: ${clean}`);
    }
    for (const file of failed) {
      const matches = Array.isArray(baseline) ? baseline.filter(row => row.file === file) : [];
      const row = matches.length === 1 ? matches[0] : null;
      const transportConfirmed = !checked.error && !checked.signal && checked.status !== null
        && (checked.status === 0 || Array.isArray(baseline) && baseline.some(row => row.pass === false));
      const candidate = rows.find(row => row.file === file);
      const timeout = row?.pass === false && row.exit === null && row.error === 'ETIMEDOUT';
      const confirmed = transportConfirmed && candidate?.error !== 'REMOTE_UNAVAILABLE'
        && row && ['devbox', 'mini2'].includes(row.place) && (timeout || Number.isInteger(row.exit)
        && !row.error && typeof row.pass === 'boolean' && (row.pass === (row.exit === 0)));
      const classification = confirmed ? row.pass ? 'caused by this change' : 'pre-existing' : 'UNCONFIRMED';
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
  const plan = devboxSuitePlan(expected.filter(name => suiteTarget(name) === 'devbox').length,
    cores => openSuiteHosts(path.join(live, 'scripts/res/res'), cores));
  const argv = ['scripts/test/run-all.mjs', '--on', 'devbox', '--no-local-retry', '--report', report,
    '--shards', String(opts['keep-going'] ? plan.shards : 1), '--parallel', String(opts['keep-going'] ? plan.parallel : 1)];
  if (!opts['keep-going']) argv.push('--stop-on-failure');
  if (list) argv.push('--files', list.join(','));
  result('SUITES', 'RUN', `node ${argv.join(' ')}`);
  const env = { ...process.env };
  delete env.KIT_LAND;
  for (const name of Object.keys(env)) if (name.startsWith('SUITE_') && name !== 'SUITE_CLAIM_TIMEOUT_MIN') delete env[name];
  const r = await executeGate(root, argv.slice(1), env, signal);
  signal.throwIfAborted();
  if (r.error?.code === 'ETIMEDOUT') throw Error(`run-all timed out; receipt: ${report}`);
  const rows = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8')).results : null;
  if (r.status !== 0) {
    if (opts['no-explain-failures'] !== true && opts['explain-failures'] !== false && Array.isArray(rows)) {
      await explainGateFailures(root, run, base, tip, rows, env, round, signal);
      signal.throwIfAborted();
    } else if (opts['no-explain-failures'] !== true && opts['explain-failures'] !== false) {
      result('BASELINE', 'INFO', 'UNCONFIRMED: gate returned no suite receipt');
    }
    throw Error(`run-all failed (${r.error?.code || r.status || r.signal}); receipt: ${report}`);
  }
  const outstanding = new Set(expected);
  if (!Array.isArray(rows) || rows.some(row => !(row.pass === true || row.status === 'NOT RUN' && row.reason === 'resource-busy' && row.place === 'mini2')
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

function runnerIdle(live) {
  const escaped = live.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Discard the PID-only output. BSD pgrep's -q is not portable to procps.
  const r = spawnSync('pgrep', ['-f', `^([^ ]*/)?node[[:space:]].*${escaped}/scripts/(devbox-run|mini2-run)[.]mjs([[:space:]]|$)`], { stdio: 'ignore' });
  if (r.status !== 0 && r.status !== 1) throw Error('could not check whether live runners are idle');
  return r.status === 1;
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

function smoke(live, files, run) {
  const home = fs.mkdtempSync(path.join(run, 'smoke-'));
  const probes = smokeEntries(live, files);
  probes.push(...resReadbacks.map(argv => ({ file: 'scripts/res/res', argv, liveState: true })));
  for (const { file, argv, shell, liveState } of probes) {
    const r = command(live, file, argv, { shell, liveState, run: home });
    if ((liveState && r.status !== 0) || !confirmsUsage(r)) {
      const detail = `${r.stderr ?? ''}\n${r.stdout ?? ''}`.trim().split('\n').slice(0, 12).map(masked).join('\n');
      throw Error(`smoke failed: ${file} ${argv.join(' ')} (${r.error?.code || r.status || r.signal})${detail ? '\n' + detail : ''}`);
    }
    result('SMOKE', 'OK', `${file} ${argv.join(' ')}`);
  }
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

export async function land(opts, { signal = new AbortController().signal, live, shared = process.env.RULES_SHARED ?? path.join(os.homedir(), '.claude/orchestrator/_shared'), refresh = refreshDutyBoard, runnersIdle = runnerIdle } = {}) {
  live = fs.realpathSync(live ?? path.join(os.homedir(), '.agents/skills/project-orchestrator'));
  const { tree, task } = resolveTask(opts.task);
  if (tree === live) throw Error('task cannot be the live kit checkout');
  const sha = head(tree, opts.commit ?? 'HEAD');
  if (!ancestor(tree, sha, head(tree))) throw Error('--commit is not in the task worktree HEAD history');
  const project = publicId(opts.project ?? 'orchestrator', 'project');
  const taskId = publicId(task, 'task');
  const message = opts.message ?? git(tree, 'show', '-s', '--format=%s', sha);
  const mode = opts.suites ? `--files ${opts.suites}` : opts.all ? '(full gate)' : '(suites selected from the merged diff)';
  const rulesMode = landingRulesMode(shared);
  result('RESOLVE', 'OK', `${sha} ${tree}`);
  if (opts['dry-run']) {
    for (const [step, detail] of Object.entries({ LOCK: 'wait for the kit landing queue', INTEGRATE: 'fetch origin/main; merge the pinned commit in an isolated checkout', ASSERTIONS: 'print removed assertion lines', RULES_LINT: `${rulesMode}; check changed digest on initial and advancing candidates`, SUITES: `run-all.mjs --on devbox ${mode} (explicit placement-sized shards/parallelism; remote receipts only)`, GATE: 'require test receipts and a clean diff', RECHECK: 're-merge moving main, retest overlaps', PUSH: 'non-force push to origin main', SWITCH: opts['no-switch'] ? 'skip' : `switch ${live} to the tested SHA, smoke and restore on failure; then publish the skills pin`, RULES_PUSH: opts['rules-push'] ? 'push the live rules digest' : 'skip', HUBS: opts['reload-hubs'] ? 'tell VAK first; request reload' : 'skip', LEDGER: 'append one landing line', BOARD: `mark ${project}/${taskId} done with SHA` })) result(step, 'PLAN', detail);
    return;
  }
  fs.mkdirSync(shared, { recursive: true });
  const state = path.join(fs.realpathSync(shared), 'kit-landings');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const release = await waitFor('LOCK', () => acquireLock(path.join(state, 'queue'), { timeoutMs: 0, ownerPid: true }), { signal, pause: 500, timeout: 4 * 60 * 60 * 1000 });
  const updateLocks = [];
  let step = 'LOCK', pushed = null;
  try {
    result(step, 'OK');
    step = 'INTEGRATE';
    const run = fs.mkdtempSync(path.join(state, `${taskId}-`));
    const integration = path.join(run, 'integration');
    const hooks = path.join(run, 'hooks');
    installPushHint(hooks);
    let base = cloneForLanding(live, integration, hooks);
    git(integration, 'fetch', '--quiet', '--no-tags', '--', tree, sha);
    const previous = head(live);
    let tip = integrate(integration, base, sha);
    const comparisonBase = base === tip && previous !== tip && ancestor(integration, previous, tip) ? previous : base;
    result(step, 'OK', `${tip} on ${base}; ${integration}`);
    step = 'ASSERTIONS';
    auditAssertions(integration, comparisonBase, tip);
    step = 'RULES_LINT';
    checkLandingRules(integration, delta(integration, comparisonBase, tip), shared, rulesMode);
    step = 'GATE';
    await runGate(integration, live, run, comparisonBase, tip, opts, 1, signal);

    const parent = git(live, 'rev-parse', '--show-superproject-working-tree');
    if (!opts['no-switch']) {
      step = 'SWITCH_PRECHECK';
      for (const checkout of [live, parent].filter(Boolean)) {
        updateLocks.push(await waitFor(step, () => acquireCheckoutUpdateLock(shared, checkout), { signal }));
      }
      requireClean(live, previous);
      if (parent && git(parent, 'status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all')) throw Error('parent skills checkout has tracked edits');
      await waitFor('RUNNERS_IDLE', () => runnersIdle(live), { signal });
      result(step, 'OK', previous);
    }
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
        tip = integrate(integration, current, sha);
        base = current;
        result(step, 'OK', `re-merged on ${base}; ${overlap.length ? 'overlap: ' + overlap.join(', ') : 'no overlap; reusing suite receipts'}`);
        auditAssertions(integration, base, tip);
        step = 'RULES_LINT';
        checkLandingRules(integration, delta(integration, base, tip), shared, rulesMode);
        if (overlap.length) { step = 'GATE'; await runGate(integration, live, run, base, tip, opts, round, signal); continue; }
        git(integration, 'diff', '--check', base, tip, '--');
      } else {
        result(step, 'OK', base);
      }
      signal.throwIfAborted();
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
      result(step, 'RETRY', 'origin/main advanced before push');
    }
    if (!pushed) throw Error(`origin/main kept moving; stopping without a successful push${pushAttempted && !opts['no-switch'] ? `; check pending hold ${hold}` : ''}`);

    if (opts['no-switch']) result('SWITCH', 'SKIP', '--no-switch');
    else {
      step = 'SWITCH';
      await waitFor('RUNNERS_IDLE', () => runnersIdle(live));
      requireClean(live, previous);
      git(live, ...fetchMain);
      if (!ancestor(live, pushed, head(live, mainRef)) || !ancestor(live, previous, pushed)) throw Error('refusing a live rewind or unpinned switch');
      git(live, '-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', '--no-overwrite-ignore', '--detach', pushed);
      requireClean(live, pushed);
      result(step, 'OK', `${previous} -> ${pushed}`);
      step = 'SMOKE';
      try {
        smoke(live, delta(live, previous, pushed), run);
      } catch (error) {
        try {
          requireClean(live, pushed);
          git(live, '-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', '--no-overwrite-ignore', '--detach', previous);
          requireClean(live, previous);
          result('ROLLBACK', 'OK', `live restored to ${previous}; origin/main was not reverted; updater hold: ${hold}`);
        } catch (rollbackError) {
          result('ROLLBACK', 'FAIL', `${rollbackError.message}; verify live checkout immediately; updater hold: ${hold}`);
        }
        throw error;
      }
      fs.unlinkSync(hold);
      if (parent) { step = 'SKILLS_PIN'; publishSkillsPin(parent, live, pushed, integration, run, hooks, message); }
      else result('SKILLS_PIN', 'SKIP', 'standalone kit checkout');
      step = 'DUTY_BOARD'; refresh();
    }
    const runWorker = (name, argv) => {
      const r = command(live, 'scripts/codex-worker.mjs', argv, { liveState: true, timeout: 120_000 });
      if (r.status !== 0) throw Error(`${name} failed (${r.error?.code || r.status || r.signal})`);
      result(name, 'OK', (r.stdout || '').trim().split('\n').slice(-1).map(masked).join(''));
    };
    step = 'RULES_PUSH';
    if (opts['rules-push']) runWorker(step, ['rules-push', '--owner', '9850afbb-edd7-492b-b885-913ccbf40020']);
    else result(step, 'SKIP');
    step = 'HUBS';
    if (opts['reload-hubs']) {
      result(step, 'NOTICE', 'tell VAK first');
      runWorker(step, ['hub-reload', '--all', '--max-wait', '4h', '--background']);
    } else result(step, 'SKIP', 'not reloaded');
    step = 'LEDGER';
    const ledger = path.join(fs.realpathSync(shared), 'rules-owner-ledger.md');
    withLock(ledger, () => {
      const old = fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8') : '';
      if (!old.split('\n').some(line => line.includes(` landed ${pushed} (${taskId}) `))) {
        const line = `- ${new Date().toISOString()} landed ${pushed} (${taskId}) — ${message.replace(/\s+/g, ' ').trim()}; ${opts['no-switch'] ? 'live switch skipped' : 'live smoke passed'}; hubs ${opts['reload-hubs'] ? 'reload requested' : 'not reloaded'}.\n`;
        replaceRegularFile(ledger, (old && !old.endsWith('\n') ? '\n' : '') + line, { append: true });
      }
    }, { ownerPid: true });
    result(step, 'OK', ledger);
    step = 'BOARD';
    const board = command(opts['no-switch'] ? integration : live, 'scripts/board.mjs', ['set', taskId, '--project', project, '--state', 'done', '--note', `Landed ${pushed}${opts['no-switch'] ? ' (--no-switch)' : ''}`], { liveState: true });
    if (board.status !== 0) throw Error(`board update failed (${board.error?.code || board.status || board.signal})`);
    result(step, 'OK', `${project}/${taskId} ${pushed}`);
    return pushed;
  } catch (error) {
    result(step, 'FAIL', error.message);
    if (pushed) result('ORIGIN_MAIN', 'PUBLISHED', pushed);
    throw Error(`landing stopped at ${step}`);
  } finally {
    for (const unlock of updateLocks.reverse()) await unlock();
    release();
  }
}

async function main(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) { console.log(usage); return; }
  const { opts, pos } = parseOptions(argv, { values: ['task', 'commit', 'suites', 'message', 'project', 'accept-not-run'],
    booleans: ['changed', 'all', 'rules-push', 'no-switch', 'reload-hubs', 'dry-run', 'explain-failures', 'no-explain-failures', 'keep-going'] });
  if (pos.length || !opts.task || [opts.suites, opts.changed, opts.all].filter(Boolean).length > 1 ||
      (opts.commit && !/^[a-f\d]{4,64}$/i.test(opts.commit)) ||
      (opts.suites !== undefined && !/^[\w.\/:-]+(?:,[\w.\/:-]+)*$/.test(opts.suites)) ||
      (opts['accept-not-run'] !== undefined && !/^[\w.\/:-]+(?:,[\w.\/:-]+)*$/.test(opts['accept-not-run'])) ||
      (opts['no-switch'] && (opts['rules-push'] || opts['reload-hubs'])) ||
      (opts['explain-failures'] && opts['no-explain-failures'])) throw Error(usage);
  const { signal, dispose } = suiteCancellation();
  try { await land(opts, { signal }); }
  catch (error) { throw signal.aborted ? signal.reason : error; }
  finally { dispose(); }
}
if (isMain(import.meta.url)) main(process.argv.slice(2)).catch(error => {
  console.error(`land: ${error.message}`);
  process.exitCode = error.exitCode ?? 1;
});
