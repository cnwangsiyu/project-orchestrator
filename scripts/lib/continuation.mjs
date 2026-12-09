import { projectRenameInProgress, readProjectAliases } from './project-aliases.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cardSends, foldCardLog, readCardLog } from '../board/card-log.mjs';
import { acquireLock } from './shared-file.mjs';
import { boardFile, archiveFile } from './task-board.mjs';
import { appendLogLocked, atomicJson, iso, jsonLines, oneLine, readJson, readText, sharedDir, timeOf } from './task-storage.mjs';
import { foldQueue, queueOpen } from './user-queue.mjs';
import { invalidBoardBlocker, typedBlocker } from './board-blocker.mjs';
import { isNightMode, nightEndsAt } from './night-mode.mjs';
import { morningBatch, nightQueueFile } from './night-queue.mjs';
import { AGED_RESULT_MS, readWorkerItems, workerItemLine } from './worker-disposition.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const CONTINUATION_POLL_MS = 25 * 60_000;
const terminal = new Set(['done', 'cancelled']);
const signature = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stateFile = (project, shared = sharedDir()) => readProjectAliases(shared).existing(project, slug => path.join(shared, 'board', 'continuation', `${slug}.json`));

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

export function continuationIssues(board, { archive = [], cards = [], queueRows = [], now = Date.now(), cardStates = foldCardLog(cards, now), aliases = readProjectAliases() } = {}) {
  const tasks = new Map(board.tasks.map(task => [task.id, task]));
  const history = new Map(archive.map(row => [row.task?.id, row]));
  const done = id => {
    const task = tasks.get(id);
    if (task) return (task.aliasOf ? tasks.get(task.aliasOf) : task)?.state === 'done';
    const past = history.get(id);
    return past?.action !== 'remove' && past?.task?.state === 'done';
  };
  const { same } = aliases;
  const queue = foldQueue(queueRows).filter(row => same(row.project, board.project));
  const sent = cardEvidence(cardStates, queueRows, now, board, same).filter(row => same(row.project, board.project));
  const issues = [], night = isNightMode(now);
  for (const task of board.tasks) {
    if (task.aliasOf || terminal.has(task.state)) continue;
    if (task.state === 'parked') {
      const parkedReasonMissing = !task.note?.trim(), invalidBlocker = invalidBoardBlocker(task);
      if (parkedReasonMissing || invalidBlocker) issues.push({ task: task.id, items: [], parkedReasonMissing, invalidBlocker,
        revision: signature([task.state, task.note?.trim(), task.blocker]) });
      continue;
    }
    const workers = task.auto?.workers ?? [];
    const active = workers.some(worker => worker.state === 'running');
    const blocker = typedBlocker(task.blocker, { legacy: true });
    const waiting = task.state === 'waiting-user' || blocker?.type === 'user';
    const deps = task.deps ?? [];
    const missingDeps = deps.filter(id => !done(id));
    const released = blocker?.type === 'dep' && done(blocker.target) ||
      blocker?.type === 'time' && timeOf(blocker.target) <= now;
    const next = task.next?.trim();
    const ready = !waiting && !active && !missingDeps.length && (!blocker || released) &&
      Boolean(next || ['queued', 'blocked'].includes(task.state) || released);
    const taskCards = waiting ? sent.filter(row => row.task === task.id) : [];
    const items = waiting && !night ? dueCards(task, queue.filter(row => row.task === task.id), taskCards, now) : [];
    const incomplete = !next && !blocker && !waiting;
    const invalidBlocker = invalidBoardBlocker(task) || !blocker && !waiting && Boolean(task.blocker?.trim());
    if (ready || items.length || incomplete || invalidBlocker) {
      const revision = signature([
        task.state, task.next, task.blocker, deps, task.userWaitSince,
        missingDeps, active, released, items, Math.max(0, ...taskCards.map(row => row.at)),
      ]);
      issues.push({ task: task.id, ready, items, incomplete, revision, released,
        invalidBlocker });
    }
  }
  return issues;
}

