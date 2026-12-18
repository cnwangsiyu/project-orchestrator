import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CONTINUATION_POLL_MS as POLL, CONTINUATION_NUDGE_MS as NUDGE, continuationCounts, continuationIssues, nudgeContinuation, readContinuation,
  waitForContinuation } from '../lib/continuation.mjs';
import { typedBlocker } from '../lib/board-blocker.mjs';
import { boardFile, readBoard, setTask, mutateBoard, refreshBoard } from '../lib/task-board.mjs';
import { continuationProject, projectForTitle } from '../lib/continuation-context.mjs';
import { appendEvent, readAck } from '../lib/worker-events.mjs';
import { addQuestion, updateQuestion } from '../lib/user-queue.mjs';

const HOUR = 3_600_000, now = Date.parse('2026-12-02T17:00:00Z');
const iso = time => new Date(time).toISOString();
const task = (id, fields = {}) => ({
  id, title: id, state: 'queued', next: 'dispatch', blocker: '', deps: [], stateUpdatedAt: iso(now - HOUR),
  orchestratorUpdatedAt: iso(now - HOUR), auto: { workers: [] }, ...fields,
});
const issues = (tasks, options = {}) => continuationIssues({ project: 'test', tasks }, { now, ...options });
const run = (state, at = now - 1) => ({ state, finishedAt: iso(at) });
const active = { auto: { workers: [run('running')] } };
const card = (at, fields = {}) => ({ id: 'card', event: 'asked', at: iso(at), project: 'test', task: 'ask', ...fields });
const wait = task('ask', { state: 'waiting-user', next: '', stateUpdatedAt: iso(now - 48 * HOUR) });

for (const [title, project] of [['Webview 问题跟进主对话', 'vesdk-mainline'],
  ['Video Agent Kit 主对话', 'video-agent'], ['Lynx Game 主对话', 'lynx-view'],
  ['VAK 主对话', 'video-agent'], ['vesdk-mainline 主对话', 'vesdk-mainline']]) {
  assert.equal(projectForTitle(title, []), project, title);
}
assert.equal(projectForTitle('Video Agent Kit worker', []), null);
assert.equal(projectForTitle('Webview unrelated 主对话', []), null, 'aliases are exact, not prefix guesses');
assert.equal(projectForTitle('VAK 主对话', ['VAK']), null, 'ambiguous names stay unresolved');

for (const type of ['user', 'device:iphone11', 'dep:build.1', 'external:QA approval', 'time:2026-12-02T17:00:00Z'])
  assert.ok(typedBlocker(type, { legacy: true }), type);
for (const type of ['', 'waiting for previous step', 'dep:', 'dep:no id', 'device: ', 'external:', 'time:tomorrow', 'time:2026-12-02'])
  assert.equal(typedBlocker(type, { legacy: true }), null, type);

assert.deepEqual(issues([
  task('queued', { next: '' }), task('manual', { state: 'review' }), task('free-text', { state: 'blocked', blocker: 'previous step' }),
  task('running', active), task('unmet', { deps: ['missing'] }), task('device', { blocker: 'device:iphone11' }),
  task('external', { blocker: 'external:QA approval' }),
]).filter(row => row.ready).map(row => row.task), ['queued']);
const week = 7 * 24 * HOUR;
const autoOnly = (state, age) => ({ next: '', orchestratorUpdatedAt: null,
  auto: { workers: [{ state, eventAt: now - age, updatedAt: iso(now) }] } });
assert.deepEqual(issues([
  task('old-unknown', autoOnly('unknown', week + 1)), task('old-finished', autoOnly('finished', week + 1)),
  task('exactly-a-week', autoOnly('unknown', week)),
  task('owner', { ...autoOnly('unknown', week + 1), orchestratorUpdatedAt: iso(now - week - 1) }),
]).map(row => [row.task, row.ready]), [['exactly-a-week', true], ['owner', true]], 'stale automatic rows produce no board nudge');
assert.deepEqual(issues([task('incomplete', { ...active, state: 'running', next: '' })]), []);
assert.equal(issues([task('unlinked', { state: 'running' })])[0].reconcileRunning, true);
const older = iso(now - 2 * HOUR - 1);
const ownerReview = (id, fields = {}) => task(id, { state: 'review', next: '', blocker: 'external:owner review and disposition',
  stateUpdatedAt: older, orchestratorUpdatedAt: older, ...fields });
