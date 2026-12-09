#!/usr/bin/env node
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
import { queueOptionPlan } from '../lib/queue-decision.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'normal-company-order-'));
const now = Date.parse('2026-12-08T06:15:00Z'), minute = 60000, reset = now + 8 * 3600000;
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
  telemetry = { [SOL]: queue(30), [OLD]: queue(30) }, category = 'implement', flags = [], probe = false, cursor = false, grant = true, personalModels = [SOL] } = {}) {
  fs.writeFileSync(fallback, JSON.stringify({ ...policy, enabled: grant }));
  fs.writeFileSync(path.join(home, 'lane-state.json'), JSON.stringify(telemetry));
  const probes = path.join(home, 'low-priority-probes');
  fs.rmSync(probes, { recursive: true, force: true });
  if (probe) {
    fs.mkdirSync(probes);
    fs.writeFileSync(path.join(probes, `${SOL}.json`), JSON.stringify({ tiny: { attemptedAt: now, sample: { t: now, state: 'started', startMs: 5000, sawQueue: false, resetsAt: reset } } }));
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
  const parsed = parseTaskSpec([category, '--impact', 'throwaway', '--dry', ...flags], { taskId: 'fixture', requestId: 'fixture' });
  const context = acquireRoute(parsed, { root, now, env });
  const snapshot = createSnapshot({ ...context.snapshot,
    accounts: [...context.snapshot.accounts, ...(cursor ? [{ id: 'cursor', kind: 'cursor', catalog: [SOL], auth: true, transport: true, health: true, capabilities: {search:true,'git-write':false} }] : [])],
    lanes: [...context.snapshot.lanes, ...(cursor ? [{ id: `cursor:${SOL}:cli`, accountId: 'cursor', modelId: SOL, harness: 'cursor-cli', efforts:['low','medium','high','xhigh','max'], mode:'standard', selectable:true, readyAt:now, capabilities:{search:true,'git-write':false} }] : [])], etaHistory: models.flatMap(modelId => Array.from({ length: 3 }, (_, i) => ({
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
  console.log('PASS queue-switch qualification shares service predicates and treats eligible 5.6-Sol as NORMAL');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
