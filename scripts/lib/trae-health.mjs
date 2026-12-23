// TRAE CLI health from what its workers hit (user, 2026-11-08): quota.mjs only sees that the CLI is logged in and lists
// its models, not that its gateway keeps failing. codex-worker records each failed or stalled TRAE turn here, and any
// completed turn clears normal failure/backoff state. Compact Astra queue signals
// survive other-model success and clear on Astra success or after 30 minutes.
// While paused, quota.mjs reports TRAE unavailable, so route.mjs stops
// sending it work (TTADK if usable, else the personal-quota OK gate) instead of every task failing once first.
//
// Pauses by kind (user, 2026-11-08: 30 minutes for a passing queue overflow was too long):
// - plan-quota (enterprise subscription denial): only the denied model (or a model denied during the same
//   incident) can clear the pause; models that succeed while the incident is active are exempt and stay routable.
// - transient (queue full — "request queue size is exceed", rate limits, gateway errors, timeouts, stalls): two within
//   WINDOW_MIN pause it for 5 minutes, then 10, 20, at most 30 while pauses keep following each other without a success;
// - auth (not logged in, 401, expired token): one pauses it for 30 minutes; lifted as soon as `login status` is fine again
//   (quota.mjs checks);
// - hard (quota used up, banned, 403 Forbidden): a family pauses for 30 minutes, then awaits a probe; whole-account
//   pauses back off 30, 60, 120, at most 240 minutes while they keep coming without a success;
// - vendor restriction ("Model access temporarily restricted", code 983): a family pauses until the next 00:00 UTC
//   strictly after the failure (08:00 China time), then awaits a probe (user, 2026-11-12; TRAE FAQ, 11-10..12 retro);
// - unavailable (a model TRAE no longer resolves: "is unavailable because its metadata could not be resolved", code
//   -32600 with "model", "model … not found/does not exist/unsupported"): applies to the model, not its family. One
//   failure pauses just that model id (lowercased) for 6 hours, then the next real launch tries again — no probe — and
//   its family-mates stay usable (user, 2026-11-13, after TRAE removed Gemini from its model list).
// - model-access (model-specific provider access denial without 983): pause just that lane, then require its claimed
//   recovery probe. Repeated denied probes back off 30/60/120/240 min, bounded by the provider day reset.
//
// Per model family (2026-11-10: TRAE restricted only its GPT models while DeepSeek and Gemini kept working, and a queue
// overflow is per model): a failure recorded with its model pauses only that family (gpt, deepseek, gemini, seed…);
// route.mjs then takes the next family on its fallback list. Auth failures, and failures recorded without a model
// (a traecli exec run noted by hand without --model), pause the whole account.
//   <trae home>/worker-health.json  {"failures":[{"t","why"}],"pausedUntil","reason","kind","streak",
//                                    "pools":{"gpt":{"failures","pausedUntil","reason","kind","streak"}},
//                                    "modelPauses":{"<model id>":{"pausedUntil","reason","kind","model","t"}}}
//
// Recovery by probe (user, 2026-11-10: find out soon when GPT is back, without spending real tasks on it): a family's
// vendor restriction lasts until the next 00:00 UTC; other hard pauses last 30 minutes. When it ends, the family stays out of
// routing until a probe — a tiny one-line turn on that family's model (`codex-worker --account trae probe`, started in
// the background by lib/state.mjs when it reads the state) — succeeds. A failed restriction probe waits until the following
// 00:00 UTC; other hard failures wait another 30 minutes. The 11-10..12 retro found every restriction lifted after
// 00:00 UTC and every earlier 30-minute probe failed, so restriction probes wait for the vendor's recovery time.
// Transient pauses (queue full) still just end: the next real task is the test.
//   <trae home>/thread-models.json  {"<thread id>":"<model>"}  (so a later turn or wait on a thread knows its model)
import fs from 'node:fs';
import { freshTraeQueueTime } from './trae-queue-evidence.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { withLock, writeJson } from './shared-file.mjs';
import { isAstra, modelId, policyModel } from './pipeline/common.mjs';
import { appendOwnerAlert } from './worker-events.mjs';
import { monitoringOwner } from './monitor-notify.mjs';
import { LOGIN_ALERT_OWNER } from './company-login.mjs';

