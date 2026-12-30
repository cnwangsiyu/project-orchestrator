import { processAlive } from './process-identity.mjs';
import { boardReadiness, readyCapacity, staleWorkerOnlyTask } from './task-readiness.mjs';
import { projectRenameInProgress } from './project-aliases.mjs';
import { boardTaskId, readBoardAliases } from './board-projects.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cardSends, foldCardLog, readCardLog } from '../board/card-log.mjs';
import { acquireLock } from './shared-file.mjs';
import { readBoardSnapshotAsync } from './board-state.mjs';
import { appendLogLocked, atomicJson, iso, jsonLines, oneLine, readJson, readText, sharedDir, timeOf } from './task-storage.mjs';
import { foldQueue, queueOpen } from './user-queue.mjs';
import { invalidBoardBlocker, ownerBoardBlocker } from './board-blocker.mjs';
import { isNightMode, nightEndsAt } from './night-mode.mjs';
import { morningBatch, nightQueueFile } from './night-queue.mjs';
import { CLAUDE_STALE_MS, claudeApprovalSince, publishedClaudeFinishes, publishedClaudeState, readClaudeJob } from './claude-workers.mjs';
import { AGED_RESULT_MS, readWorkerItems, workerItemLine } from './worker-disposition.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const CONTINUATION_POLL_MS = 5 * 60_000;
export const CONTINUATION_NUDGE_MS = 25 * 60_000;
const terminal = new Set(['done', 'cancelled']);
const signature = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stateFile = (project, shared = sharedDir()) => readBoardAliases(shared).existing(project, slug => path.join(shared, 'board', 'continuation', `${slug}.json`));

// Both logs are append-only. A native card can refer to the queue item by queueId or its id.
// The two log records of a single send count once when associated within the same minute.
function cardEvidence(cardStates, queueRows, now, board, sameProject) {
  const sent = [], queueTasks = new Map();
  for (const row of queueRows) {
    if (row.event === 'add') queueTasks.set(row.id, row);
    if (row.event !== 'card' || !queueTasks.has(row.id)) continue;
    const { project, task } = queueTasks.get(row.id);
    sent.push({ id: row.id, project, task, at: timeOf(row.t), source: 'queue' });
  }
  const native = [], titles = new Map();
  for (const task of board.tasks.filter(row => !row.aliasOf && row.title)) {
    titles.set(task.title, titles.has(task.title) ? null : task.id);
  }
  for (const row of cardSends(cardStates)) {
    const id = row.queueId ?? row.id, item = queueTasks.get(id);
    const project = row.project ?? item?.project;
    const task = row.task ?? item?.task ?? (sameProject(project, board.project) ? titles.get(row.title) : null);
    native.push({ id, project, task, at: timeOf(row.at), resolution: row.resolution, source: 'native' });
  }
  for (const card of native) {
    const twin = sent.findIndex(row => row.source === 'queue' && row.id === card.id && sameProject(row.project, card.project) &&
      row.task === card.task && Math.floor(row.at / 60_000) === Math.floor(card.at / 60_000));
    if (twin !== -1) sent.splice(twin, 1);
    sent.push(card);
  }
  return sent.filter(row => row.at && row.at <= now);
}

function dueCards(task, queue, sent, now) {
  const since = timeOf(task.queueWait?.since ?? task.userWaitSince ?? task.stateUpdatedAt ?? task.orchestratorUpdatedAt ?? task.updatedAt);
  const active = queue.filter(queueOpen);
  const interval = (task.reaskHours > 0 ? task.reaskHours : 12) * HOUR;
  const due = (item) => {
    if (item?.status === 'answered') return false; // The inbox delivers it through its normal acknowledgement path.
    const matching = sent.filter(row => !item || row.id === item.id ||
      (active.length === 1 && row.source === 'native' && !queue.some(question => question.id === row.id)));
    if (matching.filter(row => row.at > now - DAY).length >= 4) return false;
    const evidence = matching.filter(row => row.at >= Math.max(since, timeOf(item?.t)));
    const recent = evidence.filter(row => row.resolution !== 'withdrawn');
    if (recent.some(row => row.resolution === 'answered')) return false;
    return !recent.length || now - Math.max(...recent.map(row => row.at)) >= interval;
  };
  if (!active.length) return due(null) ? [null] : [];
  return active.filter(due).map(item => item.id);
}

