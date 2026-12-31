#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { boardFile, readBoard, setTask, linkTask, removeTask, archiveTasks, refreshBoard, resolveProject, rolloutFields, resultFields,
  workerFacts } from '../lib/task-board.mjs';
import { addQuestion, updateQuestion, readQueue, queueFile, deliverAnswers } from '../lib/user-queue.mjs';
import { allStatusProjects, projectStatus, statusMismatches, parseResourceHolds } from '../lib/task-status.mjs';
import { nudgeContinuation, readContinuation, continuationCounts } from '../lib/continuation.mjs';
import { boardReadiness } from '../lib/task-readiness.mjs';
import { readBoardSnapshot, readBoardSnapshotAsync } from '../lib/board-state.mjs';
import { iso, maskSecrets } from '../lib/task-storage.mjs';
import { saveLaunch, inheritedLaunch } from '../lib/worker-launch.mjs';
import { appendEvent } from '../lib/worker-events.mjs';
import { parseTaskSpec } from '../lib/pipeline/taskspec.mjs';
import { clockArgs, DAYTIME, fixtureClock } from './fixtures/fixture-clock.mjs';

const scripts = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'task-board-scenarios-'));
const root = path.join(tmp, 'orchestrator'), shared = path.join(root, '_shared'), owner = '36f5a9fd-1a0a-49b7-8baa-165a6cba0995';
const previous = { ...process.env };
// The board, hooks and concurrent CLI writers share one logical timeline.
const boardClock = fixtureClock(DAYTIME, { advance: 'shared' });
boardClock.install();
Object.assign(process.env, boardClock.env({ NODE_OPTIONS: process.env.NODE_OPTIONS, HOME: tmp, ORCH_ROOT: root, RULES_SHARED: shared, RES_DIR: shared,
  CODEX_ACCOUNTS: path.join(shared, 'accounts.json'), ORCHESTRATOR_OWNER: owner, ORCHESTRATOR_PROJECT: '' }));
fs.mkdirSync(shared, { recursive: true }); fs.writeFileSync(process.env.CODEX_ACCOUNTS, '{}');
const env = { ...process.env, CODEX_WORKER_THREAD: '', CODEX_WORKER_ACCOUNT: '', CODEX_WORKER_OWNER: '', CLAUDECODE: '',
  CLAUDE_JOB_DIR: '', CLAUDE_SESSION_ID: '', WORKER_EVENTS_FIXTURE: '{}' };