const t451 = ownerReview('T451', { auto: { workers: [run('finished', now - 3 * HOUR)] } });
assert.deepEqual(issues([t451], { now: now - 1 }), [], 'exactly two hours is not stale');
assert.deepEqual(issues([{ ...t451, updatedAt: iso(now - HOUR) }]), [], 'a recent board edit restarts the clock');
assert.deepEqual(issues([ownerReview('untimed', { stateUpdatedAt: null, orchestratorUpdatedAt: null })]), [], 'unknown age is not stale');
const nativeCard = card(now - HOUR, { id: 'native-card', task: undefined, title: 'pending-native' });
const queuedCard = { id: 'pending-card', event: 'add', t: iso(now - HOUR), project: 'test', task: 'pending-queue' };
assert.deepEqual(issues([
  t451, ownerReview('implicit', { blocker: '' }),
  ownerReview('owner-landing', { state: 'blocked', blocker: 'external:landing by the owner' }),
  ownerReview('owner-triage', { state: 'blocked', blocker: 'external:owner triage' }),
  ownerReview('live-worker', active), ownerReview('pending-native', { blocker: '' }), ownerReview('pending-queue'),
  ownerReview('third-party', { blocker: 'external:QA review', next: 'wait for QA' }),
  ownerReview('resource-wait', { blocker: 'resource:s21', next: 'wait for device' }),
  ownerReview('dep-wait', { blocker: 'dep:build', next: 'wait for build' }),
  ownerReview('deps-wait', { deps: ['build'] }), task('build', { state: 'running', ...active }),
], { cards: [nativeCard], queueRows: [queuedCard] }).map(row => [row.task, row.ownerActionSince, row.diagnosticOnly]), [
  ['T451', now - 2 * HOUR - 1, false], ['implicit', now - 2 * HOUR - 1, false],
  ['owner-landing', now - 2 * HOUR - 1, false], ['owner-triage', now - 2 * HOUR - 1, false], ['pending-native', null, true],
]);
assert.ok(issues([ownerReview('pending-native')], { cards: [nativeCard, { ...nativeCard, event: 'answered', at: iso(now) }] })[0].ownerActionSince);
assert.ok(issues([ownerReview('pending-queue')], { queueRows: [queuedCard, { ...queuedCard, event: 'close', t: iso(now) }] })[0].ownerActionSince);
assert.deepEqual(issues([t451], { workerStateOf: () => 'unknown' }), [], 'unknown census does not prove worker absence');
const midnight = Date.parse('2026-12-02T08:00:00Z'), beforeNight = iso(midnight - 3 * HOUR);
assert.deepEqual(issues([
  { ...t451, stateUpdatedAt: beforeNight, orchestratorUpdatedAt: beforeNight },
  ownerReview('user', { state: 'blocked', blocker: 'user:decide next build' }),
  ownerReview('night-deferred', { state: 'blocked', blocker: 'night-deferred:decide next build' }),
], { now: midnight }).map(row => [row.task, row.items]), [['T451', []]], 'night mode suppresses cards, not owner-only work');
assert.deepEqual(issues([task('parked', { state: 'parked', note: 'deferred by owner', blocker: 'external:deferred by owner' })]), []);
assert.equal(issues([task('parked', { state: 'parked' })])[0].parkedReasonMissing, true);

assert.deepEqual(issues([
  task('review', { state: 'review', blocker: 'legacy blocker text', auto: { workers: [run('finished')] } }),
  task('failed', { state: 'blocked', auto: { workers: [run('failed')] } }),
  task('peer', { ...active, state: 'running', auto: { workers: [run('running'), run('finished')] } }),
  task('ack', { auto: { workers: [run('finished')] }, orchestratorUpdatedAt: iso(now) }),
]).filter(row => row.invalidBlocker).map(row => row.task), ['review', 'failed']);

