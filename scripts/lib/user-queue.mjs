import { boardTaskId, canonicalBoardProject, retiredBoardProject, sameBoardProject } from './board-projects.mjs';
import { persistBoardImports } from './board-state.mjs';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sharedDir, publicId, iso, readText, jsonLines, appendLogLocked, withLock, oneLine } from './task-storage.mjs';
import { boardFile, readBoard, mutateBoard, normalizeBoardStates, setTask } from './task-board.mjs';

import { readBoardAliases } from './board-projects.mjs';
import { KERBEROS_CHECK, queueCheck } from './queue-check.mjs';
import { invalidBoardBlocker, typedBlocker, workerBlocker } from './board-blocker.mjs';

export const queueFile = () => path.join(sharedDir(), 'user-queue.jsonl');
export const foldQueue = rows => {
  const items = new Map();
  for (const row of rows) {
    if (row.event === 'add') items.set(row.id, { ...row, status: 'open' });
    else if (items.has(row.id)) {
      const item = items.get(row.id);
      if (row.event === 'card') Object.assign(item, { cardedAt: row.t });
      if (row.event === 'answer') Object.assign(item, { status: 'answered', choice: row.choice, answerNote: row.note ?? '', answeredAt: row.t,
        ...(typeof row.approved === 'boolean' && { approved: row.approved }) });
      if (row.event === 'ack') Object.assign(item, { acknowledgedAt: row.t, acknowledgedBy: row.owner });
      if (row.event === 'close') Object.assign(item, { status: 'closed', closedAt: row.t,
        ...(row.resolution && { resolution: row.resolution }) });
      item.updatedAt = row.t;
    }
  }
  return [...items.values()];
};
export const readQueue = () => foldQueue(jsonLines(readText(queueFile())));
export const queueOpen = item => item.status !== 'closed' && !item.acknowledgedAt;
const itemById = (items, id) => {
  const item = items.find(row => row.id === id); if (!item) throw Error('unknown queue item'); return item;
};
const waitTask = (board, item, now) => {
  const task = board.tasks.find(row => row.id === item.task);
  if (!task) throw Error('linked task missing');
  if (!task.queueWait) task.queueWait = { state: task.state === 'waiting-user' ? 'queued' : task.state, blocker: task.blocker, since: iso(now) };
  task.state = 'waiting-user'; task.stateSource = 'queue'; task.stateUpdatedAt = task.updatedAt = iso(now);
};
const resumeTask = (board, item, items, now) => {
  const id = boardTaskId(item.project, item.task);
  const task = board.tasks.find(row => row.id === id);
  if (!task || task.state !== 'waiting-user' || items.some(row => row.id !== item.id && sameBoardProject(row.project, item.project)
    && boardTaskId(row.project, row.task) === id && queueOpen(row))) return;
  if (typedBlocker(task.blocker, { legacy: true })?.type === 'user') task.blocker = '';
  delete task.userWaitSince;
  const workers = task.auto.workers.filter(worker => worker.state !== 'rerouted');
  task.state = workers.some(worker => worker.state === 'running') ? 'running'
    : workers.some(worker => ['failed', 'stalled', 'blocked'].includes(worker.state)) ? 'blocked'
      : workers.length && workers.every(worker => worker.state === 'finished') ? 'review' : task.queueWait?.state ?? 'queued';
  if (invalidBoardBlocker(task)) {
    task.blocker = typedBlocker(task.queueWait?.blocker) && typedBlocker(task.queueWait?.blocker)?.type !== 'user'
      ? task.queueWait.blocker : workerBlocker(task.state);
  }
  task.stateSource = 'queue'; task.stateUpdatedAt = task.updatedAt = iso(now); delete task.queueWait;
};
export const addQuestion = ({ project, question, options, recommended, default: defaultAction, deadline, task, raisedBy, check }, now = Date.now()) => {
  publicId(project, 'project'); if (task) publicId(task, 'task'); if (raisedBy) publicId(raisedBy, 'owner');
  if (!question?.trim() || !Array.isArray(options) || options.length < 2 || options.some(option => !option.trim()) || !defaultAction?.trim()) throw Error('add needs a question, at least two options, and a default');
  if (recommended !== undefined && !options.includes(recommended)) throw Error('recommended must match an option');
  if (!/^\d{4}-\d\d-\d\dT/.test(deadline ?? '') || !Number.isFinite(Date.parse(deadline))) throw Error('deadline needs an ISO timestamp');
  if (check !== undefined && check !== KERBEROS_CHECK) throw Error('unknown queue check');
  project = canonicalBoardProject(project);
  if (task && retiredBoardProject(project)) throw Error(`retired board project: ${project}`);
  task = boardTaskId(project, task);
  const item = { schemaVersion: 1, event: 'add', id: randomUUID(), t: iso(now), project, question, options,
    recommended: recommended ?? null, default: defaultAction, deadline, task: task ?? null, raisedBy: raisedBy ?? null, ...(check && { check }) };
  return withLock(queueFile(), () => {
    if (task && !readBoard(project).tasks.some(row => row.id === task)) setTask(project, task, {}, now);
    // Persist the question first so a failed board transition cannot lose a user decision.
    appendLogLocked(queueFile(), [item]);
    if (task) mutateBoard(project, board => waitTask(board, item, now));
    return item.id;
  });
};
export const updateQuestion = (id, event, fields = {}, now = Date.now()) => {
  publicId(id, 'queue id');
  if (!['card', 'answer', 'close'].includes(event)) throw Error('invalid queue event');
  return withLock(queueFile(), () => {
    const items = readQueue(), item = itemById(items, id);
    if (event !== 'close' && !queueOpen(item)) throw Error('queue item is already closed or acknowledged');
    if (event === 'answer' && (item.status === 'answered' || !fields.choice?.trim())) throw Error('answer needs a choice and cannot replace an existing answer');
    if (event === 'close' && item.status === 'closed') return item;
    const row = { schemaVersion: 1, id, event, t: iso(now), ...fields };
    appendLogLocked(queueFile(), [row]);
    if (event === 'close' && item.task && !retiredBoardProject(item.project)) mutateBoard(item.project, board => resumeTask(board, item, items, now));
    return readQueue().find(value => value.id === id);
  });
};
// This is a condition resolution, never an answer or an approval. Re-read
// under the queue lock so a concurrent owner answer takes precedence.
export function reconcileQueueChecks({ shared, root, now, expiresAt, audit }) {
  if (!(expiresAt - now > 2 * 60 * 60_000)) return [];
  const file = path.join(shared, 'user-queue.jsonl');
  const aliases = readBoardAliases(shared);
  const eligible = item => item.status === 'open' && queueOpen(item) && queueCheck(item) === KERBEROS_CHECK;
  if (!foldQueue(jsonLines(readText(file))).some(eligible)) return [];
  return withLock(file, () => {
    const items = foldQueue(jsonLines(readText(file))), changes = [];
    for (const item of items.filter(eligible)) {
      const project = aliases.resolve(item.project);
      if (aliases.isRetired(project)) continue;
      const reason = 'kerberos-tgt-valid', source = 'klist';
      const change = { project, queueId: item.id, before: { status: 'open' }, after: { status: 'closed' }, reason, source, expiresAt: iso(expiresAt) };
      if (item.task) {
        const taskId = boardTaskId(project, item.task, aliases);
        const changed = normalizeBoardStates(project, { shared, root, now }, board => {
          const task = board.tasks.find(row => row.id === taskId && !row.aliasOf);
          if (task?.state !== 'waiting-user' || !task.queueWait || items.some(row => row.id !== item.id &&
            aliases.same(row.project, project) && boardTaskId(project, row.task, aliases) === taskId && queueOpen(row))) return [];
          const state = task.queueWait.state === 'waiting-user' ? 'queued' : task.queueWait.state;
          if (!['queued', 'running', 'review', 'blocked', 'parked'].includes(state)) return [];
          const blocker = typedBlocker(task.queueWait.blocker)?.type !== 'user' && typedBlocker(task.queueWait.blocker)
            ? task.queueWait.blocker : ['review', 'blocked', 'parked'].includes(state) ? workerBlocker(state) : '';
          return [{ project, task: taskId, before: { state: task.state, blocker: task.blocker }, after: { state, blocker },
            reason, source, clearQueueWait: true }];
        }, audit);
        if (changed === null) continue;
        changes.push(...changed);
      }
      audit([change]);
      appendLogLocked(file, [{ schemaVersion: 1, event: 'close', id: item.id, t: iso(now),
        resolution: { as: 'condition-met', check: KERBEROS_CHECK, expiresAt: iso(expiresAt) } }]);
      item.status = 'closed';
      changes.push(change);
    }
    return changes;
  }, { timeoutMs: 0 });
}

