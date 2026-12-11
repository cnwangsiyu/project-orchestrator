import { sameProject } from './project-aliases.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { rulesShared, rulesLog, readRecords, loadDigest } from './global-rules.mjs';
import { withLock, writeJson } from './shared-file.mjs';
import { processAlive, processIdentity, sameProcessIdentity } from './process-identity.mjs';
import { readQueueCutover } from './queue-cutover.mjs';
import { appendEvent, appendWorkerAlert, workerContext } from './worker-events.mjs';
import { queuePolicy } from './queue-stall-watch.mjs';
import { QUEUE_NO_MOVEMENT_MIN, queueHasNotMoved, queueHandoffDue, queueRemainingWait, queueRetryDelayMs } from './queue-patience.mjs';
import { acquireRoute } from './route-data.mjs';
import { readBriefContract } from './launch-contract.mjs';
import { reviewBriefHash } from './review-contract.mjs';
import { REVIEW_CATEGORIES, reviewRetrySource } from './review-policy-data.mjs';
import { parseTaskSpec, createTaskSpec, routePure, renderPlan, enumerateCandidates, validatePlan } from './pipeline/index.mjs';
import { dayExhaustion } from './pipeline/low-priority-start.mjs';
import { orderCandidates } from './pipeline/choose.mjs';
import { makePlan } from './pipeline/plan.mjs';
import { previousReleaseFallback, releaseUnavailable } from './pipeline/release-fallback.mjs';
import { candidateParts } from './pipeline/candidates.mjs';
import { companyDowngrade, normalTierOverflow, traeStrongDecision, strongQueueSource,
  QUEUE_NO_WORK_DEADLINE_MIN } from './pipeline/policy.mjs';
import { companyRowCanServe, normalCompanyOrder, normalCompanyCanServe, normalQueueFallbackCandidates, lowPriorityLane, measuredLowStart } from './pipeline/company-service.mjs';
import { candidateAudit } from './route-audit.mjs';
import { company, known, isAstra, newestRelease, policyModel } from './pipeline/common.mjs';
import { exclusionRefs, flagArgs } from './route-args.mjs';
import { checkExclusionEvidence, exclusionCounterfactuals, assertExclusionsJustified } from './route-exclusions.mjs';
import { nextRouteArgs, routeFlag, setRouteFlag, turnHasWork, turnHasRunningTools } from './worker-reroute.mjs';
import { shellQuote } from './pipeline/presentation.mjs';
import { readQueue, queueHome, queueDecisionKey as key, queueDecisionFile, readQueueDecision,
  queueWaiting, queueBusy, sameQueueEpisode } from './worker-queue.mjs';
export { queueDecisionFile };

const root = fileURLToPath(new URL('../..',import.meta.url)).replace(/\/$/,'');
const read = file => { try { return JSON.parse(fs.readFileSync(file,'utf8')); } catch { return null; } };
export const QUEUE_CHOICE_PENDING = 3;
export const QUEUE_CHOICE_REJECTION = { stale:12, ended:13, wrongOwner:14, noEligible:15 };
const rejectChoice = (kind, message, details={}) => Object.assign(Error(message),
  {exitCode:QUEUE_CHOICE_REJECTION[kind],reasonCode:kind,...details});
const retainedActions = ['keep waiting on the current turn','review candidate exclusions or obtain the required scoped approval','park only after confirming no work is running'];
const candidateReasons = (route,c) => {
  const row=route?.plan?.trace?.candidates.find(r=>r.candidate.id===c.id);
  const reasons=(row?.predicates??[]).filter(p=>!p.ok).map(p=>p.reason?.code??p.ruleId);
  if(route?.belowTier)reasons.push('TASK_QUALITY_FLOOR');
  if(route?.needsUserOK?.length)reasons.push(...route.needsUserOK);
  if(route?.signing)reasons.push('SIGNING_PROTECTED');
  if(route?.deferred||route?.deferUntil)reasons.push('DISPATCH_DEFERRED');
  if(route?.redeemFirst)reasons.push('REDEMPTION_REQUIRED');
  if(route?.exclusionError)reasons.push(route.exclusionError);
  for(const check of route?.validation?.checks??[]) if(!check.ok)reasons.push(check.reason?.code??check.ruleId);
  return [...new Set(reasons.length?reasons:['NO_EXECUTABLE_DISPATCH'])];
};
function capacitySkipReason(estimate) {
  const admission=estimate?.balance?.admission;
  if (estimate?.capacityReset) return 'quota unavailable until reset';
  if (estimate?.stalled) return 'queue stalled with no observed progress';
  if (estimate?.startDelayMin > QUEUE_NO_WORK_DEADLINE_MIN)
    return `predicted start ${Math.round(estimate.startDelayMin * 10) / 10} min exceeds ${QUEUE_NO_WORK_DEADLINE_MIN} min`;
  if (admission?.loadExceeded)
    return `load ${admission.loadPercent}% exceeds ${admission.loadThresholdPercent}% without a fresh model probe on a low-priority lane`;
  if (admission?.startUnconfirmed && !estimate.boundedProbeQueue) return `start cannot be confirmed within ${QUEUE_NO_WORK_DEADLINE_MIN} min`;
  return null;
}
export function queueChoiceSafety(turn, queue, {runningTools = 0, reporting = false, workStarted = false} = {}) {
  if (reporting || !turn || turn.status !== 'inProgress' || !Array.isArray(turn.items)) return 'turn is completing or ended';
  if (!queueWaiting(queue)) return 'turn is no longer queued';
  if (runningTools || queue.runningTools || turnHasRunningTools(turn)) return 'a tool call is still running';
  if (!queue.workStarted && (workStarted || turnHasWork(turn))) return 'turn started during option validation';
  return null;
}
export function queueOwnerNotice(row, queue) {
  const state = row ? read(queueDecisionFile(row)) : null;
  return state?.since === queue?.since && !state.pendingNotice && ['waiting','choosing'].includes(state.status)
    ? state.noticeCount : null;
}
const command = args => ['env',`RULES_SHARED=${path.resolve(rulesShared())}`,...args].map(shellQuote).join(' ');
const parseSaved = value => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
};
const usableArgs = args => Array.isArray(args) && args.length > 0
  && args.every(arg => typeof arg === 'string' && arg.length > 0) && !args[0].startsWith('-');
const launchEffort = (row, launch) => row.effort ?? launch?.effort ?? launch?.defaults?.effort
  ?? parseSaved(launch?.defaults?.['routed-seat'])?.effort;
