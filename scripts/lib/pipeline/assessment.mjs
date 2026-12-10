import { enumerateCandidates, candidateParts } from './candidates.mjs';
import { evaluateCandidate } from './filters.mjs';
import { estimateCandidate } from './estimate.mjs';
import { companyWouldDowngrade } from './choose.mjs';
import { company } from './common.mjs';
import { hasUnmeasuredDepletedProbe, normalQueueFallbackCandidates, scarceLowPriorityCandidates } from './company-service.mjs';

export function assessCandidates(task, snapshot, context = {}) {
  const { candidates, diagnostics } = enumerateCandidates(task, snapshot);
  const companyUnknown = diagnostics.some((d) => snapshot.accounts.some((a) => company(a) && d.subjects.includes(a.id)))
    || snapshot.diagnostics.some((d) => ['accounts', 'models', 'lanes', 'schemaVersion'].some((p) => d.subjects.includes(p)));
  const rows = candidates.map((candidate) => ({ candidate, predicates: evaluateCandidate(task, snapshot, candidate, { ...context, companyRows: [] }),
    estimate: estimateCandidate(task, snapshot, candidate) }));
  const companyEligible = rows.some((r) => company(candidateParts(snapshot, r.candidate).account) && r.predicates.every((p) => p.ok));
  const companyRows = rows.filter(r => company(candidateParts(snapshot, r.candidate).account));
  const tierDowngrade = companyWouldDowngrade(task, snapshot, companyRows);
  for (const row of rows) {
    row.predicates = evaluateCandidate(task, snapshot, row.candidate, { ...context, companyEligible, companyUnknown, companyRows, tierDowngrade });
    row.ok = row.predicates.every((p) => p.ok);
  }
  const normalQueueFallbackIds = normalQueueFallbackCandidates(task, snapshot, rows);
  const scarceLowPriorityIds = scarceLowPriorityCandidates(task, snapshot, rows);
  const qualification = { ...context, companyEligible, companyUnknown, companyRows, tierDowngrade, normalQueueFallbackIds, scarceLowPriorityIds };
  for (const row of rows) if (normalQueueFallbackIds.includes(row.candidate.id) || scarceLowPriorityIds.includes(row.candidate.id)) {
    row.predicates = evaluateCandidate(task, snapshot, row.candidate, qualification);
    row.ok = row.predicates.every(p => p.ok);
    if (row.ok && hasUnmeasuredDepletedProbe(snapshot, row.candidate))
      row.estimate = estimateCandidate(task, snapshot, row.candidate, { boundedProbeQueue: true });
    if (row.ok && scarceLowPriorityIds.includes(row.candidate.id)) row.estimate = { ...row.estimate, scarceLowPriority: true };
  }
  return { rows, diagnostics, companyUnknown, qualification };
}