const released = issues([
  task('done', { state: 'done' }), task('dependency', { state: 'blocked', blocker: 'dep:done' }),
  task('unmet-dep', { state: 'blocked', blocker: 'dep:worker' }), task('worker', active),
  task('other-deps', { blocker: 'dep:done', deps: ['worker'] }), task('elapsed', { blocker: `time:${iso(now)}` }),
  task('future', { blocker: `time:${iso(now + 1)}` }), task('archived', { state: 'blocked', blocker: 'dep:archived-done' }),
  task('removed', { state: 'blocked', blocker: 'dep:removed-done' }),
], { archive: [{ task: { id: 'archived-done', state: 'done' } }, { action: 'remove', task: { id: 'removed-done', state: 'done' } }] });
assert.deepEqual(released.map(row => row.task), ['dependency', 'elapsed', 'archived']);
assert.ok(released.every(row => row.ready && row.released));
assert.deepEqual(issues([task('cancelled', { state: 'cancelled' }), task('done', { state: 'done' }),
  task('device', { state: 'blocked', blocker: 'resource:s21' }), task('live', active)]), []);

assert.deepEqual(issues([wait])[0].items, [null]);
assert.deepEqual(issues([task('ask', { state: 'blocked', blocker: 'user' })])[0].items, [null]);
assert.deepEqual(issues([wait], { cards: [card(now - 12 * HOUR + 1)] }), []);
assert.deepEqual(issues([wait], { cards: [card(now - 12 * HOUR)] })[0].items, [null]);
assert.deepEqual(issues([wait], { cards: [card(now - 49 * HOUR)] })[0].items, [null]);
assert.deepEqual(issues([wait], { cards: [card(now - HOUR, { task: undefined, title: 'ask' })] }), []);
assert.deepEqual(issues([wait], { cards: [card(now - HOUR, { project: 'other' })] })[0].items, [null]);
assert.deepEqual(issues([wait], { cards: [card(now - HOUR), card(now - 1, { event: 'withdrawn' })] })[0].items, [null]);
assert.deepEqual(issues([wait], { cards: [card(now - HOUR), card(now - 1, { event: 'answered' })] }), []);

const askSoon = { ...wait, reaskHours: 1 };
const fourCards = Array.from({ length: 4 }, (_, i) => card(now - (i + 2) * HOUR, { id: `sent-${i}` }));
assert.deepEqual(issues([askSoon], { cards: fourCards }), []);
assert.deepEqual(issues([askSoon], { cards: fourCards, now: now + 22 * HOUR })[0].items, [null]);
const queue = [
  { id: 'q1', event: 'add', t: iso(now - 2 * HOUR), project: 'test', task: 'ask' },
  { id: 'q2', event: 'add', t: iso(now - 2 * HOUR), project: 'test', task: 'ask' },
  { id: 'q1', event: 'card', t: iso(now - HOUR) },
];
assert.deepEqual(issues([wait], { queueRows: queue })[0].items, ['q2']);
assert.deepEqual(issues([wait], { queueRows: [...queue, { id: 'q2', event: 'answer', t: iso(now) }] }), []);
const duplicateCard = card(now - HOUR + 1, { queueId: 'q1' });
assert.deepEqual(issues([askSoon], { queueRows: queue, cards: [duplicateCard] })[0].items, ['q2']);
assert.deepEqual(issues([wait], { queueRows: [queue[0]], cards: [card(now - HOUR)] }), []);

let clock = now;
let ticks = 0;
const intervals = [];
const wake = await waitForContinuation({
  clock: () => clock,
  sleep: async ms => { clock += ms; },
  queueTick: async () => { ticks++; return Infinity; },
  check: async () => {
    intervals.push(clock - now);
    return issues([task('timer', { blocker: `time:${iso(now + POLL + 1)}` })], { now: clock }).some(row => row.ready) ? 'timer released' : '';
  },
});
assert.deepEqual(wake, { reason: 'timer released' });
assert.deepEqual(intervals, [POLL, 2 * POLL]);
assert.equal(ticks, 3);
assert.deepEqual(await waitForContinuation({ check: null, queueTick: async () => Infinity }), {});
assert.deepEqual(await waitForContinuation({ check: () => assert.fail('board won over queue'), queueTick: async () => 0 }), { queueWake: true });

const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'continuation-fixture-'));
const previous = { RULES_SHARED: process.env.RULES_SHARED, ORCH_ROOT: process.env.ORCH_ROOT,
  ORCHESTRATOR_PROJECT: process.env.ORCHESTRATOR_PROJECT, RULES_DIGEST: process.env.RULES_DIGEST };