export function queueSourceArgs(row, launch) {
  const defaults = launch?.defaults ?? {}, saved = parseSaved(defaults['route-args']);
  if (usableArgs(saved)) return { args: saved };
  const seat = parseSaved(defaults['routed-seat']);
  const project = defaults.project ?? seat?.project ?? launch?.project ?? row.project;
  const decision = seat?.routeId && readRecords(rulesLog()).find(r => r.kind === 'route'
    && r.routeId === seat.routeId && sameProject(r.project, project) && r.name === seat.name);
  if (usableArgs(decision?.routeArgs) && seat.role === 'primary') return { args: decision.routeArgs };
  const category = seat?.category ?? defaults.category ?? launch?.category ?? row.category;
  if (!category || !project) throw Error('saved route arguments and launch category/project unavailable');
  // Old records have no argv. Keep scope and exclusions from the matching
  // decision, plus the worker's persisted restrictions and paths.
  const flags = { project, name: defaults.name ?? row.name, impact: decision?.impact ?? (['implement','implement-hard','debug','science'].includes(category) ? 'service' : undefined),
    stakes: decision?.stakes ?? (seat?.tier === 'hard' ? 'high' : undefined), env: decision?.env, failures: decision?.failures,
    'failure-kind': decision?.failureKind, 'review-class': decision?.reviewClass, 'review-reason': decision?.reviewReason, 'review-scope': decision?.reviewScope, 'user-requested-review': decision?.userRequestedReview, 'artifact-ref': decision?.artifactRevision,
    'needs-git-write': seat?.needsGitWrite === true,
    'exclude-account': decision?.excluded?.join(',') || undefined,
    'exclude-lane': decision?.excludedLanes?.join(',') || undefined,
    'exclude-model': (decision?.exclusions ?? []).filter(e => e.selector.startsWith('exclude-model:')).map(e => e.selector.slice('exclude-model:'.length)).join(',') || undefined,
    'exclude-reason': [...new Set((decision?.exclusions ?? []).flatMap(e => e.ref ? [e.ref] : e.suppliedRefs ?? []))].join(',') || undefined,
    'auto-check': decision?.autoCheck, 'runs-tests': decision?.runsTests, 'no-local-build': decision?.noLocalBuild,
    'no-redeem': decision?.noRedeem, 'browser-origins': defaults['browser-origins'], apps: defaults['computer-use-apps'],
    sandbox: defaults.sandbox === 'danger-full-access' ? undefined : defaults.sandbox,
    'task-dir': defaults['task-dir'] };
  for (const k of ['signing','security','defensive','adversarial','background']) flags[k] = defaults[k] || decision?.[k];
  return { args: [category, ...flagArgs(flags)], derived: true };
}
export function queueRouteContext(row, launch, now = Date.now()) {
  const defaults = launch?.defaults??{};
  const source = queueSourceArgs(row, launch);
  const effort = launchEffort(row, launch);
  const depth = Number(defaults['auto-reroute-depth'] ?? routeFlag(source.args, 'auto-reroute-depth') ?? 0);
  if (!Number.isInteger(depth) || depth < 0 || depth > 2) throw Error('Invalid saved auto-reroute-depth.');
  // A preview at the hop limit must remain readable so wait/park still work.
  // Switching checks the source depth before any cancellation.
  let args = nextRouteArgs(source.args,{account:row.account,model:row.model,effort},Math.min(depth, 1));
  for (const name of ['owner','name','cwd','task-dir']) if (defaults[name]??row[name]) args=setRouteFlag(args,name,defaults[name]??row[name]);
  // Preserve genuine retry history when acquiring the forecast. The queue
  // plan adds the current turn separately with its interruption evidence.
  const historyArgs = setRouteFlag(args, 'actual', routeFlag(source.args, 'actual'));
  const taskDir = routeFlag(historyArgs, 'task-dir');
  const briefHash = REVIEW_CATEGORIES.includes(historyArgs[0]) && taskDir ? reviewBriefHash(readBriefContract(taskDir).text) : undefined;
  const parsed = parseTaskSpec(historyArgs,{taskId:row.name??row.task,requestId:`queue-${key(row)}`,sandboxCeiling:'danger-full-access',briefHash});
  const context = acquireRoute(parsed,{root,now});
  return {...context,args,source,effort,depth};
}

export { QUEUE_NO_MOVEMENT_MIN } from './queue-patience.mjs';

const handoffDeadlineAt = queue => queue.since + QUEUE_NO_WORK_DEADLINE_MIN * 60000;
// Apply the cap on read as well as write so existing wait receipts cannot hide a deadline.
const waitUntil = (until, queue) => queue.workStarted ? until : Math.min(until, handoffDeadlineAt(queue));

export function initialQueueSwitchDue(row, queue, context) {
  if (queue.workStarted || queue.workedMinutesBefore > 0 || !queueWaiting(queue) || queueBusy(queue, context.now)) return false;
  const account = context.snapshot.accounts.find(a => a.id === row.account);
  const lane = context.snapshot.lanes.find(l => l.accountId === row.account && l.modelId === row.model);
  return queueHandoffDue(queue, context.now, !!(account && lane && dayExhaustion(account, lane, context.now)));
}

// Forecast receipts describe options only; a checked route and an accepted
// successor turn are both required before interrupting the source.
export function queueOptionPlan(context, row, queue, candidateId, decisionId, userOK = null, requireFloor = false) {
  const {snapshot} = context;
  const c = enumerateCandidates(context.task,snapshot).candidates.find(c=>c.id===candidateId);
  if (!c) throw Error('selected tuple is no longer in the current catalog');
  // Normal Astra options use the real overflow policy, including its Sol-pool checks.
  // An option preview must not invent an escalation to make a rejected tuple eligible.
  if (context.task.tier==='normal' && isAstra(c.modelId)) requireFloor=true;
  const account = candidateParts(snapshot,c).account, attemptId=`queue-choice:${decisionId}`;
  const ref = `queue:${decisionId}`, lane = `${row.account}:${row.model.toLowerCase()}`, sourceSelector = `exclude-lane:${lane}`;
  const excludedLanes = new Set([...(context.task.flags['exclude-lane'] ?? '').split(',').map(v=>v.trim()).filter(Boolean),lane]);
  const flags={...context.task.flags,'exclude-lane':[...excludedLanes].join(','),'exclude-reason':exclusionRefs([context.task.flags['exclude-reason'],ref].filter(Boolean).join(',')).join(','),
    ...(userOK?{'user-ok':userOK}:{})};
  const effort = row.effort ?? context.effort;
  const prior = context.task.previousAttempts.filter(a => !(a.thread === row.thread && a.turn === row.turn
    && !a.qualityFailure && !['failed','completed','succeeded'].includes(a.state)));
  const floor = requireFloor ? {...context.task.floor,previousAttemptIds:context.task.floor.previousAttemptIds
    .filter(id=>prior.some(a=>a.id===id) || !context.task.previousAttempts.some(a=>a.id===id))}
    : {...context.task.floor,previousAttemptIds:[]};
  const task = createTaskSpec({...context.task,flags,
    approvalRefs:userOK?[...context.task.approvalRefs,userOK]:context.task.approvalRefs,
    previousAttempts:[...(requireFloor ? prior : []),{id:attemptId,taskId:context.task.taskId,role:context.task.role,actualStatus:'KNOWN',
      actual:{accountId:row.account,modelId:row.model,effort},state:queue.workStarted?'interrupted':'cancelled-no-work',usefulWork:!!queue.workStarted,
      failureKind:'infra',cancellationEvidenceId:decisionId,rerouteReason:'queue-too-slow',queueWaitMinutes:(context.now-queue.since)/60000,
      predictedStartMin:queueRemainingWait(queue,context.now),
      ...(!queue.workStarted && strongQueueSource(snapshot.accounts.find(a=>a.id===row.account)?.kind,row.model,context.depth)
        ? {rerouteDecision:traeStrongDecision} : {})}],
    floor,
    queueOwnerChoice:{candidateId,decisionId,owner:row.owner,previousAttemptId:attemptId,midTurn:!!queue.workStarted,requireFloor,allowLowerFloor:!requireFloor && account.kind==='trae',allowFamilyChange:!requireFloor && c.family==='claude'},
    ...(!requireFloor && isAstra(c.modelId)?{selectionCause:'quality-escalation',qualityEscalation:{modelId:c.modelId,policyVersion:snapshot.policyVersion,evidenceId:decisionId}}:{})});
  const base = routePure(task,snapshot), r = base.trace?.candidates.find(r=>r.candidate.id===candidateId);
  if (!r) throw Error('selected tuple has no evaluated predicates');
  const belowTier = (task.tier === 'normal' && normalTierOverflow(task) && company(account) && companyDowngrade(c.modelId)
    && !(normalCompanyOrder(task) && c.modelId === 'gpt-5.6-sol'))
    || r.predicates.some(p => !p.ok && (p.ruleId === 'pTierFloor'
      || ['RETRY_BELOW_ACTUAL_FLOOR', 'RETRY_LIGHT_REQUIRES_SOL'].includes(p.reason?.code)));
  const failed = r.predicates.filter(p=>!p.ok), gates=failed.flatMap(p=>p.gates??(p.gate?[p.gate]:[]));
  const seat={role:task.role,task,candidate:c,estimate:r.estimate,dependsOnRoles:[],
    personalFallback:r.predicates.find(p=>p.ruleId==='pScopedApproval')?.personalFallback??null};
  const reviewGates=base.gates.filter(g=>['independent-review','review-decision'].includes(g.kind));
  const cannotServe = normalCompanyOrder(task) && company(account) && !normalCompanyCanServe(task, snapshot, r)
    && !r.estimate.scarceLowPriority && !normalQueueFallbackCandidates(task, snapshot, base.trace?.candidates ?? []).includes(c.id);
  const blocked = failed.length || cannotServe || requireFloor && (belowTier || r.estimate.stalled);
  const plan=makePlan(blocked?'blocked':'launch',task,snapshot,{trace:base.trace,rejected:base.rejected,
    ...(blocked?{primaryProposal:seat,reasons:failed.map(p=>p.reason)}:{primary:seat}),
    reviewers:base.reviewers,gates:[...gates,...reviewGates]});
  const evidence = checkExclusionEvidence(task,{now:context.now});
  // The controller already checked this queue; the notice may not have been
  // persisted yet when rendering the options for that very notice.
  const sourceExclusion = evidence.find(e => e.selector === sourceSelector);
  if (sourceExclusion) sourceExclusion.ref = ref;
  const exclusions = evidence.map(({selector,ref,suppliedRefs}) => ({selector,ref,suppliedRefs,status:ref?'verified':'warned'}));
  const view=renderPlan(plan,{...context,snapshot,exclusions,owner:row.owner,digest:loadDigest()});
  const resumedReview = REVIEW_CATEGORIES.includes(task.category) ? reviewRetrySource(task, snapshot.reviewHistory) : null;
  if (resumedReview) view.reviewResumeOf = resumedReview.auditId;
  for (const alternate of exclusionCounterfactuals(task,evidence)) {
    try { assertExclusionsJustified(routePure(alternate,snapshot),snapshot,evidence,
      argv => command([process.execPath,`${root}/scripts/route.mjs`,...argv])); }
    catch (error) {
      if (error.code !== 'EXCLUSION_UNJUSTIFIED') throw error;
      return {...view,blocked:true,executable:false,exclusionError:error.message,pick:{...view.pick,command:null}};
    }
  }
  const validation=validatePlan(plan,snapshot);
  if (plan.kind==='launch'&&!validation.ok) return {...view,blocked:true,needsUserOK:['Selected option fails current scope/review checks.'],validation};
  return {...view, belowTier, candidateAudit:candidateAudit(plan,snapshot)};
}

