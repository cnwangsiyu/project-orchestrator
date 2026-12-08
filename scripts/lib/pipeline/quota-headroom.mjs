import { known } from './common.mjs';
import { ETA, RUNNING_QUOTA_RESERVE_MIN } from '../eta.mjs';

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
  const recordedWork = known(bucket.runningWork);
  const runningTurns = recordedWork?.length ?? known(bucket.runningTurns) ?? 0;
  const remaining = Math.max(0, Math.min(usage.limit - usage.used,
    Number.isFinite(usage.remaining) ? usage.remaining : Infinity));
  const sampleAgeMin = Math.max(0, (snapshot.decisionAt - bucket.usage.sampledAt) / 60000);
  const beforeResetMin = Math.max(0, (usage.resetsAt - snapshot.decisionAt) / 60000);
  const priorityWorkMin = Math.min(workMin, beforeResetMin);
  const workers = recordedWork ?? Array.from({ length: runningTurns }, () => ({
    remainingMin: ETA.workMin.normal, elapsedMin: sampleAgeMin }));
  const remainingTurnMin = workers.reduce((sum, w) => sum + Math.min(Math.max(RUNNING_QUOTA_RESERVE_MIN, w.remainingMin), beforeResetMin, ETA.workMin.hard), 0);
  // Without attributable history, reserve the aggregate ONCE, spread across
  // current consumers. It is never used as one turn's rate and multiplied again.
  const concurrentRate = measured?.perTurnPerMin ?? (measured?.aggregatePerMin != null && runningTurns > 0
    ? measured.aggregatePerMin / runningTurns : policy.perTurnPerMin);
  const taskNeed = priorityWorkMin * perTurnPerMin;
  const concurrentNeed = remainingTurnMin * concurrentRate;
  const sampleAgeNeed = workers.reduce((sum, w) => sum + Math.min(sampleAgeMin, w.elapsedMin), 0) * concurrentRate;
  const required = taskNeed * policy.safetyFactor + concurrentNeed + sampleAgeNeed;
  const allowed = remaining + Number.EPSILON * Math.max(1, required) * 4 >= required;
  return { remaining, taskNeed, concurrentNeed, sampleAgeNeed, required, runningTurns, perTurnPerMin, concurrentRate, remainingTurnMin,
    safetyFactor: policy.safetyFactor, workMin, priorityWorkMin, beforeResetMin, sampleAgeMin,
    burnBasis: measured?.perTurnPerMin != null ? measured.basis : measured?.aggregatePerMin != null
      ? 'conservative default; aggregate reserved separately' : 'conservative default', allowed,
    verdict: allowed ? 'ADMITTED' : 'QUOTA_HEADROOM', resetsAt: usage.resetsAt };
}

export function quotaHeadroomText(accountId, modelId, h) {
  const n = value => Number(value.toFixed(2));
  return `${accountId}/${modelId} priority quota: remaining ${n(h.remaining)} units; estimated task need ${n(h.taskNeed)} units `
    + `(${n(h.priorityWorkMin)} min before reset × ${n(h.perTurnPerMin)}/min, ${h.burnBasis}); ${h.runningTurns} running turns reserve ${n(h.concurrentNeed)} units for ${n(h.remainingTurnMin)} remaining turn-minutes; `
    + `required ${n(h.required)} units (task safety factor ${h.safetyFactor}); ${h.verdict}`;
}
