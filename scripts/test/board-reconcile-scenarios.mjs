import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { reconcileBoard, RUNNING_GRACE_MS, workerStatus } from '../lib/board-reconcile.mjs';
import { readBoardAliases } from '../lib/board-projects.mjs';
import { continuationCounts, continuationIssues } from '../lib/continuation.mjs';
import { kerberosTicketExpiry } from '../lib/queue-check.mjs';
import { foldQueue } from '../lib/user-queue.mjs';
import { makeSources } from '../board/sources.mjs';
import { classifyBoardHealth } from '../board/collect.mjs';
import { disposeWorkerItem, recordWorkerItem } from '../lib/worker-disposition.mjs';

process.env.TZ = 'America/Los_Angeles';
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'board-reconcile-'));
const home = path.join(scratch, 'home'), root = path.join(home, '.claude/orchestrator'), shared = path.join(root, '_shared');
const repo = path.join(scratch, 'repo'), now = new Date(2026, 11, 17, 13).getTime(), hour = 3600_000, minute = 60_000;
const owner = '9850afbb-edd7-492b-b885-913ccbf40020';
const iso = t => new Date(t).toISOString();
const time = (hours, minutes = '00') => `12/17/26 ${hours}:${minutes}:00`;
const ticket = (expiry, start = time('12'), service = 'krbtgt/BYTEDANCE.COM@BYTEDANCE.COM') => `${start}  ${expiry}  ${service}`;
const t = now - hour;
const task = (id, state, extra = {}) => ({ id, state, stateUpdatedAt: iso(t), updatedAt: iso(t),
  blocker: ['review', 'blocked'].includes(state) ? 'external:owner triage' : '',
  note: 'keep note', next: 'keep next', title: id, deps: [], auto: { workers: [] }, ...extra });
const event = (task, event, options = {}) => ({ event, project: 'orchestrator', task, name: task, account: 'trae',
  runId: `${task}-run`, owner, t: now - 40 * minute, ...options });
