import { company, policyModel, adversarial, known } from './common.mjs';
import { candidateParts } from './candidates.mjs';
import { QUEUE_NO_WORK_DEADLINE_MIN } from './policy.mjs';
import { dayExhaustion, lowPriorityProbe } from './low-priority-start.mjs';
import { traeQueueValue } from '../trae-queue-evidence.mjs';

// Dispatch, queue choices and personal approval use the same evaluated capacity.
// An unknown low-priority start cannot establish that company can serve.
export function companyRowCanServe(snapshot, row) {
  const account = candidateParts(snapshot, row.candidate).account;
  const estimate = row.estimate, admission = estimate.balance?.admission;
  return company(account) && row.predicates.every(p => p.ok) && !estimate.capacityReset && !estimate.stalled
    && (estimate.startDelayMin === null || estimate.startDelayMin <= QUEUE_NO_WORK_DEADLINE_MIN)
    && (account.kind !== 'trae' || admission?.allowed === true
      && (admission.highPriority || Number.isFinite(admission.queueEstimateMin)
        && admission.queueEstimateMin <= QUEUE_NO_WORK_DEADLINE_MIN));
}

export const normalCompanyOrder = task => task.tier === 'normal' && !task.background
  && task.contentLabels.includes('ordinary') && !adversarial(task) && !task.flags.signing
  && !['image-read', 'browser', 'ui-browser', 'computer-use', 'claude-tools', 'image-gen'].includes(task.category)
  && (!task.queueOwnerChoice || task.queueOwnerChoice.requireFloor)
  && !task.requirements.resetRedemption;

// User 2026-12-07: startable depleted Sol has the same rank as priority Sol.
// Smaller release ranks preserve 6.2-before-6.1 and 6.2-Astra-before-6-Astra.
export function normalCompanyRank(snapshot, row) {
  const { account } = candidateParts(snapshot, row.candidate), id = row.candidate.modelId;
  const rung = policyModel(id);
  if (account.kind === 'trae' && rung === 'sol') return id === 'gpt-6.2-sol' ? 0 : 1;
  if (account.kind === 'ttadk' && rung === 'sol') return 2;
  if (account.kind === 'modelhub' && rung === 'sol') return 2.5;
  if (account.kind === 'cursor' && rung === 'sol') return 3;
  if (account.kind === 'trae' && id === 'gpt-5.6-sol') return 4;
  if (account.kind === 'trae' && rung === 'astra') return id === 'gpt-6.2-astra' ? 5 : 6;
  return Infinity;
}

export function normalCompanyCanServe(task, snapshot, row) {
  if (!companyRowCanServe(snapshot, row)) return false;
  const rank = normalCompanyRank(snapshot, row);
  // NORMAL reserves legacy Sol and Astra for priority quota with headroom.
  return !normalCompanyOrder(task) || rank < 4 || rank > 6
    || row.estimate.balance?.admission?.highPriority === true;
}

export const grantedAlternativeCanStart = (snapshot, row) => !company(candidateParts(snapshot, row.candidate).account)
  && row.predicates.every(p => p.ok) && !row.estimate.stalled && !row.estimate.capacityReset
  && row.estimate.startDelayMin === 0;

// A fresh model-specific probe confirms the provider accepts queued work. No
// drain measurement is not a measured zero-drain queue or a confirmed short wait.
export function hasUnmeasuredDepletedProbe(snapshot, candidate) {
  const { account, lane } = candidateParts(snapshot, candidate);
  if (account.kind !== 'trae' || !dayExhaustion(account, lane, snapshot.decisionAt)) return false;
  const probe = lowPriorityProbe(lane, snapshot.decisionAt);
  return probe?.state === 'queued' && probe.drainPerMin == null;
}

export const queueQuotaDenial = p => p.ruleId === 'pAvailable' && ['QUOTA_HEADROOM', 'DAY_QUOTA_EXHAUSTED'].includes(p.reason?.code)
  || p.ruleId === 'pTierFloor' && p.reason?.code === 'NORMAL_ASTRA_PRIORITY_REQUIRED';