export function continuationIssues(board, { archive = [], cards = [], queueRows = [], now = Date.now(), cardStates = foldCardLog(cards, now), aliases = readBoardAliases(), capacity, workerStateOf, claudeStateOf } = {}) {
  if (aliases.isRetired?.(board.project)) return [];
  const readiness = boardReadiness(board, archive, now, workerStateOf, claudeStateOf);
  const { same } = aliases;
  const queue = foldQueue(queueRows).filter(row => same(row.project, board.project));
  const sent = cardEvidence(cardStates, queueRows, now, board, same).filter(row => same(row.project, board.project));
  const taskId = id => boardTaskId(board.project, id, aliases);
  const pendingCards = new Set([
    ...queue.filter(queueOpen).map(row => taskId(row.task)),
    ...sent.filter(row => row.source === 'native' && !row.resolution).map(row => taskId(row.task)),
  ]);
  const issues = [], night = isNightMode(now);
  for (const task of board.tasks) {
    if (task.aliasOf || terminal.has(task.state) || staleWorkerOnlyTask(task, now)) continue;
    if (task.state === 'parked') {
      const parkedReasonMissing = !task.note?.trim(), invalidBlocker = invalidBoardBlocker(task);
      if (parkedReasonMissing || invalidBlocker) issues.push({ task: task.id, items: [], parkedReasonMissing, invalidBlocker,
        revision: signature([task.state, task.note?.trim(), task.blocker]) });
      continue;
    }
    if (workerStateOf && task.state === 'running' && workerStateOf(task) !== 'live') {
      issues.push({ task: task.id, items: [], reconcileRunning: true, unverified: true });
      continue;
    }
    const { active, blocker, waiting, missingDeps, released, ready: canDispatch } = readiness.get(task.id);
    const deps = task.deps ?? [], next = task.next?.trim();
    const reviewOrBlocked = task.state === 'review' || task.state === 'blocked';
    const pendingCard = reviewOrBlocked && !waiting && pendingCards.has(task.id);
    const ready = canDispatch && !pendingCard;
    const readySince = ready ? task.readySince ?? null : null;
    const readyIdleMs = readySince ? Math.max(0, now - timeOf(readySince)) : null;
    const capacityFree = ready && readyCapacity(capacity, task.readyPool, now);
    const readyIdleWithCapacity = capacityFree && readyIdleMs > 10 * 60_000;
    const workers = task.auto?.workers ?? [];
    const reconcileRunning = !waiting && !active && task.state === 'running' && !blocker;
    const implicitReview = task.state === 'review' && !task.blocker?.trim();
    const ownerWait = reviewOrBlocked && !waiting && !pendingCard && !active && !missingDeps.length &&
      (ownerBoardBlocker(blocker) || implicitReview);
    const changedAt = Math.max(timeOf(task.updatedAt), timeOf(task.stateUpdatedAt), timeOf(task.orchestratorUpdatedAt));
    const ownerActionSince = ownerWait && changedAt > 0 && now - changedAt > 2 * HOUR ? changedAt : null;
    const taskCards = waiting ? sent.filter(row => row.task === task.id) : [];
    const items = waiting && !night ? dueCards(task, queue.filter(row => row.task === task.id), taskCards, now) : [];
    const incomplete = !next && !blocker && !waiting && !active && !ownerWait;
    const invalidBlocker = invalidBoardBlocker(task) || !blocker && !waiting && Boolean(task.blocker?.trim());
    // Keep board diagnostics visible even when they should not wake the owner.
    const diagnosticOnly = pendingCard || implicitReview && !ownerActionSince;
    if (ready || reconcileRunning || ownerActionSince || items.length || incomplete || invalidBlocker) {
      const revision = signature([
        task.state, task.next, task.blocker, deps, task.userWaitSince,
        missingDeps, active, released, items, Math.max(0, ...taskCards.map(row => row.at)),
        workers.map(({ eventAt, state, lastProgressAt }) => [eventAt, state, lastProgressAt]),
        ...(ownerActionSince ? [ownerActionSince] : []),
      ]);
      issues.push({ task: task.id, ready, next, reconcileRunning, ...(reconcileRunning && claudeStateOf?.(task) === 'unknown' && { claudeUnknown: true }), ownerActionSince, items, incomplete, revision, released,
        invalidBlocker, diagnosticOnly, readySince, readyIdleMs, readyPool: task.readyPool, capacityFree, readyIdleWithCapacity });
    }
  }
  return issues;
}