export const WINDOW_MIN = 15, HARD_MIN = 30, BACKOFF_MIN = [5, 10, 20, 30];
// Whole-account hard failures back off 30, 60, 120, 240 minutes; family pauses use the recovery schedule below.
export const HARD_BACKOFF_MIN = [30, 60, 120, 240];
// A model TRAE no longer resolves stays out of routing this long, then the next real launch tries again.
export const MODEL_PAUSE_H = 6;
const AUTH = /not logged in|unauthori[sz]ed|\b401\b|token expired|login (required|expired)|re-?login/i;
const RESTRICTED = /access (temporarily )?restricted|\b983\b/i;
const HARD = /quota|daily limit|banned|\bban\b|封禁|封号|forbidden|\b403\b/i;
// Model-not-found errors: the model itself vanished or stopped resolving, so its family-mates are unaffected.
const UNAVAILABLE = /is unavailable because its metadata could not be resolved|model\s+[`'"\w.-]*\s*(?:is\s+)?(?:not found|does not exist|unavailable|unsupported)|(?:-32600|code\s*-32600)[\s\S]*model|model[\s\S]*-32600/i;
const REQUEST_BUFFER = /(?:^|[^\d])-4399(?!\d)|exceeded request buffer limit/i;
const PLAN_QUOTA = 'plan-quota';
const PLAN_DENIAL = /\busage quota for this period\b|\/subscription\/agent-plan(?:-enterprise)?\b/i;
const PLAN_RECOVERY_WINDOW = 60 * 60000;
const RESTRICTED_REASON = "restricted by the model vendor's policy until 08:00 China time (00:00 UTC); probed then";
const nextUtcMidnight = (now) => (Math.floor(now / 86400000) + 1) * 86400000;
// An explicit provider 983 retains its existing family-wide schedule. Only
// model-scoped access text without that code enters this lane recovery path.
export const isModelAccessFailure = (why) => !/\b983\b/.test(String(why)) && (
  /\bmodel\b[ \t:='"`\w./-]{0,80}\baccess (?:is )?(?:temporarily )?(?:restricted|denied)\b/i.test(String(why))
  || /\b(?:access (?:is )?(?:denied|restricted)|(?:not|no longer) (?:have access|allowed access))\b[^\n]{0,60}\bmodel\b/i.test(String(why)));
const MODEL_ACCESS = 'model-access';
const accessPause = (model, streak, now, resetsAt = null) => ({ kind: MODEL_ACCESS, model, streak, t: now,
  pausedUntil: Math.min(now + HARD_BACKOFF_MIN[Math.min(streak - 1, HARD_BACKOFF_MIN.length - 1)] * 60000,
    Number.isFinite(resetsAt) && resetsAt > now ? resetsAt : nextUtcMidnight(now)),
  resetsAt: Number.isFinite(resetsAt) && resetsAt > now ? resetsAt : null,
  reason: 'provider denied access to this model lane', generation: randomUUID() });
export const noteModelAccessFailure = (home, model, now = Date.now(), resetsAt = null) => {
  const id = modelId(model);
  if (!id) return null;
  return update(home, (rec) => {
    const previous = rec.modelPauses?.[id];
    // Only a claimed failed probe advances the streak; overlapping failed
    // turns neither multiply the backoff nor invalidate the running probe.
    if (previous?.kind === MODEL_ACCESS) return previous;
    const pause = accessPause(id, 1, now, resetsAt);
    write(home, { ...rec, modelPauses: { ...rec.modelPauses, [id]: pause } });
    return pause;
  });
};
export const failureKind = (why) => {
  const w = why ?? '';
  if (PLAN_DENIAL.test(w)) return PLAN_QUOTA;
  return REQUEST_BUFFER.test(w) ? 'thread-too-large' : AUTH.test(w) ? 'auth' : HARD.test(w) || RESTRICTED.test(w) ? 'hard' : UNAVAILABLE.test(w) ? 'unavailable' : 'transient';
};
export const isQueueOrStall = why => /\b(?:queu(?:e(?:d|s|ing)?|ing)|stall(?:s|ed|ing)?|waiting without progress)\b/i.test(String(why??'').replaceAll('_',' '));
const planDeniedIds = (plan) => [...new Set([plan?.model, ...(Array.isArray(plan?.denied) ? plan.denied : [])]
  .map(modelId).filter(Boolean))];
