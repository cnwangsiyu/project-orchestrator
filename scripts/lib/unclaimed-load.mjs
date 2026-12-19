import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { safeId, safePath } from './resource-data.mjs';
import { readRegularFile } from './shared-file.mjs';

const MIN = 60_000;
export const SAMPLE_TTL = 12 * MIN;
export const loadWatchFile = shared => path.join(shared, 'unclaimed-load.json');
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);
const processName = /^[\w.+-]{1,80}$/;
const keyOf = (...parts) => JSON.stringify(parts);
const hostKey = name => name?.toLowerCase().replace(/\.local$/, '');
const intervalState = row => !row.mayRun && (row.settled || ['finished', 'completed', 'failed', 'cancelled', 'truncated', 'owner-interrupted', 'retired'].includes(row.event)
  || ['completed', 'failed', 'interrupted', 'cancelled'].includes(row.status));

// Journal metadata only. No recursive directory discovery, route prompts, or worker logs.
export function indexWorkspaces(rows, contextFor, home) {
  const runs = rows.filter(row => !['message', 'question', 'answered', 'owner-alert'].includes(row.event)
    && !['ambiguous', 'unmatched'].includes(row.ownerResolution) && identifier(row.owner) && identifier(row.runId));
  const runTurns = new Map();
  for (const row of runs) if (row.turn) {
    const run = keyOf(row.account, row.runId);
    if (!runTurns.has(run)) runTurns.set(run, new Set());
    runTurns.get(run).add(row.turn);
  }
  const resolve = new Map(), turns = new Map(), roots = new Map();
  const canonical = value => {
    if (!resolve.has(value)) resolve.set(value, safePath(value));
    return resolve.get(value);
  };
  for (const row of runs) {
    const ownTurns = runTurns.get(keyOf(row.account, row.runId));
    if (!row.turn && ownTurns) continue;
    const key = row.turn && row.thread ? keyOf(row.owner, row.account, row.thread, row.turn) : keyOf(row.account, row.runId);
    let entry = turns.get(key);
    if (!entry) {
      entry = { key, start: Infinity, end: null, roots: new Set(), taskRoots: new Set(), followers: new Map() };
      turns.set(key, entry);
    }
    // Followers may attach to the very same turn later. The first confirmed
    // terminal record ends that turn; a later observer is not new work.
    if (row.event === 'running' || row.turn) {
      const start = row.turnStartedAt ?? (ownTurns?.size > 1 ? row.t : row.startedAt) ?? row.t;
      entry.start = Math.min(entry.start, start);
    }
    if (intervalState(row)) entry.end ??= row.t;
    if (row.pidIdentity?.started) entry.followers.set(row.pid, row.pidIdentity.started);
    const context = !row.cwd && row.thread ? contextFor(row.account, row.thread) : null;
    const matching = context?.runId === row.runId && context.owner === row.owner ? context : null;
    const taskDir = row.taskDir ?? matching?.taskDir;
    const cwd = row.cwd ?? matching?.cwd;
    const project = safeId(row.project ?? matching?.project) ?? entry.project;
    const task = safeId(row.task ?? matching?.task ?? row.name) ?? entry.task;
    Object.assign(entry, { owner: row.owner, project, task, account: row.account, thread: row.thread, turn: row.turn, runId: row.runId });
    for (const [value, dedicated] of [[taskDir, true], [cwd, false]]) {
      const root = canonical(value);
      if (!root || root === '/' || root === home) continue;
      entry.roots.add(root);
      if (dedicated) entry.taskRoots.add(root);
    }
  }
  for (const entry of turns.values()) {
    if (!entry.task) continue;
    for (const root of entry.roots) {
      if (!roots.has(root)) roots.set(root, []);
      roots.get(root).push(entry);
    }
  }
  return roots;
}

function ancestors(process, processes) {
  const chain = new Map();
  for (let current = process; current?.pid > 1 && !chain.has(current.pid); current = processes.get(current.ppid)) {
    const parent = processes.get(current.ppid);
    chain.set(current.pid, current);
    if (parent?.startedAt > current.startedAt) break;
  }
  return chain;
}

export function matchWorkspace(cwd, proc, chain, roots) {
  // Walk directory boundaries, not string prefixes. A registered worktree
  // wins over a parent checkout even when the parent has a newer worker.
  for (let root = cwd; root && root !== '/'; root = path.dirname(root)) {
    const entries = roots.get(root);
    if (!entries?.length) continue;
    const during = entries.filter(row => proc.startedAt >= row.start - 5000 && (row.end === null || proc.startedAt <= row.end));
    const descendants = during.filter(row => [...row.followers].some(([pid, started]) => chain.get(pid)?.started === started));
    const choices = descendants.length ? descendants : during.length ? during : entries.filter(row => row.taskRoots.has(root));
    if (!choices.length) continue;
    if (choices.length === 1 && during.length) return choices[0];
    // Ambiguous turns in one task are useful on the board but must not imply
    // an orphan or send a worker-specific reminder. Never guess across owners.
    const [first] = choices;
    if (choices.every(r => r.owner === first.owner && r.project === first.project && r.task === first.task)) {
      return { owner: first.owner, project: first.project, task: first.task, runId: first.runId,
        followers: new Map(choices.flatMap(row => [...row.followers])) };
    }
    return null;
  }
  return null;
}

