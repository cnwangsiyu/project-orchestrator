import { known } from './common.mjs';
import { liveTraeQueue, traeQueueValue, TRAE_PROBE_INSTANT_MS } from '../trae-queue-evidence.mjs';

export const lowPriorityProbe = (lane, now) => {
  const probe = traeQueueValue(lane.lowProbe, now);
  if (!probe || liveTraeQueue(lane, now, 'low-priority')) return null;
  // A later observation on the model itself can supersede a probe; a sibling's
  // family queue cannot.
  if ([lane.lowQueue, lane.lowStart, lane.ownWaiting].some(o =>
    traeQueueValue(o, now) !== null && traeQueueValue(o, now) !== false
    && o.sampledAt > lane.lowProbe.sampledAt)
    || ['queued','waiting'].includes(traeQueueValue(lane.queueState, now))
      && lane.queueState.sampledAt > lane.lowProbe.sampledAt) return null;
  return probe;
};

export function lowPriorityStart(lane, now, probe = lowPriorityProbe(lane, now)) {
  if (probe?.state === 'started') {
    const minutes = !probe.sawQueue && probe.startMs <= TRAE_PROBE_INSTANT_MS ? 0 : probe.startMs / 60_000;
    return { minutes, basis:'observed-start' };
  }
  if (probe?.state === 'queued') {
    if (!(probe.position > 0 && probe.drainPerMin > 0))
      return { minutes:null, stalled:true, reason:'low-priority probe queued without measured drain' };
    return { minutes:probe.position/probe.drainPerMin, basis:'queue', position:probe.position, drainPerMin:probe.drainPerMin };
  }
  const queue = traeQueueValue(lane.lowQueue, now);
  if (queue?.position > 0 || queue?.position === 0 && queue.drainPerMin > 0) {
    const { position, drainPerMin } = queue;
    if (drainPerMin === 0) return { minutes:null, stalled:true, reason:'low-priority queue has zero drain' };
    if (!(Number.isFinite(position) && Number.isFinite(drainPerMin) && drainPerMin > 0))
      return { minutes:null, unmeasured:true, reason:'low-priority queue has no measured drain' };
    return { minutes:position/drainPerMin, basis:'queue', position, drainPerMin };
  }
  if (traeQueueValue(lane.ownWaiting, now)) return { minutes:null, stalled:true, reason:'another turn is waiting on this model' };
  const minutes = traeQueueValue(lane.lowStart, now);
  const newerQueue = ['queued','waiting'].includes(traeQueueValue(lane.queueState, now))
    && lane.queueState.sampledAt >= lane.lowStart?.sampledAt;
  return minutes === null || newerQueue ? { minutes:null, reason:'low-priority start unmeasured' } : { minutes,basis:'observed-start' };
}

// Only TRAE model buckets describe a provider low-priority lane. TTADK's
// authoritative daily denial covers the account and cannot be opted into.
export function dayExhaustion(account, lane, now) {
  if (account.kind === 'ttadk' && account.fallbackUnavailable?.kind === 'quota-exhausted')
    return { until: account.fallbackUnavailable.until };
  if (account.kind !== 'trae') return null;
  const bucket = account.quota.find(q => q.bucketId === lane.modelId), usage = known(bucket?.usage);
  const until = usage?.resetsAt ?? known(bucket?.partialReset);
  if (until != null && until <= now) return null;
  if (usage ? usage.used >= usage.limit || usage.depleted === true || usage.remaining === 0 : known(bucket?.priority) === 'depleted')
    return { until: until ?? null };
  return null;
}