process.env.RULES_SHARED = path.join(scratch, '_shared');
process.env.ORCH_ROOT = scratch;
delete process.env.ORCHESTRATOR_PROJECT;
try {
  const project = 'test', taskId = 'ready';
  setTask(project, taskId, { next: 'dispatch' }, now);
  const concurrent = await Promise.all([nudgeContinuation(project, now), nudgeContinuation(project, now)]);
  assert.equal(concurrent.filter(Boolean).length, 1, 'simultaneous stop and idle checks coalesce');
  assert.match(concurrent.find(Boolean), /ready.*start it now/);
  assert.equal(await nudgeContinuation(project, now + NUDGE - 1), '');
  assert.match(await nudgeContinuation(project, now + NUDGE), /start it now/);
  assert.equal(await nudgeContinuation(project, now + 2 * NUDGE), '', 'two per rolling hour');
  assert.match(await nudgeContinuation(project, now + HOUR), /start it now/);
  assert.equal(continuationCounts(await readContinuation(project, { now: now + HOUR })).nudgedWithoutProgress, 3);
  const escalations = path.join(process.env.RULES_SHARED, 'board/continuation-escalations.jsonl');
  const eventLog = await fs.readFile(escalations, 'utf8');
  const escalation = JSON.parse(eventLog);
  assert.equal(escalation.task, 'ready');
  assert.equal(escalation.nudges, 3);
  await nudgeContinuation(project, now + 2 * HOUR);
  assert.equal(await fs.readFile(escalations, 'utf8'), eventLog, 'escalation emitted once');
  setTask(project, taskId, { next: 'a new action' }, now + 2 * HOUR + 1);
  assert.equal(continuationCounts(await readContinuation(project, { now: now + 2 * HOUR + 1 })).nudgedWithoutProgress, 0);
  assert.equal(await nudgeContinuation(project, now + 2 * HOUR + 1), '', 'editing does not bypass the cooldown');
  setTask(project, taskId, { state: 'parked', note: 'deferred by owner', blocker: 'external:deferred' }, now + 2 * HOUR + 2);
  assert.equal(await nudgeContinuation(project, now + 3 * HOUR), '', 'parked with reason stops reminders');

  mutateBoard('cap', board => { board.tasks = Array.from({ length: 25 }, (_, i) => task(`cap-${i}`)); });
  const capped = await nudgeContinuation('cap', now);
  assert.equal(capped.split('\n').filter(line => line.startsWith('- ')).length, 12);
  assert.equal((await nudgeContinuation('cap', now + 1)).split('\n').filter(line => line.startsWith('- ')).length, 12);
  assert.match(await nudgeContinuation('cap', now + 2), /cap-24/);
  assert.equal(await nudgeContinuation('cap', now + 3), '', 'all tasks retain their cooldown after sliced delivery');
  const cancelled = AbortSignal.abort();
  await assert.rejects(nudgeContinuation('cap', now + HOUR, { signal: cancelled }), { name: 'AbortError' });

  for (const [title, expected] of [['Webview 问题跟进主对话', 'vesdk-mainline'],
    ['Video Agent Kit 主对话', 'video-agent'], ['Lynx Game 主对话', 'lynx-view']]) {
    assert.equal(continuationProject({ session_id: 'replacement-owner', session_title: title },
      { 'replacement-owner': { project: null, title } }), expected, 'replacement owners need no launch history');
  }
  assert.equal(continuationProject({ session_id: 'owner', cwd: path.join(scratch, 'cap') }, {}), 'cap');
  assert.equal(continuationProject({ session_id: 'owner', project: 'explicit', session_title: 'VAK 主对话' }, {}), 'explicit');
  const launches = path.join(process.env.RULES_SHARED, 'worker-launches/fixture');
  await fs.mkdir(launches, { recursive: true });
  await fs.writeFile(path.join(launches, 'lynx.json'), JSON.stringify({ account: 'fixture', thread: 'lynx-worker', t: now,
    defaults: { owner: 'lynx-owner', project: 'lynx-view' } }));
  assert.equal(continuationProject({ session_id: 'lynx-owner', session_title: 'Unmapped 主对话' }, {}), 'lynx-view');
  assert.equal(continuationProject({ session_id: 'replacement-owner', session_title: 'Unmapped 主对话' }, {}), null);

  setTask(project, 'decision', { state: 'waiting-user', blocker: 'user', reaskHours: 1 }, now);
  setTask(project, 'decision', { state: 'waiting-user', next: 'await response' }, now + HOUR);
  assert.equal(readBoard(project).tasks.find(row => row.id === 'decision').userWaitSince, iso(now));
  const id = addQuestion({ project, task: 'decision', question: '选哪项？', options: ['甲', '乙'], default: '甲', deadline: iso(now + HOUR) }, now);
  updateQuestion(id, 'card', {}, now + 1);
  assert.deepEqual((await readContinuation(project, { now: now + HOUR })).issues, []);
  assert.match(await nudgeContinuation(project, now + HOUR + 1), /AskUserQuestion/);
  updateQuestion(id, 'close', {}, now + HOUR + 2);
  assert.equal(readBoard(project).tasks.find(row => row.id === 'decision').blocker, '');

  const staleFields = { state: 'review', blocker: 'external:owner review and disposition' };
  setTask('hook', 'dispatch', { next: 'start testing' }, now);
  setTask('hook', 'T451', staleFields, Date.now() - 3 * HOUR);
  const idleStart = now - POLL;
  setTask('idle', 'T451', staleFields, now - 2 * HOUR - 1);
  let idleClock = idleStart;
  const idleWake = await waitForContinuation({ clock: () => idleClock, sleep: async ms => { idleClock += ms; },
    queueTick: async () => Infinity, check: () => nudgeContinuation('idle', idleClock) });
  assert.match(idleWake.reason, /T451.*waiting on orchestrator action/);
  assert.equal(await nudgeContinuation('idle', idleClock), '', 'idle reminder spends the same budget as Stop');
  setTask('idle', 'T451', { next: 'Dispatch a render-path test build' }, idleClock);
  assert.equal(await nudgeContinuation('idle', idleClock + HOUR), '', 'a recorded follow-up resets staleness');
  assert.match(await nudgeContinuation('idle', idleClock + 2 * HOUR + 1), /T451.*Dispatch a render-path test build/);

  const diagnosticProject = 'review-diagnostic', diagnosticFile = boardFile(diagnosticProject);
  await fs.mkdir(path.dirname(diagnosticFile), { recursive: true });
  await fs.writeFile(diagnosticFile, JSON.stringify({ schemaVersion: 1, project: diagnosticProject,
    tasks: [ownerReview('legacy-review', { blocker: '', updatedAt: iso(now) })] }));
  const [diagnostic] = (await readContinuation(diagnosticProject, { now })).issues;
  assert.equal(diagnostic.invalidBlocker, true, 'the board shows the missing blocker immediately');
  assert.equal(diagnostic.diagnosticOnly, true);
  assert.equal(await nudgeContinuation(diagnosticProject, now + 2 * HOUR), '', 'the diagnostic does not spend a reminder');
  assert.match(await nudgeContinuation(diagnosticProject, now + 2 * HOUR + 1), /legacy-review.*waiting on orchestrator action/);

  // Keep the behavioral check independent of host load, like the inbox fixtures.
  const preload = path.join(scratch, 'relax-deadline.mjs');
  await fs.writeFile(preload, `process.env.HOOK_DEADLINE_MS = '10000';
const abortTimeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = ms => abortTimeout(ms === 40 && process.env.FIXTURE_REAL_BOARD_BUDGET !== '1' ? 1000 : ms);`);
  const hook = (input, extraPreload) => spawnSync(process.execPath, [`--import=${preload}`,
    ...(extraPreload ? [`--import=${extraPreload}`] : []), fileURLToPath(new URL('../worker-inbox-hook.mjs', import.meta.url))],
    { env: { ...process.env, FIXTURE_REAL_BOARD_BUDGET: extraPreload ? '1' : '0' }, encoding: 'utf8', timeout: 15000,
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'continuation-suite', session_title: 'hook 主对话', ...input }) });
  assert.equal(hook({ agent_id: 'worker' }).status, 0);
  assert.equal(hook({ stop_hook_active: true }).status, 0, 'do not re-block a follow-up Stop');
  const foreground = hook({});
  assert.equal(foreground.status, 2, foreground.stderr);
  assert.match(foreground.stderr, /dispatch.*start it now/);
  assert.match(foreground.stderr, /T451.*waiting on orchestrator action/);
  assert.doesNotMatch(foreground.stderr, /Undisposed worker items/, 'board follow-up does not depend on an undisposed result');
  assert.equal(hook({}).status, 0, 'immediate repeated Stop is capped');

  const owner = 'busy-owner';
  setTask('busy', 'ready', { next: 'dispatch independent work' }, now);
  await refreshBoard('busy', { now, facts: { launches: [{ account: 'fixture', thread: 'auto-worker', t: now - 100,
    defaults: { owner, project: 'busy', task: 'auto-result', name: 'auto-result' } }],
    events: [{ owner, project: 'busy', task: 'auto-result', account: 'fixture', thread: 'auto-worker',
      event: 'finished', t: now - 1 }], live: { threads: [] } } });
  const auto = readBoard('busy').tasks.find(row => row.id === 'auto-result');
  assert.equal(auto.title, auto.id);
  assert.equal(auto.orchestratorUpdatedAt, null, 'launch-created task was never edited by its orchestrator');
  assert.deepEqual((await readContinuation('busy', { now })).workerItems, [], 'board projections alone cannot create dispositions');
  const emit = name => appendEvent({ owner, event: 'finished', runId: name, name, account: 'fixture' });
  const event = emit('fresh-worker-event');
  const busyInput = { session_id: owner, session_title: 'busy 主对话' };
  const delivered = hook(busyInput);
  assert.equal(delivered.status, 0, delivered.stderr);
  assert.equal(delivered.stderr, '');
  const reason = JSON.parse(delivered.stdout).reason;
  assert.match(reason, /fresh-worker-event/);
  assert.match(reason, /ready.*start it now/);
  assert.match(reason, /Undisposed worker items.*\n- fresh-worker-event/);
  assert.equal(reason.split('Task board continuation.').length - 1, 1);
  assert.ok(readAck(owner).delivered[event.id], 'worker event is acknowledged alongside its reminder');
  const states = JSON.parse(await fs.readFile(path.join(process.env.RULES_SHARED, 'board/continuation/busy.json')));
  assert.ok(Object.values(states).every(entry => entry.count === 1));
  const followupEvent = emit('followup-event');
  const guarded = hook({ ...busyInput, stop_hook_active: true });
  assert.equal(guarded.stdout, ''); assert.equal(guarded.stderr, '');
  assert.equal(readAck(owner).delivered[followupEvent.id], undefined, 'follow-up Stop does not acknowledge or nudge');
  const repeated = hook(busyInput);
  assert.match(JSON.parse(repeated.stdout).reason, /followup-event/);
  assert.doesNotMatch(JSON.parse(repeated.stdout).reason, /Task board continuation/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(process.env.RULES_SHARED, 'board/continuation/busy.json'))), states);

  setTask('answer-hook', 'ready', { next: 'dispatch after answer' }, now);
  const answer = addQuestion({ project: 'answer-hook', raisedBy: 'answer-owner', question: 'Choose?', options: ['A', 'B'],
    default: 'A', deadline: iso(now + HOUR) }, now);
  updateQuestion(answer, 'answer', { choice: 'A' }, now + 1);
  const answered = hook({ session_id: 'answer-owner', session_title: 'answer-hook 主对话' });
  assert.equal(answered.status, 0, answered.stderr);
  assert.match(JSON.parse(answered.stdout).reason, /User answered: A/);
  assert.match(JSON.parse(answered.stdout).reason, /ready.*start it now/);

  setTask('start-hook', 'ready', { next: 'dispatch on Stop' }, now);
  appendEvent({ owner: 'start-owner', event: 'finished', runId: 'startup-worker', name: 'startup-worker', account: 'fixture' });
  const startup = hook({ session_id: 'start-owner', session_title: 'start-hook 主对话', hook_event_name: 'SessionStart', source: 'resume' });
  assert.match(JSON.parse(startup.stdout).hookSpecificOutput.additionalContext, /startup-worker/);
  assert.doesNotMatch(startup.stdout, /Task board continuation/);
  await assert.rejects(fs.access(path.join(process.env.RULES_SHARED, 'board/continuation/start-hook.json')), { code: 'ENOENT' });

  setTask('watch-hook', 'ready', { next: 'dispatch with watcher' }, now);
  appendEvent({ owner: 'watch-owner', event: 'running', runId: 'uncovered-worker', name: 'uncovered-worker', account: 'fixture', pid: process.pid });
  const watcher = hook({ session_id: 'watch-owner', session_title: 'watch-hook 主对话', background_tasks: [] });
  assert.match(JSON.parse(watcher.stdout).reason, /arm the watcher/);
  assert.match(JSON.parse(watcher.stdout).reason, /ready.*start it now/);

  setTask('slow-hook', 'ready', { next: 'retry board read' }, now);
  const slowPreload = path.join(scratch, 'slow-board-read.mjs');
  await fs.writeFile(slowPreload, `import fs from 'node:fs/promises';
const read = fs.readFile;
fs.readFile = async (file, ...args) => {
  if (String(file).endsWith('/slow-hook/board.json')) {
    await new Promise(resolve => setTimeout(resolve, 120));
    return read(file, 'utf8'); // Simulate a read that completes after cancellation.
  }
  return read(file, ...args);
};`);
  const slowEvent = appendEvent({ owner: 'slow-owner', event: 'finished', runId: 'priority-result', name: 'priority-result', account: 'fixture' });
  const slow = hook({ session_id: 'slow-owner', session_title: 'slow-hook 主对话' }, slowPreload);
  assert.equal(slow.status, 0, slow.stderr);
  assert.match(JSON.parse(slow.stdout).reason, /priority-result/);
  assert.doesNotMatch(slow.stdout, /Task board continuation/);
  assert.ok(readAck('slow-owner').delivered[slowEvent.id]);
  await assert.rejects(fs.access(path.join(process.env.RULES_SHARED, 'board/continuation/slow-hook.json')), { code: 'ENOENT' });
  const retry = hook({ session_id: 'slow-owner', session_title: 'slow-hook 主对话' });
  assert.equal(retry.status, 2, retry.stderr);
  assert.match(retry.stderr, /ready.*start it now/, 'cancelled reads leave the reminder eligible');

  setTask('corrupt-hook', 'ready', { next: 'read after repair' }, now);
  await fs.writeFile(path.join(scratch, 'corrupt-hook/board.json'), '{');
  appendEvent({ owner: 'corrupt-owner', event: 'finished', runId: 'corrupt-board-result', name: 'corrupt-board-result', account: 'fixture' });
  const corrupt = hook({ session_id: 'corrupt-owner', session_title: 'corrupt-hook 主对话' });
  assert.match(JSON.parse(corrupt.stdout).reason, /corrupt-board-result/, 'corrupt board does not suppress inbox output');

  setTask('rules-hook', 'ready', { next: 'dispatch after rules' }, now);
  process.env.RULES_DIGEST = path.join(scratch, 'fixture-rules.md');
  await fs.writeFile(process.env.RULES_DIGEST, '# Global Rules\nversion: 2030-01-01.2\n\n## Worker Rules\n- New fixture rule.\n');
  await fs.writeFile(path.join(process.env.RULES_SHARED, 'rules-seen.json'), JSON.stringify({
    'rules-owner': { version: '2030-01-01.1', orchestrator: true, title: 'rules-hook 主对话' },
    __versions: { '2030-01-01.1': ['- Old fixture rule.'] },
  }));
  const rules = hook({ session_id: 'rules-owner', session_title: 'rules-hook 主对话' });
  assert.equal(rules.status, 0, rules.stderr);
  assert.match(JSON.parse(rules.stdout).reason, /Changes since the version you last saw/);
  assert.match(JSON.parse(rules.stdout).reason, /ready.*start it now/);
  assert.equal(JSON.parse(await fs.readFile(path.join(process.env.RULES_SHARED, 'rules-seen.json')))['rules-owner'].version, '2030-01-01.2');
} finally {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await fs.rm(scratch, { recursive: true, force: true });
}
console.log('ok continuation activation, card history, cooldown, escalation, parked escape and idle polling');
