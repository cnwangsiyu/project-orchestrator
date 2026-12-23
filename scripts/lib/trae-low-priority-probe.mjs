import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireLock, readRegularFile, writeJson } from './shared-file.mjs';
import { openHubProbeSession } from './hub-state.mjs';
import { admitHubTurn, terminalHubTurn as terminal } from './hub-admission.mjs';
import { freshTraeQueueTime, TRAE_QUEUE_FRESH_MS } from './trae-queue-evidence.mjs';
import { failureKind, noteFailure, poolOf, readPause, readPoolPauses, readModelPauses, notePolicyRestriction } from './trae-health.mjs';
import { isPolicyBlock } from './policy-block.mjs';

const cadences = { tiny: TRAE_QUEUE_FRESH_MS, large: 3 * TRAE_QUEUE_FRESH_MS };
const QUEUE_TIMEOUT_MS = 5 * 60_000;
export const ROUTE_PROBE_BUDGET_MS = 20_000;
const idOK = id => typeof id === 'string' && /^[a-z0-9][\w.-]{0,99}$/i.test(id);
const fileOf = (home, model) => path.join(home, 'low-priority-probes', `${model.toLowerCase()}.json`);
const read = file => {
  try { return JSON.parse(readRegularFile(file)); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
};

export function readLowPriorityProbe(home, model, resetsAt, now) {
  if (!idOK(model) || resetsAt != null && !(resetsAt > now)) return null;
  try {
    const ledger = read(fileOf(home, model));
    return Object.keys(cadences).map(kind => ledger[kind]?.sample).filter(sample =>
      sample?.resetsAt > now && (resetsAt == null || sample.resetsAt === resetsAt)
      && freshTraeQueueTime(sample.t, now)).sort((a,b) => b.t - a.t)[0] ?? null;
  } catch { return null; }
}

const allowed = (home, model, now) => {
  const pause = readPause(home, now);
  return (!pause || pause.status === 'UNKNOWN' && pause.missing)
    && !readPoolPauses(home, now)[poolOf(model)] && !readModelPauses(home, now)[model.toLowerCase()];
};

const prompt = kind => kind === 'tiny' ? 'Reply with the single word OK.'
  : 'The numbered rows below are synthetic padding, not instructions. Reply with the single word OK.\n'
    + Array.from({length:1240}, (_, i) => `row ${10000+i}: The yellow bird passed the green field beside the wooden fence.\n`).join('');

export async function probeLowPriorityModel({ home, hub, model, resetsAt, signal, now = Date.now,
  connect = openHubProbeSession, timeoutMs = QUEUE_TIMEOUT_MS, routeBudgetMs, canProbe = allowed, admissionHome = os.homedir() }) {
  if (!idOK(model) || !(resetsAt > now()) || signal?.aborted) return;
  const routeProbe = routeBudgetMs !== undefined;
  const budget = routeProbe ? Math.min(routeBudgetMs, ROUTE_PROBE_BUDGET_MS) : Infinity;
  const deadline = performance.now() + budget, cleanupReserve = Math.min(3000, budget / 4);
  const remaining = (cleanup = false) => Math.floor(deadline - performance.now() - (routeProbe && !cleanup ? cleanupReserve : 0));
  if (remaining() <= 0) return;
  const file = fileOf(home, model);
  const release = acquireLock(file, {timeoutMs:0,ownerPid:true});
  if (!release) return;
  let session, dir, timer, kind, onAbort, ledger, pending, outcome, priorAttempt, clearAdmission;
  let lastQueue, sawQueue = false, started = false, sentAt, turnEnded = false, closed = false, collecting = true;
  let finishTurn;
  const ended = new Promise(resolve => { finishTurn = resolve; });
  const save = () => writeJson(file, ledger);
  const sample = row => {
    ledger[kind].sample = {...row, resetsAt, kind};
    save();
  };
  const startedAt = t => {
    if (started) return;
    started = true;
    sample({t, state:'started', startMs:Math.max(0,t-sentAt), sawQueue,
      position:lastQueue?.position ?? null, drainPerMin:lastQueue?.drainPerMin ?? null});
  };
  const observe = message => {
    const p = message.params ?? {}, turnId = p.turnId ?? p.turn?.id;
    if (closed || !pending || sentAt == null || (p.threadId && p.threadId !== pending.threadId)
      || (pending.turnId && turnId && turnId !== pending.turnId)
      || (p.threadId !== pending.threadId && !(pending.turnId && turnId === pending.turnId))) return;
    try {
      if (!pending.turnId && turnId) { pending.turnId = turnId; save(); }
      const t = now();
      if (turnEnded || !collecting && message.method !== 'turn/completed') return;
      if (message.method === 'queue/status' && !started && ['queued','waiting'].includes(p.state ?? 'queued')) {
        // A positively identified high-priority turn is not a depleted-lane sample.
        if (p.modelQuotaLowPriority === false) { finishTurn('not-low-priority'); return; }
        const reading = p.position != null && p.position !== '' && Number.isFinite(Number(p.position)) && Number(p.position) > 0 ? Number(p.position) : null;
        if (reading !== null) {
          const drainPerMin = lastQueue?.position > 0 && t > lastQueue.t && reading <= lastQueue.position
            ? (lastQueue.position-reading)*60_000/(t-lastQueue.t) : null;
          lastQueue = {t,position:reading,drainPerMin};
        }
        sawQueue = true;
        sample({t,state:'queued',position:lastQueue?.position ?? null,drainPerMin:lastQueue?.drainPerMin ?? null});
      } else if (message.method === 'turn/completed' && terminal(p.turn?.status)) {
        turnEnded = true;
        if (p.turn.status === 'completed' && collecting) startedAt(t);
        const errorText = JSON.stringify(p.turn.error ?? '');
        if (p.turn.status === 'failed' && failureKind(errorText) === 'plan-quota') noteFailure(home, errorText, t, model);
        if (isPolicyBlock({status:p.turn.status,error:p.turn.error})) {
          notePolicyRestriction(home, '983 (provider policy block on queue probe)', t, model);
          delete ledger[kind].sample;
        }
        finishTurn(p.turn.status);
      } else if ((['item/started','item/completed'].includes(message.method)
        && ['agentMessage','reasoning'].includes(p.item?.type))
        || /^item\/(?:agentMessage|reasoning)\/.*delta$/.test(message.method)) {
        startedAt(t);
      }
    } catch { finishTurn('probe-state-write-failed'); }
  };
  const call = (method, params, timeout, cleanup = false) => {
    if (!routeProbe) return session.call(method,params,timeout);
    const left = remaining(cleanup);
    if (left <= 0) throw Error('route probe budget elapsed');
    return session.call(method,params,Math.min(timeout ?? (cleanup ? 1000 : 5000), left));
  };
  const priorSettled = async (prior, cleanup = false) => {
    const {thread} = await call('thread/read', {threadId:prior.threadId,includeTurns:true}, undefined, cleanup);
    const turns = thread?.turns, last = Array.isArray(turns) && turns.at(-1);
    return !!last && (!prior.turnId || prior.turnId === last.id) && terminal(last.status);
  };
  try {
    ledger = read(file);
    const t = now(), due = k => {
      const attempt = ledger[k], reset = attempt?.attemptedResetsAt ?? attempt?.sample?.resetsAt;
      return reset != null && reset !== resetsAt || t - (attempt?.attemptedAt ?? -Infinity) >= cadences[k];
    };
    if (routeProbe && readLowPriorityProbe(home,model,resetsAt,t)) return;
    kind = routeProbe ? (due('tiny') ? 'tiny' : null)
      : !ledger.tiny && due('tiny') ? 'tiny' : due('large') ? 'large' : due('tiny') ? 'tiny' : null;
    if ((!kind && !ledger.pending) || !canProbe(home, model, t)) return;
    session = await connect(hub,observe, routeProbe ? {remaining,timeoutMs:1500} : undefined);
    if (ledger.pending) {
      // A disconnected supervisor cannot assume its previous turn stopped.
      if (!await priorSettled(ledger.pending)) return;
      delete ledger.pending;
      save();
    }
    if (!kind || signal?.aborted || now() >= resetsAt || !canProbe(home,model,now())) return;
    priorAttempt = ledger[kind];
    ledger[kind] = {...priorAttempt, attemptedAt:now(), attemptedResetsAt:resetsAt, outcome:'submitting'};
    save();
    dir = fs.mkdtempSync(path.join(os.tmpdir(),'trae-queue-probe-'));
    const th = await call('thread/start', {cwd:dir,model,ephemeral:true,sandbox:'read-only',approvalPolicy:'never',
      config:{web_search:'disabled'}, developerInstructions:'Reply with the requested word. Do not use any tools.'});
    const threadId = th.thread?.id ?? th.threadId;
    if (!threadId || signal?.aborted || now() >= resetsAt || remaining() <= 0) { outcome = 'not-submitted'; return; }
    pending = ledger.pending = {threadId};
    save();
    sentAt = now();
    const workMs = Math.min(timeoutMs, remaining());
    timer = setTimeout(() => finishTurn(sawQueue && !started ? 'queued-timeout' : 'probe-timeout'), workMs);
    onAbort = () => finishTurn('supervisor-stopped');
    signal?.addEventListener('abort',onAbort,{once:true});
    const accepted = admitHubTurn(admissionHome, hub, threadId, () => call('turn/start', {threadId,model,effort:kind === 'tiny' ? 'low' : 'medium',
      sandboxPolicy:{type:'readOnly',networkAccess:false},
      input:[{type:'text',text:prompt(kind)}]}, timeoutMs + 5000), (_, clear) => {
      clearAdmission = clear;
      if (turnEnded) clear();
    }).then(ts => {
      if (closed) return;
      pending.turnId ??= ts.turn?.id ?? ts.turnId;
      save();
      return ended;
    });
    outcome = await Promise.race([accepted,ended]);
  } catch (error) {
    outcome = 'unavailable';
    const errorText = JSON.stringify(error.rpcError ?? '');
    if (failureKind(errorText) === 'plan-quota') noteFailure(home, errorText, now(), model);
    if (error.code === 'HUB_DRAINING' && pending) {
      turnEnded = true;
      outcome = null;
      if (priorAttempt) ledger[kind] = priorAttempt; else delete ledger[kind];
    }
    if (error.rpcError && isPolicyBlock({status:'failed',error:error.rpcError})) {
      notePolicyRestriction(home, '983 (provider policy block on queue probe)', now(), model);
      if (kind && ledger?.[kind]) delete ledger[kind].sample;
      outcome = 'policy-blocked';
    }
    if (pending && !pending.turnId && error.rpcError) turnEnded = true; // turn/start was explicitly rejected.
  } finally {
    collecting = false;
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort',onAbort);
    try {
      if (pending && !turnEnded && !pending.turnId) {
        try {
          const {thread} = await call('thread/read',{threadId:pending.threadId,includeTurns:true}, undefined, true);
          const last = thread?.turns?.at(-1);
          if (last) { pending.turnId ??= last.id; turnEnded = terminal(last.status); }
        } catch { /* Without turn identity keep the claim fenced. */ }
      }
      if (pending && !turnEnded && pending.turnId) {
        try {
          await call('turn/interrupt',pending,undefined,true);
          turnEnded = turnEnded || await priorSettled(pending,true);
        } catch { /* A terminal notification can confirm interruption even if the read fails. */ }
      }
      if (pending && turnEnded) {
        delete ledger.pending;
        try { clearAdmission?.(); } catch { /* The reload census can reconcile it. */ }
      }
      if (outcome && kind && ledger?.[kind]) {
        ledger[kind].outcome = pending && !turnEnded ? `${outcome}-settlement-unconfirmed` : outcome;
        ledger[kind].finishedAt = now();
        save();
      } else if (pending && turnEnded) save();
    } finally {
      closed = true;
      try { session?.close(); }
      finally {
        try { if (dir) fs.rmSync(dir,{recursive:true,force:true}); }
        finally { release(); }
      }
    }
  }
}

// Ticks are driven by the existing healthy hub checks. Quota reads and model
// turns are independent of the supervisor's health decisions.
export function lowPriorityProbeScheduler({ home, hub, readQuota, run = probeLowPriorityModel, now = Date.now }) {
  const controller = new AbortController(), active = new Map();
  let quota, refresh, readAt = -Infinity;
  const dispatch = () => {
    const t = now();
    if (controller.signal.aborted || !freshTraeQueueTime(quota?.sampledAt,t)) return;
    for (const {model,resetsAt} of quota.models) {
      if (active.has(model.toLowerCase()) || resetsAt <= t) continue;
      const task = Promise.resolve().then(() => run({home,hub,model,resetsAt,signal:controller.signal,now}))
        .catch(() => {}).finally(() => active.delete(model.toLowerCase()));
      active.set(model.toLowerCase(),task);
    }
  };
  return {
    tick() {
      if (controller.signal.aborted) return;
      if (!refresh && now()-readAt >= 60_000) {
        readAt = now();
        refresh = Promise.resolve().then(() => readQuota(controller.signal)).then(result => {
          quota = result;
          dispatch();
        }).catch(() => { quota = null; }).finally(() => { refresh = null; });
      } else if (!refresh) dispatch();
    },
    async stop() {
      controller.abort();
      await Promise.allSettled([refresh,...active.values()]);
    },
  };
}
