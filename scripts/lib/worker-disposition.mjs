import fs from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readProjectAliases } from './project-aliases.mjs';
import { requireParkedFollowUp } from './task-board.mjs';
import { atomicJson, oneLine, publicId, readJson, sharedDir, withLock } from './task-storage.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
export const workerQuestionItemId = ({ account, thread, questionId }) => digest(JSON.stringify(['question', account, thread, questionId]));
const root = shared => path.join(shared, 'worker-dispositions');
const ownerFile = (owner, shared) => path.join(root(shared), `${digest(owner)}.json`);
const resultEvents = new Set(['finished', 'failed', 'needs-user', 'truncated', 'incomplete-report']);
export const AGED_RESULT_MS = 2 * 60 * 60_000;
const olderFirst = (a, b) => a.at - b.at || (a.seq ?? 0) - (b.seq ?? 0);
const newerResult = row => resultEvents.has(row.event);
const taskKey = (row, aliases) => row.project && row.task
  ? JSON.stringify([aliases.resolve(row.project), row.task]) : null;
const threadKey = (row, task) => row.thread ? JSON.stringify([row.account, row.thread, task]) : null;

// Resolve only proven replacements. Parallel workers sharing a task can both
// produce needed outputs; different threads need matching names and positive
// non-overlap evidence, except when the old launch never obtained a thread.
function reconcile(rows, aliases) {
  const threads = new Map(), tasks = new Map();
  let changed = false;
  for (const row of Object.values(rows).sort((a, b) => olderFirst(b, a))) {
    const task = taskKey(row, aliases), thread = threadKey(row, task);
    const later = threads.get(thread), peers = tasks.get(task) ?? [];
    const replaces = next => newerResult(next) && olderFirst(row, next) < 0;
    let replacement = later?.result;
    if (row.event === 'question' && later?.question && olderFirst(row, later.question) < 0) replacement ??= later.question;
    if (!replacement && row.event !== 'question') replacement = peers.find(next => replaces(next) &&
      (next.thread && !row.thread || next.thread && next.name === row.name && (typeof next.startedAt === 'number' ? next.startedAt : Date.parse(next.startedAt)) > row.at));
    if (!row.disposition && replacement && olderFirst(row, replacement) < 0) {
      row.disposition = { as: 'superseded', by: replacement.id, at: replacement.at };
      changed = true;
    }
    if (thread) {
      const newest = later ?? {};
      if (newerResult(row)) newest.result = row;
      else if (row.event === 'question') newest.question = row;
      threads.set(thread, newest);
    }
    if (task && newerResult(row)) { peers.push(row); tasks.set(task, peers); }
  }
  return changed;
}

export const pendingWorkerItems = rows => rows.filter(row => !row.disposition)
  .sort((a, b) => olderFirst(a, b) || a.id.localeCompare(b.id));

// This is written before publishing the delivery event. Reattachment to the
// same turn and replay after a crash reuse the key, including after disposition.
export function recordWorkerItem(row, { shared = sharedDir() } = {}) {
  return recordItem(row, shared);
}

function recordItem(row, shared, closure) {
  const { owner, account, thread, turn, runId, event, questionId } = row;
  if (!owner || !account || !(resultEvents.has(event) || ['question', 'answered'].includes(event) || event === 'observed' && row.status === 'uncertain')) return null;
  const question = event === 'question' || event === 'answered';
  if (question ? !thread || !questionId : !(thread && turn) && !runId) return null;
  const id = question ? workerQuestionItemId(row) : digest(JSON.stringify(thread && turn
    ? ['turn', account, thread, turn] : ['run', account, runId]));
  const file = ownerFile(owner, shared);
  return withLock(file, () => {
    const rows = readJson(file, {});
    let changed = false;
    if (event !== 'answered' && !Object.hasOwn(rows, id)) {
      rows[id] = { id, owner, event, account, thread, turn, runId, questionId, at: row.t, seq: row.seq, startedAt: row.startedAt,
        project: row.project ?? null, task: row.task ?? row.name ?? null, name: row.name ?? thread ?? runId,
        resultFile: row.reportStatus ? row.reportFile : row.outFile ?? row.logFile ?? null,
        ...(typeof row.mayRun === 'boolean' && { mayRun: row.mayRun }),
        ...((event === 'incomplete-report' || row.reportProblem) && { problem: row.reportProblem ?? row.reason }) };
      changed = true;
    }
    const decision = closure ?? (event === 'answered' ? { as: 'answered', at: row.t } : null);
    if (decision && rows[id] && !rows[id].disposition) {
      rows[id].disposition = decision;
      changed = true;
    }
    if (changed) {
      reconcile(rows, readProjectAliases(shared));
      atomicJson(file, rows);
    }
    return event === 'answered' ? null : id;
  }, { ownerPid: true });
}

// Archive-only questions may predate disposition items. Create the receipt and
// close it in one write, without replacing a prior explicit decision or reply.
export function closeWorkerQuestion(row, reason, { shared = sharedDir(), now = Date.now() } = {}) {
  if (row.event !== 'question' || !Number.isFinite(row.expiresAt) || row.expiresAt > now)
    throw Error('close-question is only for expired questions; use reply for an open question');
  if (typeof reason !== 'string' || !reason.trim()) throw Error('close-question requires --reason');
  const id = recordItem(row, shared, { ...disposition({ as: 'cancelled', reason }), at: now });
  if (!id) throw Error('question is missing its public identity');
  return id;
}