export const queueOptionDispatchable = (route, {allowApproval = false} = {}) => !!route
  && !route.exclusionError && !route.signing && !route.redeemFirst && !route.deferred && !route.deferUntil && !route.validation?.checks.some(p=>!p.ok)
  && (allowApproval && route.needsUserOK.length > 0 || !!route.pick?.command && !route.blocked && !route.needsUserOK.length);

export function assertQueueOptionDispatchable(route, option, stage) {
  if(queueOptionDispatchable(route)) return;
  const reasons=candidateReasons(route,{id:option.candidateId});
  const exitCode=route?.deferred||route?.deferUntil ? 9 : 8;
  throw Object.assign(Error(`${stage}: ${option.lane} ${option.effort}: ${reasons.join('; ')}`),{exitCode});
}

export function queueOptions(row,queue,launch,now=Date.now(),context=queueRouteContext(row,launch,now),decisionId='queue-preview',policy=context.snapshot.personalFallback) {
  const eligibleRows=[], automaticRows=[], options=[], diagnostics=[], groups=new Map(), healthyCurrent=new Set();
  const sourceAccount = context.snapshot.accounts.find(a => a.id === row.account);
  const sourceLane = context.snapshot.lanes.find(l => l.accountId === row.account && l.modelId === row.model);
  const sourceLow = launch?.defaults?.queueAlternative?.scarceLowPriority === true
    || lowPriorityLane(sourceAccount, sourceLane, context.now);
  const candidates = context.depth >= 2 ? [] : enumerateCandidates(context.task,context.snapshot).candidates;
  const switchDue = initialQueueSwitchDue(row, queue, context);
  const executable = queueOptionDispatchable;
  const efforts = ['low','medium','high','xhigh','max'];
  for (const c of [...candidates].sort((a,b)=>efforts.indexOf(a.effort)-efforts.indexOf(b.effort))) {
    if (c.accountId===row.account&&c.modelId===row.model) continue;
    const group=`${c.accountId}:${c.modelId}`;
    if (groups.get(group)?.strict) continue;
    let strict, route;
    try {
      strict=queueOptionPlan(context,row,queue,c.id,decisionId,null,true);
      route=executable(strict) ? strict : groups.has(group) ? null : queueOptionPlan(context,row,queue,c.id,decisionId);
    } catch(e) {diagnostics.push({account:c.accountId,model:c.modelId,effort:c.effort,eligible:false,reasons:[e.message]});continue;}
    const strictRow=strict.plan?.trace?.candidates.find(r=>r.candidate.id===c.id);
    diagnostics.push({account:c.accountId,model:c.modelId,effort:c.effort,eligible:executable(strict),
      company:company(candidateParts(context.snapshot,c).account),capacitySkip:capacitySkipReason(strictRow?.estimate),
      manualEligible:executable(route),reasons:executable(strict)?[]:candidateReasons(strict,c)});
    const r=route?.plan.trace?.candidates.find(r=>r.candidate.id===c.id);
    if (!queueOptionDispatchable(route,{allowApproval:true})) continue;
    if (!r || r.predicates.some(p=>!p.ok&&!p.gate&&!p.gates?.length)) continue;
    groups.set(group,{strict:route===strict, c, route, r, belowTier:strict.belowTier});
  }
  for (const {strict,c,route,r,belowTier} of groups.values()) {
    const {account,lane}=candidateParts(context.snapshot,c), budget=known(account.budget);
    const daily=account.quota?.find(q=>q.bucketId===c.modelId), usage=known(daily?.usage);
    const admission=r.estimate.balance?.admission;
    const quotaNote=account.kind==='trae'
      ? `${lane.mode}; high-priority ${admission?.highPriority?'yes':'no'}; load ${admission?.loadPercent??'unknown'}${admission?.loadPercent==null?'':'%'}; queue estimate ${admission?.observedStall?'observed stall':admission?.queueEstimateMin==null?'unknown':`${Math.round(admission.queueEstimateMin*10)/10} min`}; threshold ${admission?.threshold??'unknown'}; quota ${usage?`${usage.used}/${usage.limit}`:'unknown/depleted'}`
      : company(account)?`company quota ${account.fallbackUnavailable?'exhausted/restricted':'available'}`
      : `${route.pick?.approvalRef??'scoped personal approval required'}; personal quota cost; reset deadline ${budget?.deadline??'?'}h`;
    const lowPair = sourceLow && lowPriorityLane(account, lane, context.now);
    const serves = companyRowCanServe(context.snapshot, r) || r.estimate.boundedProbeQueue;
    const improvesQueue = lowPair && betterLowPriorityStart(queue, r.estimate, context.now);
    const automaticEligible = policy?.enabled && switchDue && strict && !account.fallbackUnavailable
      && (serves || improvesQueue) && route.pick?.workerArgs && (!route.secondOpinion || route.secondOpinion.company);
    if (strict) {
      const eligible = {...r,ok:true};
      eligibleRows.push(eligible);
      if (automaticEligible) automaticRows.push({ ...eligible, lowPair, serves, improvesQueue });
    }
    const rung = policyModel(c.modelId);
    if (company(account) && ['astra','sol'].includes(rung) && c.modelId === newestRelease(known(account.catalog) ?? [], rung)
      && route.plan.kind === 'launch' && !releaseUnavailable(route.plan.task, context.snapshot, c)) healthyCurrent.add(c.id);
    options.push({id:createHash('sha256').update(c.id).digest('hex').slice(0,16),type:'switch',candidateId:c.id,
      lane:c.laneId,account:c.accountId,model:c.modelId,effort:c.effort,expectedStartDelayMin:r.estimate.startDelayMin,
      candidateTrace:{candidateId:c.id,predicates:r.predicates.map(p=>({ruleId:p.ruleId,ok:p.ok,reasonCode:p.reason?.code??null}))},
      quotaNote,company:company(account),releaseFallback:previousReleaseFallback(route.plan.task,context.snapshot,c)?.text??null,approvalRef:route.pick?.approvalRef??null,needsUserApproval:route.needsUserOK.length>0,
      preferred:!!context.snapshot.personalPriority&&route.pick?.approvalRef===context.snapshot.personalPriority.userDecisionRef,
      budgetDeadlineHours:budget?.deadline??null,
      approvalKinds:route.plan.gates.filter(g=>g.state==='needsOK').map(g=>g.kind),
      approvalNotes:route.needsUserOK,context:'fresh worker with the same brief',
      ownerMayLowerFloor:account.kind==='trae'&&c.modelId!==row.model,belowTier,bestEligible:strict});
  }
  const ranked = new Map();
  const rankingTask = eligibleRows.length ? groups.values().find(g => g.strict).route.plan.task : context.task;
  const scarce = sourceLow && automaticRows.every(r => r.lowPair);
  const improved = automaticRows.filter(r => r.improvesQueue);
  const fastest = Math.min(...improved.map(r => measuredLowStart(r.estimate)));
  const autoWinner = orderCandidates(rankingTask, context.snapshot, scarce
    ? improved.filter(r => measuredLowStart(r.estimate) === fastest) : automaticRows.filter(r => r.serves)).winner;
  if (autoWinner) {
    const option = options.find(o => o.candidateId === autoWinner.candidate.id);
    option.automaticDefault = true;
    if (scarce) option.lowPriorityImprovementRequired = true;
  }
  let remaining = eligibleRows;
  while (remaining.length) {
    const {winner}=orderCandidates(rankingTask,context.snapshot,remaining);
    if (!winner) break;
    ranked.set(winner.candidate.id, ranked.size);
    remaining = remaining.filter(r => r.candidate.id !== winner.candidate.id);
  }
  const hasFallback = options.some(o => o.releaseFallback);
  function releaseRank(option) {
    if (healthyCurrent.has(option.candidateId)) return 0;
    if (option.releaseFallback) return 1;
    return option.company ? 2 : 3;
  }
  options.sort((a,b)=>(ranked.get(a.candidateId)??ranked.size)-(ranked.get(b.candidateId)??ranked.size)
    || (hasFallback ? releaseRank(a)-releaseRank(b) : 0)
    ||Number(b.preferred)-Number(a.preferred)
    ||(a.account==='trae'?0:a.account==='ttadk'?1:a.account==='claude'?3:2)-(b.account==='trae'?0:b.account==='ttadk'?1:b.account==='claude'?3:2)
    ||(a.budgetDeadlineHours??Infinity)-(b.budgetDeadlineHours??Infinity));
  options.splice(ranked.size ? options.length : 0, 0, {id:'wait',type:'wait',lane:`${row.account}:${row.model}`,model:row.model,effort:row.effort,
    expectedStartDelayMin:queue.drainPerMin>0&&Number.isFinite(queue.position)?queue.position/queue.drainPerMin:null,
    quotaNote:'keep existing queue; no new quota cost',needsUserApproval:false,context:'same thread / same turn'});
  options.push({id:'park',type:'park',lane:'park',model:row.model,effort:row.effort,
    expectedStartDelayMin:null,quotaNote:'cancel confirmed queued turn; no replacement quota cost',needsUserApproval:false,context:'same thread can resume later'});
  Object.defineProperty(options,'diagnostics',{value:context.depth>=2?[{eligible:false,reasons:['REROUTE_HOP_LIMIT']}]:diagnostics.length?diagnostics:[{eligible:false,reasons:['NO_CATALOG_ALTERNATIVE']}]});
  return options;
}