const planExemptIds = (plan) => {
  const denied = new Set(planDeniedIds(plan));
  return [...new Set((Array.isArray(plan?.exempt) ? plan.exempt : []).map(modelId).filter(id => id && !denied.has(id)))];
};
export const planExemptModels = planExemptIds;
export const planAllowsModel = (plan, model) => {
  if (!plan) return true;
  const id = modelId(model);
  if (!id) return false;
  return !planDeniedIds(plan).includes(id) && planExemptIds(plan).includes(id);
};
const routableGptModel = model => {
  if (poolOf(model) !== 'gpt') return false;
  const p = policyModel(model);
  return p === 'sol' || p === 'astra' || /^gpt-[\d.]+-(?:sol|astra|terra|luna)$/.test(p);
};
const file = (home) => path.join(home, 'worker-health.json');
const object=r=>r!==null&&typeof r==='object'&&!Array.isArray(r);
const unknown=missing=>({status:'UNKNOWN',missing,failures:[],pools:{},modelPauses:{},reason:'worker health record UNKNOWN'});
const read = (home) => { try {
  const r=JSON.parse(fs.readFileSync(file(home),'utf8'));
  if(!object(r)||(r.failures!==undefined&&(!Array.isArray(r.failures)||r.failures.some(f=>!object(f))))
    || (r.planQuota != null && (!object(r.planQuota) || !Number.isFinite(r.planQuota.since)
      || !Number.isFinite(r.planQuota.pausedUntil) || typeof r.planQuota.incident !== 'string'
      || (r.planQuota.model != null && typeof r.planQuota.model !== 'string')
      || ['denied','exempt'].some(k => r.planQuota[k] != null
        && (!Array.isArray(r.planQuota[k]) || r.planQuota[k].some(m => typeof m !== 'string')))
      || (r.planQuota.probeMayClear != null && typeof r.planQuota.probeMayClear !== 'boolean')))
    || (r.planRecovery != null && (!object(r.planRecovery) || !Number.isFinite(r.planRecovery.since)
      || !Number.isFinite(r.planRecovery.clearedAt)))
    ||['pools','modelPauses'].some(k=>r[k]!==undefined&&(!object(r[k])||Object.values(r[k]).some(p=>!object(p))))) return unknown(false);
  return r;
} catch(e) {return unknown(e.code==='ENOENT');} };
export const readHealthStatus = home => read(home).status==='UNKNOWN'?'UNKNOWN':'KNOWN';
// Use the hub's public MCP protocol in an ephemeral thread, with no model turn
// or page access. A pairing file alone cannot establish browser availability.
export const readTraeBrowserHealth = (name, profile) => {
  const paired = process.env.PLAYWRIGHT_EXTENSION_TOKEN_FILE || path.join(os.homedir(), '.trae', 'playwright-extension-token');
  if (!profile?.hub) return { traeBrowser: false, browserError: 'TRAE hub is not configured' };
  if (!fs.existsSync(paired)) return { traeBrowser: false, browserError: 'Playwright Extension pairing file is missing' };
  try {
    const result = JSON.parse(execFileSync(process.execPath,
      [fileURLToPath(new URL('../codex-worker.mjs', import.meta.url)), '--account', name, 'browser-health'],
      { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }));
    return result?.traeBrowser === true && result.status === 'ready' ? { traeBrowser: true }
      : { traeBrowser: false, browserError: 'Playwright MCP startup check did not establish readiness' };
  } catch { return { traeBrowser: false, browserError: 'Playwright MCP startup check failed or timed out' }; }
};
const write = (home, rec) => writeJson(file(home), rec);
const update = (home, fn, fallback = null) => {
  try { return withLock(file(home), () => {const r=read(home);return r.status==='UNKNOWN'&&!r.missing?fallback:fn(r.status==='UNKNOWN'?{failures:[]}:r);}); } catch { return fallback; }
};

