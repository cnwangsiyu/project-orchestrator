import { known } from './common.mjs';

export const QUOTA_HEADROOM_DEFAULTS = Object.freeze({ perTurnPerMin: 0.30, safetyFactor: 0.8 });
const positive = n => Number.isFinite(n) && n > 0;
export const quotaHeadroomPolicy = raw => ({
  perTurnPerMin: positive(raw?.perTurnPerMin) ? raw.perTurnPerMin : QUOTA_HEADROOM_DEFAULTS.perTurnPerMin,
  safetyFactor: Number.isFinite(raw?.safetyFactor) && raw.safetyFactor >= 0.8
    ? raw.safetyFactor : QUOTA_HEADROOM_DEFAULTS.safetyFactor,
});

// Priority units are TRAE's model buckets. TTADK's numeric usage has different
// units and keeps its existing account-capacity policy; personal gates are unchanged.
export function quotaHeadroom(account, lane, snapshot, workMin) {
  if (account.kind !== 'trae' || lane.mode !== 'priority') return null;
  const bucket = account.quota.find(q => q.bucketId === lane.modelId), usage = known(bucket?.usage);
  if (!usage || usage.resetsAt <= snapshot.decisionAt || usage.depleted === true
    || usage.used >= usage.limit || usage.remaining === 0) return null;
  const policy = quotaHeadroomPolicy(snapshot.priorityQuotaPolicy), measured = known(bucket.priorityBurn);
  const perTurnPerMin = measured?.perTurnPerMin ?? policy.perTurnPerMin;
  const runningTurns = known(bucket.runningTurns) ?? 0;
  const remaining = Math.max(0, Math.min(usage.limit - usage.used,
    Number.isFinite(usage.remaining) ? usage.remaining : Infinity));
  // Counters can predate the decision. Reserve intervening burn as well as the
  // current turns' consumption over this task's estimate, without assuming they finish early.
  const sampleAgeMin = Math.max(0, (snapshot.decisionAt - bucket.usage.sampledAt) / 60000);
  const taskNeed = workMin * perTurnPerMin;
  const concurrentNeed = runningTurns * perTurnPerMin * (workMin + sampleAgeMin);
  const required = taskNeed * policy.safetyFactor + concurrentNeed;
  const allowed = remaining + Number.EPSILON * Math.max(1, required) * 4 >= required;
  return { remaining, taskNeed, concurrentNeed, required, runningTurns, perTurnPerMin,
    safetyFactor: policy.safetyFactor, workMin, sampleAgeMin,
    burnBasis: measured?.basis ?? 'conservative default', allowed,
    verdict: allowed ? 'ADMITTED' : 'QUOTA_HEADROOM', resetsAt: usage.resetsAt };
}

export function quotaHeadroomText(accountId, modelId, h) {
  const n = value => Number(value.toFixed(2));
  return `${accountId}/${modelId} priority quota: remaining ${n(h.remaining)} units; estimated task need ${n(h.taskNeed)} units `
    + `(${n(h.workMin)} min × ${n(h.perTurnPerMin)}/min, ${h.burnBasis}); ${h.runningTurns} running turns reserve ${n(h.concurrentNeed)} units; `
    + `required ${n(h.required)} units (task safety factor ${h.safetyFactor}); ${h.verdict}`;
}