// A model-wide fresh start can be evidence when the current turn's remaining
// wait is unknown; a second unmeasured queue or a tied estimate never is.
export function betterLowPriorityStart(queue, estimate, now) {
  const elapsed = (now - queue.since) / 60_000, start = measuredLowStart(estimate);
  if (elapsed < QUEUE_NO_WORK_DEADLINE_MIN || !Number.isFinite(start)) return false;
  const remaining = queueRemainingWait(queue, now);
  return remaining === null ? estimate.basis === 'observed-start' && start < elapsed || estimate.basis === 'ready' && start === 0
    : start < remaining;
}

export function automaticQueueOption(row,queue,launch,context,noticeId,policy) {
  return queueOptions(row,queue,launch,context.now,context,noticeId,policy).find(o=>o.automaticDefault) ?? null;
}

function noticeTiming(state, queue, now, policy) {
  // Mid-turn reminders track paused work, not position movement.
  const stalled = queue.workStarted ? now-queue.since >= QUEUE_NO_MOVEMENT_MIN*60000 : queueHasNotMoved(queue,now);
  if (state?.since !== queue.since) return { due: !queue.workStarted || stalled, stalled };
  if (state.choice || state.choiceExecutedAt || !['waiting','ended'].includes(state.status)) return { due: false };
  if (state.retryAt > now) return { due: false, stalled }; // Reminders cannot shorten a failed-attempt backoff.
  const wait = state.status === 'waiting' && state.explicitWait
    ? {...state.explicitWait,until:waitUntil(state.explicitWait.until,queue)} : null;
  const snoozed = wait && now < wait.until;
  const resetPassed = snoozed && wait.resetAt != null && now >= wait.resetAt && !wait.resetReported;
  const deadlineAt = handoffDeadlineAt(queue);
  const deadline = state.status === 'waiting' && !queue.workStarted
    && now >= deadlineAt && state.lastNoticeAt < deadlineAt;
  const reminder = deadline || (!wait && stalled || state.status === 'ended')
    && now-state.lastNoticeAt >= (policy.queueReminderMinutes??10)*60000;
  const retry = state.retryAt != null && now >= state.retryAt;
  return { wait, snoozed, resetPassed, stalled, reminder, deadline, retry, due: retry || state.pendingNotice || resetPassed
    || !!wait && !snoozed || reminder || state.status === 'waiting' && now >= (state.nextOptionCheckAt ?? 0) };
}

export function queueNoticeDue(row, queue, now, policy) {
  return !!policy?.enabled && queueWaiting(queue) && Number.isFinite(queue.since) && now >= queue.since
    && !queueBusy(queue, now) && noticeTiming(readQueueDecision(row), queue, now, policy).due;
}

