import { policyModel, newestRelease, isAstra, EFFORTS, company, companyDevice, adversarial, compare, freeze, stable, known, isReview } from './common.mjs';
import { unavailableDayQuota, previousReleaseFallback, releaseUnavailable, independentReleasePool } from './release-fallback.mjs';
import { candidateParts } from './candidates.mjs';
import { matchingApproval, needsReviewer } from './filters.mjs';
import { companyServesInfraRetry, laneTransportDemoted, usesExclusiveInfraOverflow } from './estimate.mjs';
import { modelPreference, switchModels, hardPreference, companyDowngrade, normalTierOverflow, mandatoryClaudeSeat, TIERS, SOL, ASTRA, traeStrongSince, traeStrongRetry, traeStrongModels, traeStrongFallbackModel, traeSolPreferredModel, hardAstraQueueSol, QUEUE_NO_WORK_DEADLINE_MIN, WATCHER_START_PREFERENCE_MIN } from './policy.mjs';
import { personalLaunchChoice, personalLaunchExplanation } from '../personal-launch.mjs';
import { companyRowCanServe, normalCompanyOrder, normalCompanyRank, normalCompanyCanServe, grantedAlternativeCanStart, measuredLowStart, unmeasuredLowProgress } from './company-service.mjs';
export const prefersPersonalCodex = task => ['lookup','extract','analysis','implement','implement-hard','debug','science','review','draft','build-run','image-gen','second-opinion'].includes(task.category);

// Use the existing company ladder to scope the new grant. A Flash entry in the
// catalog does not justify personal spend when company routing would pick Sol.
export function companyWouldDowngrade(task, snapshot, companyRows) {
  if (!normalTierOverflow(task)) return false;
  // A light company lane can justify the standing personal grant even when the
  // current queue's actual floor rules that lane out as a replacement.
  const queuedFallback = task.queueOwnerChoice?.requireFloor || traeStrongRetry(task);
  const eligible = companyRows.filter(row => row.predicates.every(predicate => predicate.ok
    || queuedFallback && companyDowngrade(row.candidate.modelId)
      && predicate.reason?.code === 'RETRY_BELOW_ACTUAL_FLOOR'));
  if (!eligible.some(row => companyDowngrade(row.candidate.modelId))) return false;
  const best = orderCandidates(task, snapshot, eligible.map(row => ({ ...row, ok: true }))).winner;
  return !!best && companyDowngrade(best.candidate.modelId)
    && !(normalCompanyOrder(task) && best.candidate.modelId === 'gpt-5.6-sol');
}

const start = r => r.estimate.routingStartDelayMin ?? r.estimate.startDelayMin;
const finish = r => r.estimate.routingCompletionMin ?? r.estimate.completionMin;
const hasOwnWork = r => r.estimate.workBasis === 'account/model history';
const finishDelta = (a, b) => hasOwnWork(a) && hasOwnWork(b) ? finish(a) - finish(b) : start(a) - start(b);
const earliest = (rows, minutes) => {
  const min = Math.min(...rows.map(minutes));
  return rows.filter(r => minutes(r) === min);
};

function finishLeaders(rows) {
  // Mixed pairwise comparisons can cycle (a fast worker may have a late start).
  // Find each provenance group's leaders first, then compare them by start only.
  const own = earliest(rows.filter(hasOwnWork), finish);
  const fallback = earliest(rows.filter(r => !hasOwnWork(r)), start);
  const ownAnchor = earliest(own, start)[0];
  if (!ownAnchor || fallback.length && start(fallback[0]) < start(ownAnchor))
    return { anchor: fallback[0], rows: fallback };
  if (!fallback.length) return { anchor: ownAnchor, rows: own };
  return { anchor: ownAnchor, rows: [...own.filter(r => start(r) <= start(fallback[0])),
    ...(start(ownAnchor) === start(fallback[0]) ? fallback : [])] };
}

