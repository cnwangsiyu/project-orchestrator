import { lowPriorityProbe, lowPriorityStart, dayExhaustion } from './low-priority-start.mjs';
import { liveTraeQueue, traeQueueValue } from '../trae-queue-evidence.mjs';
import { workMinutes, requestsFor, laneEta, ttadkEta, patienceMinutes, ETA } from '../eta.mjs';
import { known, freeze, reason } from './common.mjs';
import { company, policyModel, isAstra } from './common.mjs';
import { modelPreference, QUEUE_NO_WORK_DEADLINE_MIN } from './policy.mjs';
import { candidateParts } from './candidates.mjs';
import { transportLaneFailures } from '../worker-completion.mjs';
import { quotaHeadroom } from './quota-headroom.mjs';

export const TRAE_LOW_PRIORITY_LOAD_SKIP_PERCENT = 100;

const finite = value => typeof value === 'number' && Number.isFinite(value);
const availablePriorityQuota = (mode, usage, now) => mode === 'priority' && !!usage
  && usage.resetsAt > now && usage.limit > 0 && usage.used < usage.limit
  && usage.depleted !== true && (usage.remaining == null || usage.remaining > 0);

// Unknown priority uses low-priority admission: missing load is not a veto,
// but an unknown start cannot establish a short queue.
export function traeLaneAdmission({ mode, usage, now, loadPercent, queueEstimateMin, observedStall = false, unverifiedQueue = false,
  capacityReset = false, probe = null }) {
  const highPriority = availablePriorityQuota(mode, usage, now);
  const loadExceeded = !highPriority && !probe && finite(loadPercent) && loadPercent > TRAE_LOW_PRIORITY_LOAD_SKIP_PERCENT;
  const queueExceeded = finite(queueEstimateMin) && queueEstimateMin > QUEUE_NO_WORK_DEADLINE_MIN;
  const startUnconfirmed = (!highPriority || unverifiedQueue) && !observedStall && !finite(queueEstimateMin);
  return {
    allowed: !capacityReset && !observedStall && !loadExceeded && !queueExceeded && !startUnconfirmed,
    highPriority, loadExceeded, queueExceeded, observedStall, startUnconfirmed, probe,
    loadPercent: finite(loadPercent) ? loadPercent : null,
    queueEstimateMin: finite(queueEstimateMin) ? queueEstimateMin : null,
    queueThresholdMin: QUEUE_NO_WORK_DEADLINE_MIN,
    loadThresholdPercent: highPriority ? null : TRAE_LOW_PRIORITY_LOAD_SKIP_PERCENT,
    threshold: highPriority
      ? `high-priority: ignore load; skip above ${QUEUE_NO_WORK_DEADLINE_MIN} min queue or on observed stall`
      : `low-priority/unknown: require a confirmed start within ${QUEUE_NO_WORK_DEADLINE_MIN} min; skip on observed stall or above ${TRAE_LOW_PRIORITY_LOAD_SKIP_PERCENT}% load without a fresh model probe`,
  };
}

export const laneTransportDemoted = (snapshot, candidate) =>
  transportLaneFailures(snapshot.transportFailures, candidate.accountId, candidate.modelId, snapshot.decisionAt) >= 2;

export const usesExclusiveInfraOverflow = (task, snapshot) =>
  task.infraRetry && !task.qualityFailures && snapshot.personalPriority?.mode === 'exclusive';

// After an infrastructure failure, an optimistic start or a repeatedly failing
// lane cannot veto standing main overflow. A verified short queue still can.
export function companyServesInfraRetry(snapshot, { candidate, estimate }) {
  const { account } = candidateParts(snapshot, candidate);
  return company(account) && !account.fallbackUnavailable && !laneTransportDemoted(snapshot, candidate)
    && !estimate.stalled && !estimate.capacityReset && Number.isFinite(estimate.startDelayMin)
    && estimate.startDelayMin <= (snapshot.personalFallback?.personalQueueWaitMinutes ?? 5)
    && (account.kind !== 'trae' || estimate.balance?.admission?.allowed === true);
}

