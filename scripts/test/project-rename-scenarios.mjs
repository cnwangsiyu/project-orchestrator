import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readProjectAliases, projectAliases, projectRenameMarker } from '../lib/project-aliases.mjs';
import { boardFile, projectForOwner, readBoard, refreshBoard, setTask } from '../lib/task-board.mjs';
import { readCardApproval } from '../board/card-approval.mjs';
import { parseWorkers } from '../board/sources.mjs';
import { createTaskSpec } from '../lib/pipeline/taskspec.mjs';
import { approvalIdentityMatches } from '../lib/pipeline/filters.mjs';
import { findDecision } from '../lib/global-rules.mjs';
import { validateResTaskDir } from '../lib/worker-launch.mjs';
import { completionLeases } from '../lib/worker-completion.mjs';
import { heldTaskResources } from '../lib/worker-reroute.mjs';
import { taskDirectory } from '../res/dora-project.mjs';
import { continuationProject } from '../lib/continuation-context.mjs';
import { nudgeContinuation } from '../lib/continuation.mjs';
import { loadProfile } from '../lib/devbox-export.mjs';

const scripts = fileURLToPath(new URL('../', import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-rename-')));
const root = path.join(tmp, 'state'), shared = path.join(root, '_shared'), dataRoot = path.join(tmp, 'code/.claude-data/orchestrator');
const from = 'web-old', to = 'web-new', owner = '33f6971e-3a77-4248-8c4e-ffc766f0a315';
const bundle = 'org.example.fixture', task = 'T1', cardId = 'C-FIXTURE', holder = 'fixture';
const source = path.join(dataRoot, from), destination = path.join(dataRoot, to);
const cards = path.join(shared, 'board/cards.ndjson'), apps = path.join(shared, 'device-apps.json');
const evidence = path.join(shared, 'worker-events.jsonl'), aliasesPath = path.join(shared, 'project-aliases.json');
const signing = path.join(shared, 'user-signing/registry.json'), scopeFile = path.join(shared, 'route-approvals.json');
const continuation = path.join(shared, `board/continuation/${from}.json`);
Object.assign(process.env, { HOME: tmp, ORCH_ROOT: root, RULES_SHARED: shared, ORCH_DATA_ROOT: dataRoot, RES_DIR: shared,
  ORCHESTRATOR_PROJECT: '', CODEX_ACCOUNTS: path.join(tmp, 'profiles.json') });
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
};
const read = file => fs.readFileSync(file, 'utf8');
const get = file => JSON.parse(read(file));
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000 });
const node = (file, ...args) => run(process.execPath, [path.join(scripts, file), ...args]);
const rename = (...args) => node('project-rename.mjs', '--from', from, '--to', to, ...args);
const ok = result => { assert.equal(result.status, 0, result.stderr); return result.stdout; };
const res = (...args) => run('bash', [path.join(scripts, 'res/res'), ...args]);
let leaseOwner;
try {
  write(process.env.CODEX_ACCOUNTS, {});
  const board = { schemaVersion: 1, project: from, tasks: [], note: `${from} free text` };
  write(path.join(root, from, 'board.json'), board);
  write(path.join(source, 'board.json'), board);
  write(path.join(source, 'tasks/T1/brief.md'), `# ${from} task`);
  write(continuation, { T1: { count: 2 } });
  const t = Date.now(), at = new Date(t - 1000).toISOString();
  write(cards, lines([{ id: cardId, event: 'asked', at, title: `${from} question`, project: from,
    devices: ['iphone11'], deviceTestPackage: bundle },
  { id: cardId, event: 'answered', at: new Date(t).toISOString(), project: from, approved: true }]));
  const artifact = path.join(source, 'tasks/T1/demo.ipa');
  write(signing, { entries: [{ id: 'pin', input: { path: artifact, sha256: 'synthetic-digest' },
    method: { argv: [artifact] }, requested_by: `${from} history` }] });
  write(apps, { schema: 1, devices: { 'iphone11': { [bundle]: { project: from, name: 'Fixture', version: '1', task, at: t,
    transferApprovedBy: from, transferReason: `loan from ${from}` },
  'org.example.other': { project: 'other', name: 'Other', version: '1', task, at: t,
    replacement: { owner: from, phase: 'active' }, reclaim: { project: from, borrower: 'other' } } } } });
  const attempt = { id: 'fixture-running', project: from, account: 'fixture', name: `old ${task}`, task, runId: 'fixture-live',
    owner, pid: process.pid, followerCommand: 'exec', event: 'running', t };
  write(evidence, lines([attempt]));
  const oldFlags = { name: `${from}-${task}`, project: from, 'task-dir': path.join(source, 'tasks', task), cwd: source };
  const make = flags => createTaskSpec({ category: 'lookup', flags, taskId: flags.name, requestId: 'fixture-request' });
  const original = make(oldFlags);
  const scope = { taskId: original.taskId, constraintHash: original.constraintHash };
  const record = { project: from, routeFlags: oldFlags, scopes: [scope], note: `Record for ${from}` };
  write(scopeFile, [record]);
  write(path.join(shared, 'resources.tsv'), 'iphone11\tdevice\topen\tfixture-udid\tfixture\n');
  leaseOwner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  assert.ok(leaseOwner.pid && leaseOwner.pid !== process.ppid);
  write(path.join(shared, 'locks/iphone11.d/info'), `by\t${holder}\nproject\t${from}\ntask\t${task}\npid\t${leaseOwner.pid}\nstart\t${Math.floor(Date.now() / 1000)}\nhost\t${os.hostname()}\n`);
  // Unrelated processes must keep working if the optional alias table is invalid.
  const other = 'lynx-view', lease = 'fixture-lease', otherBy = 'different-holder', otherTask = 'T17';
  const lockInfo = path.join(shared, `locks/${lease}.d/info`);
  const lockFixture = (project, task, pid) => write(lockInfo,
    `by\t${otherBy}\nproject\t${project}\ntask\t${task}\npid\t${pid}\nstart\t${Math.floor(t / 1000)}\nhost\t${os.hostname()}\n`);
  write(path.join(shared, 'resources.tsv'), `iphone11\tdevice\topen\tfixture-udid\tfixture\n${lease}\tcompute\topen\t-\tfixture\n`);
  setTask(other, otherTask, { title: 'Unrelated board', next: 'Run the synthetic check' });
  write(path.join(root, 'legacy name', 'board.json'), { ...board, project: 'legacy name' });
  assert.equal(continuationProject({ cwd: path.join(root, 'legacy name') }, {}), 'legacy name');
  const rows = ['T17', 'lynx-view-T17'].map(task => ({ project: other, task, name: task }));
  const workers = parseWorkers({ threads: rows });
  assert.notEqual(workers[0].taskRef, workers[1].taskRef);
  assert.notEqual(workers[0].routeRef, workers[1].routeRef);

  const absent = readProjectAliases();
  assert.equal(readProjectAliases(), absent, 'missing file is cached');
  write(aliasesPath, { first: 'a' });
  const initial = readProjectAliases();
  assert.equal(initial.resolve('first'), 'a');
  assert.equal(readProjectAliases(), initial, 'table is not reloaded if metadata is unchanged');
  write(aliasesPath, { first: 'same-inode' });
  assert.equal(readProjectAliases().resolve('first'), 'same-inode');
  const replacement = `${aliasesPath}.fixture`;
  write(replacement, { first: 'same-size0' });
  const times = fs.statSync(aliasesPath);
  fs.utimesSync(replacement, times.atime, times.mtime);
  fs.renameSync(replacement, aliasesPath);
  assert.equal(readProjectAliases().resolve('first'), 'same-size0');
  fs.unlinkSync(aliasesPath);

  const checkWarn = (result, reason) => {
    const output = ok(result);
    assert.equal((result.stderr.match(/WARNING: project aliases disabled/g) ?? []).length, 1, result.stderr);
    assert.match(result.stderr, reason);
    return output;
  };
  for (const [install, cleanup, reason] of [
    [() => write(aliasesPath, '{not json'), fs.unlinkSync, /invalid project alias JSON/],
    [() => write(aliasesPath, { [other]: from, [from]: other }), fs.unlinkSync, /cycle/],
    [() => write(aliasesPath, { [other]: '..' }), fs.unlinkSync, /invalid project alias slug/],
    [() => fs.mkdirSync(aliasesPath), fs.rmdirSync, /regular file/],
    [() => fs.symlinkSync('missing-alias-target', aliasesPath), fs.unlinkSync, /regular file/],
  ]) {
    install();
    lockFixture(other, otherTask, process.pid);
    assert.match(checkWarn(res('status'), reason), new RegExp(lease));
    assert.equal(JSON.parse(checkWarn(node('board.mjs', 'show', '--project', other, '--json'), reason)).tasks[0].id, otherTask);
    assert.match(checkWarn(res('return', lease, '--by', otherBy), reason), /returned fixture-lease/);
    assert.equal(fs.existsSync(lockInfo), false);
    cleanup(aliasesPath);
  }
  assert.equal(readProjectAliases().resolve('first'), 'first');

  // This lease is held by another PID and holder, so only task matching can block.
  const held = (p, name) => heldTaskResources(['--project', p], name);
  lockFixture(other, otherTask, leaseOwner.pid);
  for (const name of [otherTask, `${other}-${otherTask}`]) assert.match(held(other, name), /fixture-lease is still held/);
  lockFixture(other, `${other}-${otherTask}`, leaseOwner.pid);
  assert.match(held(other, `${other}-${otherTask}`), /fixture-lease is still held/);
  assert.equal(held(other, otherTask), null, 'no alias does not change matching in the reverse direction');
  assert.equal(held('unrelated', `${other}-${otherTask}`), null);
  ok(res('return', lease, '--by', otherBy));

  const before = [cards, apps, signing, scopeFile, evidence, continuation].map(read);

  const preview = JSON.parse(ok(rename('--dry-run', '--allow-running')));
  assert.equal(preview.deferred, true);
  assert.equal(preview.moves.length, 3);
  assert.equal(preview.workers.length, 1);
  const refused = rename('--apply');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /workers are active/);
  assert.equal(fs.existsSync(aliasesPath), false);
  const conflictApps = get(apps);
  conflictApps.devices.iphone11['org.example.other'].reclaim.borrower = to;
  write(apps, conflictApps);
  assert.match(rename('--apply', '--allow-running').stderr, /destination project already appears/);
  assert.equal(fs.existsSync(aliasesPath), false);
  write(apps, before[1]);
  ok(rename('--apply', '--allow-running'));
  assert.deepEqual([cards, apps, signing, scopeFile, evidence, continuation].map(read), before);
  for (const parent of [root, dataRoot]) assert.equal(fs.existsSync(path.join(parent, to)), false);
  assert.equal(boardFile(to), path.join(root, from, 'board.json'));
  assert.equal(readBoard(to).project, to);
  setTask(to, task, { title: 'New ticket', next: 'Synthetic next step' });
  assert.equal(readBoard(from).tasks[0].id, task);
  assert.equal(get(boardFile(from)).project, from);
  fs.mkdirSync(path.join(root, from, 'tasks', task), { recursive: true });
  for (const slug of [from, to]) assert.equal(taskDirectory(shared, { project: slug, task },
    { supplied: path.join(root, from, 'tasks', task) }), path.join(root, from, 'tasks', task));

  const conflictingRoot = path.join(root, to);
  fs.mkdirSync(conflictingRoot);
  for (const slug of [from, to]) {
    assert.throws(() => readBoard(slug), error => error.message.includes(path.join(root, from)) && error.message.includes(conflictingRoot));
    assert.throws(() => setTask(slug, 'T99', { title: 'Must not land' }), /project directory conflict/);
    assert.throws(() => taskDirectory(shared, { project: slug, task }, { supplied: path.join(root, from, 'tasks', task) }), /project directory conflict/);
  }
  assert.deepEqual(fs.readdirSync(conflictingRoot), []);
  fs.rmdirSync(conflictingRoot);

  lockFixture(from, `${from}-${task}`, leaseOwner.pid);
  for (const name of [task, `${from}-${task}`, `${to}-${task}`]) assert.match(held(to, name), /fixture-lease is still held/);
  assert.equal(held(other, `${to}-${task}`), null);
  ok(res('return', lease, '--by', otherBy));

  write(projectRenameMarker(shared), { from, to, pid: process.pid });
  fs.mkdirSync(path.join(shared, '.project-rename.lock'));
  for (const slug of [from, to]) assert.throws(() => setTask(slug, 'T99', { title: 'Blocked' }), /project rename in progress/);
  assert.equal(await nudgeContinuation(to, t), '');
  assert.equal(read(continuation), before[5]);
  assert.match(await nudgeContinuation(other, t), /T17 — start it now/);
  setTask(other, 'T19', { title: 'Can write during another project rename' });
  const launch = { account: 'fixture', thread: 'fixture-lock-only', t, defaults: { name: 'T20', task: 'T20', project: other } };
  const facts = { launches: [launch], events: [{ account: 'fixture', thread: launch.thread, project: other, name: 'T20',
    task: 'T20', t, event: 'running' }], live: { threads: [] } };
  await refreshBoard(other, { now: t, facts });
  assert.ok(readBoard(other).tasks.some(row => row.id === 'T20'), 'unrelated refresh persisted');
  await refreshBoard(to, { now: t, facts: { ...facts, launches: [{ ...launch, defaults: { ...launch.defaults, project: from } }],
    events: [{ ...facts.events[0], project: from }] } });
  assert.ok(!readBoard(to).tasks.some(row => row.id === 'T20'));
  fs.rmdirSync(path.join(shared, '.project-rename.lock'));
  fs.unlinkSync(projectRenameMarker(shared));

  const profileAliases = get(aliasesPath);
  write(aliasesPath, { ...profileAliases, 'vesdk-mainline': 'webview-followup' });
  assert.deepEqual(loadProfile('webview-followup'), loadProfile('vesdk-mainline'));
  write(aliasesPath, profileAliases);

  assert.equal(projectForOwner(owner, [{ t, defaults: { owner, project: from } }]), to);
  assert.equal(findDecision([{ t, project: from, name: `${from}-${task}`, category: 'lookup' }], `${to}-${task}`, t, to).project, from);
  const oldDecision = { t, project: from, name: `${from}-${task}`, category: 'lookup' };
  assert.equal(findDecision([oldDecision], task, t), null, 'no project scope does not add a bare-name base');
  assert.equal(findDecision([oldDecision], `${to}-${task}`, t), null, 'no project scope does not add a new-prefix base');
  assert.equal(findDecision([oldDecision], `${from}-${task}`, t), oldDecision);
  assert.equal(findDecision([oldDecision], task, t, 'other'), null);
  assert.equal(parseWorkers({ threads: [attempt] })[0].project, to);
  assert.ok((await readCardApproval(path.dirname(cards), { cardId, project: to, device: 'iphone11', bundle })).evaluate().scope);
  assert.match((await readCardApproval(path.dirname(cards), { cardId, project: 'other', device: 'iphone11', bundle })).error, /lease project/);
  assert.match(ok(res('device-app', 'check', '--device', 'iphone11', '--bundle', bundle, '--project', to)), /OWNED-BY-YOU/);
  assert.equal(res('device-app', 'check', '--device', 'iphone11', '--bundle', bundle, '--project', 'other').status, 4);
  assert.match(ok(res('device-app', 'claim', '--device', 'iphone11', '--bundle', bundle,
    '--project', to, '--name', 'Fixture', '--version', '1', '--task', task, '--by', holder,
    '--url-scheme', 'fixture-scheme')), /CLAIMED/);
  write(apps, before[1]);
  assert.equal(completionLeases({ project: to, task, shared }).held[0].id, 'iphone11');
  const listed = JSON.parse(ok(res('device-app', 'list', '--device', 'iphone11')));
  assert.equal(listed.find(row => row.bundle === 'org.example.other').replacement.owner, to);
  const newFlags = { ...oldFlags, project: to, name: `${to}-${task}`, 'task-dir': path.join(destination, 'tasks', task), cwd: destination };
  assert.equal(approvalIdentityMatches(make(newFlags), record, scope), true);
  assert.equal(approvalIdentityMatches(make({ ...newFlags, cwd: path.join(destination, 'different') }), record, scope), false);
  assert.equal(approvalIdentityMatches(make({ ...newFlags, project: 'other' }), record, scope), false);
  assert.equal(readProjectAliases().samePath(artifact, path.join(destination, 'tasks/T1/demo.ipa')), true);
  assert.equal(readProjectAliases().samePath(artifact, path.join(destination, 'tasks/T1/other.ipa')), false);
  assert.equal(readProjectAliases().samePath(artifact, path.join(tmp, to, 'tasks/T1/demo.ipa')), false);

  write(evidence, lines([attempt, { ...attempt, id: 'fixture-finished', event: 'finished', settled: true, t: t + 1 }]));
  const history = read(evidence);
  fs.mkdirSync(destination);
  assert.match(rename('--apply').stderr, /path conflict/);
  assert.equal(read(cards), before[0]);
  fs.rmdirSync(destination);
  fs.mkdirSync(`${apps}.lock`);
  assert.match(rename('--apply').stderr, /lock busy/);
  fs.rmdirSync(`${apps}.lock`);
  for (const writing of [boardFile(to), `${boardFile(to)}.refresh`, continuation]) {
    fs.mkdirSync(`${writing}.lock`);
    assert.match(rename('--apply').stderr, /project state is busy/);
    assert.equal(fs.existsSync(projectRenameMarker(shared)), false);
    fs.rmdirSync(`${writing}.lock`);
  }
  const result = ok(rename('--apply'));
  const journal = get(path.join(shared, `.project-rename-${from}-to-${to}.json`));
  assert.match(result, /compatibility links verified/);
  for (const move of journal.moves) assert.equal(fs.realpathSync(move.source), move.destination);
  assert.equal(fs.lstatSync(continuation).isSymbolicLink(), true);
  assert.equal(get(path.join(root, to, 'board.json')).project, to);
  assert.equal(get(path.join(destination, 'board.json')).project, to);
  assert.equal(validateResTaskDir(path.join(source, 'tasks/T1'), 'T1'), path.join(destination, 'tasks/T1'));
  for (const parent of [root, dataRoot]) {
    const oldTaskDir = path.join(parent, from, 'tasks', task), newTaskDir = path.join(parent, to, 'tasks', task);
    for (const project of [from, to]) for (const supplied of [oldTaskDir, newTaskDir]) {
      assert.equal(taskDirectory(shared, { project, task }, { supplied }), newTaskDir);
    }
  }
  const unrelatedLink = path.join(root, 'unrelated-directory');
  fs.symlinkSync(to, unrelatedLink);
  assert.throws(() => taskDirectory(shared, { project: to, task }, { supplied: path.join(unrelatedLink, 'tasks', task) }), /does not match/);
  fs.unlinkSync(unrelatedLink);
  assert.equal(read(path.join(destination, 'tasks/T1/brief.md')), `# ${from} task`);
  assert.equal(read(evidence), history);
  assert.equal(read(`${cards}.before-project-rename-${journal.stamp}`), before[0]);
  assert.equal(read(`${apps}.before-project-rename-${journal.stamp}`), before[1]);
  assert.equal(get(apps).devices['iphone11']['org.example.other'].replacement.owner, to);
  assert.equal(get(signing).entries[0].input.path, path.join(destination, 'tasks/T1/demo.ipa'));
  assert.equal(get(signing).entries[0].method.argv[0], artifact);
  assert.equal(get(signing).entries[0].input.sha256, 'synthetic-digest');
  assert.equal(get(scopeFile)[0].project, to);
  assert.deepEqual(get(scopeFile)[0].routeFlags, oldFlags);
  assert.equal(approvalIdentityMatches(make(newFlags), get(scopeFile)[0], scope), true);
  assert.equal(JSON.parse(read(cards).split('\n')[0]).title, `${from} question`);
  fs.unlinkSync(source); // Simulate interruption after a directory rename but before link creation.
  ok(rename('--apply'));
  assert.equal(fs.realpathSync(source), destination);
  assert.equal(JSON.parse(ok(rename('--dry-run'))).rewrites.length, 0);
  const phaseB = read(cards);
  write(cards, phaseB + lines([{ id: 'new-card', project: to }]));
  assert.match(rename('--rollback').stderr, /post-rename changes/);
  assert.equal(fs.realpathSync(source), destination);
  write(cards, phaseB);
  ok(rename('--rollback'));
  assert.equal(fs.lstatSync(source).isDirectory(), true);
  assert.equal(fs.existsSync(destination), false);
  assert.equal(read(signing), before[2]);
  assert.equal(read(cards), before[0]);
  assert.equal(readProjectAliases().resolve(from), to);
  assert.throws(() => projectAliases({ a: 'b', b: 'a' }), /cycle/);
  assert.throws(() => projectAliases({ a: '..' }), /slug/);
  console.log('PASS project alias phase A/B, worker and lease compatibility, exact scope, collision/lock refusal, backups and resume');
} finally {
  leaseOwner?.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
}