const identity = proc => createHash('sha256').update(keyOf(proc.pid, proc.started, proc.name)).digest('hex');
export const publicOffender = ({ pid, name, project, task, cpu, elapsedMinutes, reason }) => ({ pid, name, project, task, cpu, elapsedMinutes, reason });

export function classifyUnclaimed({ now, rows, cwds, roots, leases, host, previous }) {
  const processes = new Map(rows.map(row => [row.pid, row]));
  const holders = new Set(leases.filter(row => hostKey(row.host) === hostKey(host) && row.startMs
    && processes.get(row.pid)?.startedAt <= row.startMs).map(row => row.pid));
  const tracks = {}, offenders = [];
  const gap = now - previous?.at;
  for (const [pid, cwd] of cwds) {
    const proc = processes.get(pid);
    if (!proc || !path.isAbsolute(cwd)) continue;
    const chain = ancestors(proc, processes), worker = matchWorkspace(cwd, proc, chain, roots);
    if (!worker || [...chain.keys()].some(id => holders.has(id)) || worker.followers?.get(pid) === proc.started) continue;
    const id = identity(proc), prior = previous?.tracks?.[id];
    const elapsed = now - proc.startedAt;
    const contiguous = prior && prior.workspace === (worker.key ?? worker.runId) && gap > 0 && gap <= SAMPLE_TTL && proc.cpuSeconds >= prior.cpuSeconds;
    const intervalCpu = contiguous ? 100_000 * (proc.cpuSeconds - prior.cpuSeconds) / gap : null;
    const hotMs = intervalCpu >= 50 ? prior.hotMs + gap : 0;
    tracks[id] = { workspace: worker.key ?? worker.runId, cpuSeconds: proc.cpuSeconds, hotMs, notified: prior?.notified === worker.owner ? worker.owner : null };
    const orphan = Number.isFinite(worker.end) && now - worker.end >= 10 * MIN;
    const overdue = orphan || elapsed >= 120 * MIN;
    const reason = hotMs >= 30 * MIN ? 'cpu' : !overdue ? null
      : intervalCpu !== null && intervalCpu < 5 ? 'idle' : orphan ? 'orphan' : 'elapsed';
    if (!reason) continue;
    offenders.push({ id, pid, name: proc.name, project: worker.project, task: worker.task, owner: worker.owner,
      runId: worker.runId, account: worker.account, thread: worker.thread, turn: worker.turn,
      cpu: Math.round(intervalCpu ?? proc.cpuPct), elapsedMinutes: Math.floor(elapsed / MIN), reason });
  }
  offenders.sort((a, b) => b.elapsedMinutes - a.elapsedMinutes || a.pid - b.pid);
  return { schema: 1, at: now, tracks, offenders };
}

export function readLoadWatch(shared) {
  let value;
  try { value = JSON.parse(readRegularFile(loadWatchFile(shared))); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (value?.schema !== 1 || !Number.isFinite(value.at) || !Array.isArray(value.offenders) || !value.tracks
      || value.offenders.some(row => !Number.isSafeInteger(row.pid) || row.pid <= 1 || !processName.test(row.name)
        || !Number.isFinite(row.cpu) || !Number.isFinite(row.elapsedMinutes) || !safeId(row.task) || !['cpu', 'idle', 'elapsed', 'orphan'].includes(row.reason)))
    throw Error('invalid unclaimed-load sample');
  return value;
}

export const freshLoadWatch = (sample, now) => sample && now - sample.at >= 0 && now - sample.at <= SAMPLE_TTL;
const cleanupAdvice = 'Verify the PID still belongs to your task, then stop your own process by PID.';
const rerunAdvice = ' If you need to rerun sustained CPU work, use `res place`.';
export const offenderLine = row => `PID ${row.pid} (${row.name}), ${row.project ? `${row.project}/` : ''}${row.task}${row.reason === 'idle' ? ', idle' : ''}, CPU ${row.cpu}%, elapsed ${row.elapsedMinutes}m${row.reason === 'orphan' ? ', owning turn ended' : ''}`;
export const ownerLoadAlert = row => {
  const label = row.reason === 'idle' ? 'Idle leftover on the main mini' : row.reason === 'cpu' ? 'Unclaimed main-mini heavy work' : 'Unclaimed main-mini process';
  return `${label}: ${offenderLine(row)}. ${cleanupAdvice}${row.reason === 'cpu' ? rerunAdvice : ''}`;
};

export function workerLoadNudge(shared, target, { now = Date.now(), exactTurn = false, seen = [] } = {}) {
  if (!identifier(target.owner) || !identifier(target.account) || !identifier(target.thread)) return { ids: [], message: null };
  let sample;
  try { sample = readLoadWatch(shared); } catch { return { ids: [], message: null }; }
  if (!freshLoadWatch(sample, now)) return { ids: [], message: null };
  const matched = sample.offenders.filter(row => row.owner === target.owner && row.account === target.account
    && row.thread === target.thread && (!exactTurn || target.turn && row.turn === target.turn) && !seen.includes(row.id)).slice(0, 5);
  return { ids: matched.map(row => row.id), message: matched.length
    ? `Main-mini res reminder (sampled ${new Date(sample.at).toISOString()}):\n${matched.map(row => `- ${offenderLine(row)}`).join('\n')}\n${cleanupAdvice}${matched.some(row => row.reason === 'cpu') ? rerunAdvice : ''}` : null };
}
