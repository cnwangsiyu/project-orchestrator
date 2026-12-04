import { known } from './common.mjs';
import { traeQueueValue, TRAE_PROBE_INSTANT_MS } from '../trae-queue-evidence.mjs';

export const lowPriorityProbe = (lane, now) => {
  const probe = traeQueueValue(lane.lowProbe, now);
  if (!probe) return null;
  // A later observation on the model itself can supersede a probe; a sibling's
  // family queue cannot.
  if ([lane.lowQueue, lane.lowStart, lane.ownWaiting].some(o =>
    traeQueueValue(o, now) !== null && traeQueueValue(o, now) !== false
    && o.sampledAt > lane.lowProbe.sampledAt)
    || ['queued','waiting'].includes(traeQueueValue(lane.queueState, now))
      && lane.queueState.sampledAt > lane.lowProbe.sampledAt) return null;
  return probe;
};

export function lowPriorityStart(lane, now) {
  const probe = lowPriorityProbe(lane, now);
  if (probe?.state === 'started') {
    const minutes = !probe.sawQueue && probe.startMs <= TRAE_PROBE_INSTANT_MS ? 0 : probe.startMs / 60_000;
    return { minutes, basis:'observed-start' };
  }
  if (probe?.state === 'queued') {
    if (!(probe.position > 0 && probe.drainPerMin > 0))
      return { minutes:null, stalled:true, reason:'low-priority probe queued without measured drain' };
    return { minutes:probe.position/probe.drainPerMin, basis:'queue', position:probe.position, drainPerMin:probe.drainPerMin };
  }
  const family = traeQueueValue(lane.familyQueue, now);
  const queues = [traeQueueValue(lane.lowQueue, now), family?.lowPriority === true && family].filter(q => q?.position > 0 || q?.position === 0 && q.drainPerMin > 0);
  if (queues.some(q => q.drainPerMin === 0))
    return { minutes:null, stalled:true, reason:'low-priority queue has zero drain' };
  if (queues.some(q => !(Number.isFinite(q.position) && Number.isFinite(q.drainPerMin) && q.drainPerMin > 0)))
    return { minutes:null, unmeasured:true, reason:'low-priority queue has no measured drain' };
  if (queues.length) {
    const slowest = queues.reduce((a,b) => a.position/a.drainPerMin >= b.position/b.drainPerMin ? a : b);
    return { minutes:slowest.position/slowest.drainPerMin, basis:'queue', position:slowest.position, drainPerMin:slowest.drainPerMin };
  }
  if (traeQueueValue(lane.ownWaiting, now)) return { minutes:null, stalled:true, reason:'another turn is waiting on this model' };
  const minutes = traeQueueValue(lane.lowStart, now);
  return minutes === null ? { minutes:null, reason:'low-priority start unmeasured' } : { minutes,basis:'observed-start' };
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
