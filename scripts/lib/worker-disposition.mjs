import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicJson, oneLine, publicId, readJson, sharedDir, withLock } from './task-storage.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const root = shared => path.join(shared, 'worker-dispositions');
const ownerFile = (owner, shared) => path.join(root(shared), `${digest(owner)}.json`);
const resultEvents = new Set(['finished', 'failed', 'needs-user', 'truncated', 'incomplete-report']);
export const AGED_RESULT_MS = 2 * 60 * 60_000;
const pending = rows => rows.filter(row => !row.disposition)
  .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));

// This is written before publishing the delivery event. Reattachment to the
// same turn and replay after a crash reuse the key, including after disposition.
export function recordWorkerItem(row) {
  const { owner, account, thread, turn, runId, event, questionId } = row;
  if (!owner || !account || !(resultEvents.has(event) || event === 'question' || event === 'observed' && row.status === 'uncertain')) return null;
  const identity = event === 'question' ? ['question', account, thread, questionId]
    : thread && turn ? ['turn', account, thread, turn] : runId ? ['run', account, runId] : null;
  if (!identity || event === 'question' && (!thread || !questionId)) return null;
  const id = digest(JSON.stringify(identity));
  const file = ownerFile(owner, sharedDir());
  return withLock(file, () => {
    const rows = readJson(file, {});
    if (!Object.hasOwn(rows, id)) {
      rows[id] = { id, owner, event, account, thread, turn, runId, questionId, at: row.t,
        project: row.project ?? null, task: row.task ?? row.name ?? null, name: row.name ?? thread ?? runId,
        resultFile: row.reportStatus ? row.reportFile : row.outFile ?? row.logFile ?? null,
        ...((event === 'incomplete-report' || row.reportProblem) && { problem: row.reportProblem ?? row.reason }) };
      atomicJson(file, rows);
    }
    return id;
  }, { ownerPid: true });
}

const read = async (file, signal) => {
  try { return JSON.parse(await fs.readFile(file, { encoding: 'utf8', signal })); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
};
export async function readWorkerItems({ owner, shared = sharedDir(), signal } = {}) {
  if (owner) return pending(Object.values(await read(ownerFile(owner, shared), signal)));
  const dir = root(shared);
  const names = await fs.readdir(dir).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  return pending((await Promise.all(names.filter(name => /^[a-f0-9]{64}\.json$/.test(name))
    .map(async name => Object.values(await read(path.join(dir, name), signal))))).flat());
}

const usage = 'codex-worker dispose <item-id> --owner <session-id> --as landed --sha <git-sha> | --as sent-back|cancelled|parked [--reason "<reason>"; required for parked]';
export function disposeWorkerItem(owner, id, { as, sha, reason } = {}) {
  publicId(owner, 'owner');
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (!/^[a-f0-9]{64}$/.test(id ?? '') || (as === 'landed' ? !/^[a-f0-9]{7,64}$/i.test(sha ?? '') || reason !== undefined
    : !['sent-back', 'cancelled', 'parked'].includes(as) || (as === 'parked' && !why) || sha !== undefined)) throw Error(`usage: ${usage}`);
  const decision = as === 'landed' ? { as, sha: sha.toLowerCase() } : { as, reason: oneLine(why, 1000) };
  const file = ownerFile(owner, sharedDir());
  return withLock(file, () => {
    const rows = readJson(file, {}), row = rows[id];
    if (!row) throw Error(`item not found for owner ${owner}; run codex-worker mine --owner ${owner}`);
    if (row.disposition) {
      if (Object.entries(decision).every(([key, value]) => row.disposition[key] === value)) return row;
      throw Error(`item ${id} already disposed as ${row.disposition.as}`);
    }
    row.disposition = { ...decision, at: Date.now() };
    atomicJson(file, rows);
    return row;
  }, { ownerPid: true });
}

export function workerItemLine(row, now = Date.now(), { showId = true } = {}) {
  const age = now - row.at > AGED_RESULT_MS ? ' (>2h)' : '';
  const result = row.resultFile ? `; report ${JSON.stringify(oneLine(row.resultFile, 500))}` : '';
  return `${oneLine(row.name, 120)} — ${row.event === 'incomplete-report' ? 'INCOMPLETE-REPORT' : row.event}${age}${row.problem ? `: ${oneLine(row.problem, 120)}` : ''} (account=${row.account}, thread=${row.thread ?? '-'}${row.questionId ? `, question=${row.questionId}` : ''})${result}${showId ? `; item ${row.id}` : ''}`;
}