// Never reinterpret login, provider denial, restrictions, scope or actual floors.
export function normalQueueFallbackCandidates(task, snapshot, rows) {
  if (!normalCompanyOrder(task) || known(snapshot.resources)?.held === true || task.deviceId || task.flags['device-lease'] || task.flags['shared-lock']) return [];
  if (rows.some(row => normalCompanyCanServe(task, snapshot, row))) return [];
  const qualified = rows.filter(row => candidateParts(snapshot, row.candidate).account.kind === 'trae'
    && Number.isFinite(normalCompanyRank(snapshot, row)) && !row.estimate.capacityReset
    && row.predicates.every(p => p.ok || queueQuotaDenial(p)));
  const probed = qualified.filter(row => hasUnmeasuredDepletedProbe(snapshot, row.candidate));
  if (probed.length) return probed.map(row => row.candidate.id);
  // Preserve the older dead-end fallback for other non-stalled queues, but not
  // at the expense of a runnable alternative without positive probe evidence.
  return rows.some(row => grantedAlternativeCanStart(snapshot, row)) ? []
    : qualified.filter(row => !row.estimate.stalled).map(row => row.candidate.id);
}

export const lowPriorityLane = (account, lane, now) => account?.kind === 'trae' && lane != null
  && (lane.mode === 'low-priority' || !!dayExhaustion(account, lane, now));

export const measuredLowStart = estimate => ['queue', 'observed-start', 'ready', 'progressing'].includes(estimate.basis)
  && Number.isFinite(estimate.startDelayMin) ? estimate.startDelayMin : Infinity;

export function unmeasuredLowProgress(snapshot, row) {
  const { lane } = candidateParts(snapshot, row.candidate);
  return !row.estimate.stalled && !Number.isFinite(measuredLowStart(row.estimate))
    && traeQueueValue(lane.progressAt, snapshot.decisionAt) !== null
    && !(traeQueueValue(lane.position, snapshot.decisionAt) > 0);
}

// When no better avenue serves, the depleted bucket is admission to a queue,
// not a reason to wait for reset. Only quota denials can be relaxed here.
export function scarceLowPriorityCandidates(task, snapshot, rows) {
  // A guessed retry rung is not sufficient evidence for the new automatic
  // admission. Attested retries still have to meet every previous floor.
  if (task.qualityFailures && !task.flags['allow-low-priority-queue'] && !task.previousAttempts.some(a =>
    !a.assumed && a.actualStatus === 'KNOWN' && ['quality', 'spec', 'process'].includes(a.failureKind))) return [];
  if (task.flags.signing || task.requirements.resetRedemption || task.queueOwnerChoice && !task.queueOwnerChoice.requireFloor
    || known(snapshot.resources)?.held === true || task.deviceId || task.flags['device-lease'] || task.flags['shared-lock']) return [];
  const low = row => {
    const { account, lane } = candidateParts(snapshot, row.candidate);
    return lowPriorityLane(account, lane, snapshot.decisionAt);
  };
  if (rows.some(row => !low(row) && normalCompanyCanServe(task, snapshot, row)
    || grantedAlternativeCanStart(snapshot, row))) return [];
  const qualified = rows.filter(row => low(row) && !row.estimate.capacityReset
    // Don't extend the scoped NORMAL Astra exception into special task classes.
    && (task.tier === 'hard' || policyModel(row.candidate.modelId) !== 'astra' || normalCompanyOrder(task))
    && row.predicates.every(p => p.ok || queueQuotaDenial(p)));
  const sol = qualified.filter(row => ['sol', 'gpt-5.6-sol'].includes(policyModel(row.candidate.modelId)));
  const candidates = sol.length && task.tier === 'normal' ? sol : qualified;
  const fastestLow = Math.min(...candidates.map(row => measuredLowStart(row.estimate)));
  // An unconfirmed or slower depleted lane must not displace a measured queue
  // that still has priority capacity, even when neither can start within 20 min.
  if (rows.some(row => !low(row) && company(candidateParts(snapshot, row.candidate).account)
    && row.predicates.every(p => p.ok) && Number.isFinite(row.estimate.startDelayMin)
    && row.estimate.startDelayMin <= fastestLow)) return [];
  return candidates.map(row => row.candidate.id);
}
