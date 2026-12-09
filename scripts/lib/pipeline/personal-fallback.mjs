import { isAstra, array, object, finite, nonnegative, company, freeze, matchesModel, known, policyModel } from './common.mjs';
import { ASTRA, SOL, QUEUE_NO_WORK_DEADLINE_MIN } from './policy.mjs';
import { unavailableDayQuota } from './release-fallback.mjs';
import { candidateParts } from './candidates.mjs';
import { companyRowCanServe, normalCompanyCanServe } from './company-service.mjs';
export { companyRowCanServe } from './company-service.mjs';
import { traeQueueValue } from '../trae-queue-evidence.mjs';

export function personalFallbackPolicy(raw, now) {
  if (!nonnegative(now) || !object(raw) || typeof raw.enabled !== 'boolean' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.since ?? '')
    || !finite(Date.parse(raw.since)) || Date.parse(raw.since) > now
    || raw.userDecisionRef !== `standing:personal-fallback-${raw.since}`) return null;
  const configuredQueueWaitMinutes = raw.queueWaitMinutes ?? QUEUE_NO_WORK_DEADLINE_MIN;
  const queueWaitMinutes = QUEUE_NO_WORK_DEADLINE_MIN;
  // Older overrides specified only queueWaitMinutes; keep their personal grant unchanged.
  const personalQueueWaitMinutes = raw.personalQueueWaitMinutes ?? raw.queueWaitMinutes ?? 5;
  if (!finite(configuredQueueWaitMinutes) || configuredQueueWaitMinutes <= 0 || !finite(personalQueueWaitMinutes) || personalQueueWaitMinutes <= 0) return null;
  const queueReminderMinutes = raw.queueReminderMinutes ?? 10;
  if (!finite(queueReminderMinutes) || queueReminderMinutes <= 0) return null;
  const queueWaitSnoozeMinutes = raw.queueWaitSnoozeMinutes ?? 60;
  if (!finite(queueWaitSnoozeMinutes) || queueWaitSnoozeMinutes <= 0) return null;
  const threshold = raw.queueAutoChoiceAfterNotices ?? 1;
  const queueAutoChoiceAfterNotices = Number.isSafeInteger(threshold) && threshold >= 0 ? threshold : 0;
  const hardAstraDecisionRef = raw.hardAstraDecisionRef === `standing:hard-astra-${raw.since}` ? raw.hardAstraDecisionRef : null;
  return { enabled: raw.enabled, since: raw.since, userDecisionRef: raw.userDecisionRef, queueWaitMinutes,personalQueueWaitMinutes,queueReminderMinutes,queueWaitSnoozeMinutes,queueAutoChoiceAfterNotices,
    allowHardPersonalAstra: raw.allowHardPersonalAstra === true && !!hardAstraDecisionRef, hardAstraDecisionRef };
}

// Retain only explicit negative capacity evidence when status ages out. It never
// changes ordinary admission, freshens observations, or survives a known reset.
export function fallbackUnavailable(account, now) {
  const unwrap = value => object(value) && Object.hasOwn(value, 'status')
    ? value.status === 'KNOWN' ? value.value : null : value;
  const fresh = (value, ttl) => !object(value) || nonnegative(value.sampledAt) && value.sampledAt <= now
    && now - value.sampledAt <= Math.min(ttl, value.maxAgeMs ?? ttl);
  const reset = unwrap(account.denialResetAt);
  if (unwrap(account.providerDenied) === true && (reset == null || reset > now)) {
    const at = account.providerDenied?.sampledAt ?? now;
    if (nonnegative(at) && at <= now) return { kind: 'provider-denied', sampledAt: at, until: reset ?? null };
  }
  if (account.kind === 'ttadk') for (const q of array(account.quota)) {
    const usage = unwrap(q.usage), at = q.usage?.sampledAt ?? now;
    if (q.authoritative === true && usage && nonnegative(usage.used) && finite(usage.limit) && usage.used >= usage.limit && usage.limit > 0 && usage.resetsAt > now
      && nonnegative(at) && at <= now) return { kind: 'quota-exhausted', sampledAt: at, until: usage.resetsAt };
  }
  const existing = account.fallbackUnavailable;
  const refreshed = existing?.kind === 'provider-denied'
    ? unwrap(account.providerDenied) === false && fresh(account.providerDenied, 600000)
    : array(account.quota).some(q => {
      const usage = unwrap(q.usage);
      return usage && nonnegative(usage.used) && finite(usage.limit) && usage.used < usage.limit
        && usage.resetsAt > now && fresh(q.usage, 1800000);
    });
  if (!refreshed && object(existing) && ['quota-exhausted', 'provider-denied'].includes(existing.kind)
    && nonnegative(existing.sampledAt) && existing.sampledAt <= now
    && (existing.until === null || nonnegative(existing.until) && existing.until > now)
    && !(reset != null && reset <= now)) return { kind: existing.kind, sampledAt: existing.sampledAt, until: existing.until };
  return null;
}

