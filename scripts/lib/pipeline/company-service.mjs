import { company, policyModel, adversarial } from './common.mjs';
import { candidateParts } from './candidates.mjs';
import { TRAE_QUEUE_SKIP_MIN } from './policy.mjs';

// Dispatch, queue choices and personal approval use the same evaluated capacity.
// An unknown low-priority start cannot establish that company can serve.
export function companyRowCanServe(snapshot, row) {
  const account = candidateParts(snapshot, row.candidate).account;
  const estimate = row.estimate, admission = estimate.balance?.admission;
  return company(account) && row.predicates.every(p => p.ok) && !estimate.capacityReset && !estimate.stalled
    && (estimate.startDelayMin === null || estimate.startDelayMin <= TRAE_QUEUE_SKIP_MIN)
    && (account.kind !== 'trae' || admission?.allowed === true
      && (admission.highPriority || Number.isFinite(admission.queueEstimateMin)
        && admission.queueEstimateMin <= TRAE_QUEUE_SKIP_MIN));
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
