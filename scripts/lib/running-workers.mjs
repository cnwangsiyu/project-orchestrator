import { canonicalProject } from './project-aliases.mjs';
import { appendHubTerminalObservations, hubTerminalStatus, readEvents, processWorker, workerKey, workerRunStates } from './worker-events.mjs';
import { readTurnState, reconcileTurnEvents } from './worker-turn.mjs';
import { processIdentityActive } from './process-identity.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { hubRPC } from './hub-state.mjs';
import { queueStatus, queueStallLabel } from './queue-stall-watch.mjs';
import { finishedNotExited, retireCommand } from './finished-not-exited.mjs';

// Worker events are sparse (a long command writes none), so the hub's own session file is the real activity signal.
// Layout: <home>/sessions/YYYY/MM/DD/rollout-<time>-<thread>.jsonl (TRAE: <home>/cli/sessions/...). Newest 10 day folders only.
export function sessionActivity(home, thread) {
  if (!home || !thread) return null;
  let best = null;
  const dirs = dir => { try { return fs.readdirSync(dir).filter(n => /^\d+$/.test(n)).sort().reverse(); } catch { return []; } };
  for (const root of [path.join(home, 'sessions'), path.join(home, 'cli', 'sessions')]) {
    let days = 0;
    scan: for (const y of dirs(root)) for (const m of dirs(path.join(root, y))) for (const d of dirs(path.join(root, y, m))) {
      if (++days > 10) break scan;
      const dir = path.join(root, y, m, d);
      let names = []; try { names = fs.readdirSync(dir); } catch {}
      for (const name of names) if (name.endsWith(`${thread}.jsonl`)) try { best = Math.max(best ?? 0, fs.statSync(path.join(dir, name)).mtimeMs); } catch {}
    }
  }
  return best;
}

const pidAlive = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
const registeredThread = row => !processWorker(row) && !['cursor', 'claude'].includes(row.followerCommand);
const runningRow = row => row.event === 'running' && !row.settled;

// Use the raw reply: the general status resolver can prefer a follower over
// history, which is useful for status/attach but cannot confirm a ghost turn.
async function readHubTurns(row, readThread) {
  const thread = (await readThread(row.account, row.thread))?.thread;
  if (thread?.id !== row.thread || !Array.isArray(thread.turns)) throw Error('hub thread state unavailable');
  const current = [thread.activeTurn, thread.currentTurn].filter(Boolean);
  const live = current.filter(turn => turn.status === 'inProgress');
  const last = thread.turns.at(-1);
  if (!live.length && last?.status === 'inProgress') live.push(last);
  const status = turn => {
    if (live.some(item => item.id === turn)) return 'inProgress';
    const match = current.find(item => item.id === turn) ?? thread.turns.findLast(item => item.id === turn);
    if (hubTerminalStatus(match?.status)) return match.status;
  };
  const summary = thread.status?.type ?? thread.status;
  const active = live.length > 0 || summary === 'active';
  const idle = !active && (summary == null || ['idle', 'notLoaded'].includes(summary) || hubTerminalStatus(summary))
    && [...current, ...thread.turns].every(turn => hubTerminalStatus(turn.status));
  return { active, idle, status };
}