// Pure: the pause these failures call for at time now, or null. streak = pauses already in a row without a success.
// A model-unavailable failure never pauses the account or a family (noteFailure pauses the model itself instead).
// A request-buffer failure belongs to the thread, not the account or model.
export const pauseDecision = (failures, now = Date.now(), streak = 0) => {
  const recent = (Array.isArray(failures)?failures:[]).filter((f) => object(f)&&Number.isFinite(f.t)&&now - f.t <= WINDOW_MIN * 60000 && !['unavailable', 'thread-too-large', PLAN_QUOTA].includes(failureKind(f.why)));
  if (!recent.length) return null;
  const last = recent.reduce((a, f) => (f.t > a.t ? f : a));
  const serious = recent.filter((f) => failureKind(f.why) !== 'transient').reduce((a, f) => (!a || f.t > a.t ? f : a), null);
  if (serious) {
    const kind = failureKind(serious.why);
    const mins = kind === 'hard' ? HARD_BACKOFF_MIN[Math.min(streak, HARD_BACKOFF_MIN.length - 1)] : HARD_MIN;
    return { kind, pausedUntil: serious.t + mins * 60000, reason: `${String(serious.why).slice(0, 180)} (paused ${mins} min)` };
  }
  if (recent.length < 2) return null;
  const mins = BACKOFF_MIN[Math.min(streak, BACKOFF_MIN.length - 1)];
  return { kind: 'transient', pausedUntil: last.t + mins * 60000, reason: `${recent.length} failed or stalled TRAE turns in ${WINDOW_MIN} min, paused ${mins} min (last: ${String(last.why).slice(0, 140)})` };
};
// The model family a TRAE model id belongs to: the unit that fails together (one provider pool).
export const poolOf = (model) => {
  const m = String(model ?? '').toLowerCase();
  const f = /^(gpt|deepseek|gemini|seed|kimi|glm|claude|doubao|qwen)/.exec(m);
  return f ? f[1] : m || null;
};
// One record (the account's, or one family's) after a failure at time now.
const step = (rec, why, now, model = null) => {
  const wasPaused = rec.pausedUntil && rec.pausedUntil > now;
  const failures = [...(rec.failures ?? []), { t: now, why: String(why ?? 'failed').slice(0, 300), ...(model?{model}:{}) }].slice(-20);
  // Keep only compact Astra queue/stall evidence when backoff resets failures.
  const queueSignals=[...(Array.isArray(rec.queueSignals)?rec.queueSignals:[]),
    ...(isAstra(model)&&isQueueOrStall(why)?[{t:now,model:modelId(model)}]:[])]
    .filter(f=>object(f)&&freshTraeQueueTime(f.t,now)).slice(-20);
  // The backoff starts over when the last pause ended more than an hour ago.
  const streak = rec.pausedUntil && now - rec.pausedUntil > 60 * 60000 ? 0 : rec.streak ?? 0;
  const p = wasPaused ? null : pauseDecision(failures, now, streak);
  // A new pause starts the next backoff step and clears the failures that caused it.
  return p ? { failures: [], pausedUntil: p.pausedUntil, reason: p.reason, kind: p.kind, streak: streak + 1, queueSignals }
    : { ...rec, failures, queueSignals };
};
// The family record a vendor restriction leaves (983, or an OpenAI cyberPolicy block on TRAE, 2026-11-13): paused
// until the next 00:00 UTC, then a recovery probe. One shape for both signals so review-data/quota.mjs see the same
// restriction evidence.
const restrictionRecord = (prev, why, now, model) => ({
  ...step(prev, why, now), failures: [], kind: 'hard', restricted: true, pausedUntil: nextUtcMidnight(now),
  reason: `${String(why).slice(0, 180)}; ${RESTRICTED_REASON}`, model: model ?? prev.model ?? null, probingAt: null,
  generation: randomUUID(), probeClaim: null,
});
// A cyberPolicy block on TRAE is recorded through this same restriction path (family only, until the next 00:00 UTC).
// TTADK never calls it: there a policy block is route-log telemetry only, with no pause. Without a model there is no
// family to scope, so the caller keeps the kind:'policy-block' record and reports that no restriction was written.
export const notePolicyRestriction = (home, why, now = Date.now(), model = null) => {
  const pool = poolOf(model);
  if (!pool) return null;
  return update(home, (rec) => {
    const prev = rec.pools?.[pool] ?? { failures: [] };
    const pr = restrictionRecord(prev, why, now, model);
    write(home, { ...rec, failures: rec.failures ?? [], pools: { ...(rec.pools ?? {}), [pool]: pr } });
    return { ...pr, pool };
  });
};
export const PROBE_EVERY_MIN = 30, PROBE_STALE_MIN = 10;
const PROBE_INTERVAL = PROBE_EVERY_MIN * 60000;
function flushPlanAlerts(home, rec) {
  if (!rec.planAlerts?.length) return;
  try {
    for (const { incident, recovered } of rec.planAlerts) {
      if (recovered && rec.planQuota) continue;
      const phase = recovered ? 'recovered' : 'exhausted';
      appendOwnerAlert({ owner: monitoringOwner() ?? LOGIN_ALERT_OWNER, runId: incident, kind: 'trae-plan-quota',
        text: recovered
          ? 'TRAE enterprise plan recovered. A recovery turn succeeded and TRAE is eligible for routing again.'
          : 'TRAE enterprise PLAN QUOTA EXHAUSTED. Routing has paused non-exempt TRAE models. Recovery probes run every 30 minutes.' },
      `trae-plan-quota:${incident}:${phase}`);
    }
    delete rec.planAlerts;
    write(home, rec);
  } catch { /* The next health check retries delivery with the same alert IDs. */ }
}
function recordPlanDenial(home, rec, now, model) {
  const deniedId = modelId(model);
  if (!rec.planQuota) {
    const recent = rec.planRecovery && now >= rec.planRecovery.clearedAt
      && now - rec.planRecovery.clearedAt <= PLAN_RECOVERY_WINDOW ? rec.planRecovery : null;
    const incident = randomUUID();
    rec.planQuota = { kind: PLAN_QUOTA, incident, since: recent?.since ?? now, pausedUntil: now + PROBE_INTERVAL,
      lastProbeAt: null, model: model ?? null, denied: deniedId ? [deniedId] : [], exempt: [],
      reason: 'enterprise plan quota exhausted; recovery requires a successful probe' };
    if (rec.planRecovery && !recent) delete rec.planRecovery;
    rec.planAlerts = [...(rec.planAlerts ?? []), { incident, recovered: false }];
    write(home, rec);
  } else {
    const p = { ...rec.planQuota };
    const denied = planDeniedIds(p), exempt = planExemptIds(p);
    let changed = false;
    if (!p.model && model) { p.model = model; changed = true; }
    if (deniedId && !denied.includes(deniedId)) { p.denied = [...denied, deniedId]; changed = true; }
    if (deniedId && exempt.includes(deniedId)) { p.exempt = exempt.filter(id => id !== deniedId); changed = true; }
    if (changed) { rec.planQuota = p; write(home, rec); }
  }
  flushPlanAlerts(home, rec);
  return rec.planQuota;
}
const clearPlanQuota = (rec, plan, now) => {
  rec.planRecovery = { incident: plan.incident, since: plan.since, clearedAt: now,
    model: plan.model ?? null, denied: planDeniedIds(plan), exempt: planExemptIds(plan) };
  delete rec.planQuota;
  rec.planAlerts = [...(rec.planAlerts ?? []), { incident: plan.incident, recovered: true }];
};
const exemptPlanModel = (rec, plan, model) => {
  const id = modelId(model);
  if (!id || planDeniedIds(plan).includes(id)) return plan;
  const exempt = planExemptIds(plan);
  if (exempt.includes(id)) return plan;
  rec.planQuota = { ...plan, exempt: [...exempt, id] };
  return rec.planQuota;
};
// Returns the pause now in force for what failed (the account, or the model's family, with .pool set; a vanished model
// gets its own pause with .modelPause set), or null.
export const noteFailure = (home, why, now = Date.now(), model = null) => failureKind(why) === 'thread-too-large' ? null : update(home, (rec) => {
  const kind = failureKind(why);
  if (kind === PLAN_QUOTA) return recordPlanDenial(home, rec, now, model);
  // A model TRAE can't resolve pauses that model alone — never its family or the account — for MODEL_PAUSE_H hours.
  if (kind === 'unavailable' && model) {
    const id = String(model).toLowerCase();
    const p = { pausedUntil: now + MODEL_PAUSE_H * 3600000, kind: 'unavailable', model: id, t: now,
      reason: `${String(why).slice(0, 180)} (model unavailable; paused ${MODEL_PAUSE_H} h)` };
    write(home, { ...rec, modelPauses: { ...(rec.modelPauses ?? {}), [id]: p } });
    return { ...p, modelPause: true, pool: poolOf(model) };
  }
  const pool = kind === 'auth' ? null : poolOf(model);
  if (!pool) {
    const { pools, planQuota, planAlerts, planRecovery } = rec;
    const out = { ...step(rec, why, now), ...(pools ? { pools } : {}),
      ...(planQuota ? { planQuota } : {}), ...(planAlerts ? { planAlerts } : {}),
      ...(planRecovery ? { planRecovery } : {}) };
    write(home, out);
    return out.pausedUntil && out.pausedUntil > now ? out : null;
  }
  const prev = rec.pools?.[pool] ?? { failures: [] };
  let pr = step(prev, why, now, model);
  // Vendor restrictions have a known daily reset; retain the type when a later probe fails for another reason.
  // A restriction also replaces an already-active short pause from a different failure.
  if (RESTRICTED.test(why ?? '')) pr = restrictionRecord(prev, why, now, model);
  else if (pr.kind === 'hard' && pr.pausedUntil > now && pr !== prev && pr.failures.length === 0)
    pr = { ...pr, restricted: false, pausedUntil: now + PROBE_EVERY_MIN * 60000, reason: String(pr.reason).replace(/\(paused \d+ min\)$/, `(paused ${PROBE_EVERY_MIN} min, then probed)`) };
  pr = { ...pr, model: model ?? prev.model ?? null, probingAt: null, generation: randomUUID(), probeClaim: null };
  write(home, { ...rec, failures: rec.failures ?? [], pools: { ...(rec.pools ?? {}), [pool]: pr } });
  return pr.pausedUntil && pr.pausedUntil > now ? { ...pr, pool } : null;
});
// Ordinary success is not recovery evidence for a family hard restriction. A
// plan incident is model-scoped: success of a denied model clears it, while
// success of any other model only exempts that model for the active incident.
export const noteSuccess = (home, model = null, now = Date.now()) => update(home, (rec) => {
  const pool = poolOf(model);
  const pools = Object.fromEntries(Object.entries(rec.pools ?? {}).filter(([k,r]) => !pool || k !== pool || r?.kind === 'hard'));
  const pauses = rec.modelPauses ?? {};
  const queueSignals=[...(Array.isArray(rec.queueSignals)?rec.queueSignals:[]),
    ...Object.values(rec.pools??{}).flatMap(r=>Array.isArray(r.queueSignals)?r.queueSignals:[])]
    .filter(f=>object(f)&&freshTraeQueueTime(f.t,now)&&modelId(f.model)!==modelId(model)).slice(-20);
  const out = { ...(rec.kind === 'hard' || rec.kind === 'auth' ? rec : { failures: [], pausedUntil: null, reason: null, kind: null, streak: 0 }),
    pools: {}, modelPauses: {}, queueSignals,
    ...(rec.planRecovery ? { planRecovery: rec.planRecovery } : {}),
    ...(rec.planAlerts ? { planAlerts: rec.planAlerts } : {}),
    ...(Object.keys(pools).length ? { pools } : {}), ...(Object.keys(pauses).length ? { modelPauses: pauses } : {}) };
  delete out.planQuota;
  const plan = rec.planQuota;
  if (plan) {
    if (modelId(model) && planDeniedIds(plan).includes(modelId(model))) clearPlanQuota(out, plan, now);
    else out.planQuota = exemptPlanModel(out, plan, model);
  }
  write(home, out);
  if (out.planAlerts?.length) flushPlanAlerts(home, out);
  return out;
});
export const readPause = (home, now = Date.now()) => {
  const r = read(home);
  if (r.status === 'UNKNOWN') return r;
  return r.planQuota ?? (r.pausedUntil > now ? r : null);
};
// The models TRAE no longer resolves, still out of routing now: {<model id>: record}.
export const readModelPauses = (home, now = Date.now()) =>
  Object.fromEntries(Object.entries(read(home).modelPauses ?? {}).filter(([, r]) => r?.pausedUntil && (r.pausedUntil > now || r.kind === MODEL_ACCESS)));