export function orderCandidates(task, snapshot, rows) {
  // Assessment admits a bounded probe queue only when no company lane serves.
  const lowPriority = rows.filter(r => r.ok && r.estimate.scarceLowPriority);
  if (lowPriority.length) {
    const shortest = Math.min(...lowPriority.map(r => measuredLowStart(r.estimate)));
    // Recent work is not a start ETA for a new turn, but don't replace it
    // with a known long wait solely because the other queue has a number.
    const progressing = shortest > QUEUE_NO_WORK_DEADLINE_MIN
      ? lowPriority.filter(r => unmeasuredLowProgress(snapshot, r)) : [];
    rows = progressing.length ? progressing : lowPriority.filter(r => measuredLowStart(r.estimate) === shortest);
  } else {
    const queues = rows.filter(r => r.ok && r.estimate.boundedProbeQueue);
    if (queues.length) rows = queues;
  }
  // Avoid a separate max-effort or reset decision when a usable personal
  // account can do the task with at most the ordinary personal-quota gate.
  const personal = r => snapshot.personalAccounts.includes(r.candidate.accountId);
  const extraGate = r => r.predicates?.some(p => (p.gates ?? (p.gate ? [p.gate] : []))
    .some(g => ['max-effort', 'reset-redemption'].includes(g.kind)));
  if (rows.some(r => personal(r) && !extraGate(r) && !r.estimate.stalled && !r.estimate.capacityReset
    && r.predicates?.every(p => p.ok || p.gate))) rows = rows.filter(r => !personal(r) || !extraGate(r));
  // Effort is an approved quality stage, not a speed/expiry bidding dimension.
  const minimum = new Map();
  const stageKey=(c)=>`${c.accountId}:${c.modelId}`;
  for (const { candidate: c } of rows) minimum.set(stageKey(c), Math.min(minimum.get(stageKey(c)) ?? Infinity, EFFORTS.indexOf(c.effort)));
  let cohort = rows.filter(({ candidate: c }) => EFFORTS.indexOf(c.effort) === minimum.get(stageKey(c)));
  // The provider switch orders models by task size, before any ETA comparison.
  const onClaude = r => candidateParts(snapshot, r.candidate).account.kind === 'claude';
  const mapped = switchModels(task, { kind: 'claude' }, snapshot) ?? [];
  const mappedModel = mapped.find(id => cohort.some(r => r.ok && r.candidate.modelId === id));
  if (mappedModel) cohort = cohort.filter(r => !onClaude(r) || r.candidate.modelId === mappedModel);
  // The mandatory-review decision precedes ETA/quota preferences, but never admission.
  const mandatoryClaude = cohort.filter(r => r.ok && !r.estimate.stalled && !r.estimate.capacityReset
    && mandatoryClaudeSeat(task, r.candidate, candidateParts(snapshot, r.candidate).account));
  // Adversarial pairs retain their primary family order; prefer the approved Claude second.
  if (mandatoryClaude.length && (!adversarial(task) || !needsReviewer(task, snapshot))) cohort = mandatoryClaude;
  if (task.flags['allow-low-priority-queue']) {
    const immediate = cohort.filter(r => {
      const { account, lane } = candidateParts(snapshot, r.candidate);
      return r.ok && !r.estimate.stalled && !unavailableDayQuota(account, lane, snapshot, { estimate: r.estimate });
    });
    if (immediate.length) cohort = immediate;
  }
  if (cohort.some(r => r.ok && r.predicates?.some(p => p.personalFallback) && r.estimate.startDelayMin === 0 && !r.estimate.stalled))
    cohort = cohort.filter(r => !company(candidateParts(snapshot, r.candidate).account) || !candidateParts(snapshot, r.candidate).account.fallbackUnavailable);
  const stalled = (r) => r.estimate.stalled || r.reviewers?.some(s=>s.estimate.stalled);
  if(cohort.some(r=>!stalled(r))) cohort=cohort.filter(r=>!stalled(r));
  const demoted = r => laneTransportDemoted(snapshot, r.candidate);
  // Prefer a healthy qualified lane in the same quota class. Keep a failing lane
  // eligible when it is the only option; transport evidence never bans a lane.
  const healthyClasses = new Set(cohort.filter(r => r.ok && !demoted(r)).map(r => company(candidateParts(snapshot,r.candidate).account)));
  cohort = cohort.filter(r => !demoted(r) || !healthyClasses.has(company(candidateParts(snapshot,r.candidate).account)));
  const backgroundChoice=task.background&&!['browser','ui-browser','computer-use','build-run'].includes(task.category);
  const parts=r=>candidateParts(snapshot,r.candidate);
  const deniedSource = task.previousAttempts.at(-1);
  if (deniedSource?.terminalProviderDenial && deniedSource.rerouteReason === 'provider-quota-denied') {
    const sibling = cohort.filter(r => r.ok && snapshot.personalAccounts.includes(r.candidate.accountId)
      && r.candidate.accountId !== deniedSource.actual?.accountId && !stalled(r) && !r.estimate.capacityReset);
    if (sibling.length) cohort = sibling;
  }
  const ready=r=>!stalled(r)&&!r.estimate.capacityReset
    &&(parts(r).account.kind==='trae'?r.estimate.balance?.admission?.allowed===true:r.estimate.startDelayMin===0);
  const normalOrder = normalCompanyOrder(task);
  const solPriorityParity = normalOrder || task.tier === 'light';
  let normalCompanyFallback = false;
  const browser = ['browser', 'ui-browser'].includes(task.category);
  const interactive = browser || task.category === 'computer-use';
  // Queue handoffs spend company capacity before an approved personal window.
  // Admission and the actual quality floor have already filtered these rows.
  if (task.queueOwnerChoice?.requireFloor && !interactive && !adversarial(task) && !mandatoryClaude.length) {
    const serving = cohort.filter(r => r.ok && companyRowCanServe(snapshot, r)
      && (['sol', 'astra'].includes(policyModel(r.candidate.modelId)) || hardAstraQueueSol(task,r.candidate,parts(r).account))
      && company(parts(r).account));
    if (serving.length) cohort = serving;
  }
  // Resolve the two TRAE Sol releases before the immediate-start and finish races.
  // An admitted short queue still serves; a usable priority bucket beats low priority.
  const traePool = model => cohort.filter(r => r.ok && parts(r).account.kind === 'trae' && r.candidate.modelId === model);
  const currentSol = traePool(traeSolPreferredModel), previousSol = traePool(traeStrongFallbackModel);
  if (currentSol.length && previousSol.length) {
    const capacity = rows => !solPriorityParity && rows.some(r => ready(r) && r.estimate.balance.admission.highPriority) ? 0
      : rows.some(ready) ? 1 : 2;
    const newest = capacity(currentSol), older = capacity(previousSol);
    if (Math.min(newest, older) < 2) {
      const superseded = newest <= older ? previousSol : currentSol;
      cohort = cohort.filter(r => !superseded.includes(r));
    }
  }
  // A free high-priority pool precedes a depleted pool's low-priority queue,
  // even when that depleted pool belongs to the newer release.
  for (const rung of normalOrder ? [] : ['sol', 'astra']) {
    if (rung === 'sol' && solPriorityParity) continue;
    const poolRows = cohort.filter(r => r.ok && parts(r).account.kind === 'trae' && policyModel(r.candidate.modelId) === rung);
    const immediatePriority = poolRows.filter(r => ready(r) && r.estimate.startDelayMin === 0 && r.estimate.balance?.admission?.highPriority === true);
    if (immediatePriority.length) cohort = cohort.filter(r => !poolRows.includes(r) || immediatePriority.includes(r));
  }
  // C-20261204-hard-company-sol: apply the qualified company ladder before
  // comparing ETAs, including when ranking an owner's floor-preserving --best.
  if (task.tier === 'hard' && task.category !== 'image-read' && !interactive && !adversarial(task) && !mandatoryClaude.length) {
    const serving = cohort.filter(r => r.ok && !stalled(r) && companyRowCanServe(snapshot, r));
    const match = (kind, models) => serving.filter(r => parts(r).account.kind === kind
      && models.includes(policyModel(r.candidate.modelId)));
    const models = hardPreference(task);
    const hubs = models.flatMap(rung => rung === ASTRA
      ? [match('trae', [ASTRA])] : [match('trae', [SOL]), match('ttadk', [SOL])]);
    const queueSol = serving.filter(r => r.candidate.modelId === 'gpt-5.6-sol' && hardAstraQueueSol(task,r.candidate,parts(r).account));
    const preferred = [...hubs, ...models.map(rung => match('cursor', [rung])), queueSol, match('ttadk', [ASTRA])].find(rows => rows.length);
    if (preferred) cohort = preferred;
    else {
      const personal = cohort.filter(r => r.ok && ready(r) && parts(r).account.kind === 'chatgpt'
        && [ASTRA, SOL].includes(policyModel(r.candidate.modelId)));
      const standingAstra = personal.filter(r => r.predicates.some(p => p.personalFallback?.astraApprovalRef));
      if (personal.length) cohort = standingAstra.length ? standingAstra : personal;
    }
  }
  const priority = snapshot.personalPriority;
  if (priority?.mode === 'prefer-first') {
    // Honor the admitted window before finish ties or the company ladder remove it.
    const preferred = cohort.filter(r => r.ok && ready(r)
      && r.predicates.some(p => p.personalFallback?.approvalRef === priority.userDecisionRef));
    if (preferred.length) cohort = preferred;
  }
  // Remove light fallback rungs before computing the fastest finish and company tie band.
  const readyPersonal = r => r.ok && ready(r) && parts(r).account.kind === 'chatgpt'
    && snapshot.personalAccounts.includes(r.candidate.accountId) && ['sol', 'astra'].includes(policyModel(r.candidate.modelId));
  const belowTier = r => company(parts(r).account) && companyDowngrade(r.candidate.modelId)
    && !(normalOrder && r.candidate.modelId === 'gpt-5.6-sol');
  const admittedTierPool = cohort.some(r => r.ok && ready(r) && parts(r).account.kind==='trae'
    && r.estimate.balance?.admission?.highPriority===true
    && ['sol','astra'].includes(policyModel(r.candidate.modelId)));
  if (normalTierOverflow(task) && admittedTierPool) cohort=cohort.filter(r=>!belowTier(r));
  const tierOverflow = normalTierOverflow(task) && cohort.some(readyPersonal) && cohort.some(r => r.ok && belowTier(r));
  if (tierOverflow) cohort = cohort.filter(r => readyPersonal(r) || (company(parts(r).account) && !belowTier(r)));
  // Apply the confirmed NORMAL company ladder before ETA and personal spend.
  // Admission already checks priority quota or a confirmed low-priority start.
  if (normalOrder && !mandatoryClaude.length) {
    const serving = cohort.filter(r => r.ok && !stalled(r) && normalCompanyCanServe(task, snapshot, r)
      && Number.isFinite(normalCompanyRank(snapshot, r)));
    if (serving.length) {
      const firstRank = Math.min(...serving.map(r => normalCompanyRank(snapshot, r)));
      cohort = serving.filter(r => normalCompanyRank(snapshot, r) === firstRank);
    } else if (!task.flags['allow-low-priority-queue'] && cohort.some(r => grantedAlternativeCanStart(snapshot, r))) {
      cohort = cohort.filter(r => !Number.isFinite(normalCompanyRank(snapshot, r))
        || normalCompanyCanServe(task, snapshot, r));
    } else {
      // No admitted alternative: preserve the best qualified company queue,
      // rather than replacing the old launch with a personal approval block.
      normalCompanyFallback = !cohort.some(r => grantedAlternativeCanStart(snapshot, r))
        && !cohort.some(r => r.ok && normalCompanyCanServe(task, snapshot, r))
        && cohort.some(r => r.ok && company(parts(r).account));
      const queues = normalCompanyFallback ? cohort.filter(r => r.ok && company(parts(r).account)
        && Number.isFinite(normalCompanyRank(snapshot, r))) : [];
      if (queues.length) {
        const rank = Math.min(...queues.map(r => normalCompanyRank(snapshot, r)));
        cohort = queues.filter(r => normalCompanyRank(snapshot, r) === rank);
      }
    }
  }
  // Other tiers and special channels retain their existing Cursor preference.
  const readyCursor = cohort.filter(r => r.ok && ready(r) && parts(r).account.kind === 'cursor');
  if (!normalOrder && readyCursor.length) {
    const readyHubs = cohort.filter(r => r.ok && ready(r) && ['trae', 'ttadk'].includes(parts(r).account.kind)
      && (!normalTierOverflow(task) || !belowTier(r)));
    if (readyHubs.length) cohort = cohort.filter(r => parts(r).account.kind !== 'cursor');
    else if (!mandatoryClaude.length) cohort = readyCursor;
  }
  if (!normalOrder && cohort.some(r => r.ok && parts(r).account.kind === 'modelhub'
    && companyRowCanServe(snapshot, r))) {
    const sol = cohort.filter(r => r.ok && companyRowCanServe(snapshot, r)
      && policyModel(r.candidate.modelId) === SOL && ['trae', 'ttadk', 'modelhub'].includes(parts(r).account.kind));
    const rank = Math.min(...sol.map(r => normalCompanyRank(snapshot, r)));
    if (sol.length) cohort = sol.filter(r => normalCompanyRank(snapshot, r) === rank);
  }
  const normalAstra = !normalOrder && task.tier === 'normal' && task.category !== 'image-read' ? cohort.filter(r => r.ok && ready(r)
    && parts(r).account.kind === 'trae' && isAstra(r.candidate.modelId)
    && r.estimate.balance?.admission?.highPriority === true) : [];
  if (normalAstra.length) cohort = normalAstra;
  if (interactive) {
    const channel = r => {
      const kind = parts(r).account.kind;
      return browser && kind === 'trae' && ready(r) ? 0 : kind === 'ttadk' ? 1
        : kind === 'chatgpt' ? 2 : kind === 'claude' ? 3 : 4;
    };
    const first = Math.min(...cohort.map(channel));
    cohort = cohort.filter(r => channel(r) === first);
  }
  // Compare observed starts before applying model or quota preferences. Anchor
  // the company tie band at one leader; don't chain successive three-minute ties.
  const timed = cohort.filter(r => r.ok && !stalled(r) && !r.estimate.capacityReset
    && Number.isFinite(start(r)) && Number.isFinite(finish(r))
    && (r.estimate.confidence !== 'UNKNOWN' || parts(r).account.kind === 'trae' && ready(r))
    && (parts(r).account.kind !== 'trae' || ready(r)));
  const finishRanked = timed.length > 0 && !adversarial(task) && (!task.flags['allow-low-priority-queue']
    || timed.some(r => !unavailableDayQuota(parts(r).account,parts(r).lane,snapshot, { estimate: r.estimate })));
  let finishComparison = null;
  if (finishRanked) {
    const { anchor, rows: leaders } = finishLeaders(timed);
    const companyTies = timed.filter(r => company(parts(r).account) && finishDelta(r, anchor) <= 3);
    cohort = companyTies.length ? finishLeaders(companyTies).rows : leaders;
    // Once personal wins the finish race, quota chooses between ready accounts
    // offering the same model and effort. Keep the company tie band intact.
    if (!companyTies.length) {
      const winningSeats = new Set(leaders.filter(r => snapshot.personalAccounts.includes(r.candidate.accountId) && ready(r))
        .map(r => `${r.candidate.modelId}:${r.candidate.effort}`));
      cohort = timed.filter(r => leaders.includes(r) || snapshot.personalAccounts.includes(r.candidate.accountId) && ready(r)
        && winningSeats.has(`${r.candidate.modelId}:${r.candidate.effort}`));
    }
    // Keep the ETA race against other rungs and quota classes intact. If it
    // picked TTADK, substitute the best admitted TRAE lane on that same rung.
    if (!backgroundChoice) cohort = [...new Set(cohort.flatMap(r => {
      if (parts(r).account.kind !== 'ttadk' || r.estimate.expiryOpportunity === true) return [r];
      const peers = timed.filter(p => parts(p).account.kind === 'trae'
        && policyModel(p.candidate.modelId) === policyModel(r.candidate.modelId));
      return peers.length ? finishLeaders(peers).rows : [r];
    }))];
    if (timed.length > 1) {
      const fallback = timed.filter(r => !hasOwnWork(r));
      finishComparison = { comparedOwnWork: timed.length - fallback.length > 1,
        fallbackCandidateIds: fallback.map(r => r.candidate.id).sort() };
    }
  }
  // Prefer a usable current release across company accounts, then the qualified
  // predecessor, before the existing company/personal and effort comparators.
  const releaseRows = cohort.filter(r => r.ok && company(parts(r).account)
    && ['sol','astra'].includes(policyModel(r.candidate.modelId)));
  const previous = releaseRows.filter(r => previousReleaseFallback(task,snapshot,r.candidate)?.dayLimited);
  if (previous.length && !releaseRows.some(r => independentReleasePool(snapshot, r.candidate))) {
    const current = releaseRows.filter(r => r.candidate.modelId === newestRelease(known(parts(r).account.catalog) ?? [],policyModel(r.candidate.modelId))
      && !releaseUnavailable(task,snapshot,r.candidate));
    const preferred = current.length ? current : previous;
    cohort = cohort.filter(r => !company(parts(r).account) || preferred.includes(r));
  } else for (const rung of ['sol', 'astra']) {
    const rows = cohort.filter(r => r.ok && company(parts(r).account) && policyModel(r.candidate.modelId) === rung);
    if (rows.some(r => independentReleasePool(snapshot, r.candidate))) continue;
    const current = rows.filter(r => r.candidate.modelId === newestRelease(known(parts(r).account.catalog) ?? [], rung)
      && !releaseUnavailable(task, snapshot, r.candidate));
    const previous = rows.filter(r => previousReleaseFallback(task, snapshot, r.candidate));
    const preferred = current.length ? current : previous;
    if (previous.length && preferred.length) cohort = cohort.filter(r => !rows.includes(r) || preferred.includes(r));
  }
  if (priority?.mode === 'exclusive') {
    // Exclusive selects the personal overflow account, never the quota class.
    // Keep company capacity through the existing short-queue threshold before
    // considering personal capacity. On ordinary dispatch, unknown wait evidence does not
    // establish overflow; infra recovery with ready personal capacity needs observed capacity.
    const usableCompany = cohort.filter(r => r.ok && company(parts(r).account) && !stalled(r)
      && !parts(r).account.fallbackUnavailable && !r.estimate.capacityReset);
    const infraOverflow = usesExclusiveInfraOverflow(task, snapshot);
    const measuredCompany = infraOverflow ? usableCompany.filter(r => companyServesInfraRetry(snapshot, r)) : [];
    const personalOverflow = infraOverflow && !measuredCompany.length ? cohort.filter(r => r.ok && ready(r)
      && snapshot.personalAccounts.includes(r.candidate.accountId) && r.predicates.some(p => p.personalFallback?.approvalRef === priority.userDecisionRef)) : [];
    const companyServing = usableCompany.filter(r => r.estimate.confidence === 'UNKNOWN'
      || r.estimate.startDelayMin <= (snapshot.personalFallback?.personalQueueWaitMinutes ?? 5));
    if (measuredCompany.length) cohort = measuredCompany;
    else if (personalOverflow.length) cohort = personalOverflow;
    else if (companyServing.length) cohort = companyServing;
  }
  // The adversarial family lock is a policy order, not a capacity heuristic.
  // Apply it before the ordinary company-rung admission preference.
  if(adversarial(task)&&cohort.length) {
    const rank=r=>['kimi-k3','deepseek-v4.1-flash','opus'].indexOf(r.candidate.modelId);
    const first=Math.min(...cohort.map(rank));cohort=cohort.filter(r=>rank(r)===first);
  }
  // Tier preference precedes quota; only observed free lanes get that preference.
  // Exclusions, capabilities and actual retry floors already bounded these rows.
  const companyRows=cohort.filter(r=>company(parts(r).account));
  const ladder=adversarial(task)?['kimi-k3','deepseek-v4.1-flash','opus']
    :task.category==='image-read'?[SOL,ASTRA,'gemini-3.1-pro-preview','seed-evolving']
    :[...(task.tier==='hard'?hardPreference(task):TIERS[task.tier]),...companyRows.flatMap(r=>modelPreference(task,parts(r).account))];
  const models=[...new Set(ladder)];
  const first=models.find(id=>companyRows.some(r=>policyModel(r.candidate.modelId)===id&&ready(r)));
  if(first) {
    const same=companyRows.filter(r=>policyModel(r.candidate.modelId)===first&&ready(r));
    const freeTrae=same.filter(r=>parts(r).account.kind==='trae');
    const chosen=freeTrae.length?freeTrae:same;
    cohort=cohort.filter(r=>!company(parts(r).account)||chosen.includes(r));
  } else if(cohort.some(r=>!company(parts(r).account)&&r.ok===true&&ready(r))) {
    cohort=cohort.filter(r=>!company(parts(r).account)&&r.ok===true&&ready(r));
  } else if(companyRows.length) {
    // The Astra-first trial applies to free capacity. Keep Sol's existing fallback
    // when no qualified company lane is observed free; actual floors still apply.
    const fallbackModels=task.tier==='hard'&&!adversarial(task)&&task.category!=='image-read'?[SOL,ASTRA]:models;
    const fallback=fallbackModels.find(id=>companyRows.some(r=>policyModel(r.candidate.modelId)===id));
    if(fallback) cohort=cohort.filter(r=>!company(parts(r).account)||policyModel(r.candidate.modelId)===fallback);
  }
  const companyClass = (r) => company(candidateParts(snapshot,r.candidate).account) || (companyDevice(snapshot) && !isReview(task) && matchingApproval(task,snapshot,r.candidate,'personal-quota',true)) ? 0 : 1;
  if (cohort.some((r) => companyClass(r) === 0)) cohort = cohort.filter((r) => companyClass(r) === 0);
  const spare=(r)=>{const a=candidateParts(snapshot,r.candidate).account,b=known(a.budget);return a.kind!=='claude'||tolerateClaude(task,b);};
  if(cohort.some(spare)) cohort=cohort.filter(spare);
  const noCompany=!companyDevice(snapshot);
  if(noCompany&&prefersPersonalCodex(task)&&cohort.some(r=>candidateParts(snapshot,r.candidate).account.kind==='chatgpt'))
    cohort=cohort.filter(r=>candidateParts(snapshot,r.candidate).account.kind==='chatgpt');
  // When every candidate needs approval, offer the personal Astra escalation
  // before a Sol/max decision. Runnable alternatives were selected separately.
  const astraOffers=cohort.filter(r=>isAstra(r.candidate.modelId)&&candidateParts(snapshot,r.candidate).account.kind==='chatgpt'
    && r.predicates?.some(p=>!p.ok&&p.gates?.some(g=>g.kind==='astra'))
    && r.predicates.filter(p=>!p.ok).every(p=>p.gates?.every(g=>['astra','personal-quota'].includes(g.kind))));
  if(task.previousAttempts.length&&astraOffers.length&&cohort.every(r=>r.predicates?.some(p=>!p.ok))) cohort=astraOffers;
  // The legacy device lane spends accounts with deadlines <=48h in rotation;
  // otherwise it uses the earliest deadline. The CLI owns the counter mutation.
  const availablePersonal=[...new Set(cohort.filter(r=>candidateParts(snapshot,r.candidate).account.kind==='chatgpt').map(r=>r.candidate.accountId))];
  const launch=personalLaunchChoice(availablePersonal.map(id=>{
    const account=snapshot.accounts.find(a=>a.id===id);
    // A last-good usage reading still limits launch headroom; it never proves
    // a hub is reachable (the account predicates enforce that independently).
    const weekly = account.budget?.source !== 'last-good-stale' && known(account.budget)?.weekly;
    const used = weekly?.used ?? null;
    const hoursLeft = (weekly?.resetsAt - snapshot.decisionAt) / 3600000;
    return {id,used,hoursLeft,deadline:known(account.budget)?.deadline,live:known(account.transport)===true};
  }), undefined, undefined, snapshot.personalAccounts);
  if (launch.lowerRankedPeers.length) cohort = cohort.filter(r => !launch.lowerRankedPeers.includes(r.candidate.accountId));
  const personalAccounts=launch.open.map(r=>r.id);
  const personalOrder=new Map(personalAccounts.map((id,i)=>[id,i]));
  if(launch.below.length) cohort=cohort.filter(r=>candidateParts(snapshot,r.candidate).account.kind!=='chatgpt'
    ||(launch.hasHeadroom?personalAccounts.includes(r.candidate.accountId):r.candidate.accountId===launch.pick?.id));
  const expiring=launch.groups.map(group=>group[0]).filter(r=>r.deadline!==null&&r.deadline!==undefined&&r.deadline<=48).map(r=>r.id);
  const rotate=noCompany&&launch.hasHeadroom&&expiring.length>=2?expiring:[];
  const rotationRank=id=>rotate.length?(rotate.indexOf(id)-(snapshot.rotationState%rotate.length)+rotate.length)%rotate.length:0;
  if(rotate.length) cohort=cohort.filter(r=>candidateParts(snapshot,r.candidate).account.kind!=='chatgpt'||rotate.includes(r.candidate.accountId));
  const freeLight = !task.background && task.tier === 'light' && cohort.some((r) => company(candidateParts(snapshot, r.candidate).account) && r.estimate.noPrioritySpend === true);
  // Foreground light lists keep their category preference among qualified lanes.
  const costShape = (r) => r.estimate.costs.map((c) => [c.bucketId, c.unit]);
  const costComparable = cohort.length > 0 && cohort[0].estimate.costs.length > 0 && cohort.every((r) => stable(costShape(r)) === stable(costShape(cohort[0]))
    && r.estimate.costs.every((c) => c.normalizedShare !== null));
  const terms = (r) => {
    const c = r.candidate, e = r.estimate;
    const lock = adversarial(task) ? ['kimi-k3', 'deepseek-v4.1-flash', 'opus'].indexOf(c.modelId) : 0;
    const quotaClass = e.expiryOpportunity === true ? 0 : e.noPrioritySpend === true ? 1 : 2;
    const cost = costComparable ? e.costs.map((c) => c.normalizedShare) : [];
    const retainedMax=task.previousAttempts.some(a=>policyModel(a.actual?.modelId)===policyModel(c.modelId)&&a.actual?.effort==='xhigh')&&c.effort==='max';
    const common = [stalled(r)?1:0, lock, companyClass(r), task.previousAttempts.length&&e.confidence==='UNKNOWN'&&!retainedMax?1:0];
    // The finish race already tied these rows; don't split the tie on raw work estimates.
    const finishTerm = finishRanked ? 0 : e.completionMin;
    const scheduling = backgroundChoice ? [quotaClass, ...cost, e.expiryOpportunity === true ? 0 : 1, finishTerm]
      : [e.expiryOpportunity === true ? 0 : 1,finishTerm, e.noPrioritySpend === true ? 0 : 1, ...cost];
    const account=candidateParts(snapshot,c).account;
    const hardCompany=task.tier==='hard'&&!adversarial(task)&&task.category!=='image-read'&&company(account);
    // Without observed free capacity, preserve the pre-trial fallback tie-breaks.
    const preference=hardCompany&&!first?[SOL,ASTRA]:modelPreference(task,account,snapshot);
    // The free company model was selected above. Its new ladder index must not
    // accidentally promote an approved personal option over the company fallback.
    const pref=hardCompany&&policyModel(c.modelId)===first?0:preference.indexOf(policyModel(c.modelId));
    const accountOrder=account.kind==='trae'&&ready(r)?0:account.kind==='ttadk'?1:account.kind==='trae'?2:3;
    const deviceLane=noCompany?[pref<0?preference.length:pref,
      account.kind==='chatgpt'?(rotate.length?rotationRank(c.accountId):personalOrder.get(c.accountId)??Infinity):0]:[0,0];
    const deadlineRank=account.kind==='chatgpt'?personalOrder.get(c.accountId)??Infinity:known(account.budget)?.deadline??Infinity;
    const releaseRank = ['sol', 'astra'].includes(policyModel(c.modelId))
      && c.modelId !== newestRelease(known(account.catalog) ?? [], policyModel(c.modelId)) ? 1 : 0;
    return [...common, ...deviceLane, ...(task.tier==='light'&&!task.background?[finishTerm,pref < 0 ? preference.length : pref]:[]), ...scheduling, pref < 0 ? preference.length : pref, accountOrder, deadlineRank, c.accountId, releaseRank, c.laneId, EFFORTS.indexOf(c.effort), c.id];
  };
  const decorated = cohort.map((r) => ({ ...r, orderingTerms: terms(r) }));
  decorated.sort((a, b) => {
    for (let i = 0; i < a.orderingTerms.length; i++) { const n = compare(a.orderingTerms[i], b.orderingTerms[i]); if (n) return n; }
    return 0;
  });
  return freeze({ rows: decorated, winner: decorated[0] ?? null, runnerUp: decorated[1] ?? null,
    terms: { tierOverflow, costComparable, freeLight, finishComparison, accountRotation:rotate,
      normalCompanyOrder: normalOrder, normalCompanyFallback,
      personalLaunchWhy:personalLaunchExplanation(launch,launch.open.find(r=>r.id===decorated[0]?.candidate.accountId)??null),
      policyLock: adversarial(task) ? 'kimi-deepseek-scoped-opus' : null, background: task.background } });
}
export function orderDispatch(task, snapshot, rows) {
  const f = task.flags, priority = snapshot.personalPriority;
  if (f.watcher && task.role === 'primary' && task.contentLabels.includes('ordinary')
    && !isReview(task) && !task.reviewClass
    && !(priority?.mode === 'prefer-first' && rows.some(r => r.predicates.some(p => p.personalFallback?.approvalRef === priority.userDecisionRef)))
    && !['browser', 'ui-browser', 'computer-use', 'image-read', 'image-gen', 'claude-tools'].includes(task.category)
    && !task.autoRerouteDepth && !task.queueOwnerChoice && !task.requirements.resetRedemption
    && !f.signing && !f['needs-device'] && !task.deviceId && !f['device-lease'] && !f['shared-lock']
    && known(snapshot.resources)?.held !== true) {
    // Compare actual start delay: the normal comparator treats admitted queues as ready.
    const serving = rows.filter(r => r.ok && normalCompanyCanServe(task, snapshot, r)
      && !candidateParts(snapshot, r.candidate).account.fallbackUnavailable && !laneTransportDemoted(snapshot, r.candidate));
    const delay = r => r.estimate.startDelayMin;
    const short = serving.filter(r => Number.isFinite(delay(r)) && delay(r) <= WATCHER_START_PREFERENCE_MIN);
    const preferred = short.length ? earliest(short, delay) : serving.filter(r => delay(r) === null);
    if (preferred.length) {
      const ranked = orderDispatchByLadder(task, snapshot, preferred);
      return freeze({ ...ranked, terms: { ...ranked.terms, watcherStart: short.length ? 'measured' : 'unknown' } });
    }
  }
  // No qualified fast company lane: preserve the normal queue and approval policy.
  return orderDispatchByLadder(task, snapshot, rows);
}

