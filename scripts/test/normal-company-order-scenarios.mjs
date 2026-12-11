#!/usr/bin/env node
import { reviewArgs } from './helpers/review-intent.mjs';
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Tonight's company capacity snapshot; fixtures only, no provider or hub calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireRoute } from '../lib/route-data.mjs';
import { parseTaskSpec, createSnapshot, routePure, renderPlan, validatePlan } from '../lib/pipeline/index.mjs';
import { normalCompanyCanServe } from '../lib/pipeline/company-service.mjs';
import { automaticQueueOption, queueOptionPlan } from '../lib/queue-decision.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'normal-company-order-'));
const now = Date.parse('2026-12-08T06:59:00Z'), minute = 60000, reset = now + 8 * 3600000;
const SOL = 'gpt-6.2-sol', OLD = 'gpt-6.1-sol', LEGACY = 'gpt-5.6-sol', ASTRA = 'gpt-6.2-astra', OLD_ASTRA = 'gpt-6-astra';
const models = [SOL, OLD, LEGACY, ASTRA, OLD_ASTRA];
const home = path.join(tmp, 'trae'); fs.mkdirSync(home);
const policy = JSON.parse(fs.readFileSync(path.join(root, 'references/personal-fallback.json'), 'utf8'));
const fallback = path.join(tmp, 'fallback.json'); fs.writeFileSync(fallback, JSON.stringify(policy));
const env = { ...process.env, RULES_SHARED: tmp, ROUTE_NOW: String(now), TRAE_PROBE: '0',
  CODEX_ACCOUNTS: path.join(tmp, 'no-registry.json'), QUOTA_CACHE: path.join(tmp, 'quota.json'),
  ROUTE_LOG_FILE: path.join(tmp, 'routes.jsonl'), QUOTA_LOG_FILE: path.join(tmp, 'quota-log.jsonl'),
  PERSONAL_FALLBACK_FILE: fallback };