// The families out of routing now: {pool: record} — paused, or a hard pause that ended and awaits its probe.
const awaitingProbe = (r, now) => r?.kind === 'hard' && r.pausedUntil && r.pausedUntil <= now;
export const readPoolPauses = (home, now = Date.now()) =>
  Object.fromEntries(Object.entries(read(home).pools ?? {}).filter(([, r]) => (r?.pausedUntil && r.pausedUntil > now) || awaitingProbe(r, now))
    .map(([k, r]) => [k, awaitingProbe(r, now) ? { ...r, reason: `${r.reason}; awaiting a recovery probe` } : r]));
// An active plan incident takes precedence over model and family probes.
export const claimProbes = (home, now = Date.now(), models = [], { planOnly = false } = {}) => {
  if (planOnly) {
    const { planQuota, planAlerts } = read(home);
    if (!planAlerts?.length && (!planQuota || planQuota.pausedUntil > now)) return [];
  }
  return claimDueProbes(home, now, models, planOnly);
};

const claimDueProbes = (home, now, models, planOnly) => update(home, (rec) => {
  flushPlanAlerts(home, rec);
  const plan = rec.planQuota;
  if (plan) {
    if (plan.pausedUntil > now || plan.probingAt && now - plan.probingAt < PROBE_STALE_MIN * 60000) return [];
    const listed = [...new Map((Array.isArray(models) ? models : []).filter(Boolean)
      .map(model => [modelId(model), model])).values()];
    const byId = new Map(listed.map(model => [modelId(model), model]));
    const primary = modelId(plan.model);
    const exempt = new Set(planExemptIds(plan));
    const paused = id => {
      const r = rec.modelPauses?.[id];
      return r && (r.pausedUntil > now || r.kind === MODEL_ACCESS);
    };
    const model = primary && (listed.length === 0 || byId.has(primary)) ? (byId.get(primary) ?? plan.model)
      : listed.find(m => routableGptModel(m) && !exempt.has(modelId(m)) && !paused(modelId(m)));
    if (!model) return [];
    const claim = randomUUID();
    rec.planQuota = { ...plan, probingAt: now, probeClaim: claim, probeModel: modelId(model), startedAt: null,
      probeMayClear: modelId(model) === primary || planDeniedIds(plan).includes(modelId(model)) || !primary || !byId.has(primary) };
    write(home, rec);
    return [{ model, claim, scope: 'plan' }];
  }
  if (planOnly) return [];
  const due = [];
  for (const [pool, r] of Object.entries(rec.pools ?? {}))
    if (awaitingProbe(r, now) && r.model && !(r.probingAt && now - r.probingAt < PROBE_STALE_MIN * 60000)) {
      const generation=r.generation??randomUUID(), claim=randomUUID();
      due.push({pool,model:r.model,generation,claim}); rec.pools[pool]={...r,generation,probingAt:now,probeClaim:claim};
    }
  for (const [model, r] of Object.entries(rec.modelPauses ?? {})) {
    const family = rec.pools?.[poolOf(model)];
    if (r.kind !== MODEL_ACCESS || !r.pausedUntil || r.pausedUntil > now
      || rec.pausedUntil > now || family?.kind === 'hard' || family?.pausedUntil > now
      || r.probingAt && now - r.probingAt < PROBE_STALE_MIN * 60000) continue;
    const claim = randomUUID();
    due.push({ model, generation: r.generation, claim, scope: 'model' });
    rec.modelPauses[model] = { ...r, probingAt: now, probeClaim: claim, startedAt: null };
  }
  if (due.length) write(home, rec);
  return due;
}, []);

