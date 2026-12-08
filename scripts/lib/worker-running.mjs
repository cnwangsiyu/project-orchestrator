import { hubRPC } from './hub-state.mjs';
import { MAIN_PROFILE, readProfiles } from './state.mjs';
import { followerAlive, inbox, retiredWorkers, workerKey, workerRunStates } from './worker-events.mjs';

export const workerHub = row => readProfiles()[row.account]?.hub
  ?? (row.account === 'main' ? process.env.CODEX_HUB ?? MAIN_PROFILE.hub : null);
export const terminalWorker = row => !row.mayRun && (row.settled
  || ['finished', 'completed', 'truncated', 'failed', 'cancelled', 'retired'].includes(row.event)
  || ['completed', 'finished', 'TRUNCATED', 'transport-failed', 'failed', 'cancelled', 'interrupted'].includes(row.status));

export const trackedWorkers = (rows, owner) => {
  const own = rows.filter(row => (!owner || row.owner === owner) && !['ambiguous', 'unmatched'].includes(row.ownerResolution));
  const latest = new Map();
  // Runs are grouped in first-seen order; keep each worker's newest row so retire matches the latest event
  // (a refused later turn must not shadow the older run's newer finish; VAK W1090).
  for (const { row } of workerRunStates(own).values()) {
    const prior = latest.get(workerKey(row));
    if (!prior || !(prior.seq > row.seq)) latest.set(workerKey(row), row);
  }
  // A late exit from an older follower must not hide a still-running turn.
  for (const id of new Set(own.map(row => row.owner))) for (const row of inbox(own, id).running) {
    const key = workerKey(row), prior = latest.get(key);
    latest.set(key, prior?.turn === row.turn && prior.rulesVersion ? { ...row, rulesVersion: prior.rulesVersion } : row);
  }
  for (const [key, row] of retiredWorkers(own)) latest.set(key, row);
  return [...latest.values()];
};

// Probe only a configured hub, with a deadline; never start it or read turn items.
export const runningWorker = async (row, { timeoutMs = 850, claudeWorkers, probe = hubRPC, terminalThreadWins = false } = {}) => {
  if (row.followerCommand === 'claude') {
    try { return (await claudeWorkers()).has(row.thread)
      ? { running: true, turn: row.turn } : { running: false, reason: 'Claude session finished or idle' }; }
    catch { return { running: null, reason: 'Claude status unavailable' }; }
  }
  if (['exec', 'cursor'].includes(row.followerCommand) || !row.thread) return followerAlive(row)
    ? { running: true, turn: row.turn } : { running: false, reason: 'follower exited' };
  try {
    const hub = workerHub(row);
    if (!hub) throw Error('hub unavailable');
    const result = await probe(hub, 'thread/read', { threadId: row.thread, includeTurns: true }, timeoutMs);
    const thread = result?.thread;
    const active = [thread?.activeTurn, thread?.currentTurn].find(turn => turn?.id && turn.status === 'inProgress');
    // An explicit idle/terminal thread state can outlive stale historical turn
    // items. A live active/current turn still wins over the summary.
    if(!active && terminalThreadWins && ['idle','notLoaded','completed','failed','cancelled','interrupted'].includes(thread?.status?.type))
      return {running:false,reason:`hub confirms thread ${thread.status.type}`};
    const turn = active ?? thread?.turns?.at(-1);
    if (turn?.id && turn.status === 'inProgress') return { running: true, turn: turn.id };
    if (turn?.id && turn.id !== row.turn && followerAlive(row) && !terminalWorker(row))
      return { running: null, reason: 'live follower turn differs from hub history' };
    if (turn?.status && ['completed', 'finished', 'failed', 'cancelled', 'interrupted'].includes(turn.status))
      return { running: false, reason: `hub confirms ${turn.status}` };
    if (Array.isArray(thread?.turns) && !thread.turns.length) return { running: false, reason: 'hub has no running turn' };
    return { running: null, reason: 'hub status unconfirmed' };
  } catch { return { running: null, reason: 'hub status unavailable or timed out' }; }
};
