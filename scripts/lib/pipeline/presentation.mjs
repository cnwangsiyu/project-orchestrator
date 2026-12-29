import { claudeWorkspacePreamble, sharedCliEnv } from '../worker-launch.mjs';
import { reportInstruction } from '../worker-report.mjs';
import { CLAUDE_SIGNING_NOTE, WORKER_NOTES } from '../fixed-worker-notes.mjs';
// Pure compatibility rendering. Receives paths, owner and digest from the CLI;
// it never launches, reads metadata, or changes the selected tuple.
import { policyModel, isAstra, company, companyDevice, known, adversarial, isReview, traePlanQuotaText } from './common.mjs';
import { dayExhaustion, unavailableDayQuota, previousReleaseFallback } from './release-fallback.mjs';
import { candidateParts } from './candidates.mjs';
import {mandatoryReview,projectReviewPolicy} from '../review-policy-data.mjs';
import { deriveReview, isBrowserLane } from './taskspec.mjs';
import { reviewInstructions } from '../worker-outcome.mjs';
import { reviewAfterWrite } from './review-policy.mjs';
import { estimateCandidate, laneTransportDemoted } from './estimate.mjs';
import { taskEstimateText, laneStartText } from '../eta.mjs';
import { quotaHeadroomText } from './quota-headroom.mjs';
import { normalCompanyOrder, normalCompanyRank, normalCompanyCanServe } from './company-service.mjs';
import { modelPreference, normalTierOverflow, companyDowngrade, tierDecision,
  mandatoryClaudeReview, mandatoryClaudeSeat, mandatoryClaudeApprovalRef, traeStrongSince, traeStrongDecision, QUEUE_NO_WORK_DEADLINE_MIN, traeStrongRetry,
  traeSolPreferredModel, traeStrongFallbackModel, traeSolOrderDecision, WATCHER_START_PREFERENCE_MIN } from './policy.mjs';
import { addExclusionRefs, exclusionRefs, exclusionSelectors, flagArgs, queueExclusionRefPlaceholder } from '../route-args.mjs';
import { personalPriorityGuard } from './personal-priority.mjs';
import { transportLaneFailures } from '../worker-completion.mjs';
import { supportsLegacyLargeContext } from '../trae-context.mjs';
import { workerContextPolicy } from '../worker-context-policy.mjs';
import { loginIssue, loginIssueText, loginToolProblemText } from '../company-login.mjs';
import { NODE_CLI_BIN_DIR, SYSTEM_CLI_PATH } from '../node-cli-env.mjs';
import { mainMiniHostname } from '../browser-host.mjs';
import { nightEndsAt } from '../night-mode.mjs';
import { singleVendor, claudeQuotaShort } from './filters.mjs';
import { switchLine } from '../worker-providers.mjs';
import { claudeWorkerFlags } from '../claude-launch.mjs';
export const shellQuote = (v) => /^[a-zA-Z0-9_./:@-]+$/.test(String(v)) ? String(v) : `'${String(v).replaceAll("'", "'\\''")}'`;
const command = (args) => args.map(shellQuote).join(' ');
const browserReadOnly = 'Read-only by instruction: do not change the sites, apps, or source workspace. Create only task-owned verification state and requested reports or evidence.';
const providerPath = `PATH=${shellQuote(NODE_CLI_BIN_DIR)}:"\${PATH:-${SYSTEM_CLI_PATH}}"`;
const traeWaitReason = ({ balance: b, capacityReset }) => b && !b.freeNow && !capacityReset
  ? [b.queued && 'queue observed', b.reasons.find(r => /^(start cannot be confirmed|recent Astra queue|daily bucket depleted)/.test(r)),
    b.load ? `${b.model} load ${b.load.percent}%` : 'no fresh model load reading'].filter(Boolean).join(', ') : null;
const traeAdmissionText = b => {
  const a = b?.admission;
  if (!a) return null;
  const load = a.loadPercent === null ? 'unknown' : `${a.loadPercent}%`;
  const queue = a.observedStall ? 'observed stall' : a.queueEstimateMin === null ? 'unknown' : `${Math.round(a.queueEstimateMin * 10) / 10} min`;
  const status = a.allowed ? 'eligible' : a.loadExceeded && !a.observedStall
    ? `skipped: load exceeds ${a.loadThresholdPercent}% without a fresh model probe`
    : a.startUnconfirmed ? `skipped: start cannot be confirmed within ${a.queueThresholdMin} min` : 'skipped';
  return `TRAE ${b.model} admission: high-priority ${a.highPriority ? 'yes' : 'no'}; load ${load}; queue estimate ${queue}; threshold ${a.threshold}; ${status}${a.probe ? `; fresh model probe (${a.probe}) overrides load` : ''}.`;
};
const startText = e => {
  const reason = traeWaitReason(e);
  return reason ? `${laneStartText(e)} — ${reason}` : laneStartText(e);
};
function companyLaneSummary(plan, snapshot) {
  const accounts = snapshot.accounts.filter(company);
  if (!accounts.length) return 'Company lanes considered: no company accounts registered.';
  const lanes = new Map();
  for (const row of plan.trace.candidates) {
    const { accountId, modelId, id } = row.candidate;
    if (!accounts.some(a => a.id === accountId)) continue;
    const key = `${accountId}/${modelId}`;
    const failures = row.predicates.filter(p => !p.ok);
    if (!failures.length) failures.push(...plan.rejected.filter(p => p.candidateId === id));
    if (lanes.has(key) && lanes.get(key).failures <= failures.length) continue;
    const e = row.estimate;
    const why = failures.length ? failures.map(p => p.reason.text).join(', ')
      : e.stalled ? 'queue stalled' : e.startDelayMin > QUEUE_NO_WORK_DEADLINE_MIN
        ? `start ~${Math.round(e.startDelayMin)} min exceeds ${QUEUE_NO_WORK_DEADLINE_MIN} min`
        : 'no executable plan';
    lanes.set(key, { failures: failures.length, why });
  }
  const descriptions = [...lanes].map(([key, { why }]) => `${key}: ${why}`);
  for (const a of accounts) if (!plan.trace.candidates.some(r => r.candidate.accountId === a.id))
    descriptions.push(`${a.id}: no declared model/effort lane`);
  return `Company lanes considered: ${descriptions.join('; ')}.`;
}