const read = async (file, signal) => {
  try { return JSON.parse(await fs.readFile(file, { encoding: 'utf8', signal })); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
};
export async function readWorkerItems({ owner, shared = sharedDir(), signal, includeDisposed = false } = {}) {
  const aliases = readProjectAliases(shared);
  const ownerItems = async file => {
    const rows = await read(file, signal);
    reconcile(rows, aliases);
    return Object.values(rows);
  };
  const files = owner ? [ownerFile(owner, shared)] : dispositionFiles(shared);
  const rows = (await Promise.all(files.map(ownerItems))).flat();
  return includeDisposed ? rows : pendingWorkerItems(rows);
}

function dispositionFiles(shared) {
  let names;
  try { names = readdirSync(root(shared)); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return names.filter(name => /^[a-f0-9]{64}\.json$/.test(name))
    .map(name => path.join(root(shared), name));
}

function resolveCommit(sha, cwd) {
  if (!/^[a-f0-9]{4,64}$/i.test(sha ?? '')) throw Error('--as landed needs --sha with a Git commit ID');
  // Existing callers may record a full published SHA from outside its repo.
  if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) return sha.toLowerCase();
  const r = spawnSync('git', ['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`], { cwd, encoding: 'utf8' });
  const resolved = r.stdout?.trim();
  if (r.status !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(resolved ?? ''))
    throw Error(`cannot resolve commit ${sha} in the current checkout; run in the commit's repository or pass the full SHA`);
  return resolved;
}

function disposition({ as, sha, reason, next, cwd }) {
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (as === 'landed') {
    if (reason !== undefined) throw Error('--reason is not valid with --as landed');
    return { as, sha: resolveCommit(sha, cwd) };
  }
  if (!['sent-back', 'cancelled', 'parked', 'handed-off'].includes(as)) throw Error('--as must be landed, sent-back, cancelled, parked or handed-off');
  if (sha !== undefined) throw Error('--sha is only valid with --as landed');
  if (as === 'parked') {
    if (!why) throw Error('--as parked requires --reason');
    if (next !== undefined) {
      const step = typeof next === 'string' ? oneLine(next, 1000) : '';
      if (!step) throw Error('--next requires a concrete, non-empty next step');
      return { as, reason: oneLine(why, 1000), next: step };
    }
  }
  return { as, reason: oneLine(why, 1000) };
}

function applyDisposition(selected, decision, { strict = false, now = Date.now() } = {}) {
  let changed = false;
  for (const row of selected) {
    if (row.disposition) {
      if (strict && !Object.entries(decision).every(([key, value]) => row.disposition[key] === value))
        throw Error(`item ${row.id} already disposed as ${row.disposition.as}`);
      continue;
    }
    row.disposition = { ...decision, at: now };
    changed = true;
  }
  return changed;
}

export function disposeWorkerItem(owner, id, opts = {}) {
  publicId(owner, 'owner');
  if (!/^[a-f0-9]{64}$/.test(id ?? '')) throw Error('invalid item id; find the full ID with codex-worker mine');
  const decision = disposition(opts), file = ownerFile(owner, sharedDir());
  return withLock(file, () => {
    const rows = readJson(file, {}), row = rows[id];
    if (!row) throw Error(`item not found for owner ${owner}; run codex-worker mine --owner ${owner}`);
    const reconciled = reconcile(rows, readProjectAliases());
    if (decision.as === 'parked' && !row.disposition)
      requireParkedFollowUp(row.project, row.task, [row], { next: decision.next });
    if (applyDisposition([row], decision, { strict: true }) || reconciled) atomicJson(file, rows);
    return row;
  }, { ownerPid: true });
}

// A manual bulk decision is scoped to one owner and project. A confirmed kit
// landing supplies a pinned commit and may close participants across owners.
export function disposeWorkerTask(project, task, opts = {}, { owner, shared = sharedDir(), through = Infinity } = {}) {
  publicId(project, 'project'); publicId(task, 'task');
  if (owner) publicId(owner, 'owner');
  const decision = disposition(opts), aliases = readProjectAliases(shared);
  const files = owner ? [ownerFile(owner, shared)] : dispositionFiles(shared);
  return files.flatMap(file => withLock(file, () => {
    const rows = readJson(file, {});
    const reconciled = reconcile(rows, aliases);
    const selected = pendingWorkerItems(Object.values(rows)).filter(row => row.task === task && row.project &&
      row.at <= through && aliases.same(row.project, project));
    if (decision.as === 'parked' && selected.length)
      requireParkedFollowUp(project, task, selected, { next: decision.next, shared });
    if (applyDisposition(selected, decision) || reconciled) atomicJson(file, rows);
    return selected;
  }, { ownerPid: true }));
}

export function workerItemLine(row, now = Date.now(), { showId = true } = {}) {
  const age = now - row.at > AGED_RESULT_MS ? ' (>2h)' : '';
  const result = row.resultFile ? `; report ${JSON.stringify(oneLine(row.resultFile, 500))}` : '';
  return `${oneLine(row.name, 120)} — ${row.event === 'incomplete-report' ? 'INCOMPLETE-REPORT' : row.event}${age}${row.problem ? `: ${oneLine(row.problem, 120)}` : ''} (account=${row.account}, thread=${row.thread ?? '-'}${row.questionId ? `, question=${row.questionId}` : ''})${result}${showId ? `; item ${row.id}` : ''}`;
}
