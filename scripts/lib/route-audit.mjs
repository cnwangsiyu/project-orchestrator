import { candidateParts } from './pipeline/candidates.mjs';
import { known } from './pipeline/common.mjs';
import { traeQuotaBucket } from './trae-quota-aliases.mjs';
import { QUEUE_NO_WORK_DEADLINE_MIN } from './pipeline/policy.mjs';

// Persist names, reason codes and numeric observations, never raw provider data.
export function candidateAudit(plan, snapshot) {
  return (plan.trace?.candidates ?? []).map(row => {
    const c = row.candidate, { account } = candidateParts(snapshot, c);
    const quota = account.quota.find(q => q.bucketId === c.modelId), usage = known(quota?.usage);
    const admission = row.estimate.balance?.admission;
    const failures = row.predicates.filter(p => !p.ok);
    const schedulingCodes = row.estimate.stalled ? ['QUEUE_STALLED'] : admission && !admission.allowed ? ['TRAE_ADMISSION_DENIED']
      : account.company && row.estimate.startDelayMin > QUEUE_NO_WORK_DEADLINE_MIN ? ['QUEUE_START_TOO_LATE'] : [];
    return { account: c.accountId, model: c.modelId, effort: c.effort, lane: c.laneId,
      result: failures.length || schedulingCodes.length ? 'exclude' : 'pass', reasonCodes: [...failures.map(p => p.reason.code),...schedulingCodes],
      ...(account.hubDrain ? { hubDrainExpiresAt: account.hubDrain.expiresAt } : {}),
      predicates: row.predicates.map(p => ({ rule: p.ruleId, result: p.ok ? 'pass' : 'exclude', code: p.reason?.code ?? 'PASS' })),
      bucket: account.kind === 'trae' ? traeQuotaBucket(c.modelId) : quota?.bucketId ?? null,
      used: usage?.used ?? null, limit: usage?.limit ?? null,
      remaining: usage?.remaining ?? (usage ? Math.max(0, usage.limit - usage.used) : null),
      highPriority: admission?.highPriority ?? null, loadPercent: admission?.loadPercent ?? null,
      queueEstimateMin: admission?.queueEstimateMin ?? row.estimate.startDelayMin,
      admission: admission ? { allowed: admission.allowed, threshold: admission.threshold,
        observedStall: admission.observedStall, queueExceeded: admission.queueExceeded, loadExceeded: admission.loadExceeded,
        ...(admission.probe ? { probe:admission.probe } : {}) } : null };
  });
}

export function queueAuditRecord(kind, { now, name, project, account, model, effort, thread, turn,
  firstWorkAt = null, submittedAt = null, waitMinutes = null, cancellationResult = null, depth = null }) {
  return { kind, t: now, name, project, account, model, effort, thread, turn, firstWorkAt,
    waitMinutes: waitMinutes ?? (Number.isFinite(firstWorkAt) && Number.isFinite(submittedAt) && firstWorkAt >= submittedAt
      ? (firstWorkAt - submittedAt) / 60000 : null), cancellationResult, depth };
}
