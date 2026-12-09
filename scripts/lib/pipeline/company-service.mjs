import { company, policyModel, adversarial, known } from './common.mjs';
import { candidateParts } from './candidates.mjs';
import { QUEUE_NO_WORK_DEADLINE_MIN } from './policy.mjs';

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

// Owner 2026-12-07: a NORMAL dead end may still launch a qualified TRAE queue.
// Never reinterpret login, provider denial, restrictions, scope or actual floors.
export function normalQueueFallbackCandidates(task, snapshot, rows) {
  if (!normalCompanyOrder(task) || known(snapshot.resources)?.held === true || task.deviceId || task.flags['device-lease'] || task.flags['shared-lock']) return [];
  if (rows.some(row => normalCompanyCanServe(task, snapshot, row)
    || grantedAlternativeCanStart(snapshot, row))) return [];
  return rows.filter(row => candidateParts(snapshot, row.candidate).account.kind === 'trae'
    && Number.isFinite(normalCompanyRank(snapshot, row)) && !row.estimate.stalled && !row.estimate.capacityReset
    && row.predicates.every(p => p.ok || p.ruleId === 'pAvailable'
      && ['QUOTA_HEADROOM', 'DAY_QUOTA_EXHAUSTED'].includes(p.reason?.code)
      || p.ruleId === 'pTierFloor' && p.reason?.code === 'NORMAL_ASTRA_PRIORITY_REQUIRED'))
    .map(row => row.candidate.id);
}
