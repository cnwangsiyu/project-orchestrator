import { QUEUE_NO_WORK_DEADLINE_MIN } from './pipeline/policy.mjs';
import { QUEUE_NO_MOVEMENT_MIN } from './queue-patience.mjs';

export const TRAE_QUEUE_FRESH_MS = 10 * 60_000;
export const TRAE_PROBE_INSTANT_MS = 10_000;

export const freshTraeQueueTime = (t, now) =>
  Number.isFinite(t) && t <= now && now - t <= TRAE_QUEUE_FRESH_MS;

// Retained, already-normalized snapshots can still carry the old 30-minute TTL.
export const traeQueueValue = (observation, now) =>
  observation?.status === 'KNOWN' && freshTraeQueueTime(observation.sampledAt, now)
    ? observation.value : null;

const minute = 60_000;
const positivePosition = n => Number.isSafeInteger(n) && n > 0;
const timestamp = (t, start, end) => Number.isFinite(t) && t >= start && t <= end;
const priorityFlag = value => typeof value === 'boolean' ? value : null;
const waiting = state => ['waiting', 'queued'].includes(state);

// Keep a baseline on this turn and pool, never against another turn's last write
// to the model rollup. Restart the measurement if the queue moves backwards.
export function traeTurnQueueHistory(queue, previous) {
  const sameEpisode = previous && queue.turnId === previous.turnId && queue.since === previous.since
    && queue.modelId === previous.modelId && waiting(previous.state);
  const low = priorityFlag(queue.modelQuotaLowPriority)
    ?? (sameEpisode ? priorityFlag(previous.modelQuotaLowPriority) : null);
  const samePool = sameEpisode && low === priorityFlag(previous.modelQuotaLowPriority);
  const queuePoolSince = samePool ? previous.queuePoolSince ?? queue.since : queue.at;
  const prior = samePool ? previous.queuePositionBaseline : null;
  const baseline = positivePosition(prior?.position) && timestamp(prior.at, queuePoolSince, queue.at) ? prior : null;
  const queuePositionBaseline = !positivePosition(queue.position) ? baseline
    : !baseline || (positivePosition(previous?.position) && previous.position < queue.position)
      ? { at: queue.at, position: queue.position } : baseline;
  return { modelQuotaLowPriority: low, queuePoolSince, queuePositionBaseline };
}

export function traeTurnQueueSample(thread, queue, now) {
  const at = queue.at ?? queue.t, since = queue.queuePoolSince ?? queue.since;
  if (!freshTraeQueueTime(at, now) || !timestamp(since, queue.since, at)) return null;
  const position = positivePosition(queue.position) ? queue.position : null;
  const baseline = queue.queuePositionBaseline;
  const span = timestamp(baseline?.at, since, at) ? (at - baseline.at) / minute : 0;
  const drainPerMin = position !== null && positivePosition(baseline?.position) && baseline.position > position
    && span >= QUEUE_NO_MOVEMENT_MIN ? (baseline.position - position) / span : null;
  const lastAdvanceAt = timestamp(queue.lastAdvanceAt, queue.since, at) ? Math.max(since, queue.lastAdvanceAt) : null;
  return { thread, turn: queue.turnId, at, since, position, drainPerMin, lastAdvanceAt,
    pool: queue.modelQuotaLowPriority === true ? 'low-priority' : queue.modelQuotaLowPriority === false ? 'priority' : 'unknown' };
}

export const validTraeTurnQueueSample = q => q && typeof q.thread === 'string' && typeof q.turn === 'string'
  && timestamp(q.since, 0, q.at) && Number.isFinite(q.at) && (q.position === null || positivePosition(q.position))
  && (q.drainPerMin === null || Number.isFinite(q.drainPerMin) && q.drainPerMin > 0 && q.position !== null)
  && (q.lastAdvanceAt === null || timestamp(q.lastAdvanceAt, q.since, q.at))
  && ['priority', 'low-priority', 'unknown'].includes(q.pool);

export function liveTraeQueue(lane, now, mode) {
  const pool = mode === 'bucket-free' ? 'priority' : mode === 'UNKNOWN' ? 'unknown' : mode;
  const rows = traeQueueValue(lane.liveQueues, now);
  if (!Array.isArray(rows)) return null;
  return rows.filter(q => q.pool === pool && freshTraeQueueTime(q.at, now)).map(q => {
    const { thread, turn, position, drainPerMin } = q;
    const stalled = q.lastAdvanceAt !== null && q.at - q.lastAdvanceAt > QUEUE_NO_WORK_DEADLINE_MIN * minute;
    return { thread, turn, position, drainPerMin, pool, sampledAt: q.at, ageMin: (now - q.since) / minute,
      remainingMin: drainPerMin === null ? null : position / drainPerMin, stalled };
  }).sort((a, b) => Number(b.stalled) - Number(a.stalled)
    || (b.remainingMin ?? -1) - (a.remainingMin ?? -1) || b.ageMin - a.ageMin)[0] ?? null;
}
