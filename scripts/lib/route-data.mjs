// Effectful acquisition boundary: refresh account status through authenticated
// read-only interfaces, then pass immutable observations to the pure pipeline.
import { readProjectAliases } from './project-aliases.mjs';
import { accountRegistryPath, personalAccountIds, readAccountRegistry } from './personal-accounts.mjs';
import fs from 'node:fs';
import { readRecords } from './route-log.mjs';
import { reviewLaunchHistory } from './review-policy-data.mjs';
import { activeModelCooldowns } from './model-availability.mjs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { denialFile, activePersonalProviderDenial } from './main-provider-denial.mjs';
import { createTaskSpec } from './pipeline/taskspec.mjs';
import { cursorAvailability, cursorProfile, CURSOR_EFFORTS, CURSOR_MODELS } from './cursor-lane.mjs';
import { loginFact, loginIssue, loginToolProblem, readCompanyLogins } from './company-login.mjs';
import { createSnapshot } from './pipeline/snapshot.mjs';
import { policyModel, isAstra, modelId, familyOf, object, array, nonnegative, VERSION } from './pipeline/common.mjs';
import { dedupeOutcomes } from './pipeline/outcomes.mjs';
import { environmentOutcome } from './worker-result.mjs';
import { transportOutcome } from './worker-completion.mjs';
import { RUN_USAGE_HISTORY_MS } from './pipeline/ttadk-reserve.mjs';
import { personalBudget, weeklyProjection } from './pipeline/quota.mjs';
import { activePersonalPriority, PERSONAL_PRIORITY_FILE } from './pipeline/personal-priority.mjs';
import { availableTtadkModels } from './ttadk-model-access.mjs';
import { modelLoad } from './company-load.mjs';
import { probeLowPriorityModel, readLowPriorityProbe, ROUTE_PROBE_BUDGET_MS } from './trae-low-priority-probe.mjs';
import { freshTraeQueueTime, liveTraeQueue, traeQueueValue, traeTurnQueueSample, TRAE_QUEUE_FRESH_MS } from './trae-queue-evidence.mjs';
import { normalizeTraeDaily } from './trae-quota-aliases.mjs';
import { accountKind, providerAllowed, readWorkerProviders } from './worker-providers.mjs';
import { readPriorityQuotaData } from './priority-quota-data.mjs';
import { isQueueOrStall, planAllowsModel, planExemptModels } from './trae-health.mjs';
import { codexLoginExpired, expiredCodexQuota } from './codex-quota.mjs';
import { MAIN_PROFILE, readRoutingAccount, readRoutingClaude } from './state.mjs';
import { readHubDrain } from './hub-admission.mjs';
import { routePure } from './pipeline/index.mjs';
import { dayExhaustion } from './pipeline/low-priority-start.mjs';
import { modelPreference, policyEffort, traeStrongDecision, QUEUE_NO_WORK_DEADLINE_MIN, traeStrongSource } from './pipeline/policy.mjs';
import { readQueue, queueWaiting, queueBusy } from './worker-queue.mjs';
import { processWorker, workerKey, workerRunStates } from './worker-events.mjs';
import { committedCutovers, cutoverTerminalReceipt, sameAttemptTurn, terminalAttemptStates } from './attempt-reconciliation.mjs';
import { readLeases } from './resource-data.mjs';
import { publishPersonalQuota, readRoutingObservations, saveRoutingObservations } from './routing-observations.mjs';
import { canonicalPathOptions, canonicalPath } from './launch-paths.mjs';
import { probeBrowserRuntime } from './browser-runtime.mjs';