export const probeArgs = ({ model, claim, scope }) =>
  ['probe', '--model', model, '--probe-claim', claim, ...(scope ? ['--probe-scope', scope] : [])];

export const startPlanProbe = (home, model, claim, now = Date.now()) => update(home, (rec) => {
  const p = rec.planQuota;
  if (!p || !claim || p.probeClaim !== claim || p.probeModel !== modelId(model) || p.startedAt != null
    || now < p.probingAt || now - p.probingAt >= PROBE_STALE_MIN * 60000) return false;
  rec.planQuota = { ...p, startedAt: now, lastProbeAt: now, lastModel: p.probeModel, pausedUntil: now + PROBE_INTERVAL };
  write(home, rec);
  return true;
}, false);

export const planProbeResult = (home, model, claim, ok, now = Date.now(), why = '') => update(home, (rec) => {
  const p = rec.planQuota;
  if (!p || !claim || p.probeClaim !== claim || p.probeModel !== modelId(model)
    || !Number.isFinite(p.startedAt) || now < p.startedAt) return false;
  if (ok) {
    if (p.probeMayClear === true || planDeniedIds(p).includes(modelId(model))) clearPlanQuota(rec, p, now);
    else {
      rec.planQuota = { ...exemptPlanModel(rec, p, model), probeClaim: null, probingAt: null, startedAt: null };
      delete rec.planQuota.probeMayClear;
    }
  } else {
    const denied = planDeniedIds(p), exempt = planExemptIds(p), id = modelId(model);
    rec.planQuota = { ...p, probeClaim: null, probingAt: null, startedAt: null,
      ...(failureKind(why) === PLAN_QUOTA && !denied.includes(id) ? { denied: [...denied, id] } : {}),
      ...(failureKind(why) === PLAN_QUOTA && exempt.includes(id) ? { exempt: exempt.filter(x => x !== id) } : {}) };
    delete rec.planQuota.probeMayClear;
  }
  write(home, rec);
  if (rec.planAlerts?.length) flushPlanAlerts(home, rec);
  return true;
}, false);

