import { ownerVerifyBlocker, typedBlocker } from './board-blocker.mjs';
import { ownedTask } from './board-state.mjs';
import { iso, timeOf } from './task-storage.mjs';

export const READY_POOLS = ['devbox-cn', 'devbox-cn-light', 'mini2', 'local', 'local-light', 'local-build'];

const STALE_WORKER_AGE = 7 * 86400000;
export function staleWorkerOnlyTask(task, now) {
  const workers = task.auto?.workers ?? [];
  return !ownedTask(task) && workers.length > 0 && workers.every(worker => {
    if (!['finished', 'unknown'].includes(worker.state)) return false;
    // Use lifecycle evidence, not the time a refresh rewrote the cached row.
    const at = timeOf(worker.eventAt) || timeOf(worker.finishedAt) || timeOf(worker.lastActivityAt) || timeOf(worker.startedAt);
    return at > 0 && now - at > STALE_WORKER_AGE;
  });
}

export function boardReadiness(board, archive = [], now = Date.now(), workerStateOf, claudeStateOf) {
  const tasks = new Map(board.tasks.map(task => [task.id, task]));
  const history = new Map(archive.map(row => [row.task?.id, row]));
  const done = id => {
    const task = tasks.get(id);
    if (task) return (task.aliasOf ? tasks.get(task.aliasOf) : task)?.state === 'done';
    const past = history.get(id);
    return past?.action !== 'remove' && past?.task?.state === 'done';
  };
  return new Map(board.tasks.map(task => {
    const workerState = workerStateOf?.(task);
    const active = workerStateOf ? workerState !== 'absent' : (task.auto?.workers ?? []).some(worker => worker.state === 'running') || ['live', 'pending'].includes(claudeStateOf?.(task));
    const blocker = typedBlocker(task.blocker, { legacy: true });
    const waiting = task.state === 'waiting-user' || blocker?.type === 'user';
    const missingDeps = (task.deps ?? []).filter(id => !done(id));
    const released = blocker?.type === 'dep' && !(task.state === 'review' && ownerVerifyBlocker(blocker)) && done(blocker.target) ||
      blocker?.type === 'time' && timeOf(blocker.target) <= now;
    const ready = !task.aliasOf && !staleWorkerOnlyTask(task, now) && !['done', 'cancelled', 'parked'].includes(task.state) && !waiting && !active && !missingDeps.length &&
      (released || task.state === 'queued' && !blocker && !task.blocker?.trim());
    return [task.id, { ready, active, blocker, waiting, missingDeps, released }];
  }));
}

export function recordReadyTransitions(board, previous, now, archive = []) {
  const readiness = boardReadiness(board, archive, now);
  const prior = new Map(previous.tasks.map(task => [task.id, task]));
  for (const task of board.tasks) {
    const ready = Boolean(readiness.get(task.id).ready), old = prior.get(task.id);
    const changed = ready !== old?.readyObserved;
    task.readyObserved = ready;
    task.readySince = ready ? old?.readyObserved && old.readySince || iso(now) : null;
    task.readyTransitions = changed ? [...(old?.readyTransitions ?? []), { at: iso(now), ready }].slice(-32) : old.readyTransitions;
  }
}

// A fresh capacity snapshot is an advisory to dispatch; the executor still admits the claim.
export function readyCapacity(snapshot, pool, now) {
  if (!READY_POOLS.includes(pool)) return false;
  const block = snapshot?.blocks?.[`pool:${pool}`];
  const age = now - timeOf(block?.updatedAt);
  return snapshot?.version === 1 && block?.stale === false && age >= 0 && age <= 5 * 60_000 &&
    Array.isArray(block.data) && block.data.some(row => row.claims > 0 && ['headroom', 'open', 'OPEN'].includes(row.gate) && row.link !== 'down');
}