export function notifyQueueOwner(row,queue,launch,{now=Date.now(),policy=queuePolicy(now),emit=appendEvent,context,validate,confirmBeforeAction=false}={}) {
  if (!queueNoticeDue(row,queue,now,policy)) return null;
  if (row.effort == null) row = { ...row, effort: launchEffort(row, launch) };
  const file=queueDecisionFile(row),old=read(file),same=old?.since===queue.since;
  const {due,wait,snoozed,resetPassed,stalled,reminder,deadline,retry}=noticeTiming(old,queue,now,policy);
  if (!due) return null;
  const renewing = same && old.status === 'ended';
  const noticeId=same&&!renewing?old.noticeId:randomUUID();
  let options, autoOption=null, optionError=null, switchDue=false;
  try {
    context??=queueRouteContext(row,launch,now);
    // Callers may supply a snapshot from an earlier poll. Use the live notice clock.
    context={...context,now};
    switchDue=initialQueueSwitchDue(row,queue,context);
    if (!same && !switchDue && now-queue.since<QUEUE_NO_MOVEMENT_MIN*60000) return null;
    options=queueOptions(row,queue,launch,now,context,noticeId,policy);
    if (switchDue && policy.queueAutoChoiceAfterNotices>0)
      autoOption=options.find(o=>o.automaticDefault) ?? null;
  }
  catch(e) { if (!same && now-queue.since<QUEUE_NO_MOVEMENT_MIN*60000) return null; optionError=e.message; options=[{id:'wait',type:'wait',lane:`${row.account}:${row.model}`,model:row.model,effort:row.effort,
    expectedStartDelayMin:null,quotaNote:'saved route unavailable; recover before switching',needsUserApproval:false,context:'same thread / same turn'},
    {id:'park',type:'park',lane:'park',model:row.model,effort:row.effort,expectedStartDelayMin:null,
      quotaNote:'cancel confirmed queued turn; no replacement quota cost',needsUserApproval:false,context:'same thread can resume later'}]; }
  for (const o of options) {
    o.interruptionNote = o.type === 'wait' ? 'keep the same in-flight turn; steer messages are delivered only when it runs'
      : queue.workStarted ? 'interrupt the in-flight turn only with no tool call running; uncommitted file changes remain in the worktree for the next worker'
      : o.type === 'switch' ? 'confirm replacement dispatch before interrupting the queued source' : 'confirm queued no-work cancellation before parking';
    if(options.some(o=>o.type==='switch'&&!o.needsUserApproval))o.command=command([process.execPath,`${root}/scripts/codex-worker.mjs`,'--account',row.account,'queue-choice',
      '--thread',row.thread,'--turn',row.turn,'--owner',row.owner,'--notice',noticeId,'--option',o.id]);
    if(o.needsUserApproval&&o.type==='switch')o.approvalCommand=command([process.execPath,`${root}/scripts/approval.mjs`,'add',
      '--account',o.account,'--ref','<actual user decision reference>','--until','<approval expiry ISO>',
      '--queue-source',row.account,'--queue-thread',row.thread,'--queue-turn',row.turn,'--queue-notice',noticeId,'--queue-option',o.id,
      ...(o.approvalKinds.includes('astra')?['--astra']:[]),...(o.approvalKinds.includes('max-effort')?['--max']:[]),
      ...(o.approvalKinds.includes('fable')?['--fable']:[]),'--',...(context?.source ?? queueSourceArgs(row,launch)).args]);
  }
  return withLock(file,()=>{
    const current=read(file);
    if (current?.noticeId !== old?.noticeId || current?.status !== old?.status
      || current?.lastNoticeAt !== old?.lastNoticeAt || current?.explicitWait?.at !== old?.explicitWait?.at
      || current?.noticeCount !== old?.noticeCount || current?.pendingNotice !== old?.pendingNotice
      || !noticeTiming(current,queue,now,policy).due || validate && !validate()) return null;
    const optionIds = options.filter(o => o.type === 'switch' && !o.needsUserApproval).map(o => o.id).sort();
    const laneUnavailable = context?.snapshot.lanes.find(l => l.accountId === row.account && l.modelId === row.model)?.selectable === false
      || context?.snapshot.accounts.find(a => a.id === row.account)?.fallbackUnavailable === true;
    const optionsChanged = same && (old.options?.[0]?.id !== options[0].id
      || !!old.optionIds && JSON.stringify(optionIds) !== JSON.stringify(old.optionIds));
    const laneChanged = same && old.laneUnavailable !== undefined && laneUnavailable !== old.laneUnavailable;
    const automaticChanged = old?.autoOption?.id !== autoOption?.id;
    const material = !same || renewing || !!old.pendingNotice || retry || resetPassed || !!wait && !snoozed
      || automaticChanged || optionsChanged || laneChanged || deadline || reminder && stalled && !old.stallAnnounced;
    const nextOptionCheckAt = now + Math.min(1, policy.queueReminderMinutes ?? 10) * 60000;
    if (!material && (snoozed || !reminder)) {
      writeJson(file,{...current,nextOptionCheckAt,...(!stalled ? {stallAnnounced:false} : {})});
      return null;
    }
    const account = context?.snapshot.accounts.find(a => a.id === row.account);
    const bucket = account?.quota.find(q => q.bucketId === row.model);
    const resetAt = known(bucket?.usage)?.resetsAt ?? known(bucket?.partialReset) ?? known(account?.denialResetAt);
    const reminderText = wait ? snoozed ? ' You chose to wait; queue options or the reset changed.' : ' Your wait period expired.'
      : ' Your queue decision is still pending.';
    const confirmation = confirmBeforeAction ? ' Confirm live turn status before interrupting.' : '';
    const count=same?(old.pendingNotice&&!renewing?old.noticeCount:(old.noticeCount??1)+1):1;
    const skippedLanes=new Map();
    if (switchDue) {
      const remaining=queueRemainingWait(queue,now);
      skippedLanes.set(`${row.account}:${row.model}`,now>=handoffDeadlineAt(queue)
        ? `${QUEUE_NO_WORK_DEADLINE_MIN} min without work`
        : remaining>QUEUE_NO_WORK_DEADLINE_MIN ? `measured remaining wait exceeds ${QUEUE_NO_WORK_DEADLINE_MIN} min`
        : stalled ? `no queue movement for ${QUEUE_NO_MOVEMENT_MIN} min` : 'priority quota exhausted with unconfirmed start');
    }
    const byLane=new Map();
    for (const d of options.diagnostics??[]) {
      if (!d.company) continue;
      const lane=`${d.account}:${d.model}`;
      const rows=byLane.get(lane)??[];
      rows.push(d);byLane.set(lane,rows);
    }
    for (const [lane,rows] of byLane) {
      if (rows.some(d=>d.eligible&&!d.capacitySkip)) continue;
      skippedLanes.set(lane,rows.find(d=>d.capacitySkip)?.capacitySkip??rows.at(-1).reasons.join(', '));
    }
    const skippedText=[...skippedLanes].map(([lane,reason])=>`\nSkipped ${lane}: ${reason}.`).join('');
    const text=`queue-stalled: ${count===2?'SECOND NOTICE; ':count>2?`NOTICE ${count}; `:''}task=${row.name??row.task} thread=${row.thread} turn=${row.turn} owner=${row.owner} lane=${row.account}:${row.model} model=${row.model} effort=${row.effort}; queued ${((now-queue.since)/60000).toFixed(1)} min position=${queue.position??'?'} drain=${queue.drainPerMin??'?'} /min. You can choose how to proceed.${count>1?reminderText:''}${confirmation}${context?.source?.derived?' Switch options derived from saved launch metadata (category, project and actual effort).':''}${optionError?` Options incomplete: ${optionError}.`:''}\n`
      +options.map(o=>`${o.id}: ${o.lane} ${o.model}/${o.effort}; start=${o.expectedStartDelayMin??'?'} min; ${o.quotaNote}; ${o.belowTier?'below tier; explicit choice only; ':''}${o.releaseFallback?`${o.releaseFallback}; `:''}${o.context}; ${o.interruptionNote}; user approval=${o.needsUserApproval?'required':'no'}; ${o.command??''}${o.approvalCommand?`; after user approval: ${o.approvalCommand}; append --user-ok <returned approval id> to the choice command`:''}`).join('\n')+skippedText;
    const optionKinds = same && !renewing ? {...old.optionKinds} : {};
    for (const option of [...(same && !renewing ? old.options : []), ...options])
      optionKinds[option.id] = option.type === 'switch' ? (option.company ? 'company' : 'personal') : option.type;
    const prepared={autoOption,resetAt,nextOptionCheckAt,optionIds,laneUnavailable,
      optionDiagnostics:options.diagnostics??[],choiceResults:old?.choiceResults,choiceResultEvents:old?.choiceResultEvents,
      retryNoticeIds:same ? [...new Set([...(old.retryNoticeIds??[]),...(old.failedNoticeId?[old.failedNoticeId]:[])])].slice(-8) : [],
      autoFailures:same ? old.autoFailures : 0, stallAnnounced:!!stalled,
      explicitWait:snoozed ? {...wait,optionIds:[...new Set([...wait.optionIds,...optionIds])],resetReported:wait.resetReported || resetPassed} : null,optionKinds,row,since:queue.since,queue,launch,options,noticeId,noticeCount:count,lastNoticeAt:now,status:'waiting',pendingNotice:true};
    // Commands are usable when the event becomes visible. A crash before emit
    // leaves a pending notice to retry, rather than an acknowledged silent wait.
    writeJson(file,prepared);
    const phase=queue.workStarted?'mid-turn':'initial-queue';
    const workedMinutesBefore=Number.isFinite(queue.workedMinutesBefore)?queue.workedMinutesBefore:null;
    const queuedMinutes=Math.max(0,(now-queue.since)/60000);
    const choiceCommand=options.some(o=>o.type==='switch'&&o.bestEligible&&!o.needsUserApproval)?command([process.execPath,`${root}/scripts/codex-worker.mjs`,'queue-choice','--notice',noticeId,'--best','--owner',row.owner]):null;
    const work = queue.workStarted ? ` Mid-turn after ${workedMinutesBefore==null?'unknown':workedMinutesBefore.toFixed(1)} min of work.` : '';
    const label=queueHasNotMoved(queue,now)?'queue-stalled':'queue-waiting';
    const summary=`${label} notice ${count} for ${String(row.name??row.task).slice(0,80)} at ${row.account}/${row.model}; ${queuedMinutes.toFixed(1)} min queued.${work}${count>1?reminderText:''}${confirmation}`;
    const event=emit({...row,event:'message',kind:label,severity:'risk',wake:material && !(retry && (old.autoFailures??0)>0) || !!queue.workStarted && reminder,verifyQueueNotice:!!validate,
      choiceCommand,summary,text:`${choiceCommand?choiceCommand+'\n':'no eligible alternative at the current floor; the turn stays queued. Keep waiting, review candidate exclusions/approvals, or explicitly park after checking no work.\n'}phase=${phase}; worked before queue=${workedMinutesBefore??'?'} min; ${text}`,optionDiagnostics:prepared.optionDiagnostics,skippedLanes:Object.fromEntries(skippedLanes),options,noticeId,noticeCount:count,
      phase,workedMinutesBefore,queuedMinutes,
      queueEpisode:JSON.stringify([row.account,row.thread,row.turn]),queueSince:queue.since,queuePosition:queue.position??null,
      drainPerMin:queue.drainPerMin??null});
    if(event) writeJson(file,{...prepared,pendingNotice:false});
    return event;
  });
}