const usage = (left, limit = 80) => ({ used: limit - left, limit, remaining: left, depleted: left === 0, resetsAt: reset });
const queue = (minutes, t = now) => ({ t, state: 'queued', position: minutes * 30, drainPerMin: 30 });
function fixture({ latest = 0, older = 0, legacy = 80, astra = 38, ttadk = false,
  telemetry = { [SOL]: queue(30), [OLD]: queue(30) }, category = 'implement', impact = 'throwaway', flags = [],
  probe = false, cursor = false, grant = true, personalModels = [SOL], personalExhausted = false, unknownStart = null } = {}) {
  fs.writeFileSync(fallback, JSON.stringify({ ...policy, enabled: grant }));
  fs.writeFileSync(path.join(home, 'lane-state.json'), JSON.stringify(telemetry));
  const probes = path.join(home, 'low-priority-probes');
  fs.rmSync(probes, { recursive: true, force: true });
  if (probe) {
    fs.mkdirSync(probes);
    for (const model of probe === true ? [SOL] : [SOL, OLD]) {
      const sample = probe === true ? { state: 'started', startMs: 5000, sawQueue: false }
        : { state: 'queued', position: 120, drainPerMin: probe === 'flat' ? 0 : null };
      const t = probe === 'stale' ? now - 11 * minute : now;
      fs.writeFileSync(path.join(probes, `${model}.json`), JSON.stringify({ tiny: { attemptedAt: t, sample: { ...sample, t, resetsAt: reset } } }));
    }
  }
  fs.writeFileSync(env.QUOTA_CACHE, JSON.stringify({ checkedAt: now, claude: [], codexAccounts: [
    { name: 'trae', kind: 'trae', home, healthy: true, live: true, models, windows: [],
      quota: { sampledAt: now, daily: { gpt_6_2: usage(latest), [OLD]: usage(older),
        [LEGACY]: usage(legacy), gpt_6_2_astra: usage(astra, 58), [OLD_ASTRA]: usage(0, 58) } } },
    { name: 'ttadk', kind: 'ttadk', home: path.join(tmp, 'ttadk'), healthy: ttadk, live: ttadk,
      models: [OLD], windows: [], usage: { used: 10, limit: 100, resetsAt: reset } },
    { name: 'main', kind: 'chatgpt', home: path.join(tmp, 'main'), healthy: true, live: true,
      models: personalModels, windows: [], usage: { used: 10, limit: 100, resetsAt: reset } },
  ] }));
  const parsed = parseTaskSpec(reviewArgs([category, '--impact', impact, '--dry', ...flags]), { taskId: 'fixture', requestId: 'fixture' });
  const context = acquireRoute(parsed, { root, now, env });
  const snapshot = createSnapshot({ ...context.snapshot,
    accounts: [...context.snapshot.accounts.map(a => ttadk === 'quota' && a.id === 'ttadk' ? { ...a, providerDenied: true, denialResetAt: reset } :
      !personalExhausted || a.id !== 'main' ? a : { ...a, providerDenied: true,
      budget: { ...a.budget, value: { ...a.budget.value, redemption: { cardId: 'fixture-card' } } } }), ...(cursor ? [{ id: 'cursor', kind: 'cursor', catalog: [SOL], auth: true, transport: true, health: true, capabilities: {search:true,'git-write':false} }] : [])],
    lanes: [...context.snapshot.lanes.map(l => l.accountId === 'trae' && l.modelId === unknownStart ? { ...l, readyAt: null } : l),
      ...(cursor ? [{ id: `cursor:${SOL}:cli`, accountId: 'cursor', modelId: SOL, harness: 'cursor-cli', efforts:['low','medium','high','xhigh','max'], mode:'standard', selectable:true, readyAt:now, capabilities:{search:true,'git-write':false} }] : [])], etaHistory: models.flatMap(modelId => Array.from({ length: 3 }, (_, i) => ({
    attemptId: `${modelId}-${i}`, category, effort: 'high', minutes: 44, accountId: 'trae', modelId, attributed: true,
  }))) });
  const plan = routePure(context.task, snapshot), view = renderPlan(plan, { ...context, snapshot });
  return { ...context, snapshot, plan, view };
}
function pick(label, setup, model, account = 'trae') {
  const result = fixture(setup);
  assert.equal(result.plan.kind, 'launch', label);
  assert.equal(result.plan.primary.candidate.accountId, account, label);
  assert.equal(result.plan.primary.candidate.modelId, model, label);
  assert.equal(result.view.needsUserOK.length, 0, label);
  if (result.task.tier === 'normal' && ['trae', 'ttadk', 'cursor'].includes(account))
    assert.equal(result.view.queuePatienceMin, 20, 'serving modern Sol retains the no-work handoff deadline');
  assert.ok(validatePlan(result.plan, result.snapshot).ok, label);
  console.log(`PASS ${label}: ${model}@${account}`);
  return result;
}
try {
  const tonight = pick('exhausted modern Sol, long queue, TTADK down uses company 5.6-Sol', {}, LEGACY);
  assert.match(tonight.view.why.join(' '), /Sol|sol/);
  assert.match(tonight.view.why.join(' '), /login unavailable.*next company rung/);
  assert.ok(!tonight.view.why.some(s => /using the company downgrade order/.test(s)));
  assert.equal(tonight.view.why.filter(s => s.startsWith(`trae/${LEGACY} priority quota:`)).length, 1);
  assert.ok(tonight.plan.rejected.some(r => r.reason?.code === 'NORMAL_ASTRA_SOL_SERVING'));
  const retry = ['--failures', '1', '--failure-kind', 'infra', '--actual', `codex:${SOL}:xhigh@ttadk`, '--exclude-account', 'ttadk'];
  const incident = { impact: 'service', ttadk: 'exhausted', telemetry: {}, probe: 'queued', astra: 0, flags: retry };
  for (const [id, category] of [['W1453', 'build-run'], ['W1454', 'implement']]) {
    const routed = pick(`${id} TTADK daily-quota retry reaches 5.6-Sol`, { ...incident, category, legacy: 33 }, LEGACY);
    assert.equal(routed.task.tier, 'normal');
    assert.equal(routed.view.redeemFirst, null);
    assert.equal(routed.plan.primary.candidate.effort,
      fixture({ ...incident, category, legacy: 33, flags: ['--exclude-account', 'ttadk'] }).plan.primary.candidate.effort,
      'infra recovery uses the same effort floor as a fresh route');
  }
  pick('infra recovery can use serving 6.1-Sol ahead of 5.6-Sol', { ...incident, older: 8 }, OLD);
  const queuedRetry = pick('unmeasured depleted probe gets a bounded launch before standing personal quota',
    { ...incident, legacy: 0 }, SOL);
  assert.equal(queuedRetry.view.queueMode, 'automatic');
  assert.equal(queuedRetry.plan.primary.estimate.startDelayMin, null);
  assert.equal(queuedRetry.plan.primary.estimate.stalled, false);
  assert.match(queuedRetry.view.queueAlt, /--exclude-lane.*trae:gpt-6\.2-sol/);
  assert.match(queuedRetry.view.queueAlt, /--exclude-account.*ttadk/);
  const source = { owner: 'fixture-owner', account: 'trae', model: SOL, effort: queuedRetry.plan.primary.candidate.effort,
    thread: 'fixture', turn: 'turn', runId: 'run' };
  const successor = queuedRetry.plan.trace.candidates.find(r => r.candidate.accountId === 'trae'
    && r.candidate.modelId === OLD && r.candidate.effort === source.effort);
  const queued = { state: 'queued', since: now - 20 * minute, workStarted: false };
  const queueContext = { ...queuedRetry, root, now, depth: 0 };
  const switched = queueOptionPlan(queueContext, source, queued, successor.candidate.id, 'deadline', null, true);
  assert.equal(switched.blocked, false);
  assert.ok(validatePlan(switched.plan, queuedRetry.snapshot).ok);
  assert.equal(automaticQueueOption(source, queued, {}, queueContext, 'deadline', queuedRetry.snapshot.personalFallback), null, 'an unmeasured queue does not beat an unmeasured queue');
  assert.equal(automaticQueueOption(source, queued, {}, { ...queueContext, depth: 2 }, 'deadline', queuedRetry.snapshot.personalFallback), null);
  for (const probe of ['flat', 'stale']) {
    const unqualified = fixture({ ...incident, legacy: 0, probe, telemetry: { [SOL]: queue(30), [OLD]: queue(30) } });
    assert.ok(!unqualified.plan.primary?.estimate.boundedProbeQueue, `${probe} probe is not fresh unmeasured queue evidence`);
  }
  const hardRetry = fixture({ ...incident, category: 'implement-hard' });
  assert.ok(hardRetry.plan.rejected.some(p => p.reason.code === 'RETRY_BELOW_ACTUAL_FLOOR'
    && hardRetry.plan.trace.candidates.some(r => r.candidate.id === p.candidateId && r.candidate.modelId === OLD)));
  const mixed = routePure({ ...queuedRetry.task, previousAttempts: [...queuedRetry.task.previousAttempts,
    { ...queuedRetry.task.previousAttempts[0], id: 'prior-quality', failureKind: 'quality', qualityFailure: true }] }, queuedRetry.snapshot);
  assert.ok(mixed.trace.candidates.filter(r => r.candidate.accountId === 'trae' && r.candidate.modelId === LEGACY)
    .every(r => r.predicates.some(p => p.reason?.code === 'RETRY_BELOW_ACTUAL_FLOOR')));
  console.log('PASS incident replays, bounded queue handoff and preserved quality floors');
  pick('5.6-Sol with positive quota retains priority over 6.2-Astra', { legacy: 1 }, LEGACY);
  pick('exhausted 5.6-Sol uses priority 6.2-Astra', { legacy: 0 }, ASTRA);
  const personal = pick('both fallback priority buckets empty and long Sol queue uses standing personal fallback', { legacy: 0, astra: 0 }, SOL, 'main');
  assert.equal(personal.view.pick.approvalRef, 'standing:personal-when-company-cannot-serve-2026-12-03');
  pick('queued 5.6-Sol without priority does not displace priority Astra', { legacy: 0, telemetry: { [SOL]: queue(30), [OLD]: queue(30), [LEGACY]: queue(5) } }, ASTRA);
  pick('queued 5.6-Sol without priority does not displace authorized personal', { legacy: 0, astra: 0, telemetry: { [SOL]: queue(30), [OLD]: queue(30), [LEGACY]: queue(5) } }, SOL, 'main');
  const slow = pick('no serving lane and no standing grant preserves the best company queue', { latest:80, older:80, legacy:0, astra:0, grant:false, telemetry:{ [SOL]:queue(45), [OLD]:queue(45) } }, SOL);
  assert.match(slow.view.why.join(' '), /no granted alternative.*best qualified company queue/);
  pick('TTADK up precedes 5.6-Sol', { ttadk: true }, OLD, 'ttadk');
  pick('ample early-day modern Sol unchanged', { latest: 80, older: 80, telemetry: {}, ttadk: true }, SOL);
  pick('scoped Cursor Sol precedes 5.6-Sol and Astra', { cursor: true, category: 'review' }, SOL, 'cursor');
  pick('TTADK Sol precedes scoped Cursor', { cursor: true, category: 'review', ttadk: true }, OLD, 'ttadk');
  const uncertain = fixture({ legacy: 1, astra: 1 });
  const unknownSnapshot = createSnapshot({ ...uncertain.snapshot, accounts: uncertain.snapshot.accounts.map(a => a.id === 'ttadk' ? { ...a, auth: null, transport: null } : a) });
  const unknownPlan = routePure(uncertain.task, unknownSnapshot);
  assert.equal(unknownPlan.kind, 'launch', 'unknown TTADK cannot grant personal quota, but the qualified TRAE queue remains a dead-end fallback');
  assert.equal(unknownPlan.primary.candidate.accountId, 'trae');
  assert.equal(unknownPlan.primary.personalFallback, null);
  pick('LIGHT Sol rungs use the same fresh short-queue release order', { latest: 0, older: 80, legacy: 0, astra: 0, telemetry: { [SOL]: queue(5) }, category: 'lookup' }, SOL);
  pick('HARD retains Astra before legacy Sol', { latest: 80, older: 80, telemetry: {}, category: 'implement-hard' }, ASTRA);
  const hardLogin = pick('HARD known down company login supports standing personal fallback', { latest:0, older:0, legacy:0, astra:0, category:'implement-hard', personalModels:[SOL,ASTRA] }, ASTRA, 'main');
  assert.match(hardLogin.view.why.join(' '), /login unavailable \(expired or denied\)/);
  pick('HARD retains priority older Sol before depleted newer Sol', { older: 80, astra: 0, telemetry: { [SOL]: queue(5) }, category: 'implement-hard' }, OLD);
  for (const latest of [0, 1]) {
    pick(`${latest} units and fresh 20-minute queue keeps 6.2 ahead of priority 6.1 and TTADK`,
      { latest, older: 80, ttadk: true, telemetry: { [SOL]: queue(20) } }, SOL);
    pick(`${latest} units with fresh probe restart keeps 6.2 ahead of priority 6.1 and TTADK`, { latest, older:80, ttadk:true, telemetry:{}, probe:true }, SOL);
    pick(`${latest} units with fresh observed restart keeps 6.2 ahead of TTADK`,
      { latest, ttadk: true, telemetry: { [SOL]: { t: now, state: 'ready', position: 0, lowStart: { t: now, minutes: 0 } } } }, SOL);
    pick(`${latest} units with both fallback buckets short still uses fresh short Sol queue first`,
      { latest, legacy: 1, astra: 1, telemetry: { [SOL]: queue(10), [OLD]: queue(30) } }, SOL);
    pick(`${latest} units with a measured 21-minute start goes to TTADK`,
      { latest, ttadk: true, telemetry: { [SOL]: queue(21), [OLD]: queue(30) } }, OLD, 'ttadk');
    for (const telemetry of [{}, { [SOL]: queue(5, now - 11 * minute), [OLD]: queue(30) }]) {
      pick(`${latest} units with absent/stale queue evidence ${latest ? 'keeps priority 6.2' : 'goes to TTADK'}`,
        { latest, ttadk: true, telemetry }, latest ? SOL : OLD, latest ? 'trae' : 'ttadk');
    }
  }
  const watcherFlags = ['--watcher'];
  const queuedBuild = { category: 'build-run', impact: 'service', older: 80, legacy: 0, astra: 0,
    telemetry: { [SOL]: { ...queue(10), position: 94, drainPerMin: 10 }, [OLD]: queue(2) } };
  const regularBuild = pick('normal build dispatch still accepts the 94-position Sol queue', queuedBuild, SOL);
  assert.equal(regularBuild.plan.primary.estimate.startDelayMin, 9.4);
  const watching = pick('watcher avoids the 94-position Sol queue for a shorter company start', { ...queuedBuild, flags: watcherFlags }, OLD);
  assert.equal(watching.plan.primary.estimate.startDelayMin, 2);
  assert.match(watching.view.why.join(' '), /Watcher dispatch: shortest qualified company start within 3 min/);
  const workerArgs = watching.view.pick.workerArgs;
  assert.ok(JSON.parse(workerArgs[workerArgs.indexOf('--route-args') + 1]).includes('--watcher'));
  assert.equal(workerArgs[workerArgs.indexOf('--queue-patience-min') + 1], '20');
  assert.match(watching.view.pick.command, /default to 30–60 seconds/);
  pick('watcher chooses the least-contended serving company lane even within the window',
    { ...queuedBuild, ttadk: true, flags: watcherFlags }, OLD, 'ttadk');
  pick('equal watcher start times keep the normal company order',
    { ...queuedBuild, flags: watcherFlags, telemetry: { [SOL]: queue(3), [OLD]: queue(3) } }, SOL);
  const unknownWatcher = pick('watcher can use an admitted company lane with unknown ETA over a known long wait',
    { ...queuedBuild, flags: watcherFlags, unknownStart: OLD, telemetry: { [SOL]: queue(9.4) } }, OLD);
  assert.equal(unknownWatcher.plan.primary.estimate.startDelayMin, null);
  assert.equal(unknownWatcher.plan.trace.comparator.watcherStart, 'unknown');
  pick('a measured three-minute watcher start wins over an unknown ETA',
    { ...queuedBuild, flags: watcherFlags, unknownStart: OLD, telemetry: { [SOL]: queue(3) } }, SOL);
  const noFast = pick('watcher without a short or unknown admitted start retains the normal fallback',
    { ...queuedBuild, flags: watcherFlags, telemetry: { [SOL]: queue(9.4), [OLD]: queue(5) } }, SOL);
  assert.equal(noFast.plan.trace.comparator.watcherStart, undefined);
  assert.equal(noFast.view.queueMode, 'automatic');

  pick('depleted 6.2 with zero drain skips to priority 6.1 at initial routing',
    { older: 80, ttadk: true, telemetry: { [SOL]: { ...queue(5), drainPerMin: 0 } } }, OLD);
  const actual = `codex:${SOL}:high@trae`;
  const priorFailed = fixture({ older: 80, ttadk: true, flags: ['--failures', '1', '--actual', actual] });
  const priorFloor = result => result.plan.trace.candidates.find(r =>
    r.candidate.accountId === 'trae' && r.candidate.modelId === OLD && r.candidate.effort === 'high')
    .predicates.find(p => p.ruleId === 'pPreviousFloor');
  assert.equal(priorFloor(priorFailed).reason.code, 'RETRY_BELOW_ACTUAL_FLOOR');
  const evidenceId = 'cancelled-no-work:fixture';
  const receipt = { name: 'fixture', project: 'UNKNOWN', category: 'implement', depth: 1, status: 'routing',
    reason: 'queue-too-slow', queueSourceFromReceipt: true, pendingCancellationId: evidenceId,
    from: { account: 'trae', model: SOL, effort: 'high', threadId: 'source', turnId: 'turn', workStarted: false, waitedMin: 5 } };
  const receiptFile = path.join(tmp, 'reroute.json');
  fs.writeFileSync(receiptFile, JSON.stringify(receipt));
  const switchFlags = ['--task-dir', tmp, '--auto-reroute-depth', '1', '--exclude-lane', `trae:${SOL}`];
  assert.equal(priorFloor(fixture({ older: 80, ttadk: true, flags: switchFlags })).reason.code, 'PREVIOUS_ATTEMPT_UNKNOWN',
    'a pending preview is not evidence for an ordinary route');
  fs.writeFileSync(receiptFile, JSON.stringify({ ...receipt, status: 'following', cancellationEvidenceId: evidenceId,
    from: { ...receipt.from, cancellationResult: 'confirmed-interrupted-no-work' } }));
  pick('confirmed early no-work recovery has no 6.2 floor', { older: 80, ttadk: true, telemetry: {}, flags: switchFlags }, OLD);
  const failedThenQueued = fixture({ older: 80, ttadk: true, flags: [...switchFlags, '--failures', '1', '--actual', actual] });
  assert.equal(priorFloor(failedThenQueued).reason.code, 'RETRY_BELOW_ACTUAL_FLOOR',
    'a queued turn on the same tuple cannot erase an earlier real quality failure');
  assert.equal(failedThenQueued.task.previousAttempts.length, 2);
  fs.writeFileSync(receiptFile, JSON.stringify({ ...receipt, queueSourceFromReceipt: undefined, status: 'following',
    cancellationEvidenceId: evidenceId, from: { ...receipt.from, cancellationResult: 'confirmed-interrupted-no-work' } }));
  pick('legacy early no-work recovery argv does not impose the 6.2 floor',
    { older: 80, ttadk: true, telemetry: {}, flags: [...switchFlags, '--actual', actual] }, OLD);
  const hardFlags = ['--task-dir', tmp, '--auto-reroute-depth', '1', '--exclude-lane', `trae:${ASTRA}`];
  fs.writeFileSync(receiptFile, JSON.stringify({ ...receipt, category: 'implement-hard', status: 'following',
    cancellationEvidenceId: evidenceId, from: { ...receipt.from, model: ASTRA, cancellationResult: 'confirmed-interrupted-no-work' } }));
  for (const minutes of [0, 20, 21, null]) {
    const result = fixture({ category: 'implement-hard', flags: hardFlags, latest: minutes === 0 ? 80 : 0,
      telemetry: minutes ? { [SOL]: queue(minutes) } : {}, grant: false });
    const sol = result.plan.trace.candidates.find(r => r.candidate.accountId === 'trae' && r.candidate.modelId === SOL && r.candidate.effort === 'xhigh');
    assert.equal(sol.predicates.find(p => p.ruleId === 'pPreviousFloor').ok, true, 'no unused Astra quality floor');
    const availability = sol.predicates.find(p => p.ruleId === 'pAvailable');
    if (minutes === 0 || minutes === 20) assert.equal(availability.ok, true, `HARD Sol start: ${minutes}`);
    else assert.equal(availability.reason.code, 'QUEUE_SUCCESSOR_NOT_STARTABLE', `HARD Sol start: ${minutes}`);
  }
  // A queue switch evaluates exactly the same NORMAL capacity and Astra guard.
  for (const result of [tonight, fixture({ legacy: 1 }), fixture({ legacy: 1, astra: 1 })]) {
    const row = { owner: 'fixture-owner', account: 'trae', model: SOL, effort: 'high', thread: 'fixture', turn: 'turn', runId: 'run' };
    const waiting = { state: 'queued', since: now - 21 * minute, position: 900, drainPerMin: 30, workStarted: false };
    const context = { ...result, profiles: result.profiles, root, now };
    for (const model of [LEGACY, ASTRA, OLD]) {
      const candidateRow = result.plan.trace.candidates.find(r => r.candidate.accountId === 'trae' && r.candidate.modelId === model && r.candidate.effort === 'high');
      const option = queueOptionPlan(context, row, waiting, candidateRow.candidate.id, 'fixture-decision', null, true);
      const evaluated = option.plan.trace.candidates.find(r => r.candidate.id === candidateRow.candidate.id);
      assert.equal(!option.blocked, normalCompanyCanServe(option.plan.task, result.snapshot, evaluated), model);
      if (model === LEGACY && !option.blocked) assert.equal(option.belowTier, false);
    }
  }
  for (const left of [0, 1]) {
    const expected = left === 0 ? SOL : LEGACY;
    const deadEnd = pick(left === 0 ? 'all buckets empty and no standing grant launches the best Sol queue'
      : 'slow modern queues and a positive legacy balance launches the servable legacy lane',
      { latest:left, older:left, legacy:left, astra:left, grant:false }, expected);
    if (left===0) assert.match(deadEnd.view.why.join(' '), /including depleted buckets/);
    const companyOnly = createSnapshot({ ...deadEnd.snapshot, accounts:deadEnd.snapshot.accounts.filter(a => a.id !== 'main'),
      lanes:deadEnd.snapshot.lanes.filter(l => l.accountId !== 'main') });
    const companyPlan = routePure(deadEnd.task, companyOnly);
    assert.equal(companyPlan.kind, 'launch');
    assert.equal(companyPlan.primary.candidate.modelId, expected);
    assert.ok(validatePlan(companyPlan, companyOnly).ok);
    pick(`${left} units and excluded modern Sol queues selects legacy Sol next`,
      { latest:left, older:left, legacy:left, astra:left, grant:false, flags:['--exclude-model', `${SOL},${OLD}`] }, LEGACY);
    const astraQueue = pick(`${left} units and only Astra qualified launches its queue`,
      { latest:left, older:left, legacy:left, astra:left, grant:false, flags:['--exclude-model', `${SOL},${OLD},${LEGACY}`] }, ASTRA);
    assert.ok(!astraQueue.view.why.some(s => s.includes('2026-12-01')));
    const astraOnly = createSnapshot({ ...astraQueue.snapshot, accounts:astraQueue.snapshot.accounts.filter(a => a.id !== 'main'),
      lanes:astraQueue.snapshot.lanes.filter(l => l.accountId !== 'main') });
    const astraPlan = routePure(astraQueue.task, astraOnly);
    assert.equal(astraPlan.kind, 'launch');
    assert.equal(astraPlan.primary.candidate.modelId, ASTRA);
    assert.ok(validatePlan(astraPlan, astraOnly).ok);
  }
  const blocked = fixture({ latest:0, older:0, legacy:0, astra:0, grant:false });
  const restricted = createSnapshot({ ...blocked.snapshot, health:models.map(modelId => ({accountId:'trae',modelId,restricted:true,generation:'fixture'})) });
  assert.equal(routePure(blocked.task, restricted).kind, 'blocked', 'model restriction is not a queue fallback');
  const noLogin = createSnapshot({ ...blocked.snapshot, accounts:blocked.snapshot.accounts.map(a => a.id === 'trae' ? {...a,auth:false} : a) });
  assert.equal(routePure(blocked.task, noLogin).kind, 'blocked', 'a denied login cannot launch a queue');
  const fallback = fixture({ ...incident, grant: false, legacy: 0 });
  const personalAccount = fallback.snapshot.accounts.find(a => a.id === 'main');
  const personalLane = fallback.snapshot.lanes.find(l => l.accountId === 'main' && l.modelId === SOL);
  for (const extra of ['max-effort', 'reset-redemption']) {
    const snap = createSnapshot({ ...fallback.snapshot, personalAccounts: ['main', 'b'],
      health: models.map(modelId => ({ accountId: 'trae', modelId, restricted: true, generation: 'fixture' })),
      accounts: [...fallback.snapshot.accounts.map(a => a.id === 'main' && extra === 'reset-redemption' ? {
        ...a, providerDenied: true, budget: { ...a.budget, value: { ...a.budget.value, redemption: { cardId: 'fixture-card' } } },
      } : a), { ...personalAccount, id: 'b' }],
      lanes: [...fallback.snapshot.lanes.map(l => l.id === personalLane.id && extra === 'max-effort'
        ? { ...l, efforts: ['max'] } : l), { ...personalLane, id: 'b-sol', accountId: 'b' }],
    });
    const plan = routePure(fallback.task, snap);
    const view = renderPlan(plan, { ...fallback, snapshot: snap });
    assert.equal(plan.primaryProposal?.candidate.accountId, 'b', extra);
    assert.ok(plan.rejected.some(p => (p.gates ?? [p.gate]).some(g => g?.kind === extra)), extra);
    assert.deepEqual(plan.gates.map(g => g.kind), ['personal-quota'], extra);
    assert.equal(view.redeemFirst, null);
    const tried = view.tellUser.find(line => line.startsWith('Company lanes considered:'));
    assert.match(tried, /trae\/gpt-6\.2-sol:.*Restriction/);
    assert.match(tried, /ttadk\/gpt-6\.1-sol:.*exclusion/);
  }
  const ready = { t: now, state: 'ready', position: 0, lowStart: { t: now, minutes: 0 } };
  const exhausted = { latest: 0, older: 0, legacy: 0, astra: 0, ttadk: 'quota', personalExhausted: true };
  for (const category of ['implement', 'build-run', 'implement-hard']) {
    const result = pick(`all priority and personal quota exhausted (${category})`, { ...exhausted, category,
      telemetry: { [SOL]: queue(15), [OLD]: ready, [LEGACY]: queue(3) } }, OLD);
    assert.equal(result.view.redeemFirst, null);
    assert.equal(result.view.queueMode, 'automatic');
    if (category === 'implement-hard') assert.equal(result.view.pick.effort, 'xhigh');
  }
  pick('depleted 5.6-Sol wins on the shortest measured queue', { ...exhausted,
    telemetry: { [SOL]: queue(50), [OLD]: queue(40), [LEGACY]: queue(32) } }, LEGACY);
  const onlyObservedStall = pick('depleted queues retain company dispatch even without measured start', { ...exhausted,
    flags: ['--exclude-model', `${OLD},${LEGACY},${ASTRA},${OLD_ASTRA}`], telemetry: { [SOL]: { ...queue(5), drainPerMin: 0 } } }, SOL);
  assert.equal(onlyObservedStall.view.redeemFirst, null);

  const moving = fixture({ ...exhausted, telemetry: { [SOL]: queue(30), [OLD]: ready, [LEGACY]: queue(5) } });
  const live = { state: 'queued', since: now - 20 * minute, workStarted: false, position: 300, drainPerMin: 30, drainMeasuredMinutes: 5 };
  const liveSource = { ...source, effort: moving.plan.primary.candidate.effort };
  const liveContext = { ...moving, root, now, depth: 0 };
  const auto = q => automaticQueueOption(liveSource, q, {}, liveContext, 'deadline', moving.snapshot.personalFallback);
  assert.equal(auto({ ...live, since: now - 20 * minute + 1 }), null);
  assert.equal(auto(live)?.model, OLD);
  assert.equal(auto({ ...live, position: undefined })?.model, OLD, 'recent ready evidence beats an unmeasured wait after the deadline');
  const slower = fixture({ ...exhausted, telemetry: { [SOL]: queue(30), [OLD]: queue(10), [LEGACY]: queue(12) } });
  assert.equal(automaticQueueOption(liveSource, live, {}, { ...slower, root, now, depth: 0 }, 'deadline', slower.snapshot.personalFallback), null);

  const dayOnly = createSnapshot({ ...moving.snapshot, health: models.map(modelId => ({ accountId: 'trae', modelId, restricted: true, generation: 'fixture' })) });
  const dayPlan = routePure(moving.task, dayOnly);
  assert.equal(dayPlan.primaryProposal?.candidate.accountId, 'main');
  assert.deepEqual(dayPlan.gates.map(g => g.kind), ['reset-redemption']);
  const nightOnly = createSnapshot({ ...dayOnly, decisionAt: Date.parse('2026-12-08T07:00:00Z') });
  const nightPlan = routePure(moving.task, nightOnly);
  assert.ok(!nightPlan.rejected.some(p => p.gate?.kind === 'reset-redemption'));
  assert.equal(renderPlan(nightPlan, { ...moving, snapshot: nightOnly }).redeemFirst, null);
  console.log('PASS queue-switch qualification shares service predicates and treats eligible 5.6-Sol as NORMAL');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