const readOptional = async (file, signal) => {
  try { return await fs.readFile(file, { encoding: 'utf8', signal }); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
};
export async function readContinuation(project, { board, now = Date.now(), shared = sharedDir(),
  data = path.join(shared, 'board'), file, signal, cardLog, workerItems, capacity, snapshot, workerStateOf } = {}) {
  signal?.throwIfAborted();
  const aliases = readBoardAliases(shared);
  project = aliases.resolve(project);
  if (aliases.isRetired(project)) return { issues: [], claudeFinishes: [], morning: null, workerItems: [], nudges: {} };
  const [boardSnapshot, nativeCards, queue, nudgeText, results, deferred, capacityText] = await Promise.all([
    snapshot ?? readBoardSnapshotAsync(project, { shared, file, withArchive: true, signal }),
    cardLog ?? readCardLog(data, now, signal), readOptional(path.join(shared, 'user-queue.jsonl'), signal),
    readOptional(stateFile(project, shared), signal), workerItems ?? readWorkerItems({ shared, signal }),
    readOptional(nightQueueFile(shared), signal),
    capacity ? '' : readOptional(path.join(data, 'snapshot.json'), signal),
  ]);
  board ??= boardSnapshot.board;
  if (!aliases.same(board.project, project) || board.schemaVersion !== 1 || !Array.isArray(board.tasks)) throw Error('invalid continuation board');
  board = { ...board, project };
  let observedCapacity = capacity;
  if (!observedCapacity && capacityText) { try { observedCapacity = JSON.parse(capacityText); } catch { /* Unknown capacity preserves ordinary reminders. */ } }
  const claudeState = publishedClaudeState(observedCapacity, now);
  const claudeStateOf = task => claudeState(task, project, aliases);
  const issues = continuationIssues(board, { archive: boardSnapshot.archive, cardStates: nativeCards.cards, queueRows: jsonLines(queue), now, aliases, capacity: observedCapacity, workerStateOf, claudeStateOf });
  return { issues, claudeFinishes: publishedClaudeFinishes(observedCapacity, board, aliases, now, boardSnapshot.archive), morning: morningBatch(project, jsonLines(deferred), nativeCards.cards, now, aliases), workerItems: results.filter(item => aliases.same(item.project, project)), nudges: nudgeText ? JSON.parse(nudgeText) : {} };
}

export const continuationActions = issues => issues.map(issue => ({ task: issue.task, action: taskAction(issue) }));

export function continuationCounts({ issues, nudges, workerItems = [] }) {
  const nudged = issues.flatMap(({ task, revision, unverified, diagnosticOnly }) => {
    if (unverified || diagnosticOnly) return [];
    const entry = nudges[task];
    return entry?.revision === revision && entry.count > 0 ? [{ task, count: entry.count }] : [];
  });
  return {
    readyNotStarted: issues.filter(issue => issue.ready).length,
    readyIdleWithCapacity: issues.filter(issue => issue.readyIdleWithCapacity).length,
    readyTasks: issues.filter(issue => issue.ready).map(({ task, readySince, readyIdleMs, readyPool, capacityFree }) => ({ task, readySince, readyIdleMs, ...(readyPool && { readyPool }), capacityFree })),
    resultsUnprocessed: workerItems.length,
    waitingUserUncarded: issues.filter(issue => issue.items.length).length,
    nudgedWithoutProgress: nudged.reduce((sum, entry) => sum + entry.count, 0),
    nudged,
  };
}

const recentNudges = (entry, now) => (entry?.recent ?? []).filter(at => at > now - HOUR);
const canNudge = (entry, now) => {
  const recent = recentNudges(entry, now);
  return recent.length < 2 && (recent.at(-1) ?? -Infinity) <= now - CONTINUATION_NUDGE_MS;
};

function taskAction(issue) {
  const actions = [];
  if (issue.readyIdleWithCapacity) actions.push(`ready for ${Math.floor(issue.readyIdleMs / 60_000)} minutes with fresh free capacity; dispatch independent work in parallel`);
  const next = issue.next ? `: ${oneLine(issue.next, 240)}` : ' (record the exact next step on the board)';
  if (issue.ready) actions.push(`${issue.released ? 'unblocked: ' : ''}start it now${next}; dispatch if a worker is needed, or record a typed blocker`);
  if (issue.reconcileRunning) actions.push(`marked running with no active linked worker${issue.claudeUnknown ? ' found; Claude worker status UNKNOWN' : ''}: verify/attach the current run or update its state${issue.next ? next : ''}`);
  if (issue.ownerActionSince) actions.push(`waiting on orchestrator action for over 2 hours; review/dispose or advance the follow-up${next}`);
  if (issue.items.length) actions.push(`send a Chinese AskUserQuestion card now (default action and start time) for ${issue.items.map(id => id ?? 'this task').join(', ')} and log it with project/task and the queue id when applicable`);
  if (issue.parkedReasonMissing) actions.push('record why it is parked in the board note');
  if (issue.invalidBlocker) actions.push('replace the free-text or missing blocker with a typed blocker if still blocked');
  else if (issue.incomplete && !issue.ready) actions.push('record a next action or typed blocker');
  return actions.join(' | ');
}

export function continuationReason(issues) {
  return ['Task board continuation. Handle results first and advance independent ready tasks in parallel.',
    ...issues.map(issue => `- ${oneLine(issue.task, 200)} — ${taskAction(issue)}`),
    'For deliberately deferred work, set parked with a reason in the board note.',
  ].join('\n');
}

async function nudgeWorkerItems(owner, now, signal) {
  const aliases = readBoardAliases();
  const items = (await readWorkerItems({ owner, signal })).filter(item => !aliases.isRetired(item.project));
  signal?.throwIfAborted();
  if (!items.length) return '';
  const file = path.join(sharedDir(), 'board', 'disposition-nudges', `${signature(owner)}.json`);
  const release = acquireLock(file, { timeoutMs: 0 });
  if (!release) return '';
  try {
    const prior = readJson(file, {});
    const eligible = items.filter(item => canNudge(prior[item.id], now)).slice(0, 8);
    if (!eligible.length) return '';
    const nudges = Object.fromEntries(items.filter(item => recentNudges(prior[item.id], now).length)
      .map(item => [item.id, prior[item.id]]));
    for (const item of eligible) nudges[item.id] = { recent: [...recentNudges(prior[item.id], now), now] };
    atomicJson(file, nudges);
    return ['Undisposed worker items (oldest first). Delivery or a board edit does not dispose of a result.',
      ...eligible.map(item => `- ${workerItemLine(item, now)}`),
      `Run codex-worker mine --owner ${owner} to read the items; record each outcome with codex-worker dispose.`,
      eligible.some(item => now - item.at > AGED_RESULT_MS) ? 'Handle the items over two hours old first.' : '',
    ].filter(Boolean).join('\n');
  } finally { release(); }
}

export async function nudgeContinuation(project, now = Date.now(), { owner, signal } = {}) {
  signal?.throwIfAborted();
  if (!owner) return project ? nudgeBoard(project, now, signal) : '';
  const [ownerReason, boardReason] = await Promise.all([
    nudgeWorkerItems(owner, now, signal).catch(() => ''), project ? nudgeBoard(project, now, signal).catch(() => '') : '',
  ]);
  return [ownerReason, boardReason].filter(Boolean).join('\n\n');
}

const claudeNoticeLine = (row, project) => {
  const worker = `Claude worker ${oneLine(row.name, 200)}${row.session ? ` (session ${row.session})` : ''}`, task = oneLine(row.task, 200);
  if (row.kind === 'open') return `- ${task} — closed on the board, but ${worker} is still open and idle${
    row.question ? `; it waits for ${row.approvalSince ? 'a permission approval' : 'an answer'}: ${row.question}` : ''} | if nothing is left for it, run: claude stop ${row.session}`;
  const idleMinutes = Math.floor(row.idleMs / 60_000);
  const what = row.kind === 'idle' ? `has been idle for ${Math.floor(idleMinutes / 60)} h ${idleMinutes % 60} min in an unfinished task${
    row.said ? `; it last said: ${row.said}` : ''} | resume it, or set the task to blocked or parked with the reason`
    : row.kind === 'waiting' ? `waits for ${row.approvalSince ? 'a permission approval, not for an answer' : 'your answer'}: ${row.question}`
    : row.kind === 'exited' ? 'exited before finishing its turn; check its state and resume or replace it' : 'finished; its result needs handling';
  return `- ${task} — ${worker} ${what}${row.listed ? '' : ` | not on the board; add it: board.mjs set ${task} --project ${project} --state ${row.kind === 'idle' ? 'running' : 'review'} --next "<next step>"`}`;
};

// Claude workers write no inbox event, so the board reminder reports each finish, question,
// left-open session and long idle period, once. It alerts no person, so it also goes out in night mode.
async function claimClaudeFinishes(project, finishes, now, signal) {
  if (!finishes.length || projectRenameInProgress(project)) return '';
  const file = path.join(sharedDir(), 'board', 'claude-finishes', `${project}.json`);
  const seen = readJson(file, {});
  // Only a new question, left-open session or idle period costs a read of the worker's job state. The board snapshot never holds the worker's words.
  const unseen = (await Promise.all(finishes.filter(row => !Object.hasOwn(seen, row.key)).map(async row => {
    if (!['waiting', 'open', 'idle'].includes(row.kind)) return row;
    const job = await readClaudeJob(row.session);
    if (job?.state === 'stopped') return null;
    // `claude stop` can leave a finished job as `done`, and the census can be a minute old: only the process tells.
    // Without a readable job state or a process id, remind. A dropped row is not recorded, so a restart is reported.
    if (row.kind === 'open' && !row.waiting)
      return job && job.tempo !== 'blocked' && row.pid > 1 && !processAlive(row.pid) ? null : row;
    // Skip a worker that has started, asked or finished since the census. Its next state has its own notice.
    if (row.kind === 'idle') return job && (job.state !== 'working' || job.tempo !== 'idle') ? null
      : { ...row, idleMs: now - row.at, said: typeof job?.detail === 'string' ? oneLine(job.detail, 200) : '' };
    // The worker has moved on since the census, or its own background job still runs.
    if (job?.tempo && job.tempo !== 'blocked') return null;
    // A permission check that began or ended since the census. The next census decides; nothing is recorded as sent.
    if (job && claudeApprovalSince(job) !== row.approvalSince) return null;
    return { ...row, question: oneLine([job?.needs, job?.needsAsk?.text].find(text => typeof text === 'string' && text.trim()) ?? row.attention ?? 'reply needed', 200) };
  }))).filter(Boolean);
  if (!unseen.length || signal?.aborted) return '';
  const release = acquireLock(file, { timeoutMs: 0 });
  if (!release) return '';
  try {
    const prior = readJson(file, {}), fresh = unseen.filter(row => !Object.hasOwn(prior, row.key)).sort((a, b) => a.at - b.at).slice(0, 12);
    if (!fresh.length) return '';
    // Keep a receipt for longer than a finish can be reported.
    atomicJson(file, Object.fromEntries([...Object.entries(prior).filter(([, at]) => now - at < 2 * CLAUDE_STALE_MS),
      ...fresh.flatMap(row => [row.key, ...(row.kind === 'waiting' ? [row.turn] : [])].map(key => [key, now]))]));
    return ['Claude workers finished, wait for you, went idle, or were left open. Handle each one, then update its board task.',
      ...fresh.map(row => claudeNoticeLine(row, project))].join('\n');
  } finally { release(); }
}

async function nudgeBoard(project, now, signal) {
  project = readBoardAliases().resolve(project);
  const snapshot = await readContinuation(project, { now, signal, workerItems: [] });
  // A hook that stopped waiting must not spend a nudge on an unseen reminder.
  signal?.throwIfAborted();
  let finished = '';
  try { finished = await claimClaudeFinishes(project, snapshot.claudeFinishes, now, signal); } catch { /* Retry on the next reminder. */ }
  if (!finished) signal?.throwIfAborted();
  let reminder = '';
  try { reminder = nudgeIssues(project, snapshot, now); } catch (error) { if (!finished) throw error; }
  return [finished, reminder].filter(Boolean).join('\n\n');
}

function nudgeIssues(project, snapshot, now) {
  const { morning } = snapshot;
  const due = snapshot.issues.filter(issue => !issue.diagnosticOnly);
  if (morning) due.push({ task: '@night-morning', revision: morning.id });
  const canNudgeIssue = (issue, entry) => canNudge(entry, now) || issue.readyIdleWithCapacity
    && entry?.capacityReadySince !== issue.readySince && recentNudges(entry, now).length < 2;
  if (!due.some(issue => canNudgeIssue(issue, snapshot.nudges[issue.task]))) return '';
  if (projectRenameInProgress(project)) return '';
  const file = stateFile(project);
  const release = acquireLock(file, { timeoutMs: 0 });
  if (!release) return '';
  try {
    if (projectRenameInProgress(project) || file !== stateFile(project)) return '';
    const prior = readJson(file, {});
    const eligible = due.filter(issue => canNudgeIssue(issue, prior[issue.task]))
      .sort((a, b) => Number(b.task === '@night-morning') - Number(a.task === '@night-morning')
        || (prior[a.task]?.recent?.at(-1) ?? 0) - (prior[b.task]?.recent?.at(-1) ?? 0)).slice(0, 12);
    if (!eligible.length) return '';
    const current = Object.fromEntries(due.filter(({ task }) => recentNudges(prior[task], now).length)
      .map(({ task }) => [task, prior[task]]));
    const escalations = [];
    for (const { task, revision, readySince, readyIdleWithCapacity } of eligible) {
      const entry = prior[task], same = entry?.revision === revision;
      const count = same ? entry.count + 1 : 1;
      const firstAt = same ? entry.firstAt : now;
      current[task] = { revision, count, firstAt, capacityReadySince: readyIdleWithCapacity ? readySince : entry?.capacityReadySince, recent: [...recentNudges(entry, now), now] };
      if (count === 3 && task !== '@night-morning') escalations.push({
        id: signature([project, task, revision, firstAt]), event: 'continuation-escalated', at: iso(now), project, task, nudges: count,
      });
    }
    // Keep the streak after a quiet hour if that same issue is still open.
    for (const { task, revision } of due) {
      if (!Object.hasOwn(current, task) && Object.hasOwn(prior, task) && prior[task].revision === revision)
        current[task] = { ...prior[task], recent: [] };
    }
    if (escalations.length) {
      const events = path.join(sharedDir(), 'board', 'continuation-escalations.jsonl');
      const unlock = acquireLock(events, { timeoutMs: 0 });
      if (!unlock) return '';
      try {
        const ids = new Set(jsonLines(readText(events)).map(row => row.id));
        const fresh = escalations.filter(row => !ids.has(row.id));
        if (fresh.length) appendLogLocked(events, fresh);
      } finally { unlock(); }
    }
    atomicJson(file, current);
    const ordinary = eligible.filter(issue => issue.task !== '@night-morning');
    const summary = eligible.some(issue => issue.task === '@night-morning')
      ? `Night mode ended. Run user-queue.mjs morning --project ${project}, then send ONE Chinese AskUserQuestion card covering all ${morning.items.length} night-deferred items. Include ${morning.marker} in a question so the hook can record the batch. The unanswered default is to leave must-ask items parked; no blanket approval. Include routine what/why/undo decisions in the morning report.` : '';
    return [summary, ordinary.length ? continuationReason(ordinary) : ''].filter(Boolean).join('\n\n');
  } finally { release(); }
}

// Queue notices keep their fast cadence while a worker is active. Board checks
// run on their own schedule even with no workers.
export async function waitForContinuation({ check, queueTick, cancelled = () => false, clock = Date.now, sleep = delay }) {
  const nextCheck = now => Math.min(now + CONTINUATION_POLL_MS, nightEndsAt(now) ?? Infinity);
  let dueAt = check ? nextCheck(clock()) : Infinity;
  while (!cancelled()) {
    const queueDelay = await queueTick();
    if (queueDelay === 0) return { queueWake: true };
    if (cancelled()) break;
    if (clock() >= dueAt) {
      const reason = await check();
      if (reason) return { reason };
      dueAt = nextCheck(clock());
    }
    const wait = Math.min(queueDelay, dueAt - clock());
    if (wait === Infinity) return {};
    await sleep(Math.max(0, wait));
  }
  return {};
}