export function presentRoute(plan, view, context) {
  const { snapshot, root, owner, profiles = {}, digest:sourceDigest = { version:'UNKNOWN',worker:'' } } = context;
  const resources=known(snapshot.resources)??{}, hasTrae=snapshot.accounts.some(a=>a.kind==='trae');
  const phones=['iphone8','iphone11','s21'].filter(id=>(resources.registeredResources??[]).includes(id)||resources.devices?.[id]?.registered);
  const hasSigning=resources.signingRegistry===true;
  const digest={...sourceDigest,worker:(sourceDigest.coreWorker??sourceDigest.worker).split('\n').filter(line=>
    (hasSigning||!line.startsWith('- Allowed with'))&&(phones.length||!line.startsWith('- On registered shared test phones'))
    &&(hasTrae||!line.startsWith('- A queued TRAE'))).map(line=>line.replaceAll('iphone8/iphone11/s21',phones.join('/'))).join('\n')};
  const t = plan.task, f = t.flags, seat = plan.primary ?? plan.primaryProposal, c = seat?.candidate;
  const exclusions = context.exclusions ?? exclusionSelectors(f).map(selector => ({ selector,
    ref: null, suppliedRefs:exclusionRefs(f['exclude-reason']), status:'preview' }));
  const fixedNotes = [];
  const notes = [...view.notes,...(t.policyNotes??[])], why = [...(t.policyNotes??[])], tellUser = [...view.tellUser], needsUserOK = [...view.needsOK];
  for (const {selector, ref, suppliedRefs, status, liveQueues = []} of exclusions) {
    if (status === 'warned') why.push(`WARN exclusion ${selector}: REF ${suppliedRefs.join(',') || '(missing)'} is unverified; no restored lane was selected with a confirmed start within ${QUEUE_NO_WORK_DEADLINE_MIN} min.`);
    else if (ref) why.push(`Honoured exclusion ${selector}; REF ${ref}.`);
    for (const q of liveQueues) why.push(`Exclusion ${selector}: ${q.account}:${q.model} ${q.pool} queue, thread ${q.thread}, position ${q.position ?? '?'}, ${q.ageMin.toFixed(1)} min queued; ${q.stalled ? 'no queue progress' : `estimated remaining ${q.remainingMin.toFixed(1)} min`}.`);
  }
  const providers = snapshot.workerProviders;
  if (providers) {
    why.unshift(switchLine(providers, snapshot.decisionAt));
    const claude = snapshot.accounts.find(a => a.kind === 'claude'), budget = known(claude?.budget);
    if (isReview(t) && plan.kind === 'launch' && singleVendor(snapshot))
      why.push(`One vendor is allowed, so a fresh ${c.family} session that did not write the change is the independent reviewer; no other-vendor review is available.`);
    if (plan.kind === 'launch' && c.family === 'claude' && budget?.room === undefined)
      why.push('Claude usage is unreadable; this launch does not wait for it.');
    if (plan.kind === 'launch' && c.family === 'claude' && budget?.room > 0 && budget.status === 'over')
      why.push(`Claude is projected to exceed its week at the current rate; ${budget.room}% is left for workers.`);
    if (plan.kind === 'launch' && c.family === 'claude' && t.sandbox !== 'danger-full-access' && !isReview(t))
      notes.push(`Claude workers run in Bypass: ${t.sandbox} is an instruction for the brief, not a sandbox.`);
    if (plan.kind !== 'launch' && plan.trigger !== 'attempt-reconciliation') {
      const reset = known(claude?.providerDenied) === true || claudeQuotaShort(snapshot, claude)
        ? known(claude.denialResetAt) ?? known(claude.budget)?.resetsAt : null;
      needsUserOK.push(`No allowed worker can start: ${(plan.reasons ?? [plan.reason])[0]?.text ?? 'no allowed lane'} `
        + `Wait${reset > snapshot.decisionAt ? ` until ${new Date(reset).toISOString()}` : ' for capacity'}, or decide to change the switch. There is no fallback to another provider.`);
    }
  } else if (plan.kind !== 'launch' && plan.trace) tellUser.push(companyLaneSummary(plan, snapshot));
  if (t.browserHost) {
    why.push(`Browser host ${t.browserHost}: only Claude-in-Chrome can prove the main mini; ordinary browser runtime readiness is not machine proof.`);
    notes.push(`Run the printed launch on the main mini (${mainMiniHostname}); its loopback proof must match before any browser task action.`);
    if (plan.kind === 'launch') notes.push('Scoped personal Claude quota is approved for this route; no new quota or reset/redemption card is needed.');
  }
  if (plan.kind==='launch' && t.tier==='normal' && t.category!=='image-read' && c && isAstra(c.modelId) && candidateParts(snapshot,c).account.kind==='trae')
    why.push(seat.estimate.balance?.admission?.highPriority
      ? 'NORMAL company order 2026-12-07: modern Sol, TTADK, scoped Cursor and priority 5.6-Sol cannot serve; priority TRAE Astra is the next company rung.'
      : 'NORMAL dead-end fallback 2026-12-07: no company lane can serve and no granted alternative can start; launching the qualified TRAE Astra low-priority queue.');
  if(c && candidateParts(snapshot,c).account.kind==='chatgpt' && plan.trace?.comparator?.personalLaunchWhy)
    why.push(plan.trace.comparator.personalLaunchWhy);
  const queueSuccessor = t.autoRerouteDepth > 0 && c && ['trae','ttadk'].includes(candidateParts(snapshot,c).account.kind)
    && !t.background && !f.signing && (!t.queueOwnerChoice || t.queueOwnerChoice.requireFloor && !t.queueOwnerChoice.midTurn)
    && t.previousAttempts.some(a => a.state === 'cancelled-no-work' && a.rerouteReason === 'queue-too-slow');
  const strongDeadline = plan.kind === 'launch' && (plan.trace?.comparator?.traeStrongDeadline || seat?.estimate.scarceLowPriority || queueSuccessor
    || normalCompanyOrder(t) && c && company(candidateParts(snapshot, c).account));
  const watcherStart = plan.trace?.comparator?.watcherStart;
  if (watcherStart) why.push(watcherStart === 'measured'
    ? `Watcher dispatch: shortest qualified company start within ${WATCHER_START_PREFERENCE_MIN} min; normal ladder breaks ties.`
    : `Watcher dispatch: no measured company start within ${WATCHER_START_PREFERENCE_MIN} min; using admitted company capacity without a known long queue.`);
  const ownerQueue = snapshot.personalFallback?.enabled;
  if (strongDeadline) {
    const i = notes.findIndex(line => line.startsWith('Queue patience:'));
    if (i >= 0) notes.splice(i, 1);
    const subject = watcherStart ? `Watcher company lane ${c.accountId}/${c.modelId}`
      : normalCompanyOrder(t) && !['gpt-6.2-sol', 'gpt-6.1-sol'].includes(c.modelId)
      ? `NORMAL company ${c.accountId}/${c.modelId} under the routing decision 2026-12-07`
      : `${candidateParts(snapshot,c).account.kind.toUpperCase()} ${c.modelId} first under user decision ${traeStrongSince} (${traeStrongDecision})`;
    if (seat.estimate.scarceLowPriority) why.push(`TRAE low-priority capacity (including depleted buckets): selected the best measured start among qualified lanes. After ${QUEUE_NO_WORK_DEADLINE_MIN} min without work, keep this queue unless a qualified replacement has measurably better start evidence.`);
    else why.push(`${subject}; if it has not started in ${QUEUE_NO_WORK_DEADLINE_MIN} min, confirm no work, exclude this lane, and rerun the normal route order`);
  }
  const strongRetry = plan.kind === 'launch' && traeStrongRetry(t);
  const earlySolSwitch = strongRetry?.actual?.modelId === traeSolPreferredModel && c.modelId === traeStrongFallbackModel
    && Number.isFinite(strongRetry.queueWaitMinutes) && strongRetry.queueWaitMinutes < QUEUE_NO_WORK_DEADLINE_MIN;
  if (strongRetry) {
    const source = snapshot.accounts.find(a => a.id === strongRetry.actual?.accountId)?.kind.toUpperCase() ?? strongRetry.actual?.accountId;
    const wait = earlySolSwitch ? 'was switched before starting' : `did not start within ${QUEUE_NO_WORK_DEADLINE_MIN} min`;
    why.push(`${source} ${wait}; next lane ${c.accountId}/${c.modelId} selected by the normal route order under user decision ${traeStrongDecision}.`);
  }
  if(ownerQueue) {
    const i=notes.findIndex(line=>line.startsWith('Queue patience:'));
    const count=snapshot.personalFallback.queueAutoChoiceAfterNotices;
    const notice=count>0 ? `Queue notices are advisory while the source can serve. A faster lane alone does not switch the task.`
      : 'Notify the owner on first queue observation and await their choice.';
    if(i>=0) notes[i]=notice;
    else if(strongDeadline) notes.push(notice);
  }
  if (plan.kind === 'launch' && snapshot.personalPriority?.mode === 'exclusive'
    && company(candidateParts(snapshot, c).account))
    why.push(`company lanes first; personal overflow under the standing routing window ${snapshot.personalPriority.until === null ? 'until revoked' : `until ${snapshot.personalPriority.until}`}`);
  if (plan.kind === 'launch' && seat?.personalFallback && !providers) why.push(seat.personalFallback.text);
  for (const reviewer of plan.reviewers) if (reviewer.personalFallback?.approvalRef === mandatoryClaudeApprovalRef)
    why.push(`second reviewer: ${reviewer.personalFallback.text}`);
  if (plan.trace && !providers && mandatoryClaudeReview(t) && ![seat, ...plan.reviewers].some(s => s?.personalFallback?.approvalRef === mandatoryClaudeApprovalRef)) {
    const preferred = (plan.trace?.candidates ?? []).filter(r => mandatoryClaudeSeat(t, r.candidate, candidateParts(snapshot, r.candidate).account));
    const causes = [...new Set(preferred.flatMap(r => r.predicates.filter(p => !p.ok).map(p => p.reason.code)
      .concat(r.estimate.stalled ? ['ETA_STALLED'] : [])))];
    why.push(`Claude Opus 5.5 medium unavailable or denied (${causes.join(', ') || 'no eligible catalog seat'}); retaining the previous review routing behavior.`);
  }
  if (plan.kind === 'launch' && seat?.personalFallback?.maxUnavailable) tellUser.push(seat.personalFallback.text);
  if (plan.kind === 'launch' && snapshot.personalPriority) for (const reviewer of plan.reviewers) {
    if (reviewer.personalFallback?.approvalRef === snapshot.personalPriority.userDecisionRef)
      why.push(`second reviewer: ${reviewer.personalFallback.text}`);
  }
  if (plan.kind === 'launch' && plan.trace?.comparator?.tierOverflow && snapshot.personalAccounts.includes(c.accountId)
    && !seat.personalFallback?.text.includes(tierDecision))
    why.push(`Ready ${c.accountId} ${c.modelId} takes precedence over the lower-tier company lane under the user decision of ${tierDecision}.`);
  if (plan.kind === 'launch' && normalCompanyOrder(t) && c && company(candidateParts(snapshot, c).account)) {
    const picked = { candidate: c }, rank = normalCompanyRank(snapshot, picked);
    const skipped = new Map();
    for (const row of plan.trace?.candidates ?? []) {
      if (row.candidate.effort !== c.effort || normalCompanyRank(snapshot, row) >= rank
        || normalCompanyCanServe(t, snapshot, row) || skipped.has(row.candidate.laneId)) continue;
      const account = candidateParts(snapshot, row.candidate).account, e = row.estimate;
      const unavailable = known(account.auth) === false ? 'login unavailable (expired or denied)'
        : known(account.transport) === false ? 'transport unavailable'
        : row.predicates.find(p => !p.ok)?.reason.text;
      const short = e.quotaMode === 'low-priority' ? 'priority depleted/unknown' : null;
      const wait = e.stalled ? 'queue stalled' : e.startDelayMin == null ? `start unconfirmed within ${QUEUE_NO_WORK_DEADLINE_MIN} min`
        : e.startDelayMin > QUEUE_NO_WORK_DEADLINE_MIN ? `start ${Math.round(e.startDelayMin)} min > ${QUEUE_NO_WORK_DEADLINE_MIN} min` : null;
      skipped.set(row.candidate.laneId, `${account.id}/${row.candidate.modelId}: ${short ? [short, wait].filter(Boolean).join(', ') : unavailable ?? wait ?? 'cannot serve'}`);
    }
    if (skipped.size) why.push(`${[...skipped.values()].join('; ')}; ${c.accountId}/${c.modelId} is the next company rung.`);
    if (seat.estimate.boundedProbeQueue)
      why.push('No company lane meets the start threshold; a fresh low-priority probe confirms this queue accepts work, but its wait is unmeasured. Launching with the automatic no-work deadline before personal fallback.');
    else if (plan.trace?.comparator?.normalCompanyFallback)
      why.push('No company lane meets the start threshold and no granted alternative can start; launching the best qualified company queue in the NORMAL ladder (including depleted buckets) rather than holding work for personal approval or reset.');
  }
  if (plan.kind === 'launch' && normalTierOverflow(t) && company(candidateParts(snapshot, c).account) && companyDowngrade(c.modelId)
    && !(normalCompanyOrder(t) && c.modelId === 'gpt-5.6-sol')) {
    const unavailable = snapshot.accounts.filter(a => a.kind === 'chatgpt' && snapshot.personalAccounts.includes(a.id))
      .map(a => known(a.providerDenied) === true ? `${a.id} quota denied by provider`
        : t.exclusions.some(e => e.scope === 'account' && e.value === a.id) ? `${a.id} excluded` : null).filter(Boolean);
    const cause = unavailable.join(', ') || 'no eligible proper-tier personal lane can start';
    why.push(`${cause}; using the company downgrade order (${c.modelId} on ${c.accountId}).`);
  }
  const priorityGuard = personalPriorityGuard(snapshot);
  if (priorityGuard) why.push(`personal ${snapshot.personalPriority.account}-first window paused: ${priorityGuard}`);
  if (t.category === 'browser') for (const account of snapshot.accounts.filter(a => a.kind === 'trae')) {
    const runtime = known(account.browserRuntime);
    if (runtime?.ready === false) why.push(`TRAE signed-in browser unavailable: ${runtime.why}. TRAE uses Playwright Extension, not the ChatGPT browser runtime.`);
  }
  if (t.needsCli.length) notes.push('signed-in CLIs need the full-access sandbox (keychain); stay read-only by instruction: queries only, no writes');
  if (isBrowserLane(t.category)) notes.push(`Browser/desktop workers use danger-full-access for the loopback identity check and direct res access.${t.readOnlyByInstruction ? ` ${browserReadOnly}` : ''}`);
  if (t.needsRes) notes.push('The hub worker sandbox adds a per-task res scratch directory as a writable root.');
  else if (t.flags['needs-device']) notes.push('The full-access worker uses res directly for device transports.');
  else if (t.flags['needs-res']) notes.push('The full-access worker uses res directly.');
  else if (f['read-only'] && t.sandbox === 'read-only') notes.push('read-only sandbox: keychain-backed CLIs (lark-cli, bytedcli) will not work; add --needs-cli if the task must use them');
  if(['implement','implement-hard','build-run','debug','ui-browser'].includes(t.category))fixedNotes.push(sourceDigest.worker.split('\n').find(line=>line.startsWith('- Project dependencies'))??'');
  const unknownCompany=snapshot.accounts.filter(a=>company(a)&&(known(a.auth)!==true||known(a.transport)!==true));
  const quota=snapshot.accounts.map(a=>`${a.id}/${a.kind}: ${known(a.auth)===true&&known(a.transport)===true?'available status':'account state unknown or unavailable'}`);
  const personalAccounts=snapshot.accounts.filter(a=>!company(a)&&a.kind!=='claude');
  const personalBudgets=personalAccounts.map(a=>known(a.budget)).filter(Boolean);
  const quotaSummary={claude:known(snapshot.accounts.find(a=>a.kind==='claude')?.budget)?.status??'UNKNOWN',
    codexOut:personalAccounts.length>0&&personalAccounts.every(a=>known(a.providerDenied)===true),
    underused:personalBudgets.some(b=>b.underused),frontLoad:personalBudgets.some(b=>b.frontLoad),
    overspending:personalBudgets.some(b=>b.overspending),redeemDue:personalBudgets.some(b=>b.redemption)};
  const headroomRows = (plan.trace?.candidates ?? []).filter(r => r.estimate.headroom
    && r.predicates.every(p => p.ok || ['QUOTA_HEADROOM', 'EXCLUDED', 'NORMAL_ASTRA_PRIORITY_REQUIRED'].includes(p.reason?.code)));
  const headroomByLane = new Map();
  for (const r of headroomRows) {
    const prior = headroomByLane.get(r.candidate.laneId);
    if (!prior || r.candidate.id === c?.id || prior.candidate.id !== c?.id
      && r.estimate.headroom.required < prior.estimate.headroom.required) headroomByLane.set(r.candidate.laneId, r);
  }
  const quotaHeadroom = [...headroomByLane.values()].map(r => ({
    account: r.candidate.accountId, model: r.candidate.modelId, effort: r.candidate.effort, ...r.estimate.headroom,
  }));
  const capacityDefer = plan.kind === 'defer' && plan.trigger === 'capacity-reset';
  for (const h of quotaHeadroom) if (!capacityDefer && (h.verdict === 'QUOTA_HEADROOM' || h.account === c?.accountId && h.model === c?.modelId)) {
    const row = [...headroomByLane.values()].find(r => r.candidate.accountId === h.account && r.candidate.modelId === h.model);
    why.push(quotaHeadroomText(h.account, h.model, h) + (h.allowed ? '' :
      '; projected shortfall is advisory; ' + (row?.estimate.balance?.admission?.allowed
        ? 'priority quota still admits this lane' : 'admission depends on current queue evidence')));
  }
  if(unknownCompany.length) tellUser.push(`company account state unknown or unavailable: ${unknownCompany.map(a=>`${a.id}/${a.kind}`).join(', ')}; check quota.mjs --fresh using an authorized status reader, then replan.`);
  const balanceRows = (plan.trace?.candidates ?? []).filter(r => r.estimate.balance && r.predicates
    .filter(p => !p.ok).every(p => ['ACTIVE_RESTRICTION','DAY_QUOTA_EXHAUSTED','QUOTA_HEADROOM'].includes(p.reason.code)));
  const balanceCandidates = [...new Map(balanceRows.map(r => [r.candidate.modelId, {
    ...r.estimate.balance, reasons: [...r.estimate.balance.reasons, ...r.predicates.filter(p => ['DAY_QUOTA_EXHAUSTED', 'QUOTA_HEADROOM'].includes(p.reason?.code)).map(p => p.reason.text),
      ...(r.predicates.some(p => p.reason?.code === 'ACTIVE_RESTRICTION') ? ['model paused'] : [])],
  }])).values()].sort((a,b) => {
    const account = snapshot.accounts.find(a => a.kind === 'trae');
    const pref = modelPreference(t,account);
    return pref.indexOf(policyModel(a.model))-pref.indexOf(policyModel(b.model));
  });
  const chosenBalance = seat?.estimate.balance;
  const walked = chosenBalance ? balanceCandidates.slice(0,balanceCandidates.findIndex(b=>b.model===c.modelId)+1) : balanceCandidates;
  const balance = balanceCandidates.length ? {...(chosenBalance ?? {}),selected:!!(chosenBalance?.freeNow||chosenBalance?.eligible),candidates:walked} : null;
  if (c && candidateParts(snapshot, c).account.kind === 'modelhub')
    why.push('ModelHub company Sol is available after eligible TRAE and TTADK Sol, ahead of personal quota and lower model rungs.');
  if(seat?.estimate.expiryOpportunity) { const hint=candidateParts(snapshot,c).account.kind==='ttadk'?'TTADK quota expiring unused: good time for existing qualified work':`TRAE ${c.modelId} priority bucket expiring unused at ${new Date(seat.estimate.expiryEvidence.resetsAt).toISOString()}; quality order preserved`; why.push(hint);quota.push(hint); }
  if(chosenBalance) {
    why.push(traeAdmissionText(chosenBalance));
    for (const b of balanceCandidates.filter(b=>b.model!==c.modelId && b.admission?.startUnconfirmed
      && policyModel(b.model)===policyModel(c.modelId))) why.push(traeAdmissionText(b));
  }
  if(c && candidateParts(snapshot,c).account.kind==='ttadk' && balanceCandidates.length) {
    const peers=balanceCandidates.filter(b=>policyModel(b.model)===policyModel(c.modelId));
    for (const b of peers) why.push(traeAdmissionText(b));
    if (!peers.length) why.push(`stays on TTADK: ${c.modelId} has no qualified same-class TRAE lane for the required capability/catalog.`);
  }
  if (!c) for (const b of balanceCandidates.filter(b => b.admission?.startUnconfirmed)) why.push(traeAdmissionText(b));
  if(f.dry) notes.push(`--dry: preview only — no route decision is recorded, so do not launch from this output; run again without --dry. State is read as a real route would read it. Cache age: ${context.cacheAgeMs===null||context.cacheAgeMs===undefined?'UNKNOWN':`${Math.round(context.cacheAgeMs/1000)} seconds`}.`);
  if(context.refreshRequired) notes.push('--fresh: account status refreshed through authenticated read-only interfaces.');
  const staleAccounts=snapshot.accounts.filter(a=>a.auth.source==='last-good-stale').map(a=>a.id);
  if(staleAccounts.length) why.push(`Status read incomplete: retained last-good stale observations for ${staleAccounts.join(', ')}; original sample ages and admission checks remain in force.`);
  for (const h of snapshot.health.filter(h => h.planQuota && h.restricted))
    why.push(`${h.accountId}: ${traePlanQuotaText(h.planQuota)}. Routing resumes after a successful recovery probe.`);
  for (const h of snapshot.health.filter(h => h.modelAccess && h.restricted && h.until !== null)) {
    const due = new Date(h.until).toISOString();
    why.push(`Model lane demoted: ${h.accountId}:${h.modelId} (provider denied model access); ${h.probeInFlight
      ? `recovery probe in progress (due ${due})` : h.until <= snapshot.decisionAt ? `recovery probe due since ${due}` : `next recovery probe at ${due}`}.`);
  }
  if(context.retryAssumption) why.push(context.retryAssumption);
  if(t.transportFailures?.length) why.push(`Ignored ${new Set(t.transportFailures.map(a=>a.thread&&a.turn?`${a.thread}:${a.turn}`:a.id)).size} transport-failed turn(s): no quality attempt, --failures increment, repeat gate or dominance floor.`);
  if(t.environmentFailures?.length) why.push(`Ignored ${new Set(t.environmentFailures.map(a=>a.thread&&a.turn?`${a.thread}:${a.turn}`:a.id)).size} blocked-environment turn(s) for quality escalation: ${f['failure-kind'] ? 'explicit --failure-kind takes precedence' : 'retry on the same tier and company lanes'}; retain the actual tuples for audit and preserve applicable floors.`);
  if(t.infraRetry) why.push('Infrastructure recovery: raw --failures does not advance the quality ladder; completed personal turns without quality rejection do not prevent a qualified company retry. Genuine quality failures and company execution floors remain in force.');
  if(c && t.qualityFailures > 0 && !company(candidateParts(snapshot,c).account)
    && !snapshot.accounts.some(a => company(a) && known(a.catalog)?.includes(c.modelId)))
    why.push(`Quality escalation after ${t.qualityFailures} quality failure(s): ${c.modelId} is offered only on personal accounts; environment blockers do not advance the ladder.`);
  for (const lane of new Set((snapshot.transportFailures ?? []).map(r => `${r.account}:${r.modelId}`))) {
    const at = lane.indexOf(':'), account = lane.slice(0,at), model = lane.slice(at+1);
    const count = transportLaneFailures(snapshot.transportFailures, account, model, snapshot.decisionAt);
    if(count >= 2) why.push(`Transport lane demoted: ${lane}, ${count} transport-failed turns in the last 30 minutes; remains eligible when no healthy qualified alternative exists.`);
  }
  if(t.previousAttempts.some(a=>a.source==='explicit-actual'&&a.actual?.accountStatus==='UNKNOWN'))
    why.push('Prior actual account is unknown; retaining the supplied model/effort floor.');
  for(const warning of plan.warnings??[]) {
    if (capacityDefer && ['DAY_QUOTA_EXHAUSTED','QUOTA_HEADROOM'].includes(warning.code)) continue;
    if (warning.code === 'QUOTA_HEADROOM' && quotaHeadroom.length) continue;
    why.push(warning.text);tellUser.push(warning.text);
  }
  for(const gate of plan.gates.filter((g)=>g.state==='needsOK')) {
    if (gate.kind === 'personal-quota' && t.browserHost && c?.accountId === 'claude' && gate.scope.accounts.includes('claude')) {
      const nightEnds = nightEndsAt(snapshot.decisionAt);
      const taskName = f.name ?? t.taskId;
      needsUserOK.push(`${t.project} task orchestrator (owner) must send the user a scoped personal-Claude-quota approval card: ${taskName}, claude ${c.modelId} ${c.effort}, browser host ${t.browserHost}. No reset/redemption card.`
        + (nightEnds ? ` Night mode: do not send before ${new Date(nightEnds).toISOString()}.` : '')
        + ' If approved, record the actual card ID and expiry with approval.mjs add --account claude --ref <card-id> --until <expiry-ISO> -- <same route args>; rerun without --dry and with --user-ok <approval-id>.');
    } else if(gate.kind==='personal-quota') needsUserOK.push(`personal quota: ${gate.scope?.accounts.join(',')??'reviewer'} needs the user's scoped OK${unknownCompany.length?`; company account state unknown or unavailable (${unknownCompany.map(a=>`${a.id}/${a.kind}`).join(', ')})`:''}`);
    if(gate.kind==='max-effort') needsUserOK.push('max effort');
    if(gate.kind==='capacity-decision') needsUserOK.push(gate.reason.text);
  }
  const routeArgs = [t.category, ...flagArgs(Object.fromEntries(Object.entries({...f, failures:t.failures, ...(owner?{owner}:{})})
    .filter(([k])=>!['json','table','dry'].includes(k))))];
  const estimatedRows = (plan.trace?.candidates ?? []).map((r) => r.predicates.some((p)=>p.reason?.code==='PROVIDER_QUOTA_DENIED')
    ? {...r, estimate:estimateCandidate(t,snapshot,r.candidate,{capacityReset:true})} : r);
  const eta = estimatedRows.filter((r)=>r.predicates.every((p)=>p.ok || ['PROVIDER_QUOTA_DENIED','DAY_QUOTA_EXHAUSTED'].includes(p.reason?.code)))
    .filter((r)=>!seat || r.candidate.effort===seat.candidate.effort).map((r)=>{
      const estimate = r.estimate, { lane } = candidateParts(snapshot,r.candidate);
      return { ...estimate, model:r.candidate.modelId, account:r.candidate.accountId, effort:r.candidate.effort,
        unknown:estimate.confidence==='UNKNOWN', lane:{position:known(lane.position),drainPerMin:known(lane.drainPerMin)} };
    });
  const chosenEstimate = seat?.estimate;
  const low = !!strongDeadline || c && company(candidateParts(snapshot,c).account) && seat.estimate.patienceMin!==null;
  let patience = strongDeadline ? QUEUE_NO_WORK_DEADLINE_MIN : low ? seat.estimate.patienceMin ?? 30 : null;
  const altRows = estimatedRows.filter((r)=>r.candidate.accountId!==c?.accountId || r.candidate.modelId!==c?.modelId)
    .filter((r)=>company(candidateParts(snapshot,r.candidate).account) && r.predicates.every((p)=>p.ok || p.reason?.code==='PROVIDER_QUOTA_DENIED'));
  const alternative = altRows.sort((a,b)=>Number(!!a.estimate.stalled)-Number(!!b.estimate.stalled)
    || (a.estimate.completionMin??Infinity)-(b.estimate.completionMin??Infinity))[0];
  if(!strongDeadline&&low&&alternative?.estimate.startDelayMin>0) patience=Math.min(patience,alternative.estimate.startDelayMin*.25);
  let altArgs = [...routeArgs];
  for(const key of ['--fresh','--exclude-lane']) { const i=altArgs.indexOf(key); if(i>=0) altArgs.splice(i,key==='--fresh'?1:2); }
  if(c) {
    altArgs.push('--exclude-lane',[f['exclude-lane'],`${c.accountId}:${c.modelId}`].filter(Boolean).join(','));
    altArgs = addExclusionRefs(altArgs, queueExclusionRefPlaceholder);
  }
  const queueAlternative = low ? { model:alternative?.candidate.modelId??null,account:alternative?.candidate.accountId??null,
    basis:alternative?.estimate.basis??null,startDelayMin:alternative?.estimate.startDelayMin??null,routeArgs:altArgs,
    ...(strongDeadline ? { decision: traeStrongDecision } : {}),
    ...(seat.estimate.scarceLowPriority && { scarceLowPriority: true }) } : null;
  const listedCandidates = [c, ...(plan.reviewers ?? []).map(row => row.candidate),
    ...(plan.reviewerProposals ?? []).map(row => row.candidate), ...(plan.suggestions ?? []),
    ...(plan.gatedAlternatives ?? []).map(row => row.candidate), ...(low ? [alternative?.candidate] : [])];
  const hasDeepSeek = listedCandidates.some(candidate => candidate?.family === 'deepseek');
  const queueAlt = low ? `${alternative?.estimate.capacityReset ? 'scheduled dispatch: ' : ''}${command(['node',`${root}/scripts/route.mjs`,...altArgs])}` : null;
  const launch = (s, executable) => {
    const c=s.candidate, task=s.task, a=candidateParts(snapshot,c).account;
    const cwd=task.flags.cwd?task.cwd:'<workspace>', taskDir=task.flags['task-dir']?task.taskDir:'<task dir>';
    const launchSandbox = a.kind === 'cursor' && task.sandbox === 'danger-full-access'
      ? task.writes || task.runsTests ? 'workspace-write' : 'read-only'
      : task.sandbox;
    const launchModel=a.kind==='trae'?(profiles[c.accountId]?.modelIds?.[c.modelId]??c.modelId):c.modelId;
    const primary=s.role==='primary', suffix=primary?'':`-${s.role}`;
    const explicitLarge = primary && f.context === 'large' && supportsLegacyLargeContext(a.kind, c.modelId);
    const contextPolicy = workerContextPolicy(a.kind, launchModel);
    const window = contextPolicy.model_context_window;
    const vendor=c.family==='claude'?'claude':'codex', an=c.accountId, name=`${task.flags.name??task.taskId}${suffix}`;
    const outputDir = task.needsRes ? `${taskDir}/../.launcher/${task.flags.name ?? task.taskId}` : taskDir;
    const outputBase=`${outputDir}/codex${suffix}`;
    const paths=context.launchPaths?.[s.role]??{brief:`${taskDir}/brief.md`,out:`${outputBase}-last.md`,log:`${outputBase}.jsonl`};
    const seatLow=company(a)&&s.estimate.patienceMin!==null;
    const seatPatience=primary && strongDeadline ? patience : seatLow ? s.estimate.patienceMin??30 : null;
    const out={vendor,model:c.modelId,effort:c.effort,account:vendor==='claude'?undefined:an,company:company(a),sandbox:vendor==='claude'&&!isBrowserLane(task.category)?null:launchSandbox,
      launcher:vendor==='claude'?'claude-bg':'codex-worker',command:null,
      ...(task.browserHost ? { browserHost: task.browserHost } : {}),
      approvalRef:executable ? (s.personalFallback?.quotaApproved ? s.personalFallback.approvalRef : f['user-ok'] ?? null) : null,
      astraApprovalRef: executable ? s.personalFallback?.astraApprovalRef ?? null : null,
      ...(window !== undefined ? { contextWindow: window, autoCompactTokenLimit: contextPolicy.model_auto_compact_token_limit } : {})};
    if (executable && s.personalFallback) out.personalFallback = s.personalFallback;
    if(!executable) return out;
    const watcherPrompt = primary && f.watcher
      ? ' Observe the existing run only; do not start, replace or interrupt it. Prefer event-driven waits. If polling is necessary, default to 30–60 seconds unless a stage or deadline needs faster checks; keep safety and cleanup checks unchanged.' : '';
    const prompt=`${primary?'':`Act as the independent ${s.role} reviewer of artifact ${task.artifactRevision}. `}Read ${paths.brief} and follow it.${isBrowserLane(task.category) && task.readOnlyByInstruction ? ` ${browserReadOnly}` : ''}${task.browserKind === 'poll' ? ' Browser kind: poll. Only re-read the page and report status changes.' : ''}${watcherPrompt}`;
    const routed={name,project:task.project,category:task.category,tier:task.tier,role:s.role,account:an,model:c.modelId,effort:c.effort,sandbox:launchSandbox,
      company:company(a),routeId:plan.routeId,approvalRef:out.approvalRef,exclusions,
      ...(task.flags['needs-git-write'] ? { needsGitWrite: true } : {})};
    const audit=command([process.execPath,`${root}/scripts/launch-audit.mjs`,'--name',name,'--project',task.project,'--role',s.role,'--vendor',vendor,'--account',an,'--model',c.modelId,
      '--effort',c.effort,'--sandbox',launchSandbox,'--routed-seat',JSON.stringify(routed),
      ...(task.flags.cwd ? ['--cwd', cwd] : []), ...(task.flags['task-dir'] ? ['--task-dir', taskDir] : []),...(f['user-ok']?['--user-ok',f['user-ok']]:[])]);
    if(vendor==='claude') {
      const review = /^(?:review(?:-high)?|second-opinion)$/.test(task.category);
      const browserScope = ['browser', 'ui-browser'].includes(task.category);
      const reportFile = `${taskDir}/report${suffix}.md`;
      const unproven = !providers ? '' : task.category === 'computer-use'
        ? `Allowed desktop apps: ${task.allowedApps.join(',')}. First check that this session has a computer-use tool; without one, report BLOCKED and do not substitute another method.`
        : task.category === 'image-gen' ? 'Claude has no image-generation model. Draw the image with code (SVG, HTML or a plotting library) when that meets the brief; otherwise report BLOCKED.' : '';
      if (unproven) notes.push(`${task.category}: ${unproven}`);
      const signing = task.flags.signing ? `${CLAUDE_SIGNING_NOTE} ` : '';
      const claudePrompt = `${claudeWorkspacePreamble(cwd, review)} ${signing}${browserScope ? `Allowed browser origins (--browser-origins): ${task.allowedOrigins.join(',')}. ` : ''}${unproven ? `${unproven} ` : ''}${prompt}\n\n${reportInstruction(reportFile)}${review ? `\n\n${reviewInstructions}` : ''}`;
      const metadata = JSON.stringify({ name, model: c.modelId, effort: c.effort, project: task.project, owner, task: f.task ?? name, reportFile, replace: !!f.replace,
        ...(browserScope ? { browserOrigins: task.allowedOrigins, browserKind: task.browserKind, browserHost: task.browserHost, routeArgs } : {}) });
      if (browserScope) out.routeArgs = routeArgs;
      out.command=`${audit} && cd ${shellQuote(taskDir)} && ${command([process.execPath,`${root}/scripts/launch-claude-worker.mjs`,metadata,
        'claude',...claudeWorkerFlags,...(browserScope ? ['--chrome'] : []),'-n',name,'--model',c.modelId,'--effort',c.effort,claudePrompt])}`;
      return out;
    }
    const args=['--account',an,'start','--cwd',cwd,'--model',launchModel,'--effort',c.effort,'--sandbox',launchSandbox,'--name',name,
      ...(primary?['--route-args',JSON.stringify(routeArgs),'--auto-reroute-depth',String(task.autoRerouteDepth)]:[]),'--log',paths.log,'--out',paths.out,
      '--report-file',launchSandbox==='read-only' && !task.needsRes && !task.flags['task-dir'] ? paths.out : `${taskDir}/report${suffix}.md`];
    if (f.replace) args.push('--replace');
    if (explicitLarge) args.push('--context', 'large');
    if(owner) args.push('--owner',owner);
    if(f.task) args.push('--task',f.task);
    args.push('--project',task.project,'--role',s.role,'--routed-seat',JSON.stringify(routed));
    if(task.background) args.push('--background');
    if(task.flags['no-auto-continue']) args.push('--no-auto-continue');
    if(f['user-ok']) args.push('--user-ok',f['user-ok']);
    if(task.flags['task-dir'] || task.needsRes) args.push('--task-dir', taskDir);
    if(task.needsRes) args.push('--needs-res');
    if(task.flags.network) args.push('--network',task.flags.network);
    if(seatPatience!==null) args.push('--queue-patience-min',String(seatPatience),'--alt',primary?queueAlt:'Return this result to the owner and replan the required reviewer set, preserving artifact and family independence.',...(primary?['--queue-alternative',JSON.stringify(queueAlternative)]:[]));
    if(primary&&!strongDeadline&&queueAlternative?.startDelayMin!==null && queueAlternative?.startDelayMin!==undefined) args.push('--queue-alt-start-min',String(queueAlternative.startDelayMin));
    if(task.category==='computer-use') args.push('--computer-use-apps',task.allowedApps.join(','));
    if(['browser','ui-browser'].includes(task.category)) args.push('--browser-origins',task.allowedOrigins.join(','));
    if(task.flags['no-browser-preflight']) args.push('--no-browser-preflight');
    out.workerArgs=args;
    if (a.kind === 'cursor') {
      out.launcher = 'cursor-cli';
      out.command = command([process.execPath, `${root}/scripts/codex-worker.mjs`, ...args, prompt]);
      return out;
    }
    const oneShot=a.kind!=='modelhub'&&['lookup','extract','draft','image-gen','second-opinion'].includes(task.category)&&!task.flags['task-dir']&&!task.needsRes&&!f['needs-device']&&!task.background&&!f.worker&&!f['needs-steering']&&!low&&!isAstra(c.modelId);
    if(oneShot) {
      const bin=a.kind==='trae'?(profiles[an]?.bin??'traecli'):'codex';
      const readOnlyNetwork=task.flags.network&&task.sandbox==='read-only', profile=`route_read_only_${plan.planHash}`;
      const sandboxArgs=readOnlyNetwork?['-c',`default_permissions="${profile}"`,'-c',`permissions.${profile}.extends=":read-only"`,
        '-c',`permissions.${profile}.network.enabled=${task.flags.network==='on'}`]:['-s',task.sandbox];
      const accountEnv=profiles[an]?.home?`CODEX_HOME=${shellQuote(profiles[an].home)} `:'';
      const inner=(a.kind==='ttadk'&&known(a.capabilities.search)?`${command([process.execPath,`${root}/scripts/codex-worker.mjs`,'--account',an,'proxy'])} >/dev/null && `:'')+accountEnv+command([bin,'exec','--skip-git-repo-check','-C',cwd,...sandboxArgs,'-m',launchModel,'-c',`model_reasoning_effort="${c.effort}"`,
        ...Object.entries(contextPolicy).flatMap(([key, value]) => ['-c', `${key}=${value}`]),
        ...(task.flags.network&&task.sandbox==='workspace-write'?['-c',`sandbox_workspace_write.network_access=${task.flags.network==='on'}`]:[]),
          '-c', `shell_environment_policy.set.BYTEDCLI_NO_AUTO_UPGRADE=${JSON.stringify(sharedCliEnv.BYTEDCLI_NO_AUTO_UPGRADE)}`,
        ])+' -c "$ORCHESTRATOR_WORKER_PATH_CONFIG" ${ORCHESTRATOR_WORKER_LOGIN_CONFIG:+-c "$ORCHESTRATOR_WORKER_LOGIN_CONFIG"} -c "$ORCHESTRATOR_WORKER_RULES_CONFIG" '+command(['--json','-o',paths.out,prompt]);
      out.launcher=a.kind==='trae'?'traecli-exec':'codex-exec';
      out.command=providerPath+' '+command(['/bin/sh',`${root}/scripts/run-tracked.sh`,'--name',name,'--account',an,'--model',c.modelId,'--effort',c.effort,'--cwd',cwd,
        '--project',task.project,'--task',f.task??name,'--task-dir',taskDir,'--route-id',plan.routeId,'--role',s.role,
        ...(primary?['--route-args',JSON.stringify(routeArgs),'--prompt',prompt,'--sandbox',launchSandbox]:[]),
        '--out',paths.out,'--log',paths.log,'--inject-rules','on',...(owner?['--owner',owner]:[]),'--','/bin/sh','-c',`${audit} && ${inner}`]);
    } else out.command=command([process.execPath,`${root}/scripts/codex-worker.mjs`,...args,prompt]);
    return out;
  };
  if(c) {
    const account=candidateParts(snapshot,c).account;
    if(!companyDevice(snapshot)&&account.kind==='chatgpt')
      why.push(`no company account on this device: personal ChatGPT account ${account.id} is the default lane`);
    const releaseFallback = previousReleaseFallback(t, snapshot, c);
    if (releaseFallback) why.push(releaseFallback.text);
    if (!watcherStart && plan.kind === 'launch' && account.kind === 'trae' && [traeSolPreferredModel, traeStrongFallbackModel].includes(c.modelId)
      && [traeSolPreferredModel, traeStrongFallbackModel].every(id => snapshot.accounts.some(a => a.kind === 'trae' && known(a.catalog)?.includes(id)))) {
      const preference = `${traeSolPreferredModel} preferred over ${traeStrongFallbackModel} on TRAE (user decision ${traeSolOrderDecision})`;
      if (c.modelId === traeSolPreferredModel) why.push(`${preference}; an earlier finish or expiring 6.1 bucket does not change the order.`);
      else {
        const rows = plan.trace.candidates.filter(r => r.candidate.modelId === traeSolPreferredModel
          && candidateParts(snapshot, r.candidate).account.kind === 'trae');
        const failures = r => r.predicates.filter(p => !p.ok);
        const current = rows.toSorted((a, b) => failures(a).length - failures(b).length
          || Number(b.candidate.effort === c.effort) - Number(a.candidate.effort === c.effort))[0];
        const rejection = current && failures(current)[0]?.reason;
        const admission = current?.estimate.balance?.admission;
        const currentParts = current && candidateParts(snapshot, current.candidate);
        const cause = strongRetry?.actual?.modelId === traeSolPreferredModel
          && snapshot.accounts.some(a => a.id === strongRetry.actual.accountId && a.kind === 'trae')
          ? earlySolSwitch ? 'the queued 6.2 attempt was switched before starting and its lane was excluded'
            : `6.2 did not start within ${QUEUE_NO_WORK_DEADLINE_MIN} min and its lane was excluded`
          : rejection?.code === 'EXCLUDED' ? '6.2 was excluded by flag'
          : rejection?.code === 'ACTIVE_RESTRICTION' ? '6.2 is in a supplier cooldown or restriction'
          : rejection?.text
          ?? (current?.estimate.stalled ? '6.2 queue stalled with no observed progress'
            : admission?.queueExceeded ? `6.2 queue estimate ${admission.queueEstimateMin} min exceeds ${admission.queueThresholdMin} min`
            : current && laneTransportDemoted(snapshot, current.candidate) ? '6.2 had repeated lane transport failures'
            : currentParts && dayExhaustion(currentParts.account, currentParts.lane, snapshot.decisionAt) ? '6.2 day quota exhausted'
            : '6.2 has no qualified lane with comparable priority capacity');
        why.push(`${preference}; 6.1 used because ${cause}.`);
      }
    }
    const alternatives=eta.filter(e=>e.account!==c.accountId||e.model!==c.modelId);
    const finish = chosenEstimate.confidence !== 'UNKNOWN' && Number.isFinite(chosenEstimate.completionMin)
      ? `; expected finish ~${Math.round(chosenEstimate.completionMin)} min` : '';
    why.push(`ETA: ${taskEstimateText(chosenEstimate)}; chosen lane: ${company(account)?'company':'personal'} ${c.modelId}@${c.accountId} ${startText(chosenEstimate)}${alternatives.length?`; alternatives: ${alternatives.map(e=>`${company(snapshot.accounts.find(a=>a.id===e.account))?'company':'personal'} ${e.model}@${e.account} ${startText(e)}`).join('; ')}`:''}${finish}`);
    if (account.kind !== 'trae') {
      const comparable = alternatives.find(e => policyModel(e.model) === policyModel(c.modelId) && traeWaitReason(e));
      if (comparable) why.push(`TRAE alternative ${comparable.model}@${comparable.account}: ${startText(comparable)}.`);
    }
    const comparison = plan.trace?.comparator?.finishComparison;
    if (comparison) {
      const fallbackIds = new Set(comparison.fallbackCandidateIds);
      const lanes = [...new Set(plan.trace.candidates.filter(r => fallbackIds.has(r.candidate.id)).map(({ candidate, estimate }) =>
        `${candidate.accountId}/${candidate.modelId} (${estimate.workBasis === 'category history' ? 'pooled estimate' : 'category fallback'})`))];
      if (lanes.length) why.push(`work time not compared for lanes without sufficient own history: ${lanes.join(', ')}; those comparisons use start delay only.`);
      if (comparison.comparedOwnWork) why.push('work time compared between lanes with measured account/model history.');
    }
    if(adversarial(t)) why.push('adversarial: no GPT model on any account; Kimi-K3, DeepSeek-V4.1-Flash, then scoped Opus; two independent non-GPT families required.');
    const lane = candidateParts(snapshot,c).lane;
    const exhausted = dayExhaustion(account,lane,snapshot.decisionAt);
    if (exhausted && account.kind === 'trae') {
      const start = unavailableDayQuota(account,lane,snapshot, { estimate: seat.estimate })
        ? 'Owner allowed the low-priority queue.' : 'Fresh queue telemetry shows a start within the configured wait.';
      why.push(`${c.accountId}/${c.modelId} day quota exhausted until ${exhausted.until ? new Date(exhausted.until).toISOString() : 'provider reset (time unknown)'}. ${start}`);
    }
    if(candidateParts(snapshot,c).lane.mode==='low-priority') why.push(`TRAE ${c.modelId} low-priority lane (bucket depleted): provider capacity remains eligible with ${snapshot.personalFallback?.enabled?'an owner queue decision':'bounded queue patience'}.`);
    if(!exhausted && lane.mode==='low-priority' && seat.estimate.basis==='progressing') why.push(`${c.modelId} low-priority lane (bucket depleted): slower bucket designation, but progressing without queue cycles in fresh per-model telemetry.`);
    if(['browser','ui-browser'].includes(t.category)&&c.family==='claude') fixedNotes.push(WORKER_NOTES.claudeBrowser);
    if(t.writes||['browser','computer-use'].includes(t.category)) fixedNotes.unshift(sourceDigest.worker.split('\n').find(line=>line.startsWith('- Scope safety:'))??'');
    if(t.writes&&context.slowTests?.length) notes.push('brief: slow tests for this project — run each ONLY when the listed code is touched, never inside a heavy lane, and report "<file> not run: untouched code" otherwise: '+context.slowTests.map(x=>`${x.file} (${x.cost}; run when touching ${[].concat(x.runWhen??[]).join(', ')})`).join(' | '));
    fixedNotes.push(`Global worker rules ${digest.version}: ${digest.worker}`);
    fixedNotes.push(sourceDigest.worker.split('\n').find(line=>line.startsWith('- Forbidden for every worker:'))??'');
    if(t.writes) fixedNotes.push(WORKER_NOTES.backup);
    if(f['shared-lock']||f['device-lease']||f['needs-device']) fixedNotes.push(WORKER_NOTES.lease);
    if(hasDeepSeek&&['implement','implement-hard','debug'].includes(t.category)) notes.push('DeepSeek: read-only analysis and simple edits only; not full-package builds, auth/storage reviews or acceptance — re-route with --exclude-model deepseek if the brief needs those checks.');
    if(c.family==='deepseek') notes.push("DeepSeek can't emit one very large file in a single turn (output limit); split the work or exclude deepseek. Build and executable acceptance must use a capable finisher; this model can't see images.");
    if(c.family==='gemini'&&company(candidateParts(snapshot,c).account)&&!t.background) notes.push('Gemini-3.1-Pro ran past 40 minutes in 3 of 12 benchmark runs: if it shows no progress for 20 minutes, or runs past twice what the task should take, interrupt it and re-route with --exclude-model gemini (same --failures)');
    if(candidateParts(snapshot,c).account.kind==='ttadk'&&known(candidateParts(snapshot,c).account.capabilities.search)) fixedNotes.push(WORKER_NOTES.search);
    if(t.category==='image-read') fixedNotes.push(WORKER_NOTES.image);
    if(t.sandbox==='danger-full-access') fixedNotes.push(WORKER_NOTES.commits);
    if(t.runsTests&&!t.writes) fixedNotes.push(WORKER_NOTES.reviewTests);
    if(reviewAfterWrite(t,snapshot,c)) notes.push(`review required (class ${t.reviewClass}, impact ${t.impact}): first pass business-scenario acceptance on the real target, then route.mjs ${deriveReview(t).category} --review-class ${t.reviewClass} --review-reason ${shellQuote(t.reviewReason)} --review-scope ${shellQuote(t.reviewScope??t.flags.name??t.taskId)} --author ${c.family==='claude'?'claude':'codex'}${['deepseek','gemini','seed'].includes(c.family)?` --exclude-model ${c.family}`:''}${t.contentLabels.includes('security')?' --security':''} --impact ${t.impact} --project ${t.project} --name ${f.name??t.taskId}-R --artifact-ref <accepted-artifact>; pin the actual author, acceptance steps and real host load path; block only on a P0/P1 with a shipped scenario and evidence; then record with scripts/outcome.mjs --reviewed`);
    else if(['implement','implement-hard','debug','science'].includes(t.category)) notes.push(`no review (impact ${t.impact}): accept the business scenario on the real target, then record with scripts/outcome.mjs`);
    if(isReview(t)) fixedNotes.push(WORKER_NOTES.rereview);
  }
    if(['build-run','implement','implement-hard','debug','ui-browser'].includes(t.category)) {
      if(t.execution==='remote') { notes.push('build execution: remote/CI; no local resource locks.'); fixedNotes.push(WORKER_NOTES.remoteBuild); }
      else { notes.push('build execution: local; use the injected build/resource rules for heavy compute.'); fixedNotes.push(WORKER_NOTES.localBuild); }
    }
    fixedNotes.push(WORKER_NOTES.checklist);
    if(t.category==='build-run') { fixedNotes.push(t.env==='test'&&t.stakes!=='high'?WORKER_NOTES.testBuild:WORKER_NOTES.deployBuild); notes.push(`build-run environment: ${t.env}, stakes: ${t.stakes}; pin the task's health and restore checklist.`); }
    if(phones.length&&(['build-run','ui-browser','computer-use'].includes(t.category)||f['device-lease'])) fixedNotes.push(`registered shared test phones ${phones.join(', ')} are pre-authorized for OUR OWN apps: tap ordinary Allow/Authorize/Trust/OK dialogs without a new per-prompt card. Never operate personal iPhone 15 Pro Max or unregistered devices. Device lease: at most 2 h; back up app data before a destructive reinstall/wipe/erase; take the lease/lock only after the first model response.`);
    if(['browser','ui-browser'].includes(t.category)) fixedNotes.push(WORKER_NOTES.browser);
    if(t.category==='computer-use') fixedNotes.push(WORKER_NOTES.desktop);
    if(['browser','ui-browser','computer-use'].includes(t.category)) {
      fixedNotes.push(WORKER_NOTES.browserIdentity);
      fixedNotes.push(WORKER_NOTES.browserDenial);
    }
    if(t.contentLabels.includes('security')) fixedNotes.push(WORKER_NOTES.security);
    if(f.defensive) { why.push('defensive confirmation: preserve ordinary security routing'); fixedNotes.push(WORKER_NOTES.defensive); }
  if(c) {
    if(candidateParts(snapshot,c).account.kind==='ttadk') fixedNotes.push(WORKER_NOTES.ttadk);
    if(candidateParts(snapshot,c).account.kind==='trae') {
      fixedNotes.push(WORKER_NOTES.trae);
      if(['browser','ui-browser'].includes(t.category)) {
        why.push("TRAE via Playwright extension in the user's Chrome");
        fixedNotes.push(WORKER_NOTES.traeScope);
        notes.push(`browser origins: ${t.allowedOrigins.join(', ')}; name the task's read/write scope in the brief.`);
        fixedNotes.push(WORKER_NOTES.traeBrowser);
      } else fixedNotes.push(WORKER_NOTES.traePublic);
    }
    if(t.failures>=2&&['implement','implement-hard','debug','science'].includes(t.category)) notes.push('a new defect of the same kind means stop patching: analyze the contract/interface, then reset acceptance checks.');
  if(t.failures&&['implement','implement-hard','debug','science'].includes(t.category)) notes.push("if the last miss was spec/process, amend the brief's acceptance first and say what changed; record outcome --actual. A repeated defect needs contract/interface analysis, not another unchanged patch.");
  }
  if(t.failures>=2&&['implement','implement-hard','debug','science'].includes(t.category)) notes.push('a new defect of the same kind means stop patching: analyze the contract/interface, then reset acceptance checks.');
  if(t.failures&&['implement','implement-hard','debug','science'].includes(t.category)) notes.push("rework thread rule: use the actual accepted attempt floor. May continue the original author thread only for a same-task fix with useful context and no escalation/exclusion; record outcome.mjs --actual and ledger: continued original thread because ...");
  if(t.failures&&['implement','implement-hard','debug','science'].includes(t.category)) notes.push("if the last miss was spec/process, amend the brief's acceptance first; record what changed before another attempt.");
  if(snapshot.accounts.some(a=>known(a.transport)!==true)||!c) { fixedNotes.push(WORKER_NOTES.hub); notes.push(`hub check required: ${snapshot.accounts.filter(a=>known(a.transport)!==true).map(a=>a.id).join(', ')||'no executable lane'}; follow the injected probe/ownership rule.`); }
  if(hasDeepSeek&&['implement','implement-hard','debug'].includes(t.category)&&!c) notes.push('DeepSeek: read-only analysis and simple edits only; not full-package builds, auth/storage reviews or acceptance; use --exclude-model deepseek for those checks.');
  if(['build-run','ui-browser','computer-use'].includes(t.category)||f['device-lease']) {
    fixedNotes.push(WORKER_NOTES.device);
    if(phones.length) fixedNotes.push(`registered shared test phones ${phones.join(', ')}: ordinary Allow/Authorize/Trust/OK dialogs have no per-prompt approval or button whitelist; includes camera, microphone, photos, notifications, local network, tracking, developer trust, USB debugging and install confirmations. Never operate personal iPhone 15 Pro Max (policy=never) or a device not registered in res.`);
    if(phones.length) notes.push(`registered shared test phones: ${phones.join(', ')}.`);
    fixedNotes.push(WORKER_NOTES.iosBackup);
    fixedNotes.push(WORKER_NOTES.deviceSafety);
  }
  if(c&&candidateParts(snapshot,c).account.kind==='trae') {
    const mode=candidateParts(snapshot,c).lane.mode;
    if(mode==='bucket-free') why.push(`${t.background?'background: ':''}${c.modelId} has no daily bucket; no high-priority quota spent; no low-priority lane (step 2)`);
    else if(t.background) why.push(`background: ${mode==='low-priority'?`${c.modelId} low-priority lane; no high-priority quota spent (step 1)`:`normal TRAE pick ${c.modelId}; may spend high-priority quota (step 3)`}`);
    if(t.background) fixedNotes.push(WORKER_NOTES.background);
  }
  if(plan.reviewers.length) fixedNotes.push(WORKER_NOTES.reviewers);
  if(t.background&&!c) tellUser.push('No runnable authorized background lane: present the plan’s decision and keep dispatching independent work.');
  if(plan.trigger==='attempt-reconciliation') why.unshift(plan.reason.text);
  if(plan.kind==='blocked') why.unshift(...plan.reasons.map(r=>r.text));
  why.push(...new Set(plan.rejected.filter(r=>['BROWSER_RUNTIME_UNAVAILABLE','hub-draining'].includes(r.reason?.code)).map(r=>r.reason.text)));
  if(!why.length) why.push(...(plan.reasons??[plan.reason]).filter(Boolean).map((r)=>r.text));
  const seats = [seat, ...plan.reviewers, ...(plan.reviewerProposals ?? [])];
  const loginProbeProblems = context.loginProbeProblems ?? [];
  for (const { account, problem } of loginProbeProblems)
    why.push(`company lane ${account}: ${loginToolProblemText(problem)}; report the tool problem to the rules owner`);
  if (seats.some(row => row && !company(candidateParts(snapshot, row.candidate).account))) {
    for (const a of snapshot.accounts) {
      if (loginProbeProblems.some(problem => problem.account === a.id)) continue;
      const issue = loginIssue(a.kind, a.id, a.companyLogin, snapshot.decisionAt);
      if (issue) why.push(loginIssueText(issue, true));
    }
  }
  if(!t.browserHost&&companyDevice(snapshot)&&plan.reason?.code !== 'DAY_QUOTA_EXHAUSTED'&&!['personal-main-capacity','attempt-reconciliation','hub-draining'].includes(plan.trigger)&&(plan.kind==='defer' || (plan.kind==='blocked' && plan.gates.some(g=>g.kind==='personal-quota')))) {
    const reset=plan.deferUntil??Math.min(...snapshot.accounts.filter(company).map(a=>known(a.denialResetAt)).filter(at=>at>snapshot.decisionAt));
    const question=`No company lane can start now. Use personal quota now, or wait until ${Number.isFinite(reset)?new Date(reset).toISOString():'company lane progress'}?`;
    needsUserOK.push(question);tellUser.push(question);
  }
  fixedNotes.push(`${WORKER_NOTES.launch} Owner: ${owner??'<session-id>'}.`);
  fixedNotes.push(WORKER_NOTES.talkback);
  fixedNotes.push(WORKER_NOTES.talkbackIdentity);
  fixedNotes.push(WORKER_NOTES.output);
  fixedNotes.push(WORKER_NOTES.audit);
  const profile=snapshot.projectProfiles?.[t.project]; if(profile) notes.push(`project profile ${profile.profile}${profile.landingGate ? `; landing gate: ${profile.landingGate}` : ''}`);
  const redemption = c && plan.gates.find(g => g.kind === 'reset-redemption');
  const card = redemption && known(candidateParts(snapshot,c).account.budget)?.redemption;
  const blocked=plan.kind==='blocked', pick=seat?launch(seat,plan.kind==='launch'):null;
  if (f.context === 'large') why.unshift(pick?.workerArgs?.includes('--context') && pick.contextWindow && pick.command
    ? `Context: large (${pick.contextWindow.toLocaleString('en-US')} raw tokens, TRAE client budget).`
    : 'Context: large requested; no supported TRAE GPT-6.2-Sol launch; lane defaults apply.');
  // JSON retains full diagnostics; text repeats only the choice and task context.
  const shortWhy = [...new Set(why.map(line => {
    if (c && line.startsWith('ETA:'))
      return `ETA: ${taskEstimateText(chosenEstimate)}; chosen lane: ${c.modelId}@${c.accountId} ${startText(chosenEstimate)}; alternative waits: --json/--verbose.`;
    if (c && line.includes('low-priority lane (bucket depleted)'))
      return `${c.modelId}: low-priority capacity; ${snapshot.personalFallback?.enabled?'owner decides queued handoffs':seat.estimate.basis==='progressing'?'fresh progress observed':'bounded queue patience'}.`;
    return line;
  }))];
  const shortNotes = notes.map(line => {
    if (line.startsWith('--dry:'))
      return `--dry: preview only; rerun without --dry before launching. Cache age: ${context.cacheAgeMs==null?'UNKNOWN':Math.round(context.cacheAgeMs/1000)+' seconds'}.`;
    if (line.startsWith('brief: slow tests for this project'))
      return `slow tests for this project: only for touched code, outside heavy lanes; otherwise report skipped: ${context.slowTests.map(x=>`${x.file} (${x.cost}; touches ${[].concat(x.runWhen??[]).join(', ')})`).join(' | ')}`;
    if (line.startsWith('registered shared test phones'))
      return `registered shared test phones ${phones.join(', ')}; permission and backup rules injected.`;
    return line;
  });
  return { category:t.category,stakes:t.stakes,failures:t.failures,failureKind:t.failureKind,security:t.contentLabels.includes('security'),adversarial:adversarial(t),defensive:!!f.defensive,signing:!!f.signing,
    background:t.background,tier:t.tier,kind:plan.kind,blocked,executable:plan.kind==='launch',routeId:plan.routeId,planHash:plan.planHash,
    deferred:plan.kind==='defer'?plan.reason.text:(!pick&&blocked?plan.reasons.map((r)=>r.text).join('; '):null),
    deferUntil:plan.deferUntil??null,deferReason:plan.reason?.text??null,deferRunnerUp:plan.runnerUp?{model:plan.runnerUp.modelId,account:plan.runnerUp.accountId}:null,
    exclusions,eta,queuePatienceMin:patience,queueMode:strongDeadline?'automatic':ownerQueue?'owner':'legacy',queueNoticeAfterMin:ownerQueue?0:null,
    queueAlt,queueAlternative,pick,queueFallbackPolicy:snapshot.personalFallback?.enabled?snapshot.personalFallback:null,secondOpinion:plan.reviewers[0]?launch(plan.reviewers[0],plan.kind==='launch'):plan.reviewerProposals?.[0]?launch(plan.reviewerProposals[0],false):null,
    needsUserOK:[...new Set(needsUserOK)],tellUser:[...new Set(tellUser)],why,shortWhy,notes,shortNotes,fixedNotes,workerRulesVersion:sourceDigest.version,
    redeemFirst:card ? { ...card, account:c.accountId, approvalRef:redemption.approvalRef ?? null, message:redemption.reason.text } : null,balance,quota,quotaSummary,quotaHeadroom,plan };
}