function laneStartEstimate(a, l, now, workMin, requests, capacityReset, boundedProbeQueue = false) {
  const queueValue = a.kind === 'trae' ? o => traeQueueValue(o, now) : known;
  const ready = queueValue(l.readyAt), position = queueValue(l.position), drainPerMin = queueValue(l.drainPerMin);
  const state = queueValue(l.queueState);
  const directlyQueued = a.kind === 'trae' && position > 0 && ['queued', 'waiting'].includes(state);
  const progressing = queueValue(l.progressAt) !== null && !directlyQueued;
  const directReady = position === 0 && state === 'ready', directClear = progressing || directReady;
  // Direct progress wins over coarse congested-sibling/account load evidence.
  const load = l.loadSource === 'model' ? known(l.loadPercent) : null;
  // Projected headroom describes how long priority may last, not whether it exists now.
  const depleted = a.kind === 'trae' && dayExhaustion(a,l,now);
  const quotaMode = depleted ? 'low-priority' : l.mode;
  const dq=known(a.quota.find(q=>q.bucketId===l.modelId)?.usage);
  const liveLowQueue = a.kind === 'trae' && queueValue(l.lowQueue)?.position > 0;
  const highPriority = availablePriorityQuota(quotaMode, dq, now);
  const probe = a.kind === 'trae' && !highPriority && lowPriorityProbe(l, now);
  const observedLowQueue = probe ? probe.state === 'queued' : liveLowQueue;
  const effectiveMode = !highPriority && (liveLowQueue || observedLowQueue) ? 'low-priority' : quotaMode;
  const congested = !highPriority && !probe && load !== null && load > TRAE_LOW_PRIORITY_LOAD_SKIP_PERCENT;
  const liveQueue = a.kind === 'trae' && !capacityReset ? liveTraeQueue(l, now, effectiveMode) : null;
  const queued=!!liveQueue || (probe ? probe.state === 'queued' : observedLowQueue||position>0||['queued','waiting'].includes(state));
  const recent = a.kind === 'trae' && isAstra(l.modelId) && !probe ? queueValue(l.recentQueue) : null;
  const recentAstraQueue = recent?.blocked === true;
  const unreadableRecent = recentAstraQueue && Array.isArray(recent.sources) && recent.sources.length > 0
    && recent.sources.every(source => /^unreadable recent-turn /.test(source));
  // Astra's catalog commonly omits load. Fresh unused units and a healthy hub,
  // with no lane/family/recent-turn queue signal, supply its alternative evidence.
  const astraNoLoad=!!(a.kind==='trae'&&!depleted&&isAstra(l.modelId)&&load===null
    &&known(a.auth)===true&&known(a.transport)===true&&known(a.health)===true
    &&(l.hubHealthy?known(l.hubHealthy)===true:known(a.health)===true)
    &&dq&&dq.resetsAt>now&&dq.used<dq.limit&&dq.depleted!==true
    &&(dq.remaining==null||typeof dq.remaining==='number'&&dq.remaining>0)
    &&!queued&&!recentAstraQueue);
  const resetAt = known(a.denialResetAt);
  let raw = capacityReset ? ttadkEta({ account: { usable: false, quotaOut: { resetsAt: resetAt } }, now, workMin })
    : laneEta({ workMin, requests, position, drainPerMin, state: directlyQueued && drainPerMin > 0 ? 'queued' : state,
      bucketDepleted: effectiveMode === 'low-priority'&&!astraNoLoad, congested: congested && !directReady, progressing,
      unknown: ready === null && !directClear && !(position !== null && drainPerMin > 0) && !astraNoLoad, startDelayMin: ready === null ? 0 : Math.max(0, (ready - now) / 60000) });
  // Startup for a new depleted turn is distinct from throughput of running turns.
  const low = (depleted || observedLowQueue || probe) && lowPriorityStart(l, now, probe);
  // A ready sample from another turn (or an optimistic quota-based readyAt)
  // cannot erase an observed wait in this exact model and priority pool.
  if (liveQueue) {
    raw = liveQueue.stalled ? {stalled:true,basis:'stalled'}
      : laneEta({workMin,requests,position:liveQueue.position,drainPerMin:liveQueue.drainPerMin,state:'queued'});
  } else if (boundedProbeQueue) {
    raw = {startDelayMin:null,completionMin:null,unknown:true,basis:'unknown'};
  } else if (!capacityReset && low?.stalled) {
    raw = {startDelayMin:null,completionMin:null,stalled:true,basis:'stalled'};
  } else if (!capacityReset && low && low.minutes !== null) {
    raw = low.basis === 'queue' && low.minutes > 0
      ? laneEta({workMin,requests,position:low.position,drainPerMin:low.drainPerMin,bucketDepleted:true})
      : {startDelayMin:low.minutes,completionMin:low.minutes+workMin,basis:low.basis};
  } else if (!capacityReset && low && !raw?.stalled && (low.unmeasured || !(directReady || raw.basis === 'queue'))) {
    raw = {...raw,unknown:true,basis:'unknown'};
  }
  const stalled = raw?.stalled === true || !liveQueue && !capacityReset && a.kind === 'trae' && recentAstraQueue && !unreadableRecent;
  const unverifiedQueue = !liveQueue && !capacityReset && unreadableRecent && !directClear && raw?.basis !== 'queue';
  // laneEta carries an optimistic zero for an unknown start, not evidence.
  const directQueueWait = !raw?.unknown && finite(raw?.startDelayMin) ? raw.startDelayMin : null;
  const queueEstimateMin = !stalled && !unverifiedQueue ? directQueueWait : null;
  const admission = a.kind === 'trae' ? traeLaneAdmission({ mode:effectiveMode, usage:dq, now, loadPercent:load,
    queueEstimateMin, observedStall:stalled, unverifiedQueue, capacityReset, probe:probe?.state ?? null }) : null;
  if (admission && liveQueue) admission.liveQueue = liveQueue;
  const startDelayMin = admission ? admission.queueEstimateMin : directQueueWait;
  const unknown = !stalled && startDelayMin === null;
  const basis = stalled ? 'stalled' : unknown ? 'unknown' : admission && !capacityReset
    && directQueueWait !== startDelayMin ? 'queue' : raw?.basis ?? 'unknown';
  const completionMin = stalled ? null : (raw?.completionMin ?? workMin)
    + (admission ? (startDelayMin ?? 0) - (raw?.startDelayMin ?? 0) : 0);
  return { startDelayMin, completionMin, stalled, unknown, basis, resetAt, admission, queueEstimateMin,
    load, dq, queued, recentAstraQueue, astraNoLoad, congested, quotaMode: effectiveMode };
}