// Apply the standing preference only where it replaces a proper-tier personal pick.
function orderDispatchByLadder(task, snapshot, rows) {
  const baseline = orderCandidates(task, snapshot, rows);
  const selected = baseline.winner?.candidate;
  if (baseline.winner?.estimate.scarceLowPriority) return baseline;
  const personal = snapshot.personalAccounts.includes(baseline.winner?.candidate.accountId)
    ? baseline.winner.candidate
    : orderCandidates(task, snapshot, rows.filter(r => snapshot.personalAccounts.includes(r.candidate.accountId))).winner?.candidate;
  const flags = task.flags;
  if (snapshot.decisionAt < Date.parse(traeStrongSince)
    || !['normal', 'hard'].includes(task.tier)
    || !task.contentLabels.includes('ordinary') || task.qualityFailures
    || task.selectionCause === 'quality-escalation' || task.background || flags.signing
    || task.deviceId || flags['device-lease'] || flags['shared-lock'] || flags.account
    || flags['allow-low-priority-queue'] || task.queueOwnerChoice || task.previousAttempts.at(-1)?.terminalProviderDenial
    || snapshot.personalPriority?.mode === 'prefer-first' && baseline.winner?.predicates.some(p =>
      p.personalFallback?.approvalRef === snapshot.personalPriority.userDecisionRef)) return baseline;

  // NORMAL has already selected the company ladder. Retain its existing
  // no-work handoff annotation without running the older substitution.
  if (normalCompanyOrder(task)) {
    const row = baseline.winner;
    const strong = row && company(candidateParts(snapshot, row.candidate).account);
    return strong ? freeze({ ...baseline, terms: { ...baseline.terms, traeStrongDeadline: true } }) : baseline;
  }

  const strong = rows.filter(r => {
    const c = r.candidate, { account, lane } = candidateParts(snapshot, c);
    const solRung = modelPreference(task, account, snapshot).includes(SOL);
    const equivalent = personal && traeStrongModels[c.modelId] === personal.modelId;
    const solFallback = c.modelId === traeStrongFallbackModel && solRung;
    const selectedPolicyModel = c.id === selected?.id && (Object.hasOwn(traeStrongModels, c.modelId) || solFallback);
    if (!r.ok || r.estimate.stalled || r.estimate.capacityReset || r.reviewers.some(s => s.estimate.stalled)
      || laneTransportDemoted(snapshot, c)) return false;
    if (account.kind === 'ttadk') return (solFallback || selectedPolicyModel) && !account.fallbackUnavailable && companyRowCanServe(snapshot, r);
    const hardSol = task.tier === 'hard' && c.modelId === 'gpt-6.2-sol' && solRung;
    if (account.kind !== 'trae' || !(equivalent || solFallback || hardSol || selectedPolicyModel)
      || known(account.health) !== true || known(account.transport) !== true) return false;
    if (selectedPolicyModel && (r.estimate.quotaMode ?? lane.mode) === 'low-priority') return r.estimate.balance?.admission?.allowed === true;
    if ((r.estimate.quotaMode ?? lane.mode) !== 'priority') return false;
    const usage = known(account.quota.find(q => q.bucketId === c.modelId)?.usage);
    return usage && usage.resetsAt > snapshot.decisionAt && usage.used < usage.limit
      && !usage.depleted && (usage.remaining == null || usage.remaining > 0)
      && r.estimate.balance?.admission?.allowed === true;
  });
  if (!strong.length) return baseline;
  const selectedStrong = strong.find(r => r.candidate.id === selected?.id);
  if (selectedStrong) return freeze({ ...baseline, terms: { ...baseline.terms, traeStrongDeadline: true } });
  if (task.tier === 'hard' || !personal) return baseline;
  const equivalent = strong.filter(r => traeStrongModels[r.candidate.modelId] === personal.modelId);
  const currentSol = strong.filter(r => r.candidate.modelId === 'gpt-6.2-sol');
  const traeStrong = equivalent.length ? equivalent : currentSol;
  const preferred = traeStrong.length ? orderCandidates(task, snapshot, traeStrong)
    : orderCandidates(task, snapshot, strong);
  return freeze({ ...preferred, terms: { ...preferred.terms, traeStrongDeadline: true } });
}

export const choose = (task, snapshot, rows) => orderCandidates(task, snapshot, rows).winner;
function tolerateClaude(t,b) { return !b||t.category==='claude-tools'||b.status==='spare'||b.status==='near'&&(t.category==='design'||t.stakes==='high'||t.category==='review-high'); }