function excludedAfterInfrastructure(task, candidate) {
  return task.exclusions.some(e => (!e.accountId || e.accountId === candidate.accountId)
    && (e.scope === 'account' ? e.value === candidate.accountId : e.scope === 'family' ? e.value === candidate.family : matchesModel(e.value, candidate.modelId))
    && (e.cause === 'infrastructure' || task.previousAttempts.some(a => a.actual?.accountId === candidate.accountId
      && a.actualStatus === 'KNOWN' && a.failureKind === 'infra' && ['failed', 'cancelled-no-work'].includes(a.state))));
}

// A planned max escalation is not permission to use personal max. The standing
// hard-task decision permits personal Astra/xhigh when qualified company max
// lanes have explicit negative capacity evidence; an executed max floor remains.
export function hardPersonalXhighFallback(task, snapshot, candidate, rows = []) {
  const policy = snapshot.personalFallback, account = candidateParts(snapshot, candidate).account;
  if (!policy?.enabled || !policy.allowHardPersonalAstra || task.tier !== 'hard' || task.reviewClass
    || account?.kind !== 'chatgpt' || !isAstra(candidate.modelId) || candidate.effort !== 'xhigh'
    || !task.qualityFailures || task.contentLabels.some(label => ['security', 'adversarial', 'attack-material', 'policy-blocked'].includes(label))) return null;
  if (rows.some(row => hardCompanyCanServe(snapshot, row))) return null;
  const attempts = task.previousAttempts.filter(attempt => attempt.taskId === task.taskId
    && (attempt.role ?? 'primary') === task.role && attempt.state !== 'planned');
  if (attempts.some(attempt => attempt.actual?.effort === 'max'
    && !(attempt.state === 'cancelled-no-work' && attempt.usefulWork === false && attempt.cancellationEvidenceId))
    || task.floor.profileIds?.some(profile => profile.endsWith(':max'))) return null;
  // Missing company declarations are uncertainty, not negative capacity. Check
  // the catalogs before enumeration can silently omit an advertised Astra.
  if (snapshot.accounts.some(account => account.kind === 'UNKNOWN')) return null;
  for (const account of snapshot.accounts.filter(company)) {
    const catalog = known(account.catalog);
    if (!catalog || [account.auth, account.transport, account.health, account.catalog]
      .some(observation => observation?.source === 'last-good-stale')
      || known(account.auth) !== true || known(account.transport) !== true
      || known(account.health) !== true) return null;
    for (const id of catalog.filter(isAstra)) {
      const model = snapshot.models.find(model => model.id === id);
      const lanes = snapshot.lanes.filter(lane => lane.accountId === account.id && lane.modelId === id);
      if (!model || model.effortsStatus !== 'KNOWN' || !lanes.length
        || lanes.some(lane => !known(lane.efforts) || lane.harness === 'UNKNOWN')) return null;
      if (lanes.some(lane => {
        const recent = traeQueueValue(lane.recentQueue,snapshot.decisionAt);
        return recent?.blocked && array(recent.sources).some(source => String(source).startsWith('unreadable '));
      })) return null;
    }
  }
  const capacityCodes = ['DAY_QUOTA_EXHAUSTED', 'QUOTA_HEADROOM', 'PROVIDER_QUOTA_DENIED', 'ACTIVE_RESTRICTION'];
  const qualifiedMax = rows.filter(row => row.candidate.effort === 'max'
    && company(candidateParts(snapshot, row.candidate).account)
    && row.predicates.every(predicate => predicate.ok || predicate.ruleId === 'pExclusions'
      || predicate.ruleId === 'pAvailable' && capacityCodes.includes(predicate.reason?.code)));
  const astraMax = qualifiedMax.filter(row => isAstra(row.candidate.modelId));
  const max = astraMax.length ? astraMax : qualifiedMax;
  if (!max.length) return null;
  const unavailable = row => {
    const { account, lane } = candidateParts(snapshot, row.candidate);
    if (unavailableDayQuota(account, lane, snapshot, { estimate: row.estimate }) || row.predicates.some(predicate => !predicate.ok && capacityCodes.includes(predicate.reason?.code))) return true;
    const queueValue = account.kind === 'trae' ? o => traeQueueValue(o,snapshot.decisionAt) : known;
    if (queueValue(lane.position) === 0 && queueValue(lane.queueState) === 'ready') return false;
    const position = queueValue(lane.position), drain = queueValue(lane.drainPerMin);
    if (!row.estimate.stalled && position >= 0 && position !== null && drain > 0
      && ['queued', 'waiting', 'ready'].includes(queueValue(lane.queueState))
      && position / drain <= policy.personalQueueWaitMinutes) return false;
    const usage = known(account.quota.find(bucket => bucket.bucketId === row.candidate.modelId)?.usage);
    const exhausted = usage && usage.resetsAt > snapshot.decisionAt && (usage.depleted || usage.used >= usage.limit);
    const recentQueue = queueValue(lane.recentQueue)?.blocked === true;
    return row.estimate.stalled
      || exhausted && (position > 0 || ['queued', 'waiting'].includes(queueValue(lane.queueState)) || recentQueue);
  };
  if (!max.every(unavailable)) return null;
  const alternatives = max.map(row => ({ account: row.candidate.accountId, model: row.candidate.modelId,
    effort: 'max', lane: row.candidate.laneId, stalled: row.estimate.stalled, position: known(candidateParts(snapshot, row.candidate).lane.position) }));
  return freeze({ approvalRef: policy.userDecisionRef, since: policy.since, queueWaitMinutes: policy.personalQueueWaitMinutes,
    quotaApproved: !task.requirements.resetRedemption, astraApprovalRef: policy.hardAstraDecisionRef,
    maxUnavailable: true, alternatives,
    text: `max was unavailable on qualified company lanes; xhigh on personal Astra instead under standing hard-task approval ${policy.hardAstraDecisionRef}. `
      + `Stalled/exhausted max alternatives: ${alternatives.map(lane => `${lane.model}/max@${lane.account} position=${lane.position ?? '?'}`).join('; ')}.` });
}