// The lock admits one probe process, even if the same launch is delivered twice.
export const startModelProbe = (home, model, claim, now = Date.now()) => update(home, (rec) => {
  const id = modelId(model), r = rec.modelPauses?.[id], family = rec.pools?.[poolOf(id)];
  if (r?.kind !== MODEL_ACCESS || !claim || r.probeClaim !== claim || r.startedAt != null
    || !Number.isFinite(r.probingAt) || now < r.probingAt || r.probingAt < r.pausedUntil || now - r.probingAt >= PROBE_STALE_MIN * 60000
    || rec.planQuota || rec.pausedUntil > now || family?.kind === 'hard' || family?.pausedUntil > now) return false;
  rec.modelPauses[id] = { ...r, startedAt: now };
  write(home, rec);
  return true;
}, false);

export const modelProbeResult = (home, model, claim, ok, why, now = Date.now()) => update(home, (rec) => {
  const id = modelId(model), r = rec.modelPauses?.[id];
  if (r?.kind !== MODEL_ACCESS || !claim || r.probeClaim !== claim
    || !Number.isFinite(r.startedAt) || r.startedAt < r.pausedUntil || now < r.startedAt) return false;
  if (!ok && failureKind(why) === PLAN_QUOTA) {
    rec.modelPauses[id] = { ...r, probingAt: null, probeClaim: null, startedAt: null };
    recordPlanDenial(home, rec, now, model);
    write(home, rec);
    return true;
  }
  if (ok) delete rec.modelPauses[id];
  else {
    rec.modelPauses[id] = accessPause(id, r.streak + (isModelAccessFailure(why) ? 1 : 0), now, r.resetsAt);
    if (/\b983\b/.test(String(why))) {
      const pool = poolOf(id);
      rec.pools = { ...rec.pools, [pool]: restrictionRecord(rec.pools?.[pool] ?? {}, why, now, id) };
    }
  }
  write(home, rec);
  return true;
}, false);
// A probe's result: success clears the family; a failed restriction probe waits for the next UTC midnight,
// other hard failures another PROBE_EVERY_MIN minutes. Recognize restrictions in older records' reason text too.
export const probeResult = (home, model, ok, why = '', now = Date.now(), claim = null) => update(home, (rec) => {
  const pool = poolOf(model);
  if (!pool || !rec.pools?.[pool]) return;
  const r=rec.pools[pool];
  if (!claim || claim!==r.probeClaim || !(r.probingAt>=r.pausedUntil) || now<r.probingAt) return false;
  if (!ok && failureKind(why) === PLAN_QUOTA) {
    rec.pools[pool] = { ...r, probingAt: null, probeClaim: null };
    recordPlanDenial(home, rec, now, model);
    write(home, rec);
    return true;
  }
  if (ok) delete rec.pools[pool];
  else {
    const restricted = !!rec.pools[pool].restricted || RESTRICTED.test(rec.pools[pool].reason ?? '') || RESTRICTED.test(why);
    rec.pools[pool] = { ...rec.pools[pool], generation:randomUUID(), probeClaim:null, failures: [], restricted, pausedUntil: restricted ? nextUtcMidnight(now) : now + PROBE_EVERY_MIN * 60000, probingAt: null, kind: 'hard',
      reason: `recovery probe failed (${String(why).slice(0, 160)}); ${restricted ? RESTRICTED_REASON : `next probe in ${PROBE_EVERY_MIN} min`}` };
  }
  write(home, rec);
  return true;
});
// An auth pause ends once the CLI is logged in again (quota.mjs calls this after a good `login status`).
export const liftAuthPause = (home) => update(home, (r) => { if (r.kind === 'auth') write(home, { ...r, pausedUntil: null, reason: null, kind: null }); });
// Thread → model, so a `turn` or `wait` on an existing thread records failures against the right family.
const tmFile = (home) => path.join(home, 'thread-models.json');
export const rememberThreadModel = (home, threadId, model) => {
  if (!threadId || !model) return;
  try { return withLock(tmFile(home), () => {
  let m = {}; try { m = JSON.parse(fs.readFileSync(tmFile(home), 'utf8')); } catch {}
  m[threadId] = model;
  const keep = Object.fromEntries(Object.entries(m).slice(-500));
  writeJson(tmFile(home), keep);
  }); } catch {}
};
export const threadModel = (home, threadId) => { try { return JSON.parse(fs.readFileSync(tmFile(home), 'utf8'))[threadId] ?? null; } catch { return null; } };