const cli = (script, args, extra = {}) => {
  const clock = script === 'status.mjs' ? clockArgs() : [];
  const result = spawnSync(process.execPath, [...clock, path.join(scripts, script), ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.error, undefined, `${script}: ${result.error?.message}`);
  assert.equal(result.status, 0, `${script}: ${result.stderr}`); return result.stdout;
};
const launch = (project, task, name, thread, time, extra = {}) => {
  const dir = path.join(shared, 'worker-launches/fixture'); fs.mkdirSync(dir, { recursive: true });
  const row = { account: 'fixture', thread, t: time, defaults: { project, task, name, owner, ...extra }, effectiveModel: 'gpt-6.1-sol', effort: 'high' };
  fs.writeFileSync(path.join(dir, `${thread}.json`), JSON.stringify(row)); return row;
};
const event = (project, name, thread, type, time, extra = {}) => ({ id: `${thread}-${type}-${time}`, runId: thread,
  account: 'fixture', project, name, owner, thread, event: type, t: time, pid: process.pid, model: 'gpt-6.1-sol', effort: 'high', ...extra });
const facts = (launches, events, live = []) => ({ launches, events, live: { threads: live, unresolved: [] } });
const taskOf = (project, task) => readBoard(project).tasks.find(row => row.id === task);
const children = new Set();
const until = async (test, label) => {
  const deadline = Date.now() + 10000;
  while (!test()) { if (Date.now() >= deadline) throw Error(`timeout: ${label}`); await new Promise(resolve => setTimeout(resolve, 20)); }
};
const asyncCli = (script, args) => {
  const child = spawn(process.execPath, [path.join(scripts, script), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child); let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; }); child.stdout.resume();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => child.kill('SIGTERM'), 20000);
    child.on('error', reject); child.on('close', code => { clearTimeout(timeout); children.delete(child); code === 0 ? resolve() : reject(Error(stderr || `exit ${code}`)); });
  });
};
try {
  const now = Date.now(), old = now - 3 * 86400000;
  cli('board.mjs', ['set', 'T1', '--project', 'alpha', '--title', 'Task One', '--state', 'queued', '--next', 'test', '--deps', 'T2,T3', '--note', 'owned']);
  let shown = JSON.parse(cli('board.mjs', ['show', '--project', 'alpha', '--task', 'T1', '--json']));
  assert.equal(shown.schemaVersion, 1); assert.equal(shown.tasks.length, 1); assert.deepEqual(shown.tasks[0].deps, ['T2', 'T3']);
  setTask('alpha', 'T-old', { state: 'done' }, old); setTask('alpha', 'T-new', { state: 'done' }, now);
  assert.deepEqual(archiveTasks('alpha', 2, now).map(task => task.id), ['T-old']);
  assert.equal(taskOf('alpha', 'T-old'), undefined); assert.match(fs.readFileSync(path.join(root, 'alpha/board-archive.jsonl'), 'utf8'), /T-old/);
  assert.deepEqual(archiveTasks('alpha', 2, now), []);
  assert.throws(() => setTask('alpha', '../escape', {})); assert.throws(() => setTask('alpha', 'T1', { auto: {} }));
  assert.throws(() => setTask('alpha', 'T1', { state: 'invalid' })); assert.throws(() => setTask('alpha', 'T1', { deadline: 'tomorrow' }));
  console.log('PASS board set/show/archive, schema and orchestrator-only validation');

  const healthAlert = { id: 'hook-health-fixture', account: 'monitor', event: 'message', kind: 'hook-health',
    runId: `hook-heartbeat-stale:${owner}:${now}`, name: 'Video Agent Kit 主对话', project: 'video-agent', owner, t: now };
  const ignoredEvents = [healthAlert,
    { ...healthAlert, id: 'rules-health-fixture', name: '全局规则主对话', project: 'orchestrator' },
    event('video-agent', 'monitor-alert', 'monitor-thread', 'message', now, { account: 'monitor' }),
    event('video-agent', 'health-alert', 'health-thread', 'message', now, { kind: 'hook-health' }),
    event('video-agent', 'identity-free', undefined, 'message', now, { runId: '' })];
  for (const project of ['video-agent', 'orchestrator']) {
    const board = await refreshBoard(project, { facts: facts([], ignoredEvents), now });
    assert.deepEqual(board.tasks, [], 'session/monitor alerts and identity-free events are not tasks');
  }
  const eventFixture = path.join(shared, 'worker-events.jsonl');
  fs.writeFileSync(eventFixture, ignoredEvents.map(row => JSON.stringify(row)).join('\n') + '\n');
  const readCommands = [['board.mjs', ['show']], ['board.mjs', ['refresh']], ['status.mjs', []]];
  for (const project of ['video-agent', 'orchestrator']) for (const [script, args] of readCommands) {
    const output = cli(script, [...args, '--project', project, '--json']);
    if (args[0] === 'refresh') assert.equal(output, '');
    const page = args[0] === 'refresh' ? readBoard(project) : JSON.parse(output);
    assert.deepEqual((page.board ?? page).tasks, [], `${script} ignores hook-health alerts`);
  }
  const invalidEvents = [event('video-agent', 'Invalid worker name', 'invalid-thread', 'running', now),
    event('video-agent', 'valid-name', 'invalid-task-thread', 'running', now, { task: '../escape' })];
  const validEvent = event('video-agent', 'valid-worker', 'valid-thread', 'running', now);
  const warnings = [], warn = console.warn;
  try {
    console.warn = message => warnings.push(message);
    const board = await refreshBoard('video-agent', { facts: facts([], [...ignoredEvents, ...invalidEvents, validEvent]), now });
    assert.deepEqual(board.tasks.map(row => row.id), ['valid-worker']);
  } finally { console.warn = warn; }
  assert.deepEqual(warnings, invalidEvents.map(() => 'board: skipping worker event with invalid task id'));
  fs.writeFileSync(eventFixture, [...ignoredEvents, ...invalidEvents, validEvent].map(row => JSON.stringify(row)).join('\n') + '\n');
  for (const [script, args] of readCommands) {
    const result = spawnSync(process.execPath, [path.join(scripts, script), ...args, '--project', 'video-agent', '--json'],
      { env, encoding: 'utf8', timeout: 20000 });
    assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr);
    if (args[0] === 'refresh') assert.equal(result.stdout, '');
    const page = args[0] === 'refresh' ? readBoard('video-agent') : JSON.parse(result.stdout);
    assert.deepEqual((page.board ?? page).tasks.map(row => row.id), ['valid-worker']);
    assert.deepEqual(result.stderr.trim().split('\n'), warnings, 'each invalid inferred id emits one warning');
  }
  fs.unlinkSync(eventFixture);
  console.log('PASS board show/refresh/status ignore monitor/session alerts and skip invalid inferred task ids');

  const log = path.join(tmp, 'codex.jsonl'), out = path.join(tmp, 'codex-last.md');
  fs.writeFileSync(log, [
    { type: 'response_item', timestamp: iso(now), payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'npm test -w app-ui --token fake-secret-123' }) } },
    { method: 'thread/tokenUsage/updated', params: { threadId: 'th1', tokenUsage: { total: { inputTokens: 12, cachedInputTokens: 3, outputTokens: 5 } } } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const started = now - 1000;
  const l1 = launch('beta', 'T-build', 'exact-worker-name', 'th1', started, { log, out });
  const e1 = event('beta', 'exact-worker-name', 'th1', 'running', started);
  await refreshBoard('beta', { facts: facts([l1], [e1]), now });
  let worker = taskOf('beta', 'T-build').auto.workers[0];
  assert.equal(taskOf('beta', 'T-build').state, 'running'); assert.equal(taskOf('beta', 'T-build').title, 'exact-worker-name');
  assert.equal(worker.thread, 'th1'); assert.equal(worker.model, 'gpt-6.1-sol'); assert.equal(worker.effort, 'high');
  assert.equal(worker.currentStep, 'running: npm test -w app-ui --token [MASKED]'); assert.equal(worker.tokens.input, 12);
  assert.ok(!JSON.stringify(readBoard('beta')).includes('fake-secret-123'));
  const cache = worker._rollout, originalRead = fs.readSync;
  const boardMtime = fs.statSync(boardFile('beta')).mtimeMs;
  fs.readSync = (...args) => { assert.fail('unchanged rollout must not be read/parsed'); return originalRead(...args); };
  try { await refreshBoard('beta', { facts: facts([l1], [e1]), now }); } finally { fs.readSync = originalRead; }
  assert.deepEqual(taskOf('beta', 'T-build').auto.workers[0]._rollout, cache);
  assert.equal(fs.statSync(boardFile('beta')).mtimeMs, boardMtime, 'unchanged refresh does not rewrite the board');
  setTask('beta', 'T-build', { next: 'review changes', note: 'manual note' }, now);
  assert.equal(taskOf('beta', 'T-build').auto.workers[0].thread, 'th1');
  const progress = event('beta', 'exact-worker-name', 'th1', 'message', now + 10, { kind: 'info', text: 'Validated build token=fake-secret-123' });
  await refreshBoard('beta', { facts: facts([l1], [e1, progress]), now: now + 11 });
  assert.equal(taskOf('beta', 'T-build').auto.workers[0].lastProgress, 'Validated build token=[MASKED]');
  assert.equal(taskOf('beta', 'T-build').next, 'review changes');
  setTask('beta', 'T-build', { state: 'waiting-user' }, now + 20);
  await refreshBoard('beta', { facts: facts([l1], [e1, progress]), now: now + 21 });
  assert.equal(taskOf('beta', 'T-build').state, 'waiting-user');
  const restart = event('beta', 'exact-worker-name', 'th1', 'running', now + 30);
  await refreshBoard('beta', { facts: facts([l1], [e1, restart]), now: now + 31 });
  assert.equal(taskOf('beta', 'T-build').state, 'running');
  setTask('beta', 'T-build', { state: 'blocked', blocker: 'external:orchestrator judgement' }, now + 50);
  const failed = event('beta', 'exact-worker-name', 'th1', 'failed', now + 40, { reason: 'compile error token=fake-secret-123' });
  await refreshBoard('beta', { facts: facts([l1], [e1, failed]), now: now + 51 });
  assert.equal(taskOf('beta', 'T-build').blocker, 'external:orchestrator judgement');
  const stalled = event('beta', 'exact-worker-name', 'th1', 'stalled', now + 60, { reason: 'quiet password=fake-secret-123' });
  await refreshBoard('beta', { facts: facts([l1], [e1, stalled]), now: now + 61 });
  assert.match(taskOf('beta', 'T-build').blocker, /^external:worker stalled: quiet password=\[MASKED\]/);
  fs.writeFileSync(out, '# Result\n\n## Summary\nImplemented the board safely.\n\n## Tests\n8 passed, 0 failed\nCommit: abc1234def567890\n');
  fs.utimesSync(out, (now + 69) / 1000, (now + 69) / 1000);
  const finished = event('beta', 'exact-worker-name', 'th1', 'finished', now + 70);
  await refreshBoard('beta', { facts: facts([l1], [e1, finished]), now: now + 71 });
  worker = taskOf('beta', 'T-build').auto.workers[0];
  assert.equal(taskOf('beta', 'T-build').state, 'review'); assert.equal(worker.result.summary, 'Implemented the board safely.');
  assert.equal(worker.result.commit, 'abc1234def567890'); assert.deepEqual(worker.result.tests, { passed: 8, failed: 0 });
  assert.equal(worker.finishedAt, iso(now + 70));
  setTask('beta', 'T-build', { state: 'done' }, now + 80);
  const late = event('beta', 'exact-worker-name', 'th1', 'finished', now + 81);
  await refreshBoard('beta', { facts: facts([l1], [e1, finished, late]), now: now + 82 });
  assert.equal(taskOf('beta', 'T-build').state, 'done');
  archiveTasks('beta', 0, now + 90);
  await refreshBoard('beta', { facts: facts([l1], [e1, finished]), now: now + 100 });
  assert.equal(taskOf('beta', 'T-build'), undefined, 'reads must not resurrect archived workers');
  assert.ok(rolloutFields(JSON.stringify({ method: 'item/completed', params: { item: { type: 'fileChange', changes: [{ path: 'scripts/res/res' }] } } })).currentStep.includes('editing scripts/res/res'));
  assert.equal(rolloutFields(JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'Preparing checks' }] } })).currentStep, 'Preparing checks');
  assert.ok(rolloutFields(JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'x'.repeat(500) }] } })).currentStep.length <= 120);
  assert.equal(resultFields('First paragraph.\n\nSecond paragraph.').summary, 'First paragraph.');
  for (const text of ['password=fake-secret-123', '--token fake-secret-123', 'API_KEY="fake-secret-123"', 'credential: fake-secret-123']) assert.ok(!maskSecrets(text).includes('fake-secret-123'));
  console.log('PASS auto creation, tail cache/tool/message extraction/masking/tokens/progress, state precedence, finished result, archive tombstones');

  const fallback = launch('gamma', undefined, 'fallback-exact', 'fallback-thread', now + 1);
  const fallbackEvent = event('gamma', 'fallback-exact', 'fallback-thread', 'running', now + 1);
  await refreshBoard('gamma', { facts: facts([fallback], [fallbackEvent]) });
  assert.ok(taskOf('gamma', 'fallback-exact'));
  linkTask('gamma', 'manual-task', 'fallback-thread');
  await refreshBoard('gamma', { facts: facts([fallback], [fallbackEvent]) });
  assert.equal(taskOf('gamma', 'manual-task').auto.workers[0].thread, 'fallback-thread');
  assert.equal(taskOf('gamma', 'fallback-exact'), undefined, 'empty auto row is removed on link');
  await refreshBoard('gamma', { facts: facts([fallback], [fallbackEvent]) });
  assert.equal(taskOf('gamma', 'fallback-exact'), undefined, 'linked thread never recreates its inferred row');
  const kept = launch('aliases', undefined, 'authored-worker', 'authored-thread', now);
  const keptEvent = event('aliases', 'authored-worker', 'authored-thread', 'running', now);
  await refreshBoard('aliases', { facts: facts([kept], [keptEvent]), now });
  setTask('aliases', 'authored-worker', { next: 'keep this context', note: 'owned' }, now + 1);
  linkTask('aliases', 'target', 'authored-thread', 'fixture');
  assert.equal(taskOf('aliases', 'authored-worker').aliasOf, 'target');
  assert.equal(taskOf('aliases', 'authored-worker').note, 'owned');
  assert.equal(taskOf('aliases', 'target').auto.workers[0].thread, 'authored-thread', 'link moves cached facts immediately');
  assert.throws(() => setTask('aliases', 'authored-worker', { state: 'done' }), /use board.mjs set target/);
  assert.deepEqual(JSON.parse(cli('board.mjs', ['show', '--project', 'aliases', '--json'])).tasks.map(row => row.id), ['target']);
  assert.deepEqual(JSON.parse(cli('status.mjs', ['--project', 'aliases', '--json'])).board.tasks.map(row => row.id), ['target']);
  linkTask('aliases', 'new-target', 'authored-thread', 'fixture');
  assert.equal(taskOf('aliases', 'authored-worker').aliasOf, 'new-target', 'alias chains flatten on relink');
  const aliasPage = await projectStatus('aliases', { facts: facts([kept], [keptEvent]), queue: [], resources: { state: 'KNOWN', holds: [] }, now });
  assert.deepEqual(aliasPage.board.tasks.map(row => row.id), ['new-target']);
  assert.equal(aliasPage.mismatches.length, 0);
  setTask('aliases', 'new-target', { state: 'done' }, now + 2);
  assert.deepEqual(new Set(archiveTasks('aliases', 0, now + 3).map(row => row.id)), new Set(['authored-worker', 'target', 'new-target']));
  await refreshBoard('aliases', { facts: facts([kept], [keptEvent]), now: now + 4 });
  assert.equal(readBoard('aliases').tasks.length, 0, 'archival leaves no dangling aliases or resurrected workers');
  assert.equal(resolveProject(undefined, [l1, fallback]), 'gamma');
  assert.equal(resolveProject('alpha', [l1, fallback]), 'alpha');
  process.env.ORCHESTRATOR_PROJECT = 'env-project'; assert.equal(resolveProject(undefined, []), 'env-project'); process.env.ORCHESTRATOR_PROJECT = '';
  saveLaunch('fixture', 'inherit-thread', { name: 'inherit-name', task: 'explicit-task', project: 'gamma', effort: 'high' }, owner);
  assert.equal(inheritedLaunch('fixture', { thread: 'inherit-thread' }).task, 'explicit-task');
  assert.equal(parseTaskSpec(['implement', '--impact', 'service', '--project', 'gamma', '--task', 'explicit-task'], { taskId: 'route-task', requestId: 'request' }).flags.task, 'explicit-task');
  console.log('PASS exact-name fallback, manual links, owner/env project defaults, launch task inheritance, router task option');
  const historical = [
    ['old-finished', 'finished', old], ['old-failed', 'failed', old], ['recent-finished', 'finished', now - 1000],
    ['recent-failed', 'failed', now - 1000], ['cutoff-finished', 'finished', now - 86400000], ['old-running', 'running', old],
  ];
  const historyLaunches = historical.map(([name, , time]) => launch('history', undefined, name, name, time));
  const historyEvents = historical.map(([name, state, time]) => event('history', name, name, state, time));
  historyEvents.push(event('history', 'old-finished', 'old-finished', 'message', now, { kind: 'info', text: 'late note' }));
  await refreshBoard('history', { facts: facts(historyLaunches, historyEvents), now });
  assert.equal(taskOf('history', 'old-finished'), undefined); assert.equal(taskOf('history', 'old-failed'), undefined);
  assert.equal(taskOf('history', 'recent-finished').state, 'review'); assert.equal(taskOf('history', 'recent-failed').state, 'blocked');
  assert.equal(taskOf('history', 'cutoff-finished').state, 'review'); assert.equal(taskOf('history', 'old-running').state, 'running');
  await refreshBoard('history', { facts: facts(historyLaunches, historyEvents), now: now + 3 * 86400000 });
  assert.equal(taskOf('history', 'recent-finished').state, 'review', 'existing rows are not retroactively discarded');
  linkTask('history', 'explicit-history', 'old-finished');
  await refreshBoard('history', { facts: facts(historyLaunches, historyEvents), now });
  assert.equal(taskOf('history', 'explicit-history').state, 'review', 'explicit links can import old workers');
  console.log('PASS 24h history cutoff, late notes, recent failure/completion, live rows, repeat refresh and explicit link');

  setTask('removal', 'mistake', { next: 'wrong row' }, now);
  assert.equal(JSON.parse(cli('board.mjs', ['remove', 'mistake', '--project', 'removal'])), 'mistake');
  assert.equal(taskOf('removal', 'mistake'), undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'removal/board-archive.jsonl'), 'utf8')).action, 'remove');
  await assert.rejects(removeTask('removal', 'missing', { facts: facts([], []) }), /no task/);
  const removalLaunch = launch('removal', undefined, 'inferred-mistake', 'removal-thread', now);
  const removalEvent = event('removal', 'inferred-mistake', 'removal-thread', 'running', now);
  const removalFacts = facts([removalLaunch], [removalEvent]);
  await refreshBoard('removal', { facts: removalFacts, now });
  await assert.rejects(removeTask('removal', 'inferred-mistake', { force: true, facts: removalFacts }), /orchestrator-owned/);
  linkTask('removal', 'owned-mistake', 'removal-thread');
  await assert.rejects(removeTask('removal', 'owned-mistake', { facts: removalFacts }), /live worker attached/);
  await removeTask('removal', 'owned-mistake', { force: true, facts: removalFacts, now: now + 10 });
  await refreshBoard('removal', { facts: removalFacts, now: now + 11 });
  assert.equal(readBoard('removal').tasks.length, 0, 'force removal does not resurrect a linked worker under its inferred name');
  const renewed = event('removal', 'inferred-mistake', 'removal-thread', 'running', now + 20);
  await refreshBoard('removal', { facts: facts([removalLaunch], [removalEvent, renewed]), now: now + 21 });
  assert.ok(taskOf('removal', 'inferred-mistake'), 'new lifecycle event can reopen a removed task');
  console.log('PASS remove CLI/archive audit, ownership/live guard, force, linked-worker tombstone and reopen');
  const handoff1 = launch('handoff', 'H1', 'handoff-worker', 'handoff-old', now);
  const handoff2 = launch('handoff', 'H1', 'handoff-worker', 'handoff-new', now + 10);
  await refreshBoard('handoff', { facts: facts([handoff1, handoff2], [event('handoff', 'handoff-worker', 'handoff-old', 'running', now),
    event('handoff', 'handoff-worker', 'handoff-old', 're-routed', now + 5), event('handoff', 'handoff-worker', 'handoff-new', 'finished', now + 20)]) });
  assert.equal(taskOf('handoff', 'H1').state, 'review', 'an inactive rerouted predecessor cannot keep a finished task running');

  setTask('queue-project', 'Q1', { state: 'queued' }, now);
  const questionArgs = { project: 'queue-project', question: 'Choose deployment', options: ['A', 'B'], recommended: 'A', default: 'Stay queued',
    deadline: iso(now + 86400000), task: 'Q1', raisedBy: owner };
  const q1 = addQuestion(questionArgs), q2 = addQuestion({ ...questionArgs, question: 'Choose region' });
  assert.equal(taskOf('queue-project', 'Q1').state, 'waiting-user');
  updateQuestion(q1, 'card'); updateQuestion(q1, 'answer', { choice: 'Use A exactly, with my wording.', note: 'Proceed' });
  assert.equal(readQueue().find(item => item.id === q1).choice, 'Use A exactly, with my wording.');
  let prints = 0;
  assert.deepEqual(await deliverAnswers({ owner: 'different-owner', print: () => { prints++; } }), []);
  await assert.rejects(deliverAnswers({ owner, print: () => { throw Error('closed stdout'); } }), /closed stdout/);
  assert.equal(readQueue().find(item => item.id === q1).acknowledgedAt, undefined);
  await deliverAnswers({ owner, print: items => { prints++; assert.equal(items[0].choice, 'Use A exactly, with my wording.'); } });
  assert.equal(taskOf('queue-project', 'Q1').state, 'waiting-user', 'other open question still waits');
  await deliverAnswers({ owner, print: () => { prints++; } }); assert.equal(prints, 1);
  updateQuestion(q2, 'answer', { choice: 'B' });
  const queueLock = `${queueFile()}.lock`;
  fs.mkdirSync(queueLock);
  const lockTime = Date.now() / 1000;
  fs.utimesSync(queueLock, lockTime, lockTime);
  assert.deepEqual(await deliverAnswers({ owner, print: () => assert.fail('locked queue cannot deliver') }), []);
  fs.rmdirSync(queueLock);
  await deliverAnswers({ owner, print: () => { prints++; } }); assert.equal(taskOf('queue-project', 'Q1').state, 'queued');
  const projectQuestion = addQuestion({ ...questionArgs, raisedBy: undefined }); updateQuestion(projectQuestion, 'answer', { choice: 'A' });
  assert.deepEqual(await deliverAnswers({ owner, project: 'wrong', print: () => assert.fail('wrong project') }), []);
  await deliverAnswers({ owner, project: 'queue-project', print: () => { prints++; } });
  assert.ok(readQueue().find(item => item.id === projectQuestion).acknowledgedAt);
  const closeId = addQuestion({ ...questionArgs, task: 'Q-close' }); updateQuestion(closeId, 'close');
  assert.equal(taskOf('queue-project', 'Q-close').state, 'queued');
  const runningQuestion = addQuestion({ ...questionArgs, task: 'Q-running' }, now + 200);
  const runningLaunch = launch('queue-project', 'Q-running', 'queue-worker', 'queue-thread', now + 100);
  const queueRunning = event('queue-project', 'queue-worker', 'queue-thread', 'running', now + 300);
  await refreshBoard('queue-project', { facts: facts([runningLaunch], [queueRunning]), now: now + 301 });
  assert.equal(taskOf('queue-project', 'Q-running').state, 'waiting-user', 'new worker events cannot release an unanswered queue item');
  updateQuestion(runningQuestion, 'answer', { choice: 'A' });
  await deliverAnswers({ owner, print: () => {} }); assert.equal(taskOf('queue-project', 'Q-running').state, 'running');
  assert.throws(() => updateQuestion(q1, 'answer', { choice: 'replace' }));
  assert.equal(JSON.parse(cli('user-queue.mjs', ['list', '--open', '--project', 'queue-project', '--json'])).length, 0);
  assert.ok(JSON.parse(cli('user-queue.mjs', ['list', '--all', '--json'])).length >= 4);
  assert.ok(fs.readFileSync(queueFile(), 'utf8').split('\n').filter(Boolean).length > readQueue().length, 'queue has append-only lifecycle records');
  console.log('PASS user queue add/card/verbatim answer/close, owner/project delivery once, print rollback, multiple-question waiting transitions');

  // Real hook subprocess, isolated from autoupdate/hubs; functional deadlines widened only for this check.
  const clock = path.join(tmp, 'hook-clock.mjs');
  fs.writeFileSync(clock, `const startup = Date.now();
    Date.now = () => startup;
    const timeout = globalThis.setTimeout;
    process.env.HOOK_DEADLINE_MS = '10000';
    const abort = AbortSignal.timeout;
    AbortSignal.timeout = ms => abort(Math.max(ms, 1000));
  `);
  const hookQuestion = addQuestion({ ...questionArgs, task: 'Q-hook' }); updateQuestion(hookQuestion, 'answer', { choice: 'Hook answer' });
  const hookInput = { session_id: owner, hook_event_name: 'Stop', session_title: 'Board Fixture 主对话', project: 'queue-project', cwd: tmp, stop_hook_active: false };
  const runHook = (input, exit = 0) => {
    const result = spawnSync(process.execPath, ['--import', clock, path.join(scripts, 'worker-inbox-hook.mjs')], { env,
      input: JSON.stringify(input), encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, exit, result.stderr);
    return exit === 2 ? result.stderr : result.stdout ? JSON.parse(result.stdout) : null;
  };
  assert.equal(runHook({ ...hookInput, stop_hook_active: true }), null); assert.equal(readQueue().find(item => item.id === hookQuestion).acknowledgedAt, undefined);
  assert.match(runHook(hookInput).reason, /User answered: Hook answer/);
  assert.match(runHook(hookInput, 2), /Q-hook.*start it now/);
  assert.equal(runHook(hookInput), null);
  assert.equal(taskOf('queue-project', 'Q-hook').state, 'queued');
  const startQuestion = addQuestion({ ...questionArgs, task: 'Q-session' }); updateQuestion(startQuestion, 'answer', { choice: 'SessionStart answer' });
  const startResult = runHook({ ...hookInput, hook_event_name: 'SessionStart', source: 'resume' });
  assert.match(startResult.hookSpecificOutput.additionalContext, /SessionStart answer/);
  assert.match(runHook(hookInput, 2), /Q-session.*start it now/);
  assert.equal(runHook(hookInput), null);
  console.log('PASS Stop/SessionStart hook delivery once, output format and stop-cycle guard');

  const stale = DAYTIME - 2 * 86400000;
  setTask('status-project', 'S-running', { state: 'running' }, stale);
  setTask('status-project', 'S-review', { state: 'review', blocker: 'external:review' }, stale);
  setTask('status-project', 'S-wait', { state: 'waiting-user' }, stale);
  setTask('status-project', 'S-overdue', { deadline: iso(DAYTIME - 10000) }, DAYTIME);
  const live = [{ name: 'orphan', thread: 'orphan-thread', account: 'fixture', startedAt: DAYTIME, lastActivityAt: DAYTIME }];
  const mismatches = statusMismatches({ board: readBoard('status-project'), live, queue: [], now: DAYTIME });
  assert.deepEqual(new Set(mismatches.map(row => row.kind)), new Set(['running-without-worker', 'old-review', 'overdue', 'unlinked-worker', 'waiting-without-question']));
  assert.equal(statusMismatches({ board: { tasks: [{ id: 'fresh', state: 'running', stateUpdatedAt: iso(DAYTIME - 1000), auto: { workers: [] } }] }, live: [], queue: [], now: DAYTIME }).length, 0);
  const holdText = 'heavy-lane-1 slot manual - owner (status-project/S-running) 2026-11-16 10:00 - test\niphone11 device allow connected somebody (other) 2026-11-16 10:00\n';
  assert.equal(parseResourceHolds(holdText, 'status-project').length, 1); assert.equal(parseResourceHolds(holdText, 'status').length, 0);
  assert.equal(parseResourceHolds(holdText.replace('owner (status-project', 'owner (session) (status-project'), 'status-project').length, 1);
  const page = await projectStatus('status-project', { facts: facts([], [], []), queue: [], resources: { state: 'KNOWN', holds: parseResourceHolds(holdText, 'status-project') }, now: DAYTIME });
  assert.equal(page.mismatches.length, 4); assert.equal(page.resources.holds[0].id, 'heavy-lane-1');
  const status = JSON.parse(cli('status.mjs', ['--project', 'status-project', '--json']));
  assert.equal(status.continuation.readyNotStarted, 1);
  assert.equal(status.continuation.waitingUserUncarded, 1);
  assert.equal(status.project, 'status-project'); assert.equal(status.resources.state, 'UNKNOWN'); assert.equal(status.mismatches.length, 4);
  assert.match(cli('status.mjs', ['--project', 'status-project']), /Live Workers:[\s\S]*User Queue:[\s\S]*Resource Holds[\s\S]*Mismatches:/);
  const resBin = path.join(tmp, 'res-fixture'), calls = path.join(tmp, 'res-calls');
  fs.writeFileSync(path.join(shared, 'resources.tsv'), 'fixture\n');
  fs.writeFileSync(resBin, `#!${process.execPath}\nconst fs=require('node:fs');if(process.argv.at(-1)!=='status')process.exit(2);fs.appendFileSync(process.env.RES_FIXTURE_CALLS,'status\\n');console.log(${JSON.stringify(holdText)});\n`, { mode: 0o755 });
  const resourcePage = JSON.parse(cli('status.mjs', ['--project', 'status-project', '--json'], { RES_BIN: resBin, RES_FIXTURE_CALLS: calls }));
  assert.equal(resourcePage.resources.state, 'KNOWN'); assert.equal(resourcePage.resources.holds.length, 1);
  fs.writeFileSync(calls, ''); cli('status.mjs', ['--json'], { RES_BIN: resBin, RES_FIXTURE_CALLS: calls });
  assert.equal(fs.readFileSync(calls, 'utf8'), 'status\n', 'all-project view captures res status once');
  fs.unlinkSync(path.join(shared, 'resources.tsv'));
  console.log('PASS compact status + all five mismatch classes, grace periods, exact-project resource holds, JSON');

  // 2026-12-31: a `show` by the nightly reading rewrote 20 rows, and `submit` then refused a correct item.
  setTask('readonly', 'R1', { state: 'queued', next: 'owned' });
  fs.writeFileSync(eventFixture, [event('readonly', 'ro-worker', 'ro-thread', 'running', Date.now() + 1, { task: 'R1' }),
    event('unwritten', 'new-worker', 'new-thread', 'running', Date.now() + 1, { task: 'N1' })].map(row => JSON.stringify(row)).join('\n') + '\n');
  const bytes = fs.readFileSync(boardFile('readonly'), 'utf8');
  const view = JSON.parse(cli('board.mjs', ['show', '--project', 'readonly', '--json'])).tasks[0];
  assert.deepEqual([view.state, view.next, view.auto.workers.map(row => row.name)], ['running', 'owned', ['ro-worker']], 'show has the fresh worker facts');
  assert.match(cli('board.mjs', ['show', '--project', 'readonly']), /R1\trunning\t.*\n  ro-worker: running/);
  assert.equal(fs.readFileSync(boardFile('readonly'), 'utf8'), bytes, 'show leaves the board byte-identical');
  assert.equal(JSON.parse(cli('board.mjs', ['show', '--project', 'unwritten', '--json'])).tasks[0].id, 'N1');
  assert.equal(fs.existsSync(path.dirname(boardFile('unwritten'))), false, 'show creates no board');
  cli('board.mjs', ['refresh', '--project', 'readonly']);
  assert.equal(taskOf('readonly', 'R1').state, 'running', 'refresh still writes');
  fs.unlinkSync(eventFixture);
  console.log('PASS board show computes fresh facts and writes nothing');
  await Promise.all([asyncCli('board.mjs', ['set', 'C1', '--project', 'concurrent', '--next', 'one']),
    asyncCli('board.mjs', ['set', 'C2', '--project', 'concurrent', '--next', 'two'])]);
  assert.deepEqual(new Set(readBoard('concurrent').tasks.map(task => task.id)), new Set(['C1', 'C2']));
  const args = ['add', '--project', 'concurrent', '--question', 'Choose', '--option', 'A', '--option', 'B', '--default', 'Wait', '--deadline', iso(DAYTIME + 86400000)];
  await Promise.all([asyncCli('user-queue.mjs', args), asyncCli('user-queue.mjs', args)]);
  assert.equal(readQueue().filter(item => item.project === 'concurrent').length, 2);
  console.log('PASS concurrent board and queue writers preserve both updates');

  const transport = path.join(scripts, 'test/fixtures/worker-events-transport.mjs');
  const workerArgs = ['--import', transport, path.join(scripts, 'codex-worker.mjs'), 'start', '--account', 'main', '--owner', owner,
    '--cwd', tmp, '--sandbox', 'read-only', '--effort', 'high', '--model', 'fixture', '--project', 'worker-project', '--task', 'worker-task',
    '--name', 'worker-name', '--log', path.join(tmp, 'worker.jsonl'), '--out', path.join(tmp, 'worker-last.md'), 'Follow fixture.'];
  let workerResult = spawnSync(process.execPath, workerArgs, { env: { ...env, WORKER_EVENTS_FIXTURE: JSON.stringify({ thread: 'live-fixture', final: '## Summary\nFixture completed.\n\n2 passed, 0 failed\nCommit: abc1234567890' }) }, encoding: 'utf8', timeout: 20000 });
  assert.equal(workerResult.status, 0, workerResult.stderr);
  const finalBoard = JSON.parse(cli('board.mjs', ['show', '--project', 'worker-project', '--json']));
  assert.equal(finalBoard.tasks[0].id, 'worker-task'); assert.equal(finalBoard.tasks[0].state, 'review'); assert.equal(finalBoard.tasks[0].auto.workers.length, 1, 'provisional start collapses into thread');
  assert.equal(finalBoard.tasks[0].auto.workers[0].result.summary, 'Fixture completed.');
  const holdArgs = workerArgs.map(value => value === 'worker-task' ? 'auto-only-task' : value === 'worker-name' ? 'auto-only-name' : value);
  const held = spawn(process.execPath, holdArgs, { env: { ...env, WORKER_EVENTS_FIXTURE: JSON.stringify({ thread: 'auto-only-thread', hold: true }) }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(held); held.stdout.resume(); held.stderr.resume();
  const heldDone = new Promise(resolve => held.on('close', () => { children.delete(held); resolve(); }));
  await until(() => taskOf('worker-project', 'auto-only-task')?.auto.workers.some(worker => worker.thread === 'auto-only-thread'), 'start event auto refresh without show');
  assert.equal(taskOf('worker-project', 'auto-only-task').state, 'running');
  cli('codex-worker.mjs', ['--account', 'main', 'note', '--thread', 'auto-only-thread', '--kind', 'info', 'Automatic fixture progress']);
  await until(() => taskOf('worker-project', 'auto-only-task')?.auto.workers.some(worker => worker.lastProgress === 'Automatic fixture progress'), 'note event auto refresh without show');
  held.kill('SIGTERM'); await heldDone;
  fs.mkdirSync(path.join(root, 'broken-project'), { recursive: true }); fs.writeFileSync(boardFile('broken-project'), 'not JSON');
  const brokenArgs = workerArgs.map(value => value === 'worker-project' ? 'broken-project' : value === 'worker-task' ? 'broken-task' : value);
  workerResult = spawnSync(process.execPath, brokenArgs, { env: { ...env, WORKER_EVENTS_FIXTURE: JSON.stringify({ thread: 'broken-fixture' }) }, encoding: 'utf8', timeout: 20000 });
  assert.equal(workerResult.status, 0, 'board refresh failure never fails the worker');
  assert.equal(fs.readFileSync(boardFile('broken-project'), 'utf8'), 'not JSON', 'refresh does not overwrite corrupt data');
  appendEvent({ ...event('worker-project', 'worker-name', 'live-fixture', 'message', Date.now()), kind: 'info', text: 'Fixture info' });
  const observed = await workerFacts(); assert.ok(observed.events.length); assert.equal(observed.live.threads.length, 0);
  console.log('PASS codex-worker task lifecycle/result integration, provisional collapse, refresh failure fail-open, no hub reads');

  // Inbox notices have a run id and a name, but no worker behind them. They leave the board alone, new row or old.
  const noticeAt = Date.now(), noticeProject = 'notice-project', real = launch(noticeProject, 'real-task', 'real-worker', 'real-thread', noticeAt - 5000);
  setTask(noticeProject, 'nightly-review-2026-12-29', { state: 'done' }, noticeAt - 4000);
  const notice = (runId, name, extra = {}) => ({ id: runId, runId, name, owner, event: 'message', kind: 'info', wake: false, t: noticeAt - 1000, text: 'Fixture notice', ...extra });
  const notices = [notice('nightly/2026-12-29/fixture/state-hygiene', 'nightly-review-2026-12-29'), notice('nightly/2026-12-30/fixture/findings', 'nightly-review-2026-12-30'),
    notice('company-cli:ttadk:ttadk:status-timeout:2026-12-30', 'company-cli', { account: 'ttadk', kind: 'risk', wake: true }),
    notice('login-incident', 'company-login', { account: 'ttadk', kind: 'risk', wake: true })];
  const quietBoard = fs.readFileSync(boardFile(noticeProject), 'utf8');
  // The owner's launch gives a notice without a project this project, as on a real board.
  await refreshBoard(noticeProject, { facts: facts([], notices.map(row => ({ ...row, project: noticeProject }))) });
  assert.equal(fs.readFileSync(boardFile(noticeProject), 'utf8'), quietBoard, 'notices change nothing on the board');
  await refreshBoard(noticeProject, { facts: facts([real], [...notices, event(noticeProject, 'real-worker', 'real-thread', 'finished', noticeAt - 500),
    { ...event(noticeProject, 'exec-worker', null, 'running', noticeAt - 900), runId: 'exec-run', followerCommand: 'exec' },
    event(noticeProject, 'noted-worker', 'noted-thread', 'message', noticeAt - 800, { kind: 'info', text: 'Only a progress note is left' })]) });
  assert.deepEqual(readBoard(noticeProject).tasks.map(row => row.id).sort(), ['exec-worker', 'nightly-review-2026-12-29', 'noted-worker', 'real-task'], 'real workers still get their rows');
  assert.equal(taskOf(noticeProject, 'real-task').state, 'review', 'a real finish lands on its task');
  assert.equal(taskOf(noticeProject, 'nightly-review-2026-12-29').state, 'done');
  const primary = 'orchestrator', repo = 'project-orchestrator', migrationAt = Date.now();
  const legacyDir = path.join(root, repo), legacyFile = path.join(legacyDir, 'board.json');
  const staleAt = migrationAt - 8 * 86400000;
  setTask(primary, 'split', { title: 'Owner title', state: 'blocked', blocker: 'external:owner judgement', next: 'Keep owner next', note: 'Keep owner note' }, staleAt);
  setTask(primary, 'removed-split', { state: 'done' }, staleAt);
  archiveTasks(primary, 1, migrationAt - 10);
  const cached = (thread, state, eventAt) => ({ account: 'fixture', thread, runId: thread, state, eventAt,
    updatedAt: new Date(migrationAt).toISOString(), project: repo });
  const row = (id, workers, fields = {}) => ({ id, title: id, state: 'queued', next: '', blocker: '', deps: [], auto: { workers }, ...fields });
  const stateOld = '2026-12-11T07:45:00.000Z', stateNew = '2026-12-11T07:49:00.000Z';
  const cancelled = { state: 'cancelled', note: 'Cancelled at 07:49Z', next: 'Keep cancelled next', blocker: 'external:cancelled',
    stateSource: 'orchestrator', stateUpdatedAt: stateNew, updatedAt: stateNew };
  const queued = { state: 'queued', note: 'Older queued note', next: 'Older queued next', blocker: '',
    stateSource: 'orchestrator', stateUpdatedAt: stateOld, updatedAt: '2026-12-11T08:05:00.000Z' };
  for (const [label, current, incoming, expected] of [
    ['newer-alias', queued, cancelled, cancelled],
    ['newer-canonical', cancelled, queued, cancelled],
    ['updatedAt-fallback', { ...queued, stateUpdatedAt: null, updatedAt: stateOld }, { ...cancelled, stateUpdatedAt: null }, cancelled],
    ['mixed-timestamps', { ...queued, stateUpdatedAt: null, updatedAt: stateOld }, cancelled, cancelled],
    ['alias-updatedAt-fallback', queued, { ...cancelled, stateUpdatedAt: null }, cancelled],
    ['newer-worker-state', queued, { ...cancelled, stateSource: 'worker' }, cancelled],
    ['equal-timestamps', cancelled, { ...queued, stateUpdatedAt: stateNew }, cancelled],
  ]) {
    const caseRoot = path.join(tmp, `state-merge-${label}`);
    const ids = ['routing-nightly-review-2026-11-18-attempt-1', 'routing-nightly-review-2026-11-19-attempt-1'];
    for (const [project, fields] of [[primary, current], [repo, incoming]]) {
      fs.mkdirSync(path.join(caseRoot, project), { recursive: true });
      fs.writeFileSync(path.join(caseRoot, project, 'board.json'), JSON.stringify({ schemaVersion: 1, project,
        tasks: ids.map(id => row(id, [], fields)) }));
    }
    const options = { root: caseRoot, shared }, snapshot = readBoardSnapshot(primary, options);
    assert.deepEqual(await readBoardSnapshotAsync(repo, options), snapshot, `${label}: async reader agrees`);
    assert.equal(snapshot.board.tasks.length, 2, `${label}: duplicate task ids collapse`);
    for (const task of snapshot.board.tasks) assert.deepEqual([task.state, task.note, task.next, task.blocker],
      [expected.state, expected.note, expected.next, expected.blocker], `${label}: state fields stay together`);
    if (label === 'alias-updatedAt-fallback') {
      fs.writeFileSync(path.join(caseRoot, primary, 'board.json'), JSON.stringify(snapshot.board));
      fs.mkdirSync(path.join(caseRoot, 'routing'));
      fs.writeFileSync(path.join(caseRoot, 'routing/board.json'), JSON.stringify({ schemaVersion: 1, project: 'routing',
        tasks: ids.map(id => row(id, [], { state: 'blocked', stateSource: 'orchestrator',
          stateUpdatedAt: '2026-12-11T08:00:00.000Z' })) }));
      assert.ok(readBoardSnapshot(primary, options).board.tasks.every(task => task.state === 'blocked'),
        'combined activity updatedAt cannot hide a later state from another alias');
    }
  }
  console.log('PASS duplicate alias tasks keep the newer state and owner fields with timestamp fallback');
  // A legacy owner judgement must also win when the canonical row only has worker facts.
  const ownerBoard = readBoard(primary);
  ownerBoard.tasks.push(row('legacy-owned', [cached('canonical-peer', 'finished', migrationAt - 50)],
    { state: 'review', stateSource: 'worker', stateUpdatedAt: new Date(migrationAt - 50).toISOString() }));
  fs.writeFileSync(boardFile(primary), JSON.stringify(ownerBoard));
  fs.mkdirSync(legacyDir);
  const legacy = JSON.stringify({ schemaVersion: 1, project: repo, tasks: [
    row('split', [cached('split-thread', 'finished', migrationAt - 500)], { state: 'review', blocker: 'external:worker finished' }),
    row('removed-split', [cached('removed-thread', 'unknown', staleAt)]),
    row('old-probe', [cached('old-probe-thread', 'unknown', staleAt)]),
    row('old-accept', [cached('old-accept-thread', 'finished', staleAt)]),
    row('adopted', [cached('adopted-thread', 'unknown', staleAt)], { stateSource: 'orchestrator', next: 'Dispatch deliberately' }),
    row('legacy-dep', [], { deps: ['legacy-done'], next: 'Dispatch after migrated dependency' }),
    row('legacy-owned', [cached('legacy-peer', 'unknown', staleAt)], { title: 'Legacy owner title', state: 'blocked',
      stateSource: 'orchestrator', orchestratorUpdatedAt: new Date(staleAt).toISOString(),
      stateUpdatedAt: new Date(migrationAt - 40).toISOString(), blocker: 'external:legacy owner judgement',
      next: 'Keep legacy next', note: 'Keep legacy note', deps: ['legacy-done'] }),
  ] });
  fs.writeFileSync(legacyFile, legacy);
  fs.writeFileSync(path.join(legacyDir, 'board-archive.jsonl'), JSON.stringify({ project: repo, schemaVersion: 1,
    archivedAt: new Date(staleAt).toISOString(), task: row('legacy-done', [], { state: 'done' }) }) + '\n');
  assert.equal(boardFile(repo), boardFile(primary));
  assert.equal(resolveProject(repo), primary);
  assert.equal(taskOf(repo, 'split').title, 'Owner title');
  assert.equal(taskOf(primary, 'removed-split'), undefined, 'migration respects the owner archive');
  const newLaunch = launch(repo, 'new-kit-task', 'new-kit-worker', 'new-kit-thread', migrationAt);
  const newEvent = event(repo, 'new-kit-worker', 'new-kit-thread', 'running', migrationAt);
  const canonical = await refreshBoard(repo, { now: migrationAt, facts: facts([newLaunch], [newEvent]) });
  assert.deepEqual(canonical.importedBoardSlugs, [repo]);
  const split = taskOf(primary, 'split');
  assert.deepEqual([split.state, split.blocker, split.next, split.note, split.auto.workers[0].thread],
    ['blocked', 'external:owner judgement', 'Keep owner next', 'Keep owner note', 'split-thread']);
  assert.equal(taskOf(primary, 'new-kit-task').state, 'running');
  assert.equal(taskOf(primary, 'old-probe').readyObserved, false);
  assert.equal(taskOf(primary, 'old-accept').readyObserved, false);
  assert.equal(taskOf(primary, 'adopted').readyObserved, true);
  assert.equal(taskOf(primary, 'legacy-dep').readyObserved, true);
  const legacyOwned = taskOf(primary, 'legacy-owned');
  assert.deepEqual([legacyOwned.title, legacyOwned.state, legacyOwned.blocker, legacyOwned.next, legacyOwned.note, legacyOwned.deps],
    ['Legacy owner title', 'blocked', 'external:legacy owner judgement', 'Keep legacy next', 'Keep legacy note', ['legacy-done']]);
  assert.deepEqual(legacyOwned.auto.workers.map(worker => worker.thread).sort(), ['canonical-peer', 'legacy-peer']);
  const importedContinuation = await readContinuation(repo, { now: migrationAt });
  assert.ok(importedContinuation.issues.every(issue => !['old-probe', 'old-accept'].includes(issue.task)),
    'stale imports must not appear in the nudge issue list');
  assert.deepEqual(continuationCounts(importedContinuation).readyTasks.map(task => task.task).sort(), ['adopted', 'legacy-dep']);
  assert.equal(fs.readFileSync(legacyFile, 'utf8'), legacy, 'import does not modify the legacy evidence');
  setTask(repo, 'adopted', { state: 'done' }, migrationAt + 1);
  archiveTasks(primary, 0, migrationAt + 2);
  assert.equal(taskOf(repo, 'adopted'), undefined, 'the retained legacy file is not replayed after import');
  const cutoffAt = migrationAt - 7 * 86400000;
  const boundaryBoard = { schemaVersion: 1, project: primary, tasks: [
    row('at-cutoff', [cached('at-cutoff', 'unknown', cutoffAt)]),
    row('past-cutoff', [cached('past-cutoff', 'unknown', cutoffAt - 1)]),
    row('finished-fallback', [{ state: 'finished', finishedAt: new Date(staleAt).toISOString(), updatedAt: new Date(migrationAt).toISOString() }]),
    row('activity-fallback', [{ state: 'unknown', lastActivityAt: new Date(staleAt).toISOString() }]),
    row('started-fallback', [{ state: 'unknown', startedAt: new Date(staleAt).toISOString() }]),
    row('mixed-recent', [cached('old-peer', 'finished', staleAt), cached('recent-peer', 'unknown', migrationAt - 1)]),
    row('owner-queued', [cached('owner-peer', 'unknown', staleAt)], { stateSource: 'queue' }),
    row('owner-linked', [cached('linked-peer', 'unknown', staleAt)], { links: [{ account: 'fixture', thread: 'linked-peer' }] }),
    row('new-owner-task', []),
  ] };
  const boundaryReady = boardReadiness(boundaryBoard, [], migrationAt);
  assert.deepEqual([...boundaryReady].filter(([, value]) => value.ready).map(([id]) => id),
    ['at-cutoff', 'mixed-recent', 'owner-queued', 'owner-linked', 'new-owner-task']);
  assert.equal(boardReadiness(boundaryBoard, [], migrationAt + 1).get('at-cutoff').ready, false,
    'unknown workers become stale strictly after seven days');
  const boundaryContinuation = await readContinuation(primary, { board: boundaryBoard, now: migrationAt });
  assert.deepEqual(continuationCounts(boundaryContinuation).readyTasks.map(task => task.task),
    ['at-cutoff', 'mixed-recent', 'owner-queued', 'owner-linked', 'new-owner-task']);
  const legacyRouting = path.join(root, 'routing');
  fs.mkdirSync(legacyRouting);
  const nightly = 'nightly-review-2026-12-08';
  const attempt = number => `routing-${nightly}-attempt-${number}`;
  setTask(primary, nightly, { state: 'blocked', blocker: 'external:owner judgement', title: 'Nightly owner title' }, staleAt);
  fs.writeFileSync(path.join(legacyRouting, 'board.json'), JSON.stringify({ schemaVersion: 1, project: 'routing', tasks: [
    row(attempt(1), [{ ...cached('attempt-one', 'failed', migrationAt - 200), name: attempt(1) }]),
    row(attempt(2), [{ ...cached('attempt-two', 'finished', migrationAt - 100), name: attempt(2) }]),
  ] }));
  await refreshBoard('routing', { now: migrationAt, facts: facts([], []) });
  assert.deepEqual(readBoard(primary).importedBoardSlugs, [repo, 'routing']);
  assert.equal(taskOf(primary, nightly).state, 'blocked');
  assert.equal(taskOf(primary, nightly).title, 'Nightly owner title');
  assert.deepEqual(taskOf(primary, nightly).auto.workers.map(worker => worker.thread).sort(), ['attempt-one', 'attempt-two']);
  assert.ok(!readBoard(primary).tasks.some(task => task.id.startsWith(`routing-${nightly}`)));
  const retry = launch('routing', undefined, attempt(3), 'attempt-three', migrationAt + 10);
  await refreshBoard('routing', { now: migrationAt + 10, facts: facts([retry], [event('routing', attempt(3), retry.thread, 'finished', migrationAt + 10)]) });
  assert.equal(taskOf(primary, nightly).state, 'review', 'the latest successful retry is not blocked by an earlier failure');
  assert.equal(taskOf(primary, nightly).auto.workers.length, 3);

  const strayVak = path.join(root, 'vak');
  fs.mkdirSync(strayVak);
  fs.writeFileSync(path.join(strayVak, 'board.json'), JSON.stringify({ schemaVersion: 1, project: 'vak', tasks: [row('W1490-lease-renew-console', [])] }));
  setTask('vak', 'W1490-lease-renew-console', { next: 'Continue on the owner board' });
  assert.equal(boardFile('vak'), boardFile('video-agent'));
  assert.equal(taskOf('video-agent', 'W1490-lease-renew-console').next, 'Continue on the owner board');
  assert.deepEqual(readBoard('video-agent').importedBoardSlugs, ['vak']);
  const vakWorker = launch('vak', 'W1490-lease-renew-console', 'vak-worker', 'vak-thread', migrationAt);
  await refreshBoard('vak', { now: migrationAt, facts: facts([vakWorker], [event('vak', vakWorker.defaults.name, vakWorker.thread, 'running', migrationAt)]) });
  assert.equal(taskOf('video-agent', 'W1490-lease-renew-console').auto.workers[0].thread, 'vak-thread');

  const retiredFacts = facts([launch('secretary', 'retired-task', 'retired-worker', 'retired-thread', staleAt)],
    [event('secretary', 'retired-worker', 'retired-thread', 'follower-ended', staleAt)]);
  assert.ok(!allStatusProjects(retiredFacts, []).includes('secretary'));
  assert.equal(await projectStatus('secretary', { facts: retiredFacts }), null);
  assert.deepEqual((await refreshBoard('secretary', { facts: retiredFacts })).tasks, []);
  assert.equal(await nudgeContinuation('secretary', migrationAt), '');
  assert.throws(() => setTask('secretary', 'retired-task', { state: 'queued' }), /retired board project/);
  assert.equal(fs.existsSync(path.join(root, 'secretary')), false, 'historical facts and direct board writes cannot recreate a retired board');
  console.log('PASS alias import, owner precedence, stale worker readiness, nightly retry roll-up and retired board');
  console.log('Task board scenarios: all passed');
} finally {
  for (const child of children) child.kill('SIGTERM');
  // Short-lived refresh children have only this fixture root; retain it until their bounded exits.
  await new Promise(resolve => setTimeout(resolve, 6000));
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
  Object.assign(process.env, previous);
}