export const companyCannotServeApprovalRef = 'standing:personal-when-company-cannot-serve-2026-12-03';
export const companyCannotServeDecision = '个人模型的授权也不取消吧，只是优先走公司额度，走不了时再走个人吧';

export const companyUnavailableQueueGrant = (pick, policy, waitedMin) => policy?.enabled === true
  && waitedMin >= QUEUE_NO_WORK_DEADLINE_MIN && pick?.approvalRef === companyCannotServeApprovalRef
  && pick.personalFallback?.quotaApproved === true && pick.personalFallback.approvalRef === pick.approvalRef;


const hardCompanyCanServe = (snapshot, row) => [ASTRA, SOL, 'gpt-5.6-sol'].includes(policyModel(row.candidate.modelId))
  && companyRowCanServe(snapshot, row);

// Quota permission does not change candidate qualification or any separate gate.
// Use the dispatch admission result, including admitted TRAE queues, rather than
// interpreting depleted priority quota as a provider refusal.
function companyCannotServeFallback(task, snapshot, candidate, rows) {
  const policy = snapshot.personalFallback, account = candidateParts(snapshot, candidate).account;
  if (account?.kind !== 'chatgpt' || candidate.family !== 'gpt') return null;
  const astraApprovalRef = isAstra(candidate.modelId) && task.tier === 'hard' && policy.allowHardPersonalAstra
    ? policy.hardAstraDecisionRef : null;
  const explanations = [];
  for (const a of snapshot.accounts) {
    if (!company(a) && a.kind !== 'UNKNOWN') continue;
    if (task.exclusions.some(e => e.scope === 'account' && e.value === a.id && (!e.accountId || e.accountId === a.id))) {
      explanations.push(`${a.id}: excluded for this task`);
      continue;
    }
    if (a.fallbackUnavailable) {
      explanations.push(`${a.id}: ${a.fallbackUnavailable.kind}`);
      continue;
    }
    const pool = rows.filter(r => r.candidate.accountId === a.id);
    // An omitted/unknown catalog cannot establish that company cannot serve.
    if (a.kind === 'UNKNOWN' || !known(a.catalog) || !pool.length) return null;
    const accountReasons = new Set();
    for (const row of pool) {
      const failures = row.predicates.filter(p => !p.ok);
      const taskFailures = failures.filter(p => !['pAvailable', 'pScopedApproval'].includes(p.ruleId));
      if (taskFailures.length) {
        taskFailures.forEach(p => accountReasons.add(p.reason.code));
        continue;
      }
      if (failures.length) {
        const unavailable = p => ['DAY_QUOTA_EXHAUSTED', 'QUOTA_HEADROOM', 'PROVIDER_QUOTA_DENIED', 'ACTIVE_RESTRICTION'].includes(p.reason?.code)
          || p.reason?.code === 'AUTH_UNKNOWN_OR_DENIED' && known(a.auth) === false
          || p.reason?.code === 'TRANSPORT_UNKNOWN_OR_DENIED' && known(a.transport) === false
          || p.reason?.code === 'HEALTH_UNKNOWN' && known(a.health) === false;
        if (failures.some(p => !unavailable(p))) return null;
        failures.forEach(p => accountReasons.add(p.reason.code === 'AUTH_UNKNOWN_OR_DENIED' && known(a.auth) === false
          ? 'login unavailable (expired or denied)' : p.reason.code));
        continue;
      }
      const admission = row.estimate.balance?.admission;
      if (normalCompanyCanServe(task, snapshot, row)) return null;
      accountReasons.add(row.estimate.capacityReset ? 'capacity reset pending'
        : row.estimate.stalled ? 'stalled' : row.estimate.startDelayMin > QUEUE_NO_WORK_DEADLINE_MIN
          ? `predicted start ${row.estimate.startDelayMin} min > ${QUEUE_NO_WORK_DEADLINE_MIN} min`
          : admission?.threshold ?? 'not admitted');
    }
    explanations.push(`${a.id}: ${[...accountReasons].join(', ')}`);
  }
  return freeze({ approvalRef: companyCannotServeApprovalRef, since: '2026-12-03', quote: companyCannotServeDecision,
    quotaApproved: true, astraApprovalRef,
    text: `company cannot serve (${[...new Set(explanations)].join('; ') || 'no company accounts registered'}) → personal ${account.id}/${candidate.modelId} under user rule 2026-12-03` });
}