export const answerLine = item => `user queue ${item.id} (${item.project}${item.task ? `/${item.task}` : ''}): ${oneLine(item.question, 500)}\nUser answered: ${oneLine(item.choice, 1000)}${item.answerNote ? `\nNote: ${oneLine(item.answerNote, 500)}` : ''}`;

// Hook locks never wait synchronously: contention leaves the answer pending for the next session hook.
const tryAsyncLock = async file => {
  const lock = `${file}.lock`;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  try { await fsp.mkdir(lock); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    try { if (Date.now() - (await fsp.stat(lock)).mtimeMs <= 30000) return null; await fsp.rmdir(lock); await fsp.mkdir(lock); } catch { return null; }
  }
  const identity = await fsp.stat(lock);
  const exit = () => { try { const current = fs.statSync(lock); if (current.ino === identity.ino && current.dev === identity.dev) fs.rmdirSync(lock); } catch {} };
  process.once('exit', exit);
  return async () => { process.removeListener('exit', exit); await fsp.rmdir(lock).catch(() => {}); };
};
const asyncText = async file => { try { return await fsp.readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const asyncWrite = async (file, text) => {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try { await fsp.writeFile(tmp, text, { mode: 0o600 }); await fsp.rename(tmp, file); }
  finally { await fsp.unlink(tmp).catch(() => {}); }
};
export const deliverAnswers = async ({ owner, project, projectOfOwner, print, now = Date.now() }) => {
  const file = queueFile();
  // Idle hooks do not create queue directories/locks.
  const snapshot = foldQueue(jsonLines(await asyncText(file)));
  if (!project && snapshot.some(item => item.status === 'answered' && queueOpen(item) && !item.raisedBy)) project = projectOfOwner?.();
  const matches = item => !retiredBoardProject(item.project) && item.status === 'answered' && queueOpen(item) && (item.raisedBy ? item.raisedBy === owner : sameBoardProject(item.project, project));
  if (!snapshot.some(matches)) return [];
  const release = await tryAsyncLock(file); if (!release) return [];
  const delivered = [], boards = new Map(), releases = [];
  try {
    const text = await asyncText(file), items = foldQueue(jsonLines(text));
    for (const item of items.filter(matches)) {
      if (item.task) {
        const target = boardFile(item.project);
        if (!boards.has(target)) {
          const boardRelease = await tryAsyncLock(target); if (!boardRelease) continue;
          releases.push(boardRelease);
          if (!persistBoardImports(item.project, target)) continue;
          boards.set(target, JSON.parse(await asyncText(target)));
        }
      }
      delivered.push(item);
    }
    if (delivered.length) {
      await print(delivered);
      const remaining = items.filter(item => !delivered.some(done => done.id === item.id));
      for (const item of delivered.filter(item => item.task)) resumeTask(boards.get(boardFile(item.project)), item, remaining, now);
      for (const [target, board] of boards) { board.updatedAt = iso(now); await asyncWrite(target, JSON.stringify(board, null, 2) + '\n'); }
      await asyncWrite(file, text + (text && !text.endsWith('\n') ? '\n' : '')
        + delivered.map(item => JSON.stringify({ schemaVersion: 1, id: item.id, event: 'ack', t: iso(now), owner })).join('\n') + '\n');
    }
    return delivered;
  } finally { for (const boardRelease of releases.reverse()) await boardRelease(); await release(); }
};