export function noticeRow(noticeId, owner) {
  if (!owner) throw Error('queue-choice needs the owner session in ORCHESTRATOR_OWNER or --owner');
  if (typeof noticeId !== 'string' || !noticeId) throw Error('queue-choice needs a notice id');
  const dir=path.join(rulesShared(),'queue-decisions');
  let names;try{names=fs.readdirSync(dir);}catch(e){if(e.code!=='ENOENT')throw e;names=[];}
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const state=read(path.join(dir,name));
    if(state?.noticeId!==noticeId && !state?.retryNoticeIds?.includes(noticeId))continue;
    if(state.row?.owner!==owner)throw rejectChoice('wrongOwner','wrong owner: notice is owned by another orchestrator');
    return state.row;
  }
  throw rejectChoice('stale',`stale notice: ${noticeId} is not recorded in ${dir}; use the command from the current notice`);
}

function choiceRecovery(state, requested, status, {manual=false}={}) {
  const {row, launch, noticeId}=state;
  const retryCommand=status==='waiting' && requested ? command([process.execPath,`${root}/scripts/codex-worker.mjs`,
    'queue-choice','--notice',noticeId,'--owner',row.owner,...(requested==='best'?['--best']:['--option',requested])]) : undefined;
  try {
    const defaults=launch?.defaults??{};
    let args=queueSourceArgs(row,launch).args;
    for(const flag of ['auto-reroute-depth','fresh','dry','table','json']) args=setRouteFlag(args,flag,null);
    for(const flag of ['cwd','name','owner','project','task-dir']) {
      const value=defaults[flag]??routeFlag(args,flag)??row[flag]??(flag==='task-dir'&&defaults.brief?path.dirname(defaults.brief):null);
      if(value) args=setRouteFlag(args,flag,value);
    }
    if (manual) {
      const interruptCommand=command([process.execPath,`${root}/scripts/codex-worker.mjs`,'--account',row.account,
        'interrupt','--thread',row.thread,'--turn',row.turn,'--owner',row.owner]);
      const recovery = `import fs from 'node:fs';
import {queueSourceArgs} from ${JSON.stringify(new URL('./queue-decision.mjs',import.meta.url).href)};
import {readQueueCutoverTurn,readQueueCutover} from ${JSON.stringify(new URL('./queue-cutover.mjs',import.meta.url).href)};
import {queueParkRelaunch,turnHasRunningTools} from ${JSON.stringify(new URL('./worker-reroute.mjs',import.meta.url).href)};
const s=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));
if(s.noticeId!==process.argv[2]&&!s.retryNoticeIds?.includes(process.argv[2]))throw Error('queue episode changed; use its current notice');
if(['selected','parked'].includes(s.status)||s.choice)throw Error('a choice is applied or pending; follow its receipt');
const cutoverId=process.argv[3];
if(cutoverId){const c=readQueueCutover(s.row.owner,cutoverId);if(!c||c.starting&&!c.successor)throw Error('successor dispatch is unconfirmed');
if(c.successor){const next=await readQueueCutoverTurn(c.successor);if(!['interrupted','cancelled','failed','completed'].includes(next?.status))throw Error('successor must be terminal before relaunch');
if(next.status==='completed')throw Error('collect the completed successor result before considering more work');}}
const turn=await readQueueCutoverTurn(s.row);
if(!['interrupted','cancelled'].includes(turn?.status)||!Array.isArray(turn.items)||turnHasRunningTools(turn))throw Error('source interruption and tool state must be confirmed; collect a completed source result');
const d=s.launch?.defaults??{},args=queueSourceArgs(s.row,s.launch).args;
console.log(await queueParkRelaunch({args,depth:Math.min(Number(d['auto-reroute-depth']??0),1),turn,
from:{account:s.row.account,model:s.row.model,effort:s.row.effort,threadId:s.row.thread,turnId:s.row.turn,
workStarted:!!s.queue.workStarted,cancellationResult:s.queue.workStarted?'confirmed-interrupted':'confirmed-interrupted-no-work'},
opts:{...d,owner:s.row.owner,name:s.row.name},prompt:'Read '+(d.brief??'the original task brief')+' and follow it; continue the existing work.',
recordName:'queue-choice-recovery.'+s.noticeId+'.json'}));`;
      return {retryCommand,interruptCommand,relaunchCommand:command([process.execPath,'--input-type=module','-e',recovery,
        queueDecisionFile(row),noticeId,state.choiceCutoverId??'']),
        relaunchInstructions:'Manual fallback: run interruptCommand for the exact source turn. After it succeeds, run relaunchCommand to verify source/successor readback and print the route.mjs command with --exclude-lane, preserved history and a handoff; run that printed command only if the task still needs work.'};
    }
    return {retryCommand,relaunchCommand:command([process.execPath,`${root}/scripts/route.mjs`,...setRouteFlag(args,'worker',true)]),
      relaunchInstructions:'Only if the task still needs work and every involved turn is confirmed terminal, run relaunchCommand to get a fresh, checked launch command.'};
  } catch {
    // A legacy notice without any recoverable routing scope cannot safely relaunch.
    return {retryCommand};
  }
}

export function queueChoiceRecovery(row, noticeId, requested) {
  const state=read(queueDecisionFile(row));
  if(state && state.noticeId===noticeId && state.row?.owner===row.owner) return choiceRecovery(state,requested,state.status);
  return {};
}

export const choiceRecoveryText = ({retryCommand,interruptCommand,relaunchCommand,relaunchInstructions}) =>
  (retryCommand ? `\nRetry against this notice after resolving the refusal:\n${retryCommand}` : '')
  + (interruptCommand ? `\nInterrupt the exact source turn:\n${interruptCommand}` : '')
  + (relaunchCommand ? `\n${relaunchInstructions}\n${relaunchCommand}` : '');

const matchesChoice = (choice, requested) => requested===choice.option?.id || requested===choice.requestedOptionId
  || requested==='best' && choice.decidedBy==='auto';
const alreadyApplied = (choice, requested, status) => matchesChoice(choice,requested)
  ? {exitCode:0,applied:true,pending:false,option:choice.option,status,successorThread:choice.successorThread,relaunchCommand:choice.relaunchCommand,reason:'this notice already applied the requested choice'}
  : {exitCode:2,applied:false,pending:false,option:choice.option,status,
    reason:`different choice already applied: ${choice.option?.lane??choice.option?.id}`};

const pendingReceipt = (row, choiceId) => {
  const resultFile=queueDecisionFile(row);
  const script="const s=JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8')); console.log(JSON.stringify(s.choiceResults?.[process.argv[2]]??{pending:true,status:s.status}));";
  return {resultFile,resultCommand:[process.execPath,'-e',script,resultFile,choiceId].map(shellQuote).join(' '),
    resultInstructions:`The final choice result will be written to ${resultFile}; run resultCommand to read it.`};
};

function existingQueueChoice(state, row, noticeId, requested) {
  if (state?.noticeId!==noticeId || state.row.owner!==row.owner) return null;
  if (['selected','parked'].includes(state.status) && state.decision) return alreadyApplied(state.decision,requested,state.status);
  if (state.choice) return {
    exitCode:QUEUE_CHOICE_PENDING,applied:false,pending:true,option:state.choice.option,choiceId:state.choice.id,
    ...pendingReceipt(row,state.choice.id),
    reason:`${state.choice.decidedBy==='auto'?'automatic':'owner'} choice is already recorded; following its result` };
  return null;
}