export const traeAdmissionForLane = (account, lane, now) => laneStartEstimate(account, lane, now, 1, 1, false).admission;

export function estimateCandidate(task, snapshot, candidate, { capacityReset = false, boundedProbeQueue = false } = {}) {
  const { account: a, lane: l } = candidateParts(snapshot, candidate), now = snapshot.decisionAt;
  // Use the established category/effort median, with its actual provenance.
  // It is a heuristic across models/accounts, not proof of equivalent speed.
  const pooled = snapshot.etaHistory.filter((r) => r.category === task.category && r.effort === candidate.effort && r.minutes > 0
    && !['queue-too-slow', 'cancelled-no-work', 'infra', 'transport', 'transport-failed', 'policy-block'].includes(r.cause));
  const exact = pooled.filter(r => r.attributed && r.accountId === candidate.accountId && r.modelId === candidate.modelId);
  const rows = exact.length >= ETA.historyMin ? exact : pooled;
  const workBasis = rows === exact ? 'account/model history' : pooled.length >= ETA.historyMin ? 'category history' : 'category fallback';
  const history = rows.map((r) => ({ ...r, actual: [{ effort: r.effort }] }));
  const workMin = workMinutes(task.category, task.tier, history, candidate.effort), requests = requestsFor(task.category, task.tier);
  // Missing timing history for a higher effort must not make the same task
  // appear smaller just to fit the bucket. Keep the lane's known category size.
  const laneHistory = snapshot.etaHistory.filter(r => r.category === task.category && r.attributed
    && r.accountId === candidate.accountId && r.modelId === candidate.modelId
    && !['queue-too-slow', 'cancelled-no-work', 'infra', 'transport', 'transport-failed', 'policy-block'].includes(r.cause));
  const headroomWorkMin = laneHistory.length >= ETA.historyMin
    ? Math.max(workMin, workMinutes(task.category, task.tier, laneHistory)) : workMin;
  const headroom = quotaHeadroom(a, l, snapshot, headroomWorkMin);
  const { startDelayMin, completionMin, stalled, unknown, basis, resetAt, admission, queueEstimateMin,
    load, dq, queued, recentAstraQueue, astraNoLoad, congested, quotaMode } = laneStartEstimate(a, l, now, workMin, requests, capacityReset, boundedProbeQueue);
  const uncertainty = [];
  if (stalled) uncertainty.push(reason('estimate', 'ETA_STALLED', 'Fresh queue telemetry reports zero drain or waiting without progress; no finite start/completion estimate.', [candidate.id]));
  if (unknown) uncertainty.push(reason('estimate', 'ETA_UNKNOWN', 'Optimistic fallback; start delay is unmeasured and queue patience is bounded.', [candidate.id]));
  if (rows.length < ETA.historyMin) uncertainty.push(reason('estimate', 'WORK_HEURISTIC', 'Work time uses the versioned tier/category fallback.', [candidate.id]));
  if (workBasis === 'category history')
    uncertainty.push(reason('estimate', 'WORK_COHORT_FALLBACK', 'Work time uses pooled category/effort history, not enough attributed account/model outcomes.', rows.map((r) => r.attemptId)));
  const noPrioritySpend = a.kind === 'trae' && ['bucket-free', 'low-priority'].includes(quotaMode) ? true
    : a.kind === 'trae' && quotaMode === 'priority' ? false : null;
  const costs = l.costs.map((c) => ({ ...c, prioritySpend: noPrioritySpend === true ? false : c.prioritySpend }));
  const q = a.quota.map((q) => known(q.usage)).find((q) => q && q.resetsAt > now), burn = known(a.burn);
  const ttExpiryOpportunity = a.kind === 'ttadk' && q && burn && q.resetsAt === burn.resetsAt
    ? q.used < q.limit && q.resetsAt - now < 4 * 3600000 && burn.projectedAtReset / q.limit < 0.7 : null;
  if (a.kind === 'trae') uncertainty.push(reason('estimate', 'TRAE_WEEKLY_SEMANTICS_UNKNOWN', 'Weekly pool admission semantics remain unverified.', [a.id]));
  if (a.kind === 'ttadk' && q?.used >= q?.limit && known(a.providerDenied) !== true)
    uncertainty.push(reason('estimate', 'DASHBOARD_PROVIDER_DISAGREEMENT', 'Dashboard depletion is not authoritative provider denial.', [a.id]));
  const nextReset = snapshot.accounts.filter(a=>company(a)&&known(a.auth)===true&&known(a.transport)===true&&known(a.catalog)?.some(id=>modelPreference(task,a).includes(policyModel(id)))&&task.capabilitiesNeeded.every(cap=>known(a.capabilities?.[cap])===true)).map(a=>known(a.denialResetAt)).filter((v) => v > now).sort((a, b) => a - b)[0];
  const tt=snapshot.accounts.find((a)=>a.kind==='ttadk'), tq=tt?.quota.map((q)=>known(q.usage)).find(Boolean), tb=known(tt?.burn);
  const remainingShare=dq&&dq.resetsAt>now?Math.max(0,(dq.limit-dq.used)/dq.limit):null;
  const ttShare=tq&&tq.resetsAt>now?(tq.limit-tq.used)/tq.limit:null;
  const lowTask=task.tier==='light'||task.stakes==='low'||task.impact==='throwaway';
  const reserveOK=l.mode==='bucket-free'||l.mode==='priority'&&remainingShare>=.15;
  const congestionOK=admission?.allowed ?? (!stalled&&!congested);
  const projectedOut=!!(tq&&tb&&tb.resetsAt===tq.resetsAt&&tb.projectedAtReset>=tq.limit);
  const expiresSoon=remainingShare!==null&&ttShare!==null&&dq.resetsAt-now<6*3600000&&remainingShare>ttShare;
  const triggers=[lowTask&&'low-priority task',projectedOut&&'TTADK projected to run out',expiresSoon&&'TRAE daily quota expires soon'].filter(Boolean);
  // TRAE Sol follows the release order rather than spending an expiring bucket.
  const traeExpiry=a.kind==='trae'&&policyModel(l.modelId)!=='sol'&&l.mode==='priority'&&dq&&dq.limit>0&&dq.used<dq.limit&&dq.resetsAt>now&&dq.resetsAt-now<6*3600000;
  const expiryOpportunity=a.kind==='ttadk'?ttExpiryOpportunity:a.kind==='trae'?!!traeExpiry:null;
  const expiryEvidence=expiryOpportunity?{modelId:candidate.modelId,bucketId:a.kind==='ttadk'?'ttadk-daily':candidate.modelId,unit:a.kind==='ttadk'?'tokens':'model-bucket',resetsAt:(a.kind==='ttadk'?q:dq).resetsAt,used:(a.kind==='ttadk'?q:dq).used,limit:(a.kind==='ttadk'?q:dq).limit}:null;
  // Compatibility name retained for serialized route evidence. It now means the
  // lane passes the user-owned TRAE admission threshold, not "load below 60%".
  const freeNow=admission?.allowed === true;
  const balance=a.kind==='trae'?{model:candidate.modelId,family:candidate.family,bucketFree:l.mode==='bucket-free',reserveOK,remainingShare,ttadkRemainingShare:ttShare,
    load:load===null?null:{percent:load,source:l.loadSource},queued,freeNow,admission,headroom,
    astraUnitsEvidence:astraNoLoad?{used:dq.used,limit:dq.limit}:null,
    congestion:admission && !admission.allowed?'high':load!==null||astraNoLoad||queueEstimateMin!==null?'low':'unknown',congestionOK,
    burn:tb?{...tb,beforeReset:projectedOut}:null,
    projectedOut,expiresSoon,triggers,eligible:reserveOK&&congestionOK&&triggers.length>0,reasons:[!reserveOK&&(l.mode==='low-priority'?'daily bucket depleted':'daily quota unknown (missing, stale or expired) or below 15% reserve'),
      !admission.highPriority&&'high-priority quota unavailable or unknown; low-priority thresholds apply',
      stalled&&'lane stalled in fresh telemetry',queued&&'queue observed',recentAstraQueue&&'recent Astra queue or stall observed',
      admission.startUnconfirmed&&`start cannot be confirmed within ${QUEUE_NO_WORK_DEADLINE_MIN} min`,
      admission?.queueExceeded&&`queue estimate ${Math.round(queueEstimateMin * 10) / 10} min exceeds ${QUEUE_NO_WORK_DEADLINE_MIN} min`,
      admission?.loadExceeded&&`${candidate.modelId} load ${load}% exceeds low-priority threshold ${TRAE_LOW_PRIORITY_LOAD_SKIP_PERCENT}% without a fresh model probe`,
      !triggers.length&&'no balancing trigger'].filter(Boolean)}:null;
  return freeze({ candidateId: candidate.id, startDelayMin, completionMin, stalled, basis, confidence: stalled ? 'STALLED' : unknown ? 'UNKNOWN'
      : rows === exact ? 'measured' : 'fallback',
    // Admission under the queue threshold keeps the lane in its normal route
    // rung; ETA output still reports the real measured/estimated queue wait.
    routingStartDelayMin: admission?.allowed ? 0 : startDelayMin,
    routingCompletionMin: admission?.allowed && finite(completionMin) ? completionMin - (startDelayMin ?? 0) : completionMin,
    workMin, workBasis, requests, sampleIds: rows.length >= ETA.historyMin ? rows.map((r) => r.attemptId) : [], costs, noPrioritySpend, expiryOpportunity,expiryEvidence,
    uncertainty, patienceMin: a.company&&(unknown||basis==='queue'||startDelayMin>0||quotaMode==='low-priority') ? patienceMinutes({ now, nextAvailableAt:nextReset }) : null,
    inputAges: { readyAt: l.readyAt.ageMs, position: l.position.ageMs, drainPerMin: l.drainPerMin.ageMs, progressAt: l.progressAt.ageMs, loadPercent: l.loadPercent.ageMs },
    balance, headroom, quotaMode, ...(boundedProbeQueue ? { boundedProbeQueue: true } : {}), capacityReset, deferUntil: capacityReset ? resetAt : null });
}