const readOptional = async (file, signal) => {
  try { return await fs.readFile(file, { encoding: 'utf8', signal }); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
};
export async function readContinuation(project, { board, now = Date.now(), shared = sharedDir(),
  data = path.join(shared, 'board'), file = boardFile(project), signal, cardLog, workerItems } = {}) {
  const [boardText, archive, nativeCards, queue, nudgeText, results, deferred] = await Promise.all([
    board ? '' : readOptional(file, signal), readOptional(archiveFile(project, file), signal),
    cardLog ?? readCardLog(data, now, signal), readOptional(path.join(shared, 'user-queue.jsonl'), signal),
    readOptional(stateFile(project, shared), signal), workerItems ?? readWorkerItems({ shared, signal }),
    readOptional(nightQueueFile(shared), signal),
  ]);
  const aliases = readProjectAliases(shared);
  project = aliases.resolve(project);
  board ??= boardText ? JSON.parse(boardText) : { project, schemaVersion: 1, tasks: [] };
  if (!aliases.same(board.project, project) || board.schemaVersion !== 1 || !Array.isArray(board.tasks)) throw Error('invalid continuation board');
  board = { ...board, project };
  const issues = continuationIssues(board, { archive: jsonLines(archive), cardStates: nativeCards.cards, queueRows: jsonLines(queue), now, aliases });
  return { issues, morning: morningBatch(project, jsonLines(deferred), nativeCards.cards, now, aliases), workerItems: results.filter(item => aliases.same(item.project, project)), nudges: nudgeText ? JSON.parse(nudgeText) : {} };
}

export function continuationCounts({ issues, nudges, workerItems = [] }) {
  const nudged = issues.flatMap(({ task, revision }) => {
    const entry = nudges[task];
    return entry?.revision === revision && entry.count > 0 ? [{ task, count: entry.count }] : [];
  });
  return {
    readyNotStarted: issues.filter(issue => issue.ready).length,
    resultsUnprocessed: workerItems.length,
    waitingUserUncarded: issues.filter(issue => issue.items.length).length,
    nudgedWithoutProgress: nudged.reduce((sum, entry) => sum + entry.count, 0),
    nudged,
  };
}

const recentNudges = (entry, now) => (entry?.recent ?? []).filter(at => at > now - HOUR);
const canNudge = (entry, now) => {
  const recent = recentNudges(entry, now);
  return recent.length < 2 && (recent.at(-1) ?? -Infinity) <= now - CONTINUATION_POLL_MS;
};

export function continuationReason(issues) {
  return ['Task board continuation. Handle results first and advance independent ready tasks in parallel.',
    ...issues.map(issue => {
      const actions = [];
      if (issue.ready) actions.push(`${issue.released ? 'unblocked: ' : ''}start it now (dispatch a worker) or record a concrete typed blocker`);
      if (issue.items.length) actions.push(`send a Chinese AskUserQuestion card now (default action and start time) for ${issue.items.map(id => id ?? 'this task').join(', ')} and log it with project/task and the queue id when applicable`);
      if (issue.parkedReasonMissing) actions.push('record why it is parked in the board note');
      if (issue.invalidBlocker) actions.push('replace the free-text or missing blocker with a typed blocker if still blocked');
      else if (issue.incomplete) actions.push('record a next action or typed blocker');
      return `- ${oneLine(issue.task, 200)} — ${actions.join(' | ')}`;
    }),
    'For deliberately deferred work, set parked with a reason in the board note.',
  ].join('\n');
}

async function nudgeWorkerItems(owner, now, signal) {
  const items = await readWorkerItems({ owner, signal });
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

async function nudgeBoard(project, now, signal) {
  const snapshot = await readContinuation(project, { now, signal, workerItems: [] });
  // A hook that stopped waiting must not spend a nudge on an unseen reminder.
  signal?.throwIfAborted();
  const { morning } = snapshot;
  const due = [...snapshot.issues, ...(morning ? [{ task: '@night-morning', revision: morning.id }] : [])];
  if (!due.some(issue => canNudge(snapshot.nudges[issue.task], now))) return '';
  if (projectRenameInProgress(project)) return '';
  const file = stateFile(project);
  const release = acquireLock(file, { timeoutMs: 0 });
  if (!release) return '';
  try {
    if (projectRenameInProgress(project) || file !== stateFile(project)) return '';
    const prior = readJson(file, {});
    const eligible = due.filter(issue => canNudge(prior[issue.task], now))
      .sort((a, b) => Number(b.task === '@night-morning') - Number(a.task === '@night-morning')
        || (prior[a.task]?.recent?.at(-1) ?? 0) - (prior[b.task]?.recent?.at(-1) ?? 0)).slice(0, 12);
    if (!eligible.length) return '';
    const current = Object.fromEntries(Object.entries(prior).filter(([, entry]) => recentNudges(entry, now).length));
    const escalations = [];
    for (const { task, revision } of eligible) {
      const entry = prior[task], same = entry?.revision === revision;
      const count = same ? entry.count + 1 : 1;
      const firstAt = same ? entry.firstAt : now;
      current[task] = { revision, count, firstAt, recent: [...recentNudges(entry, now), now] };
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
