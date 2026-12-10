import { reviewArgs, fixtureReviewBrief } from './helpers/review-intent.mjs';
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { taskWorkerSandbox, validateTaskContract, assertArtifactContract, repairLaunch } from '../lib/launch-contract.mjs';

const scripts = fileURLToPath(new URL('../', import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launch-contract-')));
const taskDir = path.join(root, 'tasks', 'W1449'), cwd = path.join(root, 'repo');
fs.mkdirSync(taskDir, { recursive: true }); fs.mkdirSync(cwd);
assert.equal(spawnSync('git', ['init', '--quiet', cwd]).status, 0);
const owner = '12345678-abcd-1234-abcd-123456789abc';
const routeArgs = ['implement', '--impact', 'throwaway', '--sandbox', 'workspace-write', '--project', 'fixture', '--name', 'W1449',
  '--cwd', cwd, '--task-dir', taskDir, '--owner', owner];
const snapshot = fileURLToPath(new URL('./fixtures/free-trae-fresh-ttadk-2026-11-15.json', import.meta.url));
const raw = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
const env = { ...process.env, HOME: root, RULES_SHARED: path.join(root, '_shared'), ROUTE_SNAPSHOT_FILE: snapshot,
  ROUTE_NOW: String(raw.decisionAt), ROUTE_LOG: '1', ROUTE_LOG_FILE: path.join(root, 'route-log.jsonl'), ORCHESTRATOR_OWNER: owner };
const route = args => spawnSync(process.execPath, [path.join(scripts, 'route.mjs'), ...args, '--json'], { env, encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });

try {
  const rejected = route(routeArgs);
  assert.equal(rejected.status, 2, rejected.stderr);
  assert.match(rejected.stderr, /GIT_WRITE_SANDBOX_UNSUPPORTED/);
  assert.match(rejected.stderr, /Fix: .*launch.*--route/);
  assert.doesNotMatch(rejected.stderr.split('Fix: ')[1], /--sandbox/);
  assert.equal(fs.existsSync(env.ROUTE_LOG_FILE), false);
  const fixed = route([...routeArgs.filter((arg, index) => index !== 3 && index !== 4), '--needs-git-write']);
  assert.equal(fixed.status, 0, fixed.stderr);
  const full = JSON.parse(fixed.stdout);
  assert.equal(full.pick.sandbox, 'danger-full-access');
  assert.ok(full.launchContract.commandHash);
  assert.match(rejected.stderr, /--needs-git-write/);
  console.log('PASS W1449 bounded Git contract refuses before recording a launch; the printed default-sandbox route works');

  const cli = route(['implement-hard', '--impact', 'service', '--needs-cli', 'ssh,bytedcli', '--sandbox', 'workspace-write',
    '--project', 'fixture', '--name', 'W1445', '--cwd', cwd, '--task-dir', taskDir, '--owner', owner]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).pick.sandbox, 'danger-full-access');
  console.log('PASS W1445 needs-cli determines effective full access independently of impact');
  fs.appendFileSync(path.join(taskDir, 'brief.md'), `\n${fixtureReviewBrief}\n`);
  const reviewer = route(reviewArgs(['review', '--needs-git-write', '--project', 'fixture', '--name', 'review-worktree', '--cwd', cwd, '--task-dir', taskDir, '--owner', owner]));
  assert.equal(reviewer.status, 0, reviewer.stderr);
  assert.equal(JSON.parse(reviewer.stdout).pick.sandbox, 'danger-full-access');

  for (const mode of ['read-only', 'workspace-write']) {
    const profile = taskWorkerSandbox(mode, taskDir, false);
    assert.deepEqual(profile.permissions.orchestrator_task.filesystem, { [taskDir]: 'write' });
    assert.equal(profile.permissions.orchestrator_task.extends, mode === 'read-only' ? ':read-only' : ':workspace');
    assert.deepEqual(profile.permissions.orchestrator_task.network, { enabled: false });
  }
  fs.writeFileSync(path.join(taskDir, 'brief.md'), 'Create a git worktree for tests.');
  assert.throws(() => validateTaskContract({ category: 'review', sandbox: 'workspace-write', cwd, taskDir, routeArgs }), { code: 'GIT_WRITE_SANDBOX_UNSUPPORTED' });
  fs.writeFileSync(path.join(taskDir, 'brief.md'), 'No commits; no push.');
  assert.throws(() => validateTaskContract({ category: 'review', flags: { 'needs-git-write': true }, sandbox: 'workspace-write', cwd, taskDir, routeArgs }), { code: 'GIT_WRITE_SANDBOX_UNSUPPORTED' });
  assert.doesNotThrow(() => validateTaskContract({ category: 'review', sandbox: 'workspace-write', cwd, taskDir }));
  assert.throws(() => validateTaskContract({ category: 'lookup', sandbox: 'read-only', cwd, taskDir: cwd, routeArgs }), { code: 'TASK_DIRECTORY_SANDBOX_UNSUPPORTED' });
  assert.doesNotThrow(() => validateTaskContract({ category: 'lookup', sandbox: 'read-only', cwd, taskDir }));
  assert.throws(() => validateTaskContract({ category: 'lookup', sandbox: 'workspace-write', cwd, taskDir, account: 'cursor', routeArgs }), { code: 'TASK_DIRECTORY_SANDBOX_UNSUPPORTED' });
  console.log('PASS worktree briefs and explicit Git writes refuse bounded modes; ordinary checks keep the bounded task grant');

  const out = path.join(taskDir, 'report-last.md');
  assert.throws(() => assertArtifactContract({ taskDir, out, reportFile: out }), { code: 'OUTPUT_ARTIFACT_COLLISION' });
  assert.throws(() => assertArtifactContract({ taskDir, out, brief: { text: 'Write report-last.md.' } }), { code: 'OUTPUT_ARTIFACT_COLLISION' });
  assert.doesNotThrow(() => assertArtifactContract({ taskDir, out, reportFile: path.join(taskDir, 'report.md') }));
  const repair = repairLaunch({ routeArgs: ['implement', '--read-only', '--sandbox=read-only', '--impact', 'throwaway', '--cwd', cwd] }, { sandbox: null, 'read-only': null });
  assert.doesNotMatch(repair, /--sandbox|--read-only/); assert.match(repair, /--impact.*throwaway/);
  console.log('PASS artifact collisions and both sandbox flag forms produce bounded, explicit diagnostics');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