const json = async (file, data) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data) + '\n');
};
const lines = async (file, rows) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
};
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const readLines = async file => (await fs.readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const boardPath = project => path.join(root, project, 'board.json');
const env = process.env.RULES_SHARED;
try {
  process.env.RULES_SHARED = shared;
  assert.equal(kerberosTicketExpiry(ticket(time('15')), now), null, 'exactly two hours is insufficient');
  assert.equal(kerberosTicketExpiry(ticket(time('16'), time('14')), now), null, 'not yet valid');
  assert.equal(kerberosTicketExpiry(ticket(time('16'), time('12'), 'krbtgt/OTHER.TEST@BYTEDANCE.COM'), now), null);
  assert.equal(kerberosTicketExpiry(ticket(time('16')), now), now + 3 * hour);
  assert.equal(kerberosTicketExpiry(ticket(time('16')), now, 'OTHER.TEST'), null);
  assert.equal(kerberosTicketExpiry('Dec 17 12:00:00 2026  Dec 17 16:00:00 2026  krbtgt/BYTEDANCE.COM@BYTEDANCE.COM', now), now + 3 * hour);

  await fs.mkdir(repo);
  git('init', '-q');
  const commit = subject => git('-c', 'user.email=fixture@example.test', '-c', 'user.name=Fixture', 'commit', '-qm', subject, '--allow-empty');
  commit('Published');
  const landed = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', landed);
  commit('Unpublished');
  const unlanded = git('rev-parse', 'HEAD');
  const live = { ...event('live-worker', 'running'), t: now - minute };
  const unresolved = { ...event('uncertain-worker', 'running'), t: now - 50 * minute };
  const census = { threads: [live], unresolved: [unresolved] };
  const terminal = [event('to-review', 'finished'), event('to-blocked', 'failed'), event('handed', 'finished'),
    event('landed-result', 'finished'), event('live-worker', 'finished'), event('uncertain-worker', 'finished'),
    event('wrong-turn', 'finished', { turn: 'new', thread: 'fixture-thread' }),
    event('future-start', 'finished'), event('future-start', 'running', { runId: 'just-launched', t: now + 1 }),
    event('may-run', 'failed', { mayRun: true }), event('rerouted', 'finished'),
    event('rerouted', 're-routed', { runId: 'later-route', t: now - 31 * minute }), event('recent', 'finished', { t: now - RUNNING_GRACE_MS }),
    event('old-terminal', 'finished', { t: t - minute }), event('observed', 'observed', { status: 'completed', mayRun: false }),
    event('newer-run', 'running', { runId: 'replacement-run', t: now - 31 * minute }),
    event('hot-uncertain', 'failed', { mayRun: true })];
  await lines(path.join(shared, 'worker-events.jsonl'), terminal.filter(row => row.task !== 'landed-result'));
  for (const [id, as] of [['handed', 'handed-off'], ['landed-result', 'landed'], ['wrong-turn', 'handed-off']]) {
    const row = terminal.find(row => row.task === id);
    const dispositionId = recordWorkerItem(id === 'wrong-turn' ? { ...row, turn: 'previous' } : row, { shared });
    disposeWorkerItem(owner, dispositionId, { as, ...(as === 'landed' && { sha: landed }) });
    // Fixture timestamps stand in for a prior owner action.
    const dirs = path.join(shared, 'worker-dispositions');
    const file = path.join(dirs, (await fs.readdir(dirs))[0]), items = await read(file);
    items[dispositionId].disposition.at = now - minute;
    await json(file, items);
  }
  const reportFile = '/fixture/task/report.md';
  for (const [id, state, extra] of [
    ['rotated-done', 'finished', { project: 'project-orchestrator', reportStatus: 'DONE' }],
    ['rotated-blocked', 'needs-user', { reportStatus: 'BLOCKED', mayRun: false }],
    ['newer-run', 'finished', {}], ['cached-newer-run', 'finished', {}],
    ['hot-uncertain', 'finished', {}], ['legacy-uncertain', 'failed', {}],
    ['settled-failure', 'failed', { mayRun: false }],
    ['other-project', 'finished', { project: 'lynx-view' }],
  ]) recordWorkerItem(event(id, state, { reportFile, ...extra }), { shared });
  const original = [task('pinned-landed', 'review', { commit: landed }), task('pinned-unlanded', 'blocked', { sha: unlanded }),
    task('same-task-landing-failed', 'blocked'), task('stale-receipt-landing-failed', 'blocked'),
    task('batch', 'blocked'), task('failed-batch', 'blocked'), task('has-user-blocker', 'blocked', { commit: landed, blocker: 'user:approve' }),
    task('linked', 'waiting-user', { queueWait: { state: 'review', blocker: 'external:accept candidate' }, userWaitSince: iso(t) }),
    task('owner-verify', 'done'), task('never-started', 'running', { stateUpdatedAt: iso(now - 25 * hour) }),
    task('cached-newer-run', 'running', { auto: { workers: [{ state: 'running', account: 'trae', eventAt: now - 31 * minute }] } }),
    ...['to-review', 'to-blocked', 'handed', 'landed-result', 'wrong-turn', 'live-worker', 'uncertain-worker',
      'future-start', 'may-run', 'rerouted', 'recent', 'old-terminal', 'observed', 'rotated-done', 'rotated-blocked',
      'newer-run', 'hot-uncertain', 'legacy-uncertain', 'settled-failure', 'other-project'].map(id => task(id, 'running'))];
  await json(boardPath('orchestrator'), { schemaVersion: 1, project: 'orchestrator', tasks: original });
  const project = 'video-agent';
  await json(boardPath(project), { schemaVersion: 1, project, tasks: [task('project-land', 'review'), task('project-wrong', 'blocked'),
    task('project-pin', 'review', { sha: landed }), task('project-land-landing-failed', 'blocked')] });
  const receipt = (id, row) => json(path.join(root, project, 'tasks', id, 'landing-receipt.json'), row);
  await receipt('project-land', { status: 'LANDED', task: 'project-land', landedAt: iso(now - minute) });
  await receipt('project-wrong', { status: 'LANDED', task: 'different-task', landedAt: iso(now - minute) });
  const ledger = path.join(shared, 'rules-owner-ledger.md');
  await fs.writeFile(ledger, `- ${iso(t + 1)} published ${landed} (orchestrator/same-task) from ${unlanded}.\n` +
    `- ${iso(t - 1)} published ${landed} (orchestrator/stale-receipt) from ${unlanded}.\n`);
  await json(path.join(shared, 'kit-landings/ready/123.json'), { project: 'orchestrator', taskId: 'batch', status: 'done', revision: landed, finishedAt: now - minute });
  await json(path.join(shared, 'kit-landings/ready/124.json'), { project: 'orchestrator', taskId: 'failed-batch', status: 'failed', revision: landed, finishedAt: now - minute });
  const queue = path.join(shared, 'user-queue.jsonl');
  const add = (id, fields = {}) => ({ event: 'add', id, t: iso(t), project: 'orchestrator', question: 'Run kinit?', ...fields });
  await lines(queue, [add('already-answered', { check: 'kerberos-tgt' }), { event: 'answer', id: 'already-answered', t: iso(t + 1), choice: 'owner choice' },
    add('freeform'), add('checked', { check: 'kerberos-tgt', task: 'linked' }),
    add('legacy', { question: '自动续期 Kerberos 票据失败（kinit -R 和 kinit --keychain 都失败）。' })]);
  const options = { home, shared, root, repo, now, census, readKlist: async () => ticket(time('16')) };
  const result = await reconcileBoard(options);
  const current = await read(boardPath('orchestrator'));
  const states = Object.fromEntries(current.tasks.map(row => [row.id, row.state]));
  const projectStates = Object.fromEntries((await read(boardPath(project))).tasks.map(row => [row.id, row.state]));
  assert.deepEqual(states, { 'pinned-landed': 'done', 'pinned-unlanded': 'blocked', 'same-task-landing-failed': 'done',
    'stale-receipt-landing-failed': 'blocked', batch: 'done', 'failed-batch': 'blocked', 'has-user-blocker': 'blocked', linked: 'review',
    'to-review': 'review', 'to-blocked': 'blocked', handed: 'done', 'landed-result': 'done', 'wrong-turn': 'review',
    'live-worker': 'running', 'uncertain-worker': 'running', 'never-started': 'running', 'future-start': 'running',
    'may-run': 'running', rerouted: 'running', recent: 'running', 'old-terminal': 'running', observed: 'blocked',
    'owner-verify': 'done', 'rotated-done': 'review', 'rotated-blocked': 'review', 'newer-run': 'running',
    'cached-newer-run': 'running', 'hot-uncertain': 'running', 'legacy-uncertain': 'running',
    'settled-failure': 'blocked', 'other-project': 'running' });
  assert.deepEqual(projectStates, { 'project-land': 'done', 'project-wrong': 'blocked', 'project-pin': 'review', 'project-land-landing-failed': 'done' });
  const first = current.tasks.find(row => row.id === 'to-review');
  assert.equal(first.blocker, 'dep:owner-verify');
  for (const field of ['note', 'title', 'next', 'deps', 'auto']) assert.deepEqual(first[field], original.find(row => row.id === first.id)[field]);
  for (const id of ['rotated-done', 'rotated-blocked']) {
    const row = current.tasks.find(row => row.id === id);
    assert.equal(row.blocker, 'dep:owner-verify');
    assert.equal(row.note, `keep note\nWorker result: ${reportFile}`);
    const issue = continuationIssues(current, { now: now + 3 * hour, workerStateOf: () => 'absent' }).find(issue => issue.task === id);
    assert.equal(issue.ready, false, 'owner verification is not a dispatchable dependency');
    assert.equal(issue.ownerActionSince, now);
  }
  const folded = foldQueue(await readLines(queue));
  assert.deepEqual(folded.map(row => [row.id, row.status]), [['already-answered', 'answered'], ['freeform', 'open'], ['checked', 'closed'], ['legacy', 'closed']]);
  assert.ok(folded.filter(row => row.status === 'closed').every(row => row.resolution.as === 'condition-met' && row.approved === undefined));
  const auditFile = path.join(shared, 'board/reconciliation.jsonl'), audit = await readLines(auditFile);
  assert.equal(audit.length, result.changed);
  assert.ok(audit.every(row => row.at && row.before && row.after && row.reason && row.source));
  const rotated = audit.find(row => row.task === 'rotated-done');
  assert.equal(rotated.source, 'codex-worker mine');
  assert.ok(rotated.evidence.item);
  assert.ok(!JSON.stringify(rotated).includes(reportFile), 'owner notes and report paths stay out of the audit');
  assert.equal((await reconcileBoard(options)).changed, 0);
  assert.deepEqual(await readLines(auditFile), audit, 'idempotent ticks do not append duplicate changes');
  await json(boardPath(project), { schemaVersion: 1, project, tasks: [task('project-land', 'review')] });
  assert.equal((await reconcileBoard({ ...options, census: Promise.reject(Error('unavailable')) })).changed, 0);
  const projectLock = boardPath(project) + '.lock';
  await fs.mkdir(projectLock);
  assert.deepEqual(await reconcileBoard(options), { changed: 0, unverified: [project] });
  assert.equal((await read(boardPath(project))).tasks[0].state, 'review');
  assert.deepEqual(await readLines(auditFile), audit, 'lock contention does not write an audit for a skipped row');
  await fs.rmdir(projectLock);

  const ghost = task('never-started', 'running', { auto: { workers: [{ state: 'running', runId: 'old-follower', account: 'trae' }] } });
  const aliases = readBoardAliases(shared);
  const issues = continuationIssues({ project, tasks: [ghost] }, { aliases, now, workerStateOf: row => workerStatus(census, row, project, aliases) });
  assert.equal(issues[0].unverified, true);
  assert.equal(continuationCounts({ issues, nudges: {} }).nudgedWithoutProgress, 0);
  const sampled = { continuation: [{ project, resultsUnprocessed: 1, items: [{ result: true, at: t }] }],
    sessionHealth: [{ title: 'VAK 主对话', project, hooksDead: true, hooksDeadSince: iso(t) }], cards: [{ at: iso(t) }] };
  const stale = classifyBoardHealth({ ...sampled, blocks: { continuation: { stale: true }, sessionHealth: { stale: true }, cards: { stale: true } } }, now).health;
  assert.equal(stale.level, 'ok');
  assert.ok(stale.issues.every(issue => !issue.verified));
  const fresh = classifyBoardHealth(sampled, now).health;
  assert.equal(fresh.level, 'bad');
  assert.equal(fresh.issues.length, 3);
  assert.ok(fresh.issues.every(issue => issue.verified && issue.source && issue.since === iso(t)));
  assert.equal(classifyBoardHealth({ continuation: sampled.continuation }, now).health.level, 'warn', 'unassigned sessions do not hide pending results');
  const unverified = (task, at) => ({ task, at, kind: 'running-without-worker', unverified: true });
  const grouped = classifyBoardHealth({ continuation: [
    { project: 'project-orchestrator', items: [unverified('duplicate', t), unverified('older', t - hour)] },
    { project: 'orchestrator', items: [unverified('duplicate', t + minute), unverified('newest', t + 2 * minute)] },
    { project, items: [unverified('duplicate', t)] },
  ] }, now, aliases).health;
  assert.equal(grouped.level, 'ok', 'unverified work is not a verified health problem');
  assert.deepEqual(grouped.issues.map(row => [row.reason, row.since]), [
    ['全局规则：3 个进行中任务缺少本轮 worker 终态证据', iso(t - hour)],
    ['VAK：1 个进行中任务缺少本轮 worker 终态证据', iso(t)],
  ]);

  // A still-fresh monitor sample can retain a result disposed since its poll.
  const sessionData = path.join(shared, 'board'), monitorAt = now - minute;
  await json(path.join(sessionData, 'session-health.json'), { at: iso(monitorAt), sessions: [{ project, title: 'VAK',
    sessionId: owner, overdue: 1, overdueResults: 1, oldestOverdueResultAt: iso(t), needsAttention: true, unresolvedSince: iso(t) }] });
  const disposedResult = terminal.find(row => row.task === 'landed-result');
  const dispositionId = recordWorkerItem(disposedResult, { shared });
  const delivery = { ...disposedResult, id: 'delivered-disposed-result', dispositionId };
  const eventFile = path.join(shared, 'worker-events.jsonl');
  await lines(eventFile, [delivery]);
  const checkSession = () => makeSources({ home, shared, data: sessionData, now }).sessionHealth(AbortSignal.timeout(3000));
  const [cleared] = await checkSession();
  assert.equal(cleared.overdueResults, 0);
  assert.equal(classifyBoardHealth({ sessionHealth: [cleared] }, now).health.level, 'ok');
  await lines(eventFile, [delivery, { ...event('legacy-undisposed', 'finished'), id: 'legacy-notice' }]);
  const [pending] = await checkSession();
  assert.equal(pending.overdueResults, 1);
  assert.equal(classifyBoardHealth({ sessionHealth: [pending] }, now).health.level, 'bad');
} finally {
  if (env === undefined) delete process.env.RULES_SHARED; else process.env.RULES_SHARED = env;
  await fs.rm(scratch, { recursive: true, force: true });
}
console.log('board reconcile scenarios passed');