// Only reclaim before acceptance. A durable cutover with two exact turns is
// owned by reconciliation, not by the next queue-choice caller.
export function recoverQueueChoice(row,lockOptions,{checkUnclaimedAt}={}) {
  const file=queueDecisionFile(row);
  const orphaned = state => {
    if (!state?.choice || row.owner && state.row.owner!==row.owner) return false;
    if (state.status==='choosing')
      return !(state.choiceProcess ? sameProcessIdentity(state.choiceProcess) : processAlive(state.choicePid));
    if (state.status!=='waiting' || !(checkUnclaimedAt-state.choice.at>=60000)
      || state.row.pid>0 && processAlive(state.row.pid)) return false;
    // Give a detached follower time to register. Its public context may be
    // newer than the notice, especially if it has not claimed the choice yet.
    const follower=workerContext(row.account,row.thread,true);
    return !(follower?.owner===state.row.owner && (!follower.turn || follower.turn===row.turn)
      && follower.pid>0 && processAlive(follower.pid));
  };
  const before=read(file);
  if (!orphaned(before)) return before;
  return withLock(file,()=>{
    const state=read(file);
    if (!orphaned(state)) return state;
    const cutover=state.choiceCutoverId && readQueueCutover(state.row.owner,state.choiceCutoverId);
    if (cutover && cutover.status!=='rolled-back' && (cutover.successor || cutover.starting || cutover.status==='blocked')) return state;
    const result={exitCode:7,applied:false,pending:false,reason:state.status==='waiting'
      ? 'no live follower remained to apply the choice; no replacement dispatched, choose again'
      : 'choice controller exited before replacement acceptance; source retained, choose again',
      ...choiceRecovery(state,state.choice.requestedOptionId,'waiting')};
    const choiceResults=state.choice?.id ? {...state.choiceResults,[state.choice.id]:result} : state.choiceResults;
    const next={...state,status:'waiting',choice:null,choicePid:null,choiceProcess:null,choiceCutoverId:null,choiceResults,
      choiceResultEvents:recordChoiceResultEvent(state,state.choice,result)};
    writeJson(file,next);return next;
  },lockOptions);
}

export function linkQueueChoiceCutover(row,choiceId,cutoverId) {
  const file=queueDecisionFile(row);
  withLock(file,()=>{
    const state=read(file);
    if(state?.status!=='choosing'||state.choice?.id!==choiceId||state.choicePid!==process.pid)
      throw Error('queue choice no longer owns the cutover');
    writeJson(file,{...state,choiceCutoverId:cutoverId});
  });
}

export function requestQueueChoice(row,noticeId,optionId,userOK=null,now=Date.now(),{deferSwitchValidation=false}={}) {
  const policy = queuePolicy(now);
  if(!policy?.enabled)throw Error('queue notice policy is disabled; reconcile with legacy controls');
  const lockOptions=deferSwitchValidation?{timeoutMs:1000}:undefined;
  const file=queueDecisionFile(row);let state=recoverQueueChoice(row,lockOptions);
  if(state?.noticeId!==noticeId && state?.retryNoticeIds?.includes(noticeId)) noticeId=state.noticeId;
   if(!state||state.noticeId!==noticeId)throw rejectChoice('stale','stale notice: it was removed or superseded by a newer queue episode');
  if(state.row?.owner!==row.owner)throw rejectChoice('wrongOwner','wrong owner: notice is owned by another orchestrator');
  if(state.status==='ended') {
    const queue=readQueue(queueHome(row),row.thread);
    // A follower can stop observing while this exact no-work turn remains queued.
    // Reattachment still checks the hub before applying any interruption.
    if(queueWaiting(queue)&&sameQueueEpisode(queue,row,state.since)&&!queue.workStarted) {
      state=withLock(file,()=>{const latest=read(file);if(latest?.noticeId!==noticeId||latest.status!=='ended')return latest;
        const next={...latest,status:'waiting'};writeJson(file,next);return next;},lockOptions);
    } else throw rejectChoice('ended','ended notice: the source is no longer queued in this episode');
  }
  const existing=existingQueueChoice(state,row,noticeId,optionId);if(existing)return existing;
  if(state.status!=='waiting')throw rejectChoice('ended',`notice is ${state.status}; no new choice was applied`);
  let option=state.options.find(o=>o.id===optionId);
  const kind=state.optionKinds?.[optionId];
  if(!option && optionId!=='best' && !kind) throw Error('unknown queue option');
  const home=queueHome(row), current=readQueue(home,row.thread);
  const compatible = queue => sameQueueEpisode(queue,row,state.since)
    && (queueWaiting(queue) || queue.state === 'tool-active' && !queue.reporting && !queue.completing);
  if(!compatible(current)) throw rejectChoice('stale','stale notice: source turn is no longer in this queue episode');
  let context;
  const best = optionId === 'best';
  if (deferSwitchValidation && (best || option?.type === 'switch' || !option)) {
    if (Number(state.launch?.defaults?.['auto-reroute-depth']) >= 2)
      return {exitCode:10,applied:false,pending:false,reasonCode:'hopLimit',reason:'at most two reroute hops; original queue retained'};
    if (best) option=state.options.find(o=>o.type==='switch'&&o.bestEligible&&!o.needsUserApproval);
    if (!option) return {exitCode:QUEUE_CHOICE_REJECTION.noEligible,applied:false,pending:false,reasonCode:'noEligible',
      reason:best?'no eligible alternative in the current notice; the turn stays queued':'requested replacement is no longer offered; no substitute was selected',
      optionDiagnostics:state.optionDiagnostics,currentOptions:state.options,availableActions:retainedActions};
    if (option.needsUserApproval&&!userOK) return {exitCode:8,applied:false,pending:false,option,
      reason:'selected option requires approval; queue retained',route:{needsUserOK:option.approvalNotes}};
  } else if (best || option?.type === 'switch' || !option) {
    context=queueRouteContext(state.row,state.launch,now);
    const options=queueOptions(state.row,current,state.launch,now,context,noticeId);
    const currentOptions=options.map(o=>({...o,command:command([process.execPath,`${root}/scripts/codex-worker.mjs`,'queue-choice','--notice',noticeId,'--option',o.id,'--owner',row.owner])}));
    if (context.depth >= 2) {
      let fresh=context.source.args;
      for(const key of ['auto-reroute-depth','actual','fresh','dry','table','json']) fresh=setRouteFlag(fresh,key,null);
      return {exitCode:10,applied:false,pending:false,reasonCode:'hopLimit',reason:'at most two reroute hops; original queue retained',currentOptions,
        availableActions:[...currentOptions.filter(o=>o.id==='wait'||o.id==='park').map(o=>({action:o.id,command:o.command})),
          {action:'fresh routed launch after the current turn ends',command:command([process.execPath,`${root}/scripts/route.mjs`,...fresh,'--worker'])}]};
    }
    option=best ? options.find(o=>o.type==='switch'&&o.bestEligible&&!o.needsUserApproval) : options.find(o=>o.id===optionId);
    if(!option)return {exitCode:QUEUE_CHOICE_REJECTION.noEligible,applied:false,pending:false,reasonCode:'noEligible',
      reason:best?'no eligible alternative; the turn stays queued':'requested replacement is no longer eligible; no substitute was selected',
      optionDiagnostics:options.diagnostics,availableActions:retainedActions,currentOptions};
  }
  let route=null;
  if(option.type==='switch' && !deferSwitchValidation) {
    route=queueOptionPlan(context,state.row,current,option.candidateId,noticeId,option.id===optionId?userOK:null,option.bestEligible);
    if(route.blocked||route.needsUserOK.length||!route.pick?.command) return {exitCode:8,applied:false,pending:false,reason:'selected option requires approval or is unavailable; queue retained',route,option,optionDiagnostics:[{account:option.account,model:option.model,effort:option.effort,eligible:false,reasons:candidateReasons(route,{id:option.candidateId})}]};
  }
  return withLock(file,()=>{
    const latest=read(file);
    const existing=existingQueueChoice(latest,row,noticeId,optionId);if(existing)return existing;
    if(latest?.noticeId!==noticeId||latest.status!=='waiting') throw Error('notice is no longer waiting; no new choice applied');
    const fresh=readQueue(home,row.thread);
    if(!compatible(fresh)) throw Error('source turn is no longer in this queue episode');
    const explicitWait = option.type === 'wait' ? { at:now, until:waitUntil(now + policy.queueWaitSnoozeMinutes * 60000,fresh),
      optionIds:latest.optionIds ?? [], resetAt:latest.resetAt > now ? latest.resetAt : null } : null;
    const busy = !queueWaiting(fresh) || queueBusy(fresh, now);
    const choiceId = explicitWait ? null : randomUUID();
    writeJson(file,{...latest,explicitWait,nextOptionCheckAt:now,retryAt:null,autoOption:null,choice:explicitWait ? null : {
      id:choiceId,optionId:option.id,option,requestedOptionId:optionId,userOK:option.id===optionId?userOK:null,at:now,owner:row.owner,deferred:busy }});
    return explicitWait ? {exitCode:0,option,applied:true,pending:false,
      ...(best ? {reason:'no runnable replacement meets the task quality floor; keeping the existing queue'} : {})} : {
      exitCode:QUEUE_CHOICE_PENDING,option,choiceId,applied:false,pending:true,busy,
      ...pendingReceipt(row,choiceId),
      reason:busy?'recorded; waiting for tool activity to end and a model queue observation':'pending; will apply when the replacement is accepted and the source is rechecked' };

  },lockOptions);
}
export const pendingQueueChoice = row => {const state=read(queueDecisionFile(row));return state?.status==='waiting'&&state.choice?state:null;};
export function claimQueueChoice(row, {policy, since, now=Date.now()}={}) {
  const file=queueDecisionFile(row);if(!fs.existsSync(file))return null;
  recoverQueueChoice(row);
  return withLock(file,()=>{
    const state=read(file);
    if(state?.status!=='waiting' || state.row.owner!==row.owner || since!==undefined && state.since!==since || policy && !policy.enabled) return null;
    if (state.queue?.workStarted && (!state.choice || state.choice.decidedBy === 'auto')) return null;
    if(!state.choice) {
      const threshold=policy?.queueAutoChoiceAfterNotices;
      if(!policy?.enabled || !(threshold>0) || state.pendingNotice || state.retryAt != null
        || state.since!==since || state.lastAutoNotice===state.noticeCount || state.queue?.workedMinutesBefore>0
        || queueBusy(state.queue,now)) return null;
      const option=state.autoOption;
      if(!option?.company || option.needsUserApproval) return null;
      state.lastAutoNotice=state.noticeCount;
      state.choice={id:randomUUID(),option,optionId:option.id,decidedBy:'auto',owner:row.owner,at:now};
    }
    writeJson(file,{...state,row:{...state.row,...row},status:'choosing',choicePid:process.pid,choiceProcess:processIdentity(process.pid)});return state;
  });
}
export function deferQueueChoice(row, choice) {
  const file=queueDecisionFile(row);
  return withLock(file,()=>{
    const state=read(file);
    if(state?.status!=='choosing' || !state.choice || state.choice.id!==choice.id || state.choicePid!==process.pid) return;
    if(choice.decidedBy==='auto') writeJson(file,{...state,status:'waiting',choice:null,choicePid:null,choiceProcess:null,choiceCutoverId:null});
    else writeJson(file,{...state,status:'waiting',choice:{...state.choice,deferred:true},choicePid:null,choiceProcess:null,choiceCutoverId:null});
  });
}