export async function runningWorkers({ rows = readEvents(), profiles = {}, alive = pidAlive, reconcileHub = false,
  activityOf = (account, thread) => sessionActivity(profiles[account]?.home, thread),
  readThread = (account, threadId) => {
    if (!profiles[account]?.hub) throw Error('hub registration unavailable');
    return hubRPC(profiles[account].hub, 'thread/read', { threadId, includeTurns: true });
  },
  knownThread = async (account, thread) => {
    const result = await readTurnState({ account, thread, rows, alive: row => alive(row.pid),
      readThread: threadId => readThread(account, threadId) });
    return result.turn?.status === 'inProgress';
  } } = {}) {
  rows = reconcileTurnEvents(rows, { alive: row => alive(row.pid) });
  const ordered = [...rows].sort((a, b) => a.t - b.t || (a.seq ?? 0) - (b.seq ?? 0));
  const latestRuns = new Map(), latest = new Map(), starts = new Map(), turnStarts = new Map(), activity = new Map();
  const turnKey = row => JSON.stringify([row.account, row.runId, row.turn]);
  for (const row of ordered) {
    if (!row.account) continue;
    activity.set(workerKey(row), row.t);
    if (['message', 'question', 'answered'].includes(row.event)) continue;
    if (row.event === 'running' && !starts.has(row.runId)) starts.set(row.runId, row.t);
    if (row.event === 'running' && row.turn && !turnStarts.has(turnKey(row))) turnStarts.set(turnKey(row), row.t);
  }
  for (const [key, { row }] of workerRunStates(ordered))
    if (row.account) latestRuns.set(key, row);
  // Resolve provisional run IDs before deduplicating registered hub threads.
  const startOf = row => row.reason === 'hub-terminal-reconciliation' ? row.startedAt ?? row.t
    : turnStarts.get(turnKey(row)) ?? starts.get(row.runId) ?? row.t;
  const runsByThread = new Map();
  // An older follower can finish after a newer turn attaches to this thread.
  for (const row of [...latestRuns.values()].sort((a, b) => startOf(a) - startOf(b) || a.t - b.t || (a.seq ?? 0) - (b.seq ?? 0))) {
    const key = workerKey(row);
    latest.set(key, row);
    if (reconcileHub && registeredThread(row)) {
      if (!runsByThread.has(key)) runsByThread.set(key, []);
      runsByThread.get(key).push(row);
    }
  }
  const unresolved = [];
  const unknown = (row, reason) => unresolved.push({ account: row.account, thread: row.thread, owner: row.owner, runId: row.runId,
    project: row.project, task: row.task ?? row.name, followerCommand: row.followerCommand, reason });
  const followerAttached = row => alive(row.pid) && (!row.pidIdentity || processIdentityActive(row.pidIdentity));
  const now = Date.now();
  const candidates = [...latest.values()].filter(runningRow);
  const threads = (await Promise.all(candidates.map(async row => {
    let basis;
    if (reconcileHub && registeredThread(row)) {
      let hub;
      try { hub = await readHubTurns(row, readThread); } catch {}
      if (hub?.idle) {
        const runs = runsByThread.get(workerKey(row));
        const observations = runs.filter(run => runningRow(run) && run.turn && hubTerminalStatus(hub.status(run.turn)) && !followerAttached(run))
          .map(run => ({ id: run.id, status: hub.status(run.turn), startedAt: startOf(run) }));
        if (observations.length) try { appendHubTerminalObservations({ account: row.account, thread: row.thread, runs, observations, alive: followerAttached }); }
        catch { unknown(row, 'hub confirmed terminal turn; reconciliation record NOT RECORDED'); }
      }
      const status = row.turn && hub?.status(row.turn);
      if (hubTerminalStatus(status)) {
        if (hub.active) unknown(row, 'tracked turn ended; hub has different or unidentified active work');
        return null;
      }
      if (status === 'inProgress') basis = 'hub-thread';
      else if (followerAttached(row)) basis = 'follower-pid';
      else unknown(row, 'follower gone; tracked hub turn status UNKNOWN');
    } else if (alive(row.pid)) basis = 'follower-pid';
    else if (!reconcileHub && !processWorker(row) && row.followerCommand !== 'cursor') try {
      if (await knownThread(row.account, row.thread)) basis = 'hub-thread';
    } catch { unknown(row, 'follower gone; hub status UNKNOWN'); }
    if (!basis) return null;
    const queue = queueStatus(row, profiles);
    const worker = { account: row.account, thread: row.thread, turn: row.turn ?? null, owner: row.owner ?? null, model: row.model ?? null,
      effort: row.effort ?? null, project: canonicalProject(row.project) ?? null, task: row.task ?? row.name ?? null,
      runId: row.runId, followerCommand: row.followerCommand ?? null, pid: row.pid,
      queue, queueStalled: queueStallLabel(queue, now, row),
      name: row.name ?? null, startedAt: startOf(row),
      lastActivityAt: Math.max(startOf(row), row.lastActivityAt ?? 0, activity.get(workerKey(row)) ?? row.t,
        Math.floor(processWorker(row) ? 0 : activityOf(row.account, row.thread) ?? 0)),
      taskDir: row.taskDir ?? null, outFile: row.outFile ?? null, basis };
    const finished = finishedNotExited(worker, { now });
    return finished ? { ...worker, finishedNotExited: { ...finished, retireCommand: retireCommand(worker) } } : worker;
  }))).filter(Boolean).sort((a, b) => a.account.localeCompare(b.account) || a.startedAt - b.startedAt);
  return { threads, unresolved, byAccount: Object.fromEntries([...new Set(Object.keys(profiles).concat(threads.map(r => r.account)))].map(account =>
    [account, threads.filter(row => row.account === account)])) };
}