const read = (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const lines = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').flatMap((l) => { try { const r = JSON.parse(l); return object(r) ? [r] : []; } catch { return []; } }); } catch { return []; } };
// A missing health ledger means no recorded failures; an unreadable ledger
// cannot assert that restrictions are clear.
const readHealth = file => { try { return JSON.parse(fs.readFileSync(file,'utf8')); }
  catch(e) { return e.code==='ENOENT'?{}:null; } };
// Public turn metadata only: no worker prompts, login/session files or provider calls.
const recentAstraQueue = (model, queues, models, lanes, health, now) => {
  const sources=[], times=[], fresh=t=>freshTraeQueueTime(t,now);
  if(![queues,models,lanes].every(object)) return {value:{blocked:true,sources:['unreadable recent-turn queue metadata']},sampledAt:now};
  for(const [thread,q] of Object.entries(queues)) if(object(q)&&fresh(q.at??q.t)
    &&modelId(q.modelId??q.model??models[thread])===model
    &&(q.position>0||['queued','waiting','stalled'].includes(q.state)||q.stalled===true)) {
    sources.push('queue-status'); times.push(q.at??q.t);
  }
  for(const r of [health,...Object.values(object(health?.pools)?health.pools:{})]) if(object(r)) {
    if(r.queueSignals!==undefined&&!Array.isArray(r.queueSignals)) return {value:{blocked:true,sources:['unreadable recent-turn health metadata']},sampledAt:now};
    for(const f of array(r.queueSignals)) if(object(f)&&fresh(f.t)&&modelId(f.model)===model) {
      sources.push('worker-health'); times.push(f.t);
    }
    if(r.failures!==undefined&&!Array.isArray(r.failures)) return {value:{blocked:true,sources:['unreadable recent-turn health metadata']},sampledAt:now};
    for(const f of array(r.failures)) if(object(f)&&fresh(f.t)&&modelId(f.modelId??f.model)===model
      &&(isQueueOrStall(f.why)||f.stalled===true)) {
      sources.push('worker-health'); times.push(f.t);
    }
  }
  return {value:{blocked:times.length>0,sources:[...new Set(sources)]},sampledAt:times.length?Math.max(...times):now};
};
const DEFAULT_MODELS = ['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.1-terra'];
function personalCatalog(name, home, shared, declared = DEFAULT_MODELS) {
  const cache = home ? read(path.join(home, 'models_cache.json')) : null;
  let entries = cache?.models ?? cache;
  // The shared catalog is a snapshot of main only. Other accounts need their own evidence.
  if (!Array.isArray(entries) && name === 'main') {
    const sharedCatalog = read(path.join(shared, 'model-catalog.json'));
    if (!sharedCatalog?.codexError) entries = sharedCatalog?.codex;
  }
  if (!Array.isArray(entries)) return array(declared);
  const currentRung = id => ['astra', 'sol'].includes(policyModel(id));
  const releases = entries.filter(m => m?.visibility !== 'hide' && currentRung(m?.slug)).map(m => m.slug);
  return [...array(declared).filter(id => !currentRung(id)), ...releases];
}
export const BROWSER_ORIGINS = ['*.bytedance.net', '*.byted.org', '*.larkoffice.com', '*.feishu.cn', '*.tiktok-row.net', '*.byteintl.net', '*.bytedance.com'];
export function taskContext(env = process.env) {
  return { taskId: 'unnamed-task', requestId: env.ROUTE_REQUEST_ID || randomUUID(), sandboxCeiling: 'danger-full-access' };
}
export function acquireRoute(parsed, { env = process.env, now = Number(env.ROUTE_NOW ?? Date.now()), root, readAccount = readRoutingAccount, readClaude = readRoutingClaude, readBrowserRuntime = probeBrowserRuntime, prior, refreshExclusions = false } = {}) {
  if (!nonnegative(now)) throw Error('ROUTE_NOW must be a finite epoch timestamp');
  const workerProviders = readWorkerProviders(env);
  const shared = env.RULES_SHARED || path.join(os.homedir(), '.claude/orchestrator/_shared');
  const cachePath = env.QUOTA_CACHE || path.join(shared, 'quota.json'), routeLog = env.ROUTE_LOG_FILE || path.join(shared, 'route-log.jsonl');
  const registryPath = accountRegistryPath(env);
  let registry, registryInvalid = false;
  try { registry = readAccountRegistry(registryPath, { strict: false }); }
  catch (e) { registryInvalid = e.code !== 'ENOENT'; }
  // An empty registry is the unconfigured state (readProfiles defaults to main).
  const personalAccounts = personalAccountIds(registry && Object.keys(registry).length ? registry : null);
  const collectedFrom = now;
  const cached = prior?.data ?? readRoutingObservations(cachePath,now);
  const data = object(cached) ? {...cached} : {};
  const invalidProfiles = new Set(Object.entries(object(registry)?registry:{}).filter(([,p])=>!object(p)).map(([name])=>name));
  const profiles = object(registry) ? {...registry} : {}, accounts = array(data?.codexAccounts).filter(object).map((a) => ({ ...a }));
  for (const [name, p] of Object.entries(profiles)) if (object(p) && !accounts.some((a) => a.name === name)) accounts.push({ name, kind: p.kind, stateUnknown: true });
  for(const a of accounts) if(!profiles[a.name]) profiles[a.name]={home:a.home,hub:a.hub,kind:a.kind,modelIds:a.modelIds,bin:a.bin};
  else if (prior && a.modelIds) profiles[a.name] = {...profiles[a.name], modelIds:a.modelIds};
  // A frozen clock or supplied snapshot is an offline replay; never query the
  // host for it. Live decisions refresh each account independently. In particular
  // a cached hub-down reading is checked again even inside the cache TTL.
  // --dry previews the real decision, so it reads state exactly like a real route (owner 2026-11-15: a preview that
  // skips the refresh showed a stale blocked Claude lane that the real route would not). It only skips logging/rotation.
  const live = env.ROUTE_NOW === undefined && !env.ROUTE_SNAPSHOT_FILE;
  const loginProbeProblems = [...(prior?.loginProbeProblems ?? [])];
  let monitorLogins = {};
  if (live) try { monitorLogins = readCompanyLogins(shared); } catch {}
  if (live && !prior) saveRoutingObservations(cachePath,data);
  if (live && !prior && !registryInvalid) for (const a of accounts) {
    const p = profiles[a.name], at = a.seenAt ?? data.checkedAt;
    if (!object(p) || !providerAllowed(workerProviders, accountKind(a.name, p))) continue;
    const reset=a.quotaOut?.resetsAt??a.usage?.resetsAt;
    const deniedUntilReset=a.kind==='ttadk' && reset>now && (!!a.quotaOut || /quota|daily token/i.test(a.reason??''));
    if ((parsed.flags.fresh || !deniedUntilReset) && (parsed.flags.fresh || refreshExclusions || a.stateUnknown || a.live !== true || !nonnegative(at) || now-at > 600000 || p.kind==='modelhub' || a.kind==='trae' && parsed.category==='browser')) {
      try {
        const observed = readAccount(a.name, p);
        const problem = loginToolProblem(observed?.companyLoginProblem);
        if (problem) loginProbeProblems.push({ account: a.name, kind: p.kind, problem });
        // An independent hub/catalog error need not invalidate a successful login status check.
        if (loginFact(observed?.companyLogin)) a.companyLogin = observed.companyLogin;
        if(!object(observed)||observed.stateUnknown||observed.statusReadFailed) throw Error('account status read incomplete');
        if (codexLoginExpired(a) && observed.live === true && !codexLoginExpired(observed)) {
          for (const field of Object.keys(expiredCodexQuota)) delete a[field];
        }
        Object.assign(a, observed, { seenAt: Date.now(), stateUnknown:observed.stateUnknown===true, transport: observed.live === true, statusSource: 'authenticated-status', observationStale:false });
        if (observed.quota === null && object(cached?.codexAccounts?.find(r=>r.name===a.name)?.quota))
          a.quota = cached.codexAccounts.find(r=>r.name===a.name).quota;
        if (a.kind === 'ttadk' && !observed.usage) {
          const previous=cached?.codexAccounts?.find(r=>r.name===a.name);
          a.usage = previous?.usage;a.usageSeenAt=previous?.usageSeenAt??data.checkedAt;
        } else if(a.kind==='ttadk') a.usageSeenAt=a.seenAt;
        profiles[a.name] = {...p, modelIds: observed.modelIds ?? p.modelIds};
        if (personalAccounts.includes(a.name) && (a.kind === 'chatgpt' || a.kind === undefined)) {
          try { publishPersonalQuota(cachePath, a); } catch { /* launch admission can refresh if the cache is busy */ }
        }
      } catch { a.statusSource = 'last-good-stale'; a.observationStale=true; }
    }
  }
  // The gateway answers 403 mid-turn once the daily quota is spent, before the proxy records a denial (VAK W1176/W1179):
  // a fresh dashboard reading at >=99.5% counts as used up until its reset.
  for (const a of accounts) {
    const u=a.kind==='ttadk' && a.healthy===true && !a.quotaOut && object(a.usage) ? a.usage : null;
    if (!u || !(u.resetsAt>now)) continue;
    const seen=a.usageSeenAt??a.seenAt??data.checkedAt;
    if (!nonnegative(seen) || now-seen > 1800000) continue;
    if (!(u.utilization>=99.5)) continue;
    a.healthy=false; a.quotaOut={kind:'daily',resetsAt:u.resetsAt,source:'dashboard'};
    a.reason=`its daily token quota is used up (dashboard ${Math.round(u.utilization ?? 100)}%); resets ${new Date(u.resetsAt).toISOString()}`;
  }
  // Runtime removal and host disconnects must be visible even inside the quota
  // cache TTL. Offline replay uses its supplied facts and never probes this host.
  if (live && !prior && !parsed.browserHost && ['browser', 'ui-browser', 'computer-use'].includes(parsed.category)) for (const a of accounts) {
    const profile = profiles[a.name];
    if (!providerAllowed(workerProviders, a.kind ?? profile?.kind)) continue;
    if (['ttadk', 'chatgpt'].includes(a.kind ?? profile?.kind ?? 'chatgpt')) {
      try { a.browserRuntime = readBrowserRuntime(a.name, profile, { desktop: parsed.category === 'computer-use' }); }
      catch { a.browserRuntime = { ready: false, why: `${a.name} browser runtime probe failed`, checkedAt: Date.now() }; }
    } else if (a.kind === 'trae' && parsed.category === 'browser') {
      const ready = a.traeBrowser === true && !a.observationStale;
      const detail = ready ? 'Playwright Extension MCP is ready' : a.observationStale ? 'Playwright Extension MCP readiness could not be refreshed'
        : a.browserError ?? 'Playwright Extension MCP readiness is not established';
      a.browserRuntime = { ready, why: `${a.name}: ${detail}`, checkedAt: Date.now() };
    }
  }
  if (live && !prior && providerAllowed(workerProviders, 'claude') && (parsed.flags.fresh || refreshExclusions || !Array.isArray(data.claude) || now-data.checkedAt > 600000
    || workerProviders && !data.claude.some(w => object(w) && !w.scoped && w.windowMins > 0))) {
    try { const observed=readClaude(); if(!Array.isArray(observed)||!observed.length) throw Error('Claude usage incomplete');
      data.claude = observed; data.claudeSeenAt = Date.now(); data.claudeObservationStale=false;
    } catch { data.claudeObservationStale=true; }
  }
  data.codexAccounts=accounts;
  if (live && !prior) saveRoutingObservations(cachePath,data);
  if (live) now=Math.max(now,Date.now()); // refreshed samples precede the live decision
  const loginFor = (kind, name, observed) => {
    const current = loginFact(observed);
    const saved = Object.hasOwn(monitorLogins, name) && monitorLogins[name]?.kind === kind ? monitorLogins[name] : null;
    const monitored = loginFact(saved);
    const latest = current && (!monitored || current.checkedAt > monitored.checkedAt) ? current : monitored;
    if (!latest) return null;
    const issue = loginIssue(kind, name, latest, now);
    if (!issue) return null;
    return { state: issue.state, checkedAt: latest.checkedAt, expiresAt: issue.expiresAt,
      since: loginIssue(kind, name, saved, now)?.state === issue.state ? saved.since ?? issue.since : issue.since };
  };
  const rows = readRecords(routeLog), quotaHistory = lines(env.QUOTA_LOG_FILE || path.join(shared, 'quota-log.jsonl'));
  const priorityQuotaData = readPriorityQuotaData(shared, quotaHistory, now, { routeRows: rows });
  const priorityQuotaPolicy = read(path.join(root, 'scripts/resource-policy.json'), {})?.traePriorityHeadroom ?? {};
  // A continuation reports a cumulative thread total. Keep the latest finished
  // sample per account, category and thread instead of counting every follow-up.
  const runUsage = new Map();
  for (const r of rows) {
    if (r.kind !== 'outcome' || !r.thread || !r.usageAccount || r.t > now || r.t < now - RUN_USAGE_HISTORY_MS
      || !Number.isSafeInteger(r.cumulativeInput) || r.cumulativeInput <= 0) continue;
    const key = JSON.stringify([r.usageAccount, r.category, r.thread]);
    if ((runUsage.get(key)?.t ?? 0) <= r.t)
      runUsage.set(key, { t: r.t, accountId: r.usageAccount, category: r.category, cumulativeInput: r.cumulativeInput });
  }
  const outcomes=dedupeOutcomes(rows.filter(r=>r.kind==='outcome'&&r.t<=now))
    .filter(r=>!r.reviewRun && r.role !== 'second' && !['review','review-high','adversarial','second-opinion'].includes(r.category));
  const projectProfiles = read(path.join(root,'references/project-risk-profiles.json'),{});
  const aliases = readProjectAliases(shared);
  const projectConfig = aliases.setting(projectProfiles, parsed.project) ?? {};
  const cachedAt = data.checkedAt ?? (env.ROUTE_SNAPSHOT_FILE ? read(env.ROUTE_SNAPSHOT_FILE)?.decisionAt : undefined);
  const cacheAgeMs = nonnegative(cachedAt) && cachedAt <= now ? now - cachedAt : null;
  const flags = parsed.flags, id = flags.name ?? parsed.taskId, role = parsed.role;
  const attempts = [];
  let savedQueueChoice = null;
  const injectedSnapshot=env.ROUTE_SNAPSHOT_FILE ? read(env.ROUTE_SNAPSHOT_FILE) : null;
  const retryHistory = parsed.failures > 0;
  const ownedDir = flags['task-dir'] ?? (flags.name && flags.project && !['.','..'].includes(flags.project) && /^[\w.-]+$/.test(flags.project)
    ? path.join(aliases.directory(flags.project, project => path.join(shared, '..', project)), 'tasks', id) : null);
  const metadata = file => { try { return fs.lstatSync(file).isSymbolicLink() ? null : read(file); } catch { return null; } };
  const sameId = (project, name) => name === id || aliases.names(parsed.project).length > 1
    && aliases.bareTask(project, name) === aliases.bareTask(parsed.project, id);
  const sameTask = r => object(r) && aliases.same(r.project, parsed.project) && r.category === parsed.category
    && sameId(r.project, r.taskId ?? r.name) && (r.role ?? 'primary') === role;
  const terminalByTurn = new Map();
  const terminalId = r => JSON.stringify([r.thread,r.turn]);
  for (const row of rows.filter(r => r.kind === 'outcome' && sameTask(r) && r.t <= now && r.thread && r.turn)) {
    const id = terminalId(row);
    // A correction is a new version of the same terminal event. Preserve its
    // confirmed execution fields when the correction only changes the verdict.
    terminalByTurn.set(id,{...terminalByTurn.get(id),...row});
  }
  const terminalOutcomes = [...terminalByTurn.values()];
  const turnOutcome = r => terminalByTurn.get(terminalId(r));
  // Terminal receipts outlive the automatic follower. Ordinary retries must
  // reconcile the same accepted turn, even when task-owned metadata is older.
  const scopedReceipt = r => object(r) && aliases.same(r.project, parsed.project)
    && sameId(r.project, r.taskId ?? r.name) && (r.role ?? 'primary') === role
    && (!r.category || r.category === parsed.category) && r.t <= now;
  const noWorkCancellation = result => ['confirmed-interrupted-no-work','confirmed-failed-no-work'].includes(result);
  const terminalReceipts = [];
  for (const r of rows.filter(scopedReceipt)) {
    if (r.kind === 'attempt-terminal' && terminalAttemptStates.has(r.state)) terminalReceipts.push(r);
    if (r.kind === 'queue-cancellation' && noWorkCancellation(r.cancellationResult))
      terminalReceipts.push({...r,state:'cancelled-no-work'});
    if (r.kind === 'reroute' && r.from?.threadId && r.from?.turnId
      && noWorkCancellation(r.cancellationResult ?? r.from.cancellationResult))
      terminalReceipts.push({...r,account:r.from.account,thread:r.from.threadId,turn:r.from.turnId,state:'cancelled-no-work'});
  }
  if (ownedDir) {
    const r = metadata(path.join(ownedDir,'reroute.json'));
    if (scopedReceipt(r) && r.from?.threadId && r.from?.turnId
      && r.from.workStarted === false && r.cancellationEvidenceId?.startsWith('cancelled-no-work:'))
      terminalReceipts.push({...r,account:r.from.account,thread:r.from.threadId,turn:r.from.turnId,state:'cancelled-no-work'});
  }
  const workerEvents = lines(path.join(shared,'worker-events.jsonl')).filter(r => r.t <= now);
  const workerReceipts=workerEvents.filter(scopedReceipt);
  for (const r of workerReceipts) {
    if (r.event === 'retired' || r.event === 'owner-interrupted' && r.status === 'interrupted'
      || r.event === 'running' && r.status === 'interrupted')
      terminalReceipts.push({...r,state:'interrupted'});
  }
  for(const cutover of committedCutovers(shared,parsed.owner).filter(r=>scopedReceipt({...r,t:r.t??0}))) {
    const target=cutover.successor;
    const ended=[...rows.filter(scopedReceipt),...workerReceipts].findLast(r=>sameAttemptTurn(r,target)
      && terminalAttemptStates.has(r.state??r.status) && r.mayRun!==true && r.t>=(cutover.t??0));
    const receipt=ended&&cutoverTerminalReceipt(cutover,target,ended.state??ended.status,ended.t);
    if(receipt)terminalReceipts.push(receipt);
  }
  const addActual = (actual, extra = {}) => {
    if (!actual) return;
    const accountId=Object.hasOwn(actual,'account') ? actual.account : actual.accountId
      ?? (actual.vendor==='claude' || familyOf(actual.modelId??actual.model)==='claude' ? 'claude' : actual.vendor==='codex' ? 'main' : undefined);
    attempts.push({ id: `actual-${attempts.length}`, taskId: id, role, state: 'failed', actualStatus: 'KNOWN',
      actual: { accountId, ...(actual.accountStatus?{accountStatus:actual.accountStatus}:{}), modelId: modelId(actual.modelId ?? actual.model), effort: actual.effort }, failureKind: 'infra', ...extra });
  };
  let missingTerminalActual=false;
  const ingestAttempt = r => {
    if (!sameTask(r) || r.dry === true || r.launched === false || r.state==='planned') return;
    const newest = rows.findLast(row => sameTask(row) && row.kind === 'launch-model' && row.accepted === true
      && row.thread === r.thread && row.turn === r.turn && row.account === (r.account ?? r.actual?.accountId)
      && row.t <= now && row.t >= (r.t ?? 0));
    if (newest) r = {...r,...newest};
    const receipt = terminalReceipts.findLast(row => row.thread && row.turn && row.thread === r.thread && row.turn === r.turn
      && row.account === (r.account ?? r.actual?.accountId) && row.t >= (r.t ?? 0));
    if (receipt && ['starting','queued','running','cancel-pending','UNKNOWN'].includes(r.state))
      r = {...r,state:receipt.state,...(receipt.supersededBy?{supersededBy:receipt.supersededBy}:{}),usefulWork:receipt.state === 'cancelled-no-work' ? false : r.usefulWork};
    if (receipt?.state === 'cancelled-no-work' && r.state === 'cancelled-no-work' && r.usefulWork === false
      && (receipt.kind === 'queue-cancellation' || receipt.reason === 'queue-too-slow'))
      r = {...r,failureKind:'infra',rerouteReason:'queue-too-slow',
        cancellationEvidenceId:receipt.cancellationEvidenceId ?? `queue-cancellation:${r.thread}:${r.turn}`};
    if (transportOutcome(turnOutcome(r)) || transportOutcome(r)) {
      attempts.push({ ...r, id: r.id ?? `transport-${r.thread}-${r.turn}`, taskId: id, role,
        state: 'transport-failed', failureKind: 'transport-failed' });
      return;
    }
    const outcome = turnOutcome(r);
    if ((!flags['failure-kind'] || flags['failure-kind'] === 'infra') && environmentOutcome(outcome))
      r = { ...r, state: 'failed', failureKind: 'infra', environmentBlocked: true };
    else if (outcome?.result) r = {...r, result:outcome.result, ...(outcome.cause ? {cause:outcome.cause} : {})};
    if (outcome?.correction && outcome.result !== 'pass' && ['quality','spec','process'].includes(outcome.failureKind))
      r = {...r, failureKind:outcome.failureKind, qualityFailure:true};
    const terminal=terminalAttemptStates.has(r.state);
    if ((!terminal && !['starting','queued','running','cancel-pending','UNKNOWN'].includes(r.state))
      || (r.kind && !['attempt','launch','launch-model'].includes(r.kind)) || r.accepted===false) return;
    if(terminal && r.actualStatus!=='KNOWN') {
      // An unconfirmed actual from a finished attempt cannot block a count-only
      // retry. Continue the named-log/first-rung lookup; live UNKNOWN states stay.
      missingTerminalActual=true;
      return;
    }
    const prior=r.actual, vendor=prior?.vendor??r.vendor;
    const actual=object(prior)?{...prior,accountId:prior.accountId??prior.account??r.accountId??r.account
      ??(vendor==='claude'||familyOf(prior.modelId??prior.model)==='claude'?'claude':vendor==='codex'?'main':undefined)}:prior;
    attempts.push({...r,id:r.id??`metadata-${attempts.length}`,taskId:r.taskId??id,role:r.role??role,actual,
      failureKind:r.failureKind??(parsed.failures?parsed.failureKind:'infra')});
  };
  if (flags.actual) for (const tuple of flags.actual.split(',')) {
    const m = /^(codex|claude):([\w.-]+):(low|medium|high|xhigh|max)(?:@([\w.-]+))?$/.exec(tuple);
    if (!m) throw Error('--actual takes vendor:model:effort[@account] (comma-separated launch order)');
    addActual({ model: m[2], effort: m[3], account: m[4] ?? null, accountStatus:m[4]?'KNOWN':'UNKNOWN' },
      { source:'explicit-actual', failureKind: parsed.failures ? parsed.failureKind : 'infra' });
  }
  // Explicit launch-order tuples may identify the same finished transport turn.
  // Bind newest-to-oldest once each, so equal tuples from earlier quality turns
  // keep their floor rather than all inheriting the newest transport result.
  if (flags.actual) {
    const terminal = terminalOutcomes.filter(r => r.actualStatus === 'KNOWN').toReversed();
    for (const attempt of attempts.toReversed()) {
      const index = terminal.findIndex(row => {
        const actual = Array.isArray(row.actual) ? row.actual.at(-1) : row.actual;
        return actual && modelId(actual.modelId ?? actual.model) === attempt.actual.modelId
          && actual.effort === attempt.actual.effort && (actual.accountId ?? actual.account) === attempt.actual.accountId;
      });
      if (index < 0) continue;
      const [row] = terminal.splice(index,1);
      if (transportOutcome(turnOutcome(row))) Object.assign(attempt,{state:'transport-failed',failureKind:'transport-failed',thread:row.thread,turn:row.turn});
      else if ((!flags['failure-kind'] || flags['failure-kind'] === 'infra') && environmentOutcome(row))
        Object.assign(attempt,{failureKind:'infra',environmentBlocked:true,thread:row.thread,turn:row.turn});
    }
  }
  if (retryHistory && flags['previous-attempt'] && !flags.actual) {
    const dir = path.resolve(flags['task-dir'] ?? '.'), file = path.resolve(dir, flags['previous-attempt']);
    if (!file.startsWith(`${dir}${path.sep}`) || !['attempts.json', 'actual-attempts.json', 'launch.json'].includes(path.basename(file))) throw Error('--previous-attempt must name task-owned attempts.json, actual-attempts.json or launch.json');
    let cursor=file;
    while(cursor!==dir) { if(fs.lstatSync(cursor).isSymbolicLink()) throw Error('--previous-attempt cannot follow a symlink'); cursor=path.dirname(cursor); }
    const recorded=read(file,[]);
    if(Array.isArray(recorded)) recorded.forEach(ingestAttempt);
    else if(object(recorded)&&Array.isArray(recorded.attempts)) recorded.attempts.forEach(ingestAttempt);
    else if(object(recorded)&&('actualStatus' in recorded || 'state' in recorded)) ingestAttempt(recorded);
    else throw Error('--previous-attempt contains no attested actual attempts');
  }
  if (retryHistory && !flags.actual && !attempts.length) {
    if (ownedDir) {
      for (const file of ['actual-attempts.json','attempts.json','launch.json']) {
        const record=metadata(path.join(ownedDir,file));
        const rows=Array.isArray(record)?record:array(record?.attempts);
        rows.forEach(ingestAttempt);
        if (!rows.length && record) ingestAttempt(record);
        if(attempts.length) break;
      }
    }
  }
  if (retryHistory && !flags.actual && !attempts.length) {
    // Pre-RPC launch audits, route decisions and outcomes alone cannot attest
    // execution. Only scoped accepted/terminal actual-launch records qualify.
    const launched = rows.filter(r=>sameTask(r) && r.t<=now && r.dry!==true && r.launched!==false
      && (r.kind==='attempt' || (['launch-model','launch'].includes(r.kind) && r.accepted===true && r.thread && r.turn)));
    const latest = new Map();
    for (const row of launched) {
      const key = row.id ?? (row.thread && row.turn ? `${row.account}:${row.thread}:${row.turn}` : `attempt-${row.t}`);
      if (!latest.has(key) || latest.get(key).t <= row.t) latest.set(key,row);
    }
    for (const row of latest.values()) ingestAttempt({...row,id:row.id??`launch-${row.t}`});
  }
  // A queue source has a separate receipt; do not replace or reinterpret
  // the actual tuples of earlier quality retries. Keep old recovery argv readable.
  let queueSource;
  if (parsed.autoRerouteDepth > 0 && ownedDir) {
    const r = metadata(path.join(ownedDir,'reroute.json'));
    // The directly spawned preflight can forecast the post-cancel route. A
    // pending preview is never reusable cancellation evidence by another run.
    const preflight = r?.status==='routing' && typeof r.pendingCancellationId==='string' && r.pendingCancellationId===env.ORCH_QUEUE_PREFLIGHT;
    const evidenceId = preflight ? r.pendingCancellationId : r?.cancellationEvidenceId;
    const source = r?.from, previous = attempts[0];
    const separateQueueSource = r?.queueSourceFromReceipt === true && r.reason === 'queue-too-slow'
      && source?.threadId && source.turnId && source.account && source.model && source.effort
      && typeof evidenceId === 'string' && (source.workStarted === false && evidenceId.startsWith('cancelled-no-work:')
        && (preflight || noWorkCancellation(source.cancellationResult))
        || source.workStarted === true && evidenceId.startsWith('interrupted-mid-turn:') && source.cancellationResult === 'confirmed-interrupted');
    const legacyMatch = !r?.queueSourceFromReceipt && flags.actual && attempts.length === 1 && previous?.actual && source
      && previous.actual.accountId === source.account && previous.actual.modelId === modelId(source.model)
      && previous.actual.effort === source.effort;
    if (sameTask(r) && r.depth === parsed.autoRerouteDepth && typeof evidenceId==='string' && evidenceId.length>0
      && (separateQueueSource || legacyMatch)) {
      if (separateQueueSource) {
        const live = attempts.findIndex(a => a.thread === source.threadId && a.turn === source.turnId
          && a.actual?.accountId === source.account && !a.qualityFailure
          && (['starting','queued','running','cancel-pending','UNKNOWN','interrupted'].includes(a.state)
            || a.state === 'cancelled-no-work' && a.rerouteReason === 'queue-too-slow'));
        if (live >= 0) attempts.splice(live, 1);
        queueSource = { id:evidenceId, taskId:id, role, thread:source.threadId, turn:source.turnId, actualStatus:'KNOWN',
          actual:{accountId:source.account, modelId:modelId(source.model), effort:source.effort} };
      }
      const attempt = queueSource ?? previous;
      const denial = r.reason === 'provider-quota-denied' && personalAccounts.includes(r.from.account) ? metadata(denialFile(shared, r.from.account, personalAccounts)) : null;
      const terminalProviderDenial = denial?.account === r.from.account && denial?.code === 'usageLimitExceeded'
        && array(denial.receipts ?? [denial]).some(receipt => receipt.thread === r.from.threadId && receipt.turn === r.from.turnId)
        && evidenceId.startsWith('provider-quota-denied:');
      const terminalHandoff = r.from.threadId && evidenceId.startsWith(r.reason + ':')
        && (r.reason === 'thread-too-large' || r.reason === 'cursor-quota-exhausted' && r.from.account === 'cursor'
          || (['ttadk-quota-exhausted', 'ttadk-model-expired'].includes(r.reason) && r.from.turnId
          && profiles[r.from.account]?.kind === 'ttadk'));
      Object.assign(attempt,{
        state:terminalHandoff || r.reason === 'provider-quota-denied'?'failed':r.from.workStarted?'interrupted':'cancelled-no-work',usefulWork:!!r.from.workStarted,cancellationEvidenceId:evidenceId,
        ...(terminalProviderDenial ? { terminalProviderDenial: true } : {}),
        ...(terminalHandoff ? { terminalHandoff: true } : {}),
        ...(r.decision === traeStrongDecision && r.reason === 'queue-too-slow' && r.from.workStarted === false
          && r.from.waitedMin >= QUEUE_NO_WORK_DEADLINE_MIN && evidenceId.startsWith('cancelled-no-work:')
          && traeStrongSource(profiles[r.from.account]?.kind, r.from.model)
          ? { rerouteDecision: traeStrongDecision } : {}),
        rerouteReason:r.reason,queueWaitMinutes:r.reason==='queue-too-slow'?r.from.waitedMin:null,predictedStartMin:r.from.predictedStartMin??null,
        ...(separateQueueSource && r.status==='parked' ? {queueParked:true} : {}),
        failureKind:r.reason==='policy-block'?'policy-block':'infra'});
      const choice=r.route?.plan?.task?.queueOwnerChoice;
      if(r.from.workStarted && choice?.midTurn && choice.decisionId===r.selection?.noticeId
        && choice.owner===r.selection.owner && choice.candidateId===r.selection.option?.candidateId
        && choice.candidateId===r.route.plan.primary?.candidate.id)
        savedQueueChoice={...choice,previousAttemptId:attempt.id};
    }
  }
  if (flags['failure-kind'] && !flags.actual && attempts.length && parsed.autoRerouteDepth === 0) {
    if (!transportOutcome(attempts.at(-1))) attempts.at(-1).failureKind = parsed.failureKind;
    if (parsed.failures && parsed.failureKind === 'tool' && ['completed','succeeded'].includes(attempts.at(-1).state)) attempts.at(-1).state='failed';
  }
  // Terminal transport evidence can be known even when execution-model evidence is missing.
  if (retryHistory && !flags.actual) for (const row of terminalOutcomes.filter(transportOutcome)) {
    if (!attempts.some(a => a.thread === row.thread && a.turn === row.turn))
      ingestAttempt({ ...row, state: 'transport-failed' });
  }
  // --actual may carry only the latest tuple. Earlier confirmed environment
  // turns still explain the retry count and retain their own execution floor.
  if (retryHistory && (!flags['failure-kind'] || flags['failure-kind'] === 'infra')) for (const row of terminalOutcomes.filter(environmentOutcome)) {
    if (!attempts.some(a => a.thread === row.thread && a.turn === row.turn)) {
      const actual = Array.isArray(row.actual) ? row.actual.at(-1) : row.actual;
      addActual(actual, { thread:row.thread, turn:row.turn, actualStatus:row.actualStatus,
        failureKind:'infra', environmentBlocked:true });
      if (!actual) attempts.push({ id:`environment-${row.thread}-${row.turn}`, taskId:id, role,
        state:'failed', actualStatus:'UNKNOWN', thread:row.thread, turn:row.turn,
        failureKind:'infra', environmentBlocked:true });
    }
  }
  let retryAssumption = missingTerminalActual ? 'A finished attempt had no confirmed actual tuple; using the next available recorded retry baseline.' : null;
  if (retryHistory && !attempts.length && !['tool','infra'].includes(parsed.failureKind)) {
    const deviceAccounts=env.ROUTE_SNAPSHOT_FILE?array(injectedSnapshot?.accounts):accounts;
    const a = workerProviders?.allow.includes('claude') ? {kind:'claude'} : deviceAccounts.some(a=>['trae','ttadk'].includes(a.kind)) && !['image-gen','claude-tools','computer-use'].includes(parsed.category) ? {kind:'trae'} : {kind:'chatgpt'}, initial = createTaskSpec({...parsed, flags:{...flags,failures:'0'}, failures:0, previousAttempts:[]});
    const model = modelId(modelPreference(initial,a,workerProviders ? {workerProviders} : null)[0]), effort = policyEffort(initial,{family:familyOf(model),modelId:model},a,{accounts:[],...(workerProviders ? {workerProviders} : {})});
    addActual({model,effort,account:familyOf(model)==='claude'?'claude':a.kind==='trae'?'assumed-company':'assumed-personal'}, {id:'assumed-first-rung',failureKind:parsed.failures?parsed.failureKind:'infra',assumed:true});
    retryAssumption = `No actual launch history found; assumed first category ladder rung ${model}/${effort} for --failures ${parsed.failures}.`;
  }
  if (queueSource) attempts.push(queueSource);
  // Public per-thread queue metadata explains the live-attempt gate. Launch
  // time is not queue time, and another turn or a stale sample cannot supply it.
  for (const a of attempts.filter(a => ['starting','queued','running','cancel-pending','UNKNOWN'].includes(a.state))) {
    const home = profiles[a.actual?.accountId]?.home;
    const queue = home && a.thread ? readQueue(home, a.thread) : null;
    const at = queue?.at ?? queue?.t;
    if (a.turn && queue?.turnId === a.turn && ['queued','waiting'].includes(queue.state) && !queue.reporting && !queue.completing
      && nonnegative(queue.since) && queue.since <= now && nonnegative(at) && at <= now && now-at <= 1800000)
      Object.assign(a, { queueState: queue.state, queueSince: queue.since, queueWaitMinutes: (now-queue.since)/60000 });
  }
  const writes = parsed.writes || !!flags.signing;
  const sandbox = flags['needs-res'] || flags['needs-device'] || flags['needs-git-write'] ? parsed.sandbox
    : flags.sandbox ?? (writes ? 'danger-full-access' : parsed.runsTests ? 'workspace-write' : 'read-only');
  let task = createTaskSpec({ ...parsed, taskId: id, writes, sandbox, sandboxCeiling: 'danger-full-access', previousAttempts: attempts,
    ...(savedQueueChoice?{queueOwnerChoice:savedQueueChoice}:{}),
    flags:canonicalPathOptions({...flags}, parsed.needsRes === true),
    projectProfiles,
    allowedOrigins: !parsed.browserHost && ['browser', 'ui-browser'].includes(parsed.category) ? [...BROWSER_ORIGINS, ...array(projectConfig.browserOrigins), ...(parsed.category === 'ui-browser' ? ['localhost', '127.0.0.1'] : []), ...parsed.allowedOrigins] : parsed.allowedOrigins,
    floor: { profileIds: [], previousAttemptIds: [], relationVersion: VERSION, historyStatus: attempts.length || !parsed.failures ? 'KNOWN' : 'UNKNOWN' } });
  const finish = snapshot => {
    // An attempt on a provider that is now off did not fail on an allowed channel.
    if (workerProviders) {
      for (const a of attempts) if (a.failureKind === 'tool' && a.actual && !snapshot.accounts.some(p => p.id === a.actual.accountId))
        a.browserChannel ??= accountKind(a.actual.accountId, profiles[a.actual.accountId]);
      task = createTaskSpec({...task,previousAttempts:attempts});
    }
    const unknownToolChannels = workerProviders ? [] : attempts.filter(a=>a.failureKind==='tool' && !snapshot.accounts.some(p=>p.id===a.actual?.accountId));
    if(retryHistory && unknownToolChannels.length && ['browser','ui-browser','computer-use'].includes(task.category)) {
      const baseline = createTaskSpec({...task,previousAttempts:attempts.filter(a=>!unknownToolChannels.includes(a)),failures:0,
        flags:{...task.flags,failures:'0'},floor:{...task.floor,historyStatus:'KNOWN'}});
      const first=routePure(baseline,snapshot), candidate=(first.primary??first.primaryProposal)?.candidate;
      if(candidate) {
        const channel=snapshot.accounts.find(p=>p.id===candidate.accountId)?.kind;
        for(const a of unknownToolChannels) Object.assign(a,{browserChannel:channel,assumedChannel:true});
        task=createTaskSpec({...task,previousAttempts:attempts});
        retryAssumption=`Prior actual browser account is unknown; assumed failed ${channel} channel from the cached initial route, preserving the supplied model/effort floor.`;
      }
    }
    if (retryHistory && !attempts.length && parsed.failureKind === 'tool' && !workerProviders) {
      const inferred = [];
      for (let i=0; i<parsed.failures; i++) {
        const baseline = createTaskSpec({...task, failures:0, previousAttempts:inferred, flags:{...task.flags, failures:'0'},
          floor:{...task.floor, historyStatus:'KNOWN'}});
        const plan = routePure(baseline, snapshot), candidate = (plan.primary ?? plan.primaryProposal)?.candidate;
        if (!candidate) break;
        inferred.push({id:`assumed-tool-channel-${i}`,taskId:id,role,state:'failed',actualStatus:'KNOWN',assumed:true,
          actual:{accountId:candidate.accountId,modelId:candidate.modelId,effort:candidate.effort},failureKind:'tool'});
      }
      task = createTaskSpec({...task,previousAttempts:inferred,floor:{...task.floor,historyStatus:inferred.length?'KNOWN':'UNKNOWN'}});
      retryAssumption = `No actual launch history found; assumed ${inferred.length} failed browser channel(s) from the cached initial route for --failures ${parsed.failures}.`;
    }
    return {task,snapshot,data,profiles,routeLog,now,root,retryAssumption,cacheAgeMs,loginProbeProblems,refreshRequired:live&&!!flags.fresh,
      trustedCwd: (flags['trusted-cwd'] ?? projectConfig.root ?? projectConfig.projectRoot)
        ? canonicalPath(flags['trusted-cwd'] ?? projectConfig.root ?? projectConfig.projectRoot) : null,
      slowTests: Array.isArray(projectConfig.slowTests) ? projectConfig.slowTests : []};
  };
  if (env.ROUTE_SNAPSHOT_FILE) return finish(createSnapshot({ ...injectedSnapshot, workerProviders,
    transportFailures: [...array(injectedSnapshot.transportFailures), ...rows.filter(r => r.kind === 'outcome' && transportOutcome(r))] }, { now }));
  const fallbackFile = env.PERSONAL_FALLBACK_FILE || path.join(shared, 'personal-fallback.json');
  const personalFallback = read(fallbackFile, fs.existsSync(fallbackFile) ? null : read(path.join(root, 'references/personal-fallback.json')));
  const personalPriority = activePersonalPriority(read(path.join(shared, PERSONAL_PRIORITY_FILE)), now, personalAccounts);
  const at = data?.checkedAt, globalStamp = (value, sampledAt = at, maxAgeMs = 600000) => ({ status: 'KNOWN', value, sampledAt, receivedAt: now, maxAgeMs, source: 'public-status-cache' });
  const baseCaps = (vision = true) => ({ search: true, browser: vision, 'signed-in-browser': vision, 'desktop-tool': vision, vision, 'image-generation': true, 'claude-tools': true });
  const models = new Map(), normalized = [], lanes = [], health = [];
  const liveWorkers = new Map();
  // A newer turn on the same thread, or a terminal observation, supersedes a
  // retained queue file row. No hub RPC or provider probe is needed here.
  for (const { row } of [...workerRunStates(workerEvents).values()].sort((a,b) => a.i - b.i))
    if (!processWorker(row)) liveWorkers.set(workerKey(row), row);
  const add = (a, isClaude = false) => {
    const accountAt = isClaude ? data.claudeSeenAt ?? at : a.seenAt ?? at;
    const stamp = (value, sampledAt = accountAt, maxAgeMs = 600000) => ({...globalStamp(value,sampledAt,maxAgeMs),
      source:(isClaude?data.claudeObservationStale:a.observationStale)?'last-good-stale':'public-status-cache'});
    const kind = isClaude ? 'claude' : a.kind ?? 'chatgpt', name = isClaude ? 'claude' : a.name, company = ['ttadk', 'trae', 'modelhub'].includes(kind);
    if (kind === 'chatgpt' && codexLoginExpired(a)) Object.assign(a, expiredCodexQuota);
    const profile = profiles[name] ?? a, home = profile.home ?? a.home;
    const hub = profile.hub ?? (!registryInvalid && !registry?.main && name === 'main' ? MAIN_PROFILE.hub : null);
    let hubDrain;
    if (live && !isClaude && hub) {
      try { hubDrain = readHubDrain(os.homedir(), hub, now); }
      catch { hubDrain = { expiresAt: null }; } // The launcher also refuses an unreadable fence.
    }
    const profileCatalog=company&&a.models===undefined&&(Array.isArray(profile.models)||object(profile.modelIds));
    let catalog = (isClaude ? ['haiku', 'sonnet', 'opus', 'fable']
      : company ? array(a.models ?? profile.models ?? Object.keys(profile.modelIds ?? {}))
      : personalCatalog(name, home, shared, a.models ?? profile.models)).map(modelId);
    if (kind === 'ttadk' && home) {
      try { catalog = availableTtadkModels(home, catalog); }
      catch { catalog = []; } // An unreadable exclusion record cannot prove model access.
    }
    const healthRaw = home ? readHealth(path.join(home, 'worker-health.json')) : {}, h=object(healthRaw)?healthRaw:{};
    const plan = kind === 'trae' ? h.planQuota : null;
    const planExempt = plan ? new Set(planExemptModels(plan)) : new Set();
    const accountHealthy = a.healthy || (planExempt.size > 0 && !a.stateUnknown && !a.statusReadFailed
      && !a.hubBroken && !a.paused);
    const unknownHealth = !object(healthRaw) || (h.pools !== undefined && !object(h.pools)) || (h.modelPauses !== undefined && !object(h.modelPauses))
      || Object.values(h.pools??{}).some((r)=>!object(r)) || Object.values(h.modelPauses??{}).some((r)=>!object(r));
    const currentLimit=kind==='ttadk'&&home?read(path.join(home,'quota-limit.json')):null;
    const personalLimit = kind === 'chatgpt' && personalAccounts.includes(name) ? activePersonalProviderDenial({ shared, account: name, personalAccounts, observation: { ...a, seenAt: accountAt }, now }) : null;
    const quotaDenied = (kind === 'modelhub' && a.active >= a.maxTurns) || currentLimit?.resetsAt>now || !!(a.quotaOut && (!a.quotaOut.resetsAt || a.quotaOut.resetsAt>now)) || (!a.healthy && /quota|daily token/i.test(a.reason ?? ''));
    const windows = array(isClaude ? data.claude : a.windows), badWindows = (isClaude ? data.claude : a.windows) !== undefined
      && (!Array.isArray(isClaude ? data.claude : a.windows) || windows.some((w)=>!object(w)));
    // Under the switch, missing usage cannot hold Claude work. A last reading is
    // still a lower bound until its own reset, so a spent window stays spent.
    const claudeOpen = isClaude && !!workerProviders;
    const observedWindows = claudeOpen ? windows.filter(w => object(w) && w.resetsAt > now) : windows;
    const spent = (claudeOpen && data.claudeObservationStale ? observedWindows : windows).some((w) => object(w)&&!w.scoped && (w.used >= 99 || (w.windowMins < 1440 && w.used >= 95)) && (!w.resetsAt || w.resetsAt > now));
    const browser = kind === 'trae' && task.category === 'browser'
      ? (a.browserRuntime?.ready ?? a.traeBrowser) === true
      : isClaude || a.browser === true || profile.browser === true || a.browserRuntime?.ready === true || (kind === 'trae' && a.traeBrowser === true);
    const desktop = !isClaude && kind!=='trae' && (a.desktop ?? profile.desktop ?? browser) === true;
    const caps = { search: isClaude || kind === 'chatgpt' || kind === 'trae' || (a.search === true && a.searchLive !== false),
      browser: browser || a.publicBrowser === true, 'signed-in-browser': browser, 'desktop-tool': desktop, vision: true,
      'image-generation': kind === 'chatgpt', 'claude-tools': isClaude };
    for (const origin of task.allowedOrigins) caps[`origin:${origin}`] = browser || a.publicBrowser === true;
    for (const app of task.allowedApps) caps[`app:${app}`] = desktop;
    const quota = [], daily = normalizeTraeDaily(plan ? null : a.quota?.daily);
    if (kind === 'ttadk') quota.push({ bucketId: 'ttadk-daily', unit: 'tokens', usage: stamp(a.usage,a.usageSeenAt??accountAt), priority: stamp('available') });
    if (kind === 'trae') for (const [m, q] of Object.entries(daily)) quota.push({ bucketId: modelId(m), unit: 'model-bucket',
      usage: stamp(q, a.quota.sampledAt, 1800000), priority: stamp(q?.depleted ? 'depleted' : 'available', a.quota.sampledAt, 1800000),
      ...priorityQuotaData(name, modelId(m), q, a.quota.sampledAt) });
    let burn = null;
    const prior = quotaHistory.filter((r) => r.t < at && r.t >= now - 7200000 && r.ttadk?.name === name && r.ttadk?.resetsAt === a.usage?.resetsAt).sort((a,b) => a.t-b.t)[0];
    if (prior && a.usage && at - prior.t >= 600000 && a.usage.used >= prior.ttadk.used) burn = { resetsAt: a.usage.resetsAt,
      projectedAtReset: a.usage.used + (a.usage.used - prior.ttadk.used) / (at - prior.t) * (a.usage.resetsAt - at) };
    const declared=(value)=>isClaude||profileCatalog?{...globalStamp(value,now),source:'declared-harness'}:stamp(value);
    const history = data.history?.[isClaude ? 'claude' : `codex:${name}`];
    const personal = kind === 'chatgpt' && personalAccounts.includes(name);
    const budget = personalBudget(observedWindows, a.resets, history, now, isClaude);
    if (personal) {
      const card = array(a.resets?.credits).filter(c => c?.id && (c.expiresAt == null || c.expiresAt > now))
        .sort((a,b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))[0];
      budget.redemption = card && (personalLimit || quotaDenied || a.allowed === false)
        ? { account: name, cardId: card.id, expiresAt: card.expiresAt } : null;
    }
    if (kind === 'chatgpt' && name === personalPriority?.account) budget.weekly = weeklyProjection(windows, history, now);
    const localLoginProblem = loginProbeProblems.find(problem => problem.account === name)?.problem;
    const companyLogin = localLoginProblem ? null : loginFor(kind, name, a.companyLogin);
    normalized.push({ id: name, kind, catalog: declared(catalog), ...(companyLogin ? { companyLogin } : {}),
      auth: claudeOpen ? globalStamp(true, now) : stamp(((registryInvalid||invalidProfiles.has(name))&&!isClaude||a.stateUnknown||localLoginProblem)?null:a.auth ?? (isClaude ? Array.isArray(data.claude)?true:null : company ? accountHealthy || quotaDenied : a.live === true)),
      transport: localLoginProblem === 'cli-not-runnable' ? globalStamp(false, now)
        : claudeOpen ? globalStamp(true, now) : stamp(a.stateUnknown?null:a.transport ?? (isClaude ? Array.isArray(data.claude)?true:null : a.live ?? (company ? accountHealthy || quotaDenied : null))), health: declared(!unknownHealth && (claudeOpen || !badWindows)),
      capabilities: Object.fromEntries(Object.entries(caps).map(([k,v]) => [k,declared(v)])), quota, burn: stamp(burn),
      ...(a.browserRuntime ? { browserRuntime: { ...stamp(a.browserRuntime, a.browserRuntime.checkedAt, 30000), source: 'local-browser-runtime' } } : {}),
      providerDenied: personalLimit || currentLimit?.resetsAt>now?globalStamp(true,now):claudeOpen?globalStamp(spent,now):stamp(quotaDenied || (kind === 'chatgpt' && personalAccounts.includes(name) ? a.allowed === false : !company && spent)), denialResetAt: (claudeOpen ? v => globalStamp(v,now) : stamp)(personalLimit?.resetsAt ?? currentLimit?.resetsAt ?? a.quotaOut?.resetsAt ?? a.usage?.resetsAt ?? windows.find((w) => w?.used >= 95)?.resetsAt),
      resets: a.resets, workerClass: a.workerClass, ...(hubDrain ? { hubDrain } : {}),
      budget:claudeOpen ? globalStamp(budget,now) : stamp(budget) });
    const appendPause = (r, extra = {}) => {
      if (!object(r) || (!(r.pausedUntil > now) && r.kind !== 'hard')) return;
      health.push({ accountId: name, modelId: null, family: null, generation: String(r.generation ?? r.t ?? r.pausedUntil),
        restricted: true, until: r.pausedUntil, recovery: r.kind === 'hard' ? 'awaiting-probe' : 'not-due', evidence: stamp(true), ...extra });
    };
    appendPause(h); for (const [family,r] of Object.entries(object(h?.pools) ? h.pools : {})) appendPause(r,{family});
    if (plan) {
      const blockedModels = catalog.filter(m => !planAllowsModel(plan, m));
      if (!catalog.length) health.push({ accountId: name, generation: plan.incident, restricted: true, recovery: 'awaiting-probe',
        evidence: globalStamp(true, now), planQuota: { since: plan.since, lastProbeAt: plan.lastProbeAt } });
      else for (const [index, m] of blockedModels.entries()) health.push({ accountId: name, modelId: m,
        generation: plan.incident, restricted: true, recovery: 'awaiting-probe', evidence: globalStamp(true, now),
        ...(index === 0 ? { planQuota: { since: plan.since, lastProbeAt: plan.lastProbeAt } } : {}) });
    }
    for (const [m,r] of Object.entries(object(h?.modelPauses) ? h.modelPauses : {})) {
      if (r?.kind === 'model-access' && Number.isFinite(r.pausedUntil)) health.push({ accountId: name, modelId: modelId(m),
        generation: r.generation, restricted: true, until: r.pausedUntil,
        recovery: now < r.pausedUntil ? 'not-due' : 'awaiting-probe', modelAccess: true,
        probeInFlight: Number.isFinite(r.probingAt) && r.probingAt <= now && now - r.probingAt < 600000, evidence: stamp(true) });
      else if (r?.pausedUntil > now) appendPause(r,{modelId:modelId(m)});
    }
    // queue-state.json is a family rollup, not attributable lane evidence.
    const telemetry = home ? readHealth(path.join(home,'lane-state.json')) : {}, load = object(a.load) ? a.load : {};
    const queueStatus = kind === 'trae' && home ? readHealth(path.join(home,'queue-status.json')) : {};
    const threadModels = kind === 'trae' && home ? readHealth(path.join(home,'thread-models.json')) : {};
    const legacyQueueStatus = object(queueStatus) ? Object.fromEntries(Object.entries(queueStatus)
      .filter(([,q]) => !q?.turnId || !Number.isFinite(q.since))) : queueStatus;
    const queuesByModel = new Map();
    for (const [thread, q] of Object.entries(queueStatus ?? {})) {
      if (!q?.turnId || !queueWaiting(q) || queueBusy(q, now)) continue;
      const worker = liveWorkers.get(workerKey({account:name,thread}));
      if (worker?.turn !== q.turnId || worker.settled || worker.reporting || terminalAttemptStates.has(worker.status)
        || !(worker.event === 'running' || worker.mayRun === true)) continue;
      const model = modelId(q.modelId ?? q.model ?? worker.model ?? threadModels?.[thread]);
      const sample = traeTurnQueueSample(thread,q,now);
      if (!sample) continue;
      if (!queuesByModel.has(model)) queuesByModel.set(model,[]);
      queuesByModel.get(model).push(sample);
    }
    for (const m of catalog) {
      const family = familyOf(m), vision = !['deepseek','kimi'].includes(family), modelCaps = baseCaps(vision);
      models.set(m, { id:m, efforts: ['low','medium','high','xhigh','max'], capabilities:modelCaps, largeOutput: family !== 'deepseek' });
      const q = daily[m], sample = a.quota?.sampledAt;
      const freshQuota = nonnegative(sample) && sample <= now && now-sample <= 1800000 && (!q?.resetsAt || q.resetsAt>now);
      const explicitFree = (a.quotaKeys && Object.hasOwn(a.quotaKeys,m) && a.quotaKeys[m] === null)
        || (freshQuota && Object.values(daily).some(b=>object(b)&&nonnegative(b.used)&&typeof b.limit==='number'&&b.limit>0&&b.resetsAt>now) && !Object.hasOwn(daily,m) && !['astra','sol','gpt-5.6-sol'].includes(policyModel(m)));
      const mode = kind !== 'trae' ? 'standard' : freshQuota && object(q) && nonnegative(q.used) && typeof q.limit==='number' && q.limit>0 && q.resetsAt>now ? (q.depleted || q.used >= q.limit || q.remaining === 0 ? 'low-priority' : 'priority') : explicitFree ? 'bucket-free' : 'UNKNOWN';
      const direct = telemetry?.[m], directLoad = modelLoad(load,m,now), queues = queuesByModel.get(m);
      const queueMs = kind === 'trae' ? TRAE_QUEUE_FRESH_MS : 1800000;
      const rolledPool = queues?.find(q => q.at === direct?.t)?.pool;
      const lowPriority = direct?.lowPriority ?? (rolledPool === 'low-priority' ? true : rolledPool === 'priority' ? false : null);
      const wrongPool = kind === 'trae' && mode !== 'UNKNOWN' && typeof lowPriority === 'boolean'
        && lowPriority !== (mode === 'low-priority');
      const waiterAt = object(legacyQueueStatus) ? Object.entries(legacyQueueStatus).reduce((latest,[thread,row]) => {
        const t = row?.at ?? row?.t;
        return freshTraeQueueTime(t,now) && (['queued','waiting','stalled'].includes(row.state) || row.stalled === true)
          && modelId(row.modelId ?? row.model ?? threadModels?.[thread]) === m ? Math.max(latest ?? 0,t) : latest;
      },null) : null;
      const astraRecent = kind === 'trae' && isAstra(m) ? recentAstraQueue(m,legacyQueueStatus,threadModels,telemetry,h,now) : null;
      const probe = kind === 'trae' && home
        ? readLowPriorityProbe(home,m,q?.resetsAt,now) : null;
      // Older workers recorded a no-position ready sample only on work/progress,
      // with no first-work timing when the provider never emitted queue/status.
      const legacyStart = kind === 'trae' && mode !== 'bucket-free' && direct?.state === 'ready' && direct.position == null
        && !direct.startTracked && direct.lowStart == null && freshTraeQueueTime(direct.t,now)
        && freshTraeQueueTime(direct.lastProgressAt,now);
      const lowStart = legacyStart ? { ...stamp(0,direct.lastProgressAt,queueMs), source:'per-model-ready-progress' }
        : stamp(direct?.lowStart?.minutes, direct?.lowStart?.t, queueMs);
      lanes.push({ id:`${name}:${m}:hub`, accountId:name, modelId:m, harness: isClaude?'claude-bg':'hub', efforts:declared(['low','medium','high','xhigh','max']),
        modeEvidence:stamp(mode,kind==='trae'?sample:at,1800000), selectable:true, capabilities:Object.fromEntries(Object.entries(caps).map(([k,v])=>[k,declared(v)])),
        readyAt: kind !== 'trae' || mode === 'priority' || mode === 'bucket-free' ? stamp(now) : !wrongPool&&direct?.state==='ready'&&direct?.position===0 ? stamp(direct.t,direct.t,queueMs):null,
        position:stamp(wrongPool ? null : direct?.position,direct?.t,queueMs), drainPerMin:stamp(wrongPool ? null : direct?.drainPerMin,direct?.t,queueMs),
        progressAt:stamp(wrongPool ? null : direct?.lastProgressAt,direct?.lastProgressAt,queueMs),
        ownWaiting: waiterAt === null ? stamp(object(legacyQueueStatus) ? false : null,now,queueMs) : stamp(true,waiterAt,queueMs),
        ...(queues?.length ? {liveQueues:{...stamp(queues,Math.max(...queues.map(q=>q.at)),queueMs),source:'live-turn-queue'}} : {}),
        lowQueue: stamp(direct?.lowQueue, direct?.lowQueue?.t, queueMs),
        lowStart,
        ...(probe ? {lowProbe:stamp(probe,probe.t,queueMs)} : {}),
        queueState:stamp(wrongPool ? null : direct?.state,direct?.t,queueMs),
        ...(isAstra(m)&&astraRecent?{recentQueue:stamp(astraRecent.value,astraRecent.sampledAt,queueMs),hubHealthy:stamp(a.healthy)}:{}),
        loadPercent:stamp(directLoad?.percent,directLoad?.t,1800000), loadSource: directLoad?.source??'UNKNOWN' });
    }
  };
  accounts.forEach((a)=>add(a)); add({},true);
  if (live) {
    try {
      const cursor = cursorProfile(shared);
      if (cursor) {
        const capacity = cursorAvailability(cursor, now);
        const catalog = Object.values(CURSOR_MODELS);
        const capabilities = { search: true, 'git-write': false };
        const companyLogin = loginFor('cursor', 'cursor');
        normalized.push({ id: 'cursor', kind: 'cursor', catalog, auth: true, transport: !capacity.full, health: true,
          ...(companyLogin ? { companyLogin } : {}),
          capabilities, providerDenied: capacity.cooldownUntil > now, denialResetAt: capacity.cooldownUntil });
        for (const model of catalog) {
          if (!models.has(model)) models.set(model, { id: model, efforts: CURSOR_EFFORTS, capabilities: { search: true } });
          lanes.push({ id: `cursor:${model}:cli`, accountId: 'cursor', modelId: model, harness: 'cursor-cli',
            efforts: CURSOR_EFFORTS, mode: 'standard', selectable: true, capabilities,
            readyAt: capacity.ready ? now : null });
        }
      }
    } catch (error) {
      // Keep an unreadable local lane out of admission without disabling company hubs.
      process.stderr.write(`Cursor lane unavailable: ${error.code ?? 'invalid runtime configuration'}\n`);
    }
  }
  for (const row of activeModelCooldowns(shared, now)) {
    if (!normalized.some(account => account.id === row.accountId)) continue;
    health.push({ accountId: row.accountId, modelId: row.modelId, generation: String(row.at),
      restricted: true, until: row.until, recovery: 'not-due', evidence: globalStamp(true, now) });
  }
  const currentSolModels = [...models.keys()].filter(id => policyModel(id) === 'sol');
  const snapshot = createSnapshot({ schemaVersion:VERSION, workerProviders, collectedFrom, collectedThrough:now, decisionAt:now, accounts:normalized, models:[...models.values()], lanes, health,
    qualityRelations:['gpt-6-luna','gpt-6.1-terra','gpt-5.6-terra','gpt-5.5','gpt-5.6-sol'].flatMap((from)=>['low','medium','high','xhigh','max'].flatMap((e,i,efforts)=>
      currentSolModels.flatMap(id => efforts.slice(i).map(to => ({from:`${from}:${e}`,to:`${id}:${to}`,version:VERSION,evidenceId:'policy-light-to-sol'}))))),
    resources: { held:false, ownedReturned:true, registeredResources:readLeases(shared).registered,
      signingRegistry:fs.existsSync(path.join(shared,'user-signing/registry.json'))&&fs.existsSync(path.join(shared,'user-signing/identities.json')) },
    dependencies:[], approvals: array(read(env.ROUTE_APPROVAL_FILE || path.join(shared,'route-approvals.json'),[])),
    personalFallback, personalPriority, personalAccounts, projectProfiles,
    priorityQuotaPolicy: {
      perTurnPerMin: env.ROUTE_QUOTA_BURN_PER_TURN_MIN?.trim() ? Number(env.ROUTE_QUOTA_BURN_PER_TURN_MIN) : priorityQuotaPolicy.perTurnPerMin,
      safetyFactor: env.ROUTE_QUOTA_SAFETY_FACTOR?.trim() ? Number(env.ROUTE_QUOTA_SAFETY_FACTOR) : priorityQuotaPolicy.safetyFactor,
    },
    reviewHistory: reviewLaunchHistory(rows),
    outcomes:outcomes.map((r)=>({...r,modelId:r.actual?.[0]?.model??r.first?.model})), runUsage: [...runUsage.values()],
    transportFailures: rows.filter(r => r.kind === 'outcome' && transportOutcome(r)),
    etaHistory:outcomes.filter(r=>r.result==='pass').map((r)=>({attemptId:`${r.name}-${r.t}`,category:r.category,modelId:r.actual?.[0]?.model??r.first?.model,
      attributed:r.actualStatus==='KNOWN' && r.actual?.length===1 && r.decisions===1,
      accountId:r.actual?.[0]?.account??r.first?.account,effort:r.actual?.[0]?.effort??r.first?.effort,minutes:r.minutes,cause:r.cause})) });
  return finish(snapshot);
}

// Route synchronously with respect to admission, but keep the selector pure.
// Only probe when immediate evidence could change the actual primary choice;
// the tentative snapshot goes through the same floors, exclusions and gates.
export async function acquireDispatchRoute(parsed, options = {}) {
  const { env = process.env, runProbe = probeLowPriorityModel, probeTasks, refreshExclusions = false, ...acquireOptions } = options;
  const acquire = prior => acquireRoute(parsed,{...acquireOptions,env,prior,refreshExclusions});
  let context = acquire();
  if (env.ROUTE_NOW !== undefined || env.ROUTE_SNAPSHOT_FILE || env.TRAE_PROBE === '0' || env.TRAE_LOW_PRIORITY_PROBE === '0') return context;
  const deadline = performance.now() + ROUTE_PROBE_BUDGET_MS, tried = new Set();
  const primary = plan => (plan.primary ?? plan.primaryProposal)?.candidate.laneId;
  while (performance.now() < deadline) {
    const { task, snapshot, profiles, now } = context;
    const tasks = [...(probeTasks?.(task) ?? []), task];
    const current = tasks.map(t => primary(routePure(t,snapshot)));
    const eligible = new Map();
    for (const lane of snapshot.lanes) {
      const profile = profiles[lane.accountId];
      if (tried.has(lane.id) || profile?.kind !== 'trae' || !profile.home || !profile.hub) continue;
      const account = snapshot.accounts.find(a => a.id === lane.accountId);
      if (account.hubDrain) continue;
      const resetsAt = dayExhaustion(account,lane,now)?.until;
      if (!(resetsAt > now)) continue;
      const evidence = key => traeQueueValue(lane[key],now);
      if (liveTraeQueue(lane,now,'low-priority') || evidence('lowProbe') || evidence('lowStart') !== null || evidence('lowQueue') || evidence('ownWaiting')
        || evidence('position') > 0 || ['queued','waiting'].includes(evidence('queueState'))) continue;
      eligible.set(lane.id,{home:profile.home,hub:profile.hub,model:profile.modelIds?.[lane.modelId] ?? lane.modelId,resetsAt});
    }
    if (!eligible.size) break;
    const immediate = {status:'KNOWN',value:{state:'started',startMs:0,sawQueue:false},sampledAt:now,receivedAt:now,
      maxAgeMs:TRAE_QUEUE_FRESH_MS,source:'hypothetical-probe'};
    const tentative = createSnapshot({...snapshot,lanes:snapshot.lanes.map(lane => eligible.has(lane.id) ? {...lane,lowProbe:immediate} : lane)},{now});
    const preferred = tasks.map((t,i) => [primary(routePure(t,tentative)), current[i]])
      .find(([next, current]) => next !== current && eligible.has(next))?.[0];
    if (!preferred) break;
    const routeBudgetMs = Math.floor(deadline - performance.now());
    if (routeBudgetMs <= 0) break;
    tried.add(preferred);
    try { await runProbe({...eligible.get(preferred),routeBudgetMs}); } catch { /* No observation; retain the fallback. */ }
    // Re-read the ledger, real queue telemetry and policy pauses after the RPC;
    // keep the provider observations already acquired for this decision.
    context = acquire(context);
  }
  return context;
}