export function queueChoiceResult(row, choiceId, requested) {
  const state=recoverQueueChoice(row), result=state?.choiceResults?.[choiceId];
  if (result?.applied && requested && state.decision?.id===choiceId) return alreadyApplied(state.decision,requested,state.status);
  return result ?? (state?.choice?.id===choiceId && state.choice.deferred ? {
    exitCode:QUEUE_CHOICE_PENDING,applied:false,pending:true,
    ...pendingReceipt(row,choiceId),
    reason:'recorded; waiting for tool activity to end and a model queue observation' } : null);
}

const recordChoiceResultEvent = (state, choice, result) => choice?.id && choice.option?.type==='switch' && choice.decidedBy!=='auto'
  ? {...state.choiceResultEvents,[choice.id]:{noticeId:state.noticeId,result}} : state.choiceResultEvents;

function publishQueueChoiceEvents(file, state=read(file)) {
  const ids=[];
  for (const [choiceId,{noticeId,result}] of Object.entries(state?.choiceResultEvents??{})) {
    const {row}=state, task=row.name??row.task;
    const event=appendWorkerAlert({...row,event:'message',kind:result.applied?'queue-choice-applied':'queue-choice-failed',
      severity:result.applied?'info':'risk',wake:true,choiceId,noticeId,
      text:result.applied
        ? `Queue choice applied: task=${task} source=${row.thread}/${row.turn}; replacement ${result.option?.lane??'selected'} thread=${result.successorThread??'unknown'} (choice ${choiceId}).`
        : `Queue choice not applied: ${result.reason}; task=${task} thread=${row.thread} (choice ${choiceId}).${choiceRecoveryText(result)}`},
    `queue-choice-result:${choiceId}`);
    if (event) ids.push(choiceId);
  }
  if (!ids.length) return;
  withLock(file,()=>{
    const latest=read(file);
    if (!latest) return;
    const pending={...latest.choiceResultEvents};
    for (const id of ids) delete pending[id];
    writeJson(file,{...latest,choiceResultEvents:Object.keys(pending).length?pending:undefined});
  });
}

export function flushQueueChoiceEvents(owner,now=Date.now()) {
  const dir=path.join(rulesShared(),'queue-decisions');
  let names;
  try {names=fs.readdirSync(dir);} catch(e) {if(e.code!=='ENOENT')throw e;return;}
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file=path.join(dir,name);let state=read(file);
    if (state?.row?.owner!==owner) continue;
    try {
      if (state.choice?.option?.type==='switch' && state.choice.decidedBy!=='auto')
        state=recoverQueueChoice(state.row,{timeoutMs:100},{checkUnclaimedAt:now});
      if (state?.choiceResultEvents) publishQueueChoiceEvents(file,state);
    } catch { /* Retain the choice or outbox for the next poll. */ }
  }
}

export function settleQueueChoice(row,status,now=Date.now(),selected,failure,{choiceId,successorThread,relaunchCommand}={}) {
  const file=queueDecisionFile(row); if(!fs.existsSync(file))return;
  const settled=withLock(file,()=>{
    const s=read(file);
    if(!s || (choiceId && (s.status!=='choosing'||s.choice?.id!==choiceId))
      || (!choiceId && status==='ended' && s.status!=='waiting') || ['selected','parked'].includes(s.status)) return null;
    const applied=['selected','parked'].includes(status), choice=s.choice;
    const cutover=s.choiceCutoverId&&readQueueCutover(s.row.owner,s.choiceCutoverId);
    const unresolved=cutover&&!['rolled-back','committed'].includes(cutover.status)
      && (cutover.successor||cutover.starting||cutover.sourceInterruptOutstanding);
    if(!applied&&failure&&unresolved)status='blocked';
    const result=applied ? {exitCode:0,applied:true,pending:false,option:selected??choice?.option,status,successorThread,relaunchCommand} : {
      exitCode:failure?.exitCode??7,applied:false,pending:false,reason:failure?.reason??'source turn left the queue; no choice was applied',
      ...(choice ? choiceRecovery(s,choice.requestedOptionId,status,{manual:failure?.code==='QUEUE_CONTROL_TIMEOUT'}) : {}) };
    const choiceResults=choice?.id ? Object.fromEntries(Object.entries({...s.choiceResults,[choice.id]:result}).slice(-8)) : s.choiceResults;
    const autoFailures=(s.autoFailures??0)+(status==='waiting' && failure && choice?.decidedBy==='auto'?1:0);
    const retryAt = status==='waiting' && failure ? now + queueRetryDelayMs(autoFailures) : null;
    const choiceResultEvents=recordChoiceResultEvent(s,choice,result);
    writeJson(file,{...s,status,lastNoticeAt:now,nextOptionCheckAt:retryAt??s.nextOptionCheckAt,retryAt,autoFailures,choice:null,choicePid:null,choiceProcess:null,choiceCutoverId:unresolved?s.choiceCutoverId:null,choiceResults,choiceResultEvents,
      failedNoticeId:failure&&choice?s.noticeId:s.failedNoticeId,
      ...(applied?{choiceExecutedAt:now,decision:selected?{...choice,option:selected,optionId:selected.id,successorThread,relaunchCommand}:{...choice,successorThread,relaunchCommand}}:{})});
    return choice ? {choice,result,row:s.row,queuedEvent:!!choiceResultEvents?.[choice.id],noticeId:s.noticeId} : null;
  });
  if(settled?.queuedEvent) {
    try {publishQueueChoiceEvents(file);} catch { /* The watcher retries the durable result event. */ }
  } else if(settled && !settled.result.applied) appendEvent({...settled.row,event:'message',kind:'queue-choice-failed',severity:'risk',
    wake:settled.choice.decidedBy!=='auto'||(readQueueDecision(row)?.autoFailures??0)<=1,
    text:`Queue choice not applied: ${settled.result.reason}; task=${settled.row.name} thread=${row.thread}.${choiceRecoveryText(settled.result)}`,
    noticeId:settled.noticeId,choiceId:settled.choice.id});
  return settled?.result;
}