export function standingPersonalFallback(task, snapshot, candidate, rows) {
  const policy = snapshot.personalFallback, account = candidateParts(snapshot, candidate).account;
  const hardAstra = task.tier === 'hard' && isAstra(candidate.modelId);
  if (hardAstra && rows.some(row => hardCompanyCanServe(snapshot, row))) return null;
  if (policy?.enabled && snapshot.decisionAt >= Date.parse('2026-12-03T00:00:00Z')
    && snapshot.accounts.some(a => company(a) || a.kind === 'UNKNOWN')) {
    const grant = companyCannotServeFallback(task, snapshot, candidate, rows);
    if (grant) return grant;
    if (!hardAstra && rows.some(r => normalCompanyCanServe(task, snapshot, r))) return null;
  }
  const astra = isAstra(candidate.modelId);
  if (!policy?.enabled || account?.kind !== 'chatgpt' || candidate.family !== 'gpt'
    || (astra && !(task.tier === 'hard' && policy.allowHardPersonalAstra))
    || (!astra && (candidate.effort === 'max' || task.requirements.resetRedemption)) || task.reviewClass
    || task.contentLabels.some(l => ['security', 'adversarial', 'attack-material', 'policy-blocked'].includes(l))) return null;
  const maxFallback = hardPersonalXhighFallback(task, snapshot, candidate, rows);
  if (maxFallback) return maxFallback;
  const companies = snapshot.accounts.filter(company);
  if (!companies.length && snapshot.accounts.some(a => a.kind === 'UNKNOWN')) return null;
  if (!companies.length && !astra) return null; // Existing personal-device quota permission.
  const allCompanyUnknown = companies.length > 0 && companies.every(a => [a.auth, a.transport, a.catalog, a.health]
    .some(o => o?.status !== 'KNOWN' || o.source === 'last-good-stale') || a.health.value !== true);
  const restrictedFor = c => snapshot.health.some(h => h.accountId === c.accountId && (!h.modelId || h.modelId === c.modelId)
    && (!h.family || h.family === c.family) && (h.restricted || h.recovery === 'awaiting-probe'));
  const explanations = companies.length ? [] : ['no company accounts registered'], options = [];
  const relevant = rows.filter(r => r.predicates.every(p => p.ok || ['pAvailable', 'pExclusions', 'pScopedApproval'].includes(p.ruleId)));
  // The hard-tier company ladder is unavailable; retain the Astra capacity
  // evidence for the standing approval and its explanation.
  const topClass = astra && task.tier === 'hard' ? relevant.filter(r => isAstra(r.candidate.modelId)) : [];
  if (topClass.length) {
    const reasons = [];
    for (const r of topClass) {
      const a = candidateParts(snapshot,r.candidate).account;
      const failures = r.predicates.filter(p => !p.ok);
      const capacityCodes = ['TOOL_CHANNEL_FAILED','ACTIVE_RESTRICTION','DAY_QUOTA_EXHAUSTED', 'QUOTA_HEADROOM','PROVIDER_QUOTA_DENIED'];
      if (failures.some(p => !capacityCodes.includes(p.reason?.code)
        && !(p.reason?.code === 'EXCLUDED' && excludedAfterInfrastructure(task,r.candidate)))) return null;
      const usage = known(a.quota.find(q => q.bucketId === r.candidate.modelId)?.usage);
      const exhausted = a.fallbackUnavailable || unavailableDayQuota(a, candidateParts(snapshot,r.candidate).lane, snapshot, { estimate: r.estimate }) || usage && usage.resetsAt > snapshot.decisionAt
        && (usage.depleted === true || usage.used >= usage.limit);
      const denied = failures.length || restrictedFor(r.candidate);
      if (exhausted || denied) reasons.push(`${a.id}/${r.candidate.modelId} ${exhausted?'exhausted':'restricted/unavailable'}`);
      else if (r.estimate.stalled) reasons.push(`${a.id}/${r.candidate.modelId} stalled`);
      else if (r.estimate.confidence !== 'UNKNOWN' && r.estimate.startDelayMin > policy.personalQueueWaitMinutes)
        reasons.push(`${a.id}/${r.candidate.modelId} predicted start ~${Math.round(r.estimate.startDelayMin)} min > ${policy.personalQueueWaitMinutes} min`);
      else return null; // Ready/short-wait and unknown top-class capacity keep the gate.
    }
    return freeze({approvalRef:policy.userDecisionRef,since:policy.since,queueWaitMinutes:policy.personalQueueWaitMinutes,
      quotaApproved:candidate.effort !== 'max' && !task.requirements.resetRedemption,
      astraApprovalRef:policy.hardAstraDecisionRef,
      text:`personal fallback (standing user OK ${policy.since}): personal Astra for hard task: company Astra ${[...new Set(reasons)].join('; ')}; personal Astra for hard-tier task (standing user OK ${policy.since}: ${policy.hardAstraDecisionRef})`});
  }
  for (const a of companies) {
    const pool = relevant.filter(r => r.candidate.accountId === a.id);
    const excluded = task.exclusions.some(e => e.scope === 'account' && e.value === a.id)
      && excludedAfterInfrastructure(task, { accountId: a.id });
    const restricted = snapshot.health.some(h => h.accountId === a.id && !h.modelId && !h.family && h.restricted);
    const unavailable = a.fallbackUnavailable;
    if (excluded && !allCompanyUnknown || restricted || unavailable) {
      explanations.push(`${a.id}: ${excluded ? 'excluded after infrastructure failures' : restricted ? 'restricted' : unavailable.kind === 'quota-exhausted' ? 'daily quota exhausted' : 'provider quota denied'}${unavailable?.until ? ` until ${new Date(unavailable.until).toISOString()}` : ''}`);
      continue;
    }
    // An unresolved catalog/status is not evidence that company quota is out.
    if (!pool.length) return null;
    if (allCompanyUnknown && a.catalog.value?.some(id => !rows.some(r => r.candidate.accountId === a.id && r.candidate.modelId === id))) return null;
    for (const r of pool) {
      const failures = r.predicates.filter(p => !p.ok);
      if (restrictedFor(r.candidate)) {
        explanations.push(`${a.id}/${r.candidate.modelId}: restricted`);
        continue;
      }
      if (allCompanyUnknown) return null;
      const dayLimit = unavailableDayQuota(a, candidateParts(snapshot,r.candidate).lane, snapshot, { estimate: r.estimate });
      if (dayLimit?.headroom && failures.every(p => p.reason?.code === 'QUOTA_HEADROOM')) {
        explanations.push(`${a.id}/${r.candidate.modelId}: priority headroom insufficient; low-priority admission: ${dayLimit.reason}`);
        continue;
      }
      if (dayLimit && failures.every(p => ['DAY_QUOTA_EXHAUSTED', 'QUOTA_HEADROOM'].includes(p.reason?.code))) {
        explanations.push(`${a.id}/${r.candidate.modelId}: daily quota exhausted; ${dayLimit.reason ?? 'provider reset pending'}`);
        continue;
      }
      if (failures.some(p => ['TOOL_CHANNEL_FAILED', 'ACTIVE_RESTRICTION', 'DAY_QUOTA_EXHAUSTED', 'QUOTA_HEADROOM', 'PROVIDER_QUOTA_DENIED'].includes(p.reason?.code)
        || p.reason?.code === 'EXCLUDED' && excludedAfterInfrastructure(task, r.candidate))) {
        explanations.push(`${a.id}/${r.candidate.modelId}: excluded after infrastructure failure, restricted or quota denied`);
        continue;
      }
      if (failures.length || r.estimate.confidence === 'UNKNOWN') return null;
      if (!r.estimate.stalled && r.estimate.startDelayMin <= policy.personalQueueWaitMinutes) return null;
      options.push(r);
    }
  }
  if (options.length) {
    options.sort((a, b) => (a.estimate.startDelayMin ?? Infinity) - (b.estimate.startDelayMin ?? Infinity));
    const best = options[0], { account: a, lane } = candidateParts(snapshot, best.candidate);
    if (a.kind !== 'trae' || lane.mode !== 'low-priority') return null;
    const queue = best.estimate.stalled ? 'flat/stalled queue' : `predicted start ~${Math.round(best.estimate.startDelayMin)} min`;
    explanations.push(`${a.id}/${best.candidate.modelId} ${lane.mode === 'low-priority' ? 'low-priority ' : ''}${queue} > ${policy.personalQueueWaitMinutes} min`);
  }
  if (astra) explanations.push(`personal Astra for hard-tier task (standing user OK ${policy.since}: ${policy.hardAstraDecisionRef})`);
  return freeze({ approvalRef: policy.userDecisionRef, since: policy.since, queueWaitMinutes: policy.personalQueueWaitMinutes,
    quotaApproved: candidate.effort !== 'max' && !task.requirements.resetRedemption,
    astraApprovalRef: astra ? policy.hardAstraDecisionRef : null,
    text: `personal fallback (standing user OK ${policy.since}): ${[...new Set(explanations)].join('; ')}` });
}
