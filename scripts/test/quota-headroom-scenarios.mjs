#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Numeric fixtures only. No provider probes or real workers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireRoute } from '../lib/route-data.mjs';
import { parseTaskSpec, createSnapshot, routePure, renderPlan, validatePlan } from '../lib/pipeline/index.mjs';
import { priorityBurn, readPriorityQuotaData } from '../lib/priority-quota-data.mjs';
import { checkQuotaWarnings } from '../lib/worker-quota-warnings.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-headroom-'));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const now = 1800000000000, minute = 60000, reset = now + 8 * 3600000;
const SOL = 'gpt-6.2-sol', OLD = 'gpt-6.1-sol';
const home = path.join(tmp, 'trae');
fs.mkdirSync(home);
const fallback = path.join(tmp, 'fallback.json');
fs.writeFileSync(fallback, '{"enabled":false}');
const env = { ...process.env, RULES_SHARED: tmp, ROUTE_NOW: String(now), TRAE_PROBE: '0',
  CODEX_ACCOUNTS: path.join(tmp, 'no-registry.json'), QUOTA_CACHE: path.join(tmp, 'quota.json'),
  ROUTE_LOG_FILE: path.join(tmp, 'routes.jsonl'), QUOTA_LOG_FILE: path.join(tmp, 'quota-log.jsonl'),
  PERSONAL_FALLBACK_FILE: fallback, ROUTE_QUOTA_BURN_PER_TURN_MIN: '', ROUTE_QUOTA_SAFETY_FACTOR: '' };
const usage = remaining => ({ used: 80 - remaining, limit: 80, remaining, depleted: remaining === 0, resetsAt: reset });
const running = (id, model = SOL, extra = {}) => ({ id, runId: id, account: 'trae', thread: id, turn: 'turn',
  owner: `owner-${id}`, event: 'running', t: now - 10 * minute, pid: process.pid, model, ...extra });
function fixture({ remaining = 1, older = 60, workMin = 44, workers = [], policy = {}, history = [], policyRoot = root,
  telemetry = {}, flags = [], ttadk = true, resetsAt = reset, warnings = { buckets: {} }, routeHistory = [] } = {}) {
  fs.writeFileSync(path.join(tmp, 'worker-events.jsonl'), workers.map(r => JSON.stringify(r)).join('\n'));
  fs.writeFileSync(path.join(tmp, 'worker-quota-warnings.json'), JSON.stringify(warnings));
  fs.writeFileSync(env.QUOTA_LOG_FILE, history.map(r => JSON.stringify(r)).join('\n'));
  fs.writeFileSync(env.ROUTE_LOG_FILE, routeHistory.map(r => JSON.stringify(r)).join('\n'));
  fs.writeFileSync(path.join(home, 'lane-state.json'), JSON.stringify(telemetry));
  fs.writeFileSync(env.QUOTA_CACHE, JSON.stringify({ checkedAt: now, claude: [], codexAccounts: [
    { name: 'ttadk', kind: 'ttadk', home: path.join(tmp, 'ttadk'), healthy: ttadk, live: ttadk,
      models: [OLD], windows: [], usage: { used: 10, limit: 100, resetsAt: reset } },
    { name: 'trae', kind: 'trae', home, healthy: true, live: true, models: [SOL, OLD], windows: [],
      quota: { sampledAt: now, daily: { gpt_6_2: { ...usage(remaining), resetsAt }, [OLD]: usage(older) } } },
  ] }));
  const parsed = parseTaskSpec(['implement', '--impact', 'throwaway', '--dry', ...flags], { taskId: 'fixture', requestId: 'fixture' });
  const context = acquireRoute(parsed, { root: policyRoot, now, env: { ...env, ...policy } });
  const etaHistory = [SOL, OLD].flatMap(modelId => Array.from({ length: 3 }, (_, i) => ({
    attemptId: `${modelId}-${i}`, category: context.task.category, effort: 'high', minutes: workMin,
    accountId: 'trae', modelId, attributed: true,
  })));
  const snapshot = createSnapshot({ ...context.snapshot, etaHistory });
  const plan = routePure(context.task, snapshot);
  const rendered = renderPlan(plan, { ...context, snapshot });
  return { ...context, snapshot, plan, rendered,
    row: plan.trace.candidates.find(r => r.candidate.accountId === 'trae' && r.candidate.modelId === SOL && r.candidate.effort === 'high') };
}
try {
  let r = fixture();
  assert.equal(r.row.estimate.workMin, 44);
  assert.equal(r.row.predicates.find(p => p.ruleId === 'pAvailable').ok, true);
  assert.equal(r.plan.primary.candidate.modelId, SOL);
  assert.equal(r.plan.primary.candidate.accountId, 'trae');
  assert.match(r.rendered.shortWhy.join('\n'), /remaining 1 units; estimated task need 13.2 units.*required 10.56 units.*QUOTA_HEADROOM/);
  assert.equal(r.rendered.quotaHeadroom.find(h => h.model === SOL).verdict, 'QUOTA_HEADROOM');
  assert.ok(validatePlan(r.plan, r.snapshot).ok);
  assert.match(r.rendered.shortWhy.join('\n'), /projected shortfall is advisory; priority quota still admits/);
  console.log('PASS 1 unit admits latest Sol and warns about the 44-minute task forecast');

  r = fixture({ remaining: 60 });
  assert.equal(r.plan.primary.candidate.modelId, SOL);
  assert.equal(r.row.estimate.headroom.allowed, true);
  assert.match(r.rendered.shortWhy.join('\n'), /remaining 60 units.*ADMITTED/);
  console.log('PASS ample quota preserves strict latest Sol preference');

  r = fixture({ remaining: 2, workMin: 5 });
  assert.equal(r.plan.primary.candidate.modelId, SOL);
  assert.equal(r.row.estimate.headroom.burnBasis, 'conservative default');
  assert.equal(r.rendered.quotaHeadroom.find(h => h.model === SOL).verdict, 'ADMITTED');
  assert.equal(r.rendered.quotaHeadroom.find(h => h.model === SOL).workMin, 5);
  assert.ok(Math.abs(r.row.estimate.headroom.required - 1.2) < 1e-10);
  assert.equal(fixture({ remaining: 10.56 }).row.estimate.headroom.allowed, true);
  assert.equal(fixture({ remaining: 10.55 }).row.estimate.headroom.allowed, false);
  console.log('PASS unknown burn uses conservative default, small remainder admits short task, exact boundary admitted');

  const workers = [running('one'), running('two'), running('two'), running('older', OLD),
    running('queued', SOL, { status: 'queued' }), running('done', SOL, { event: 'finished' }),
    running('dead', SOL, { pid: 2147483647 })];
  r = fixture({ remaining: 20, workers });
  assert.equal(r.row.estimate.headroom.runningTurns, 2);
  assert.ok(Math.abs(r.row.estimate.headroom.concurrentNeed - 12) < 1e-10);
  assert.equal(r.row.estimate.headroom.allowed, false);
  assert.equal(r.plan.primary.candidate.modelId, SOL);
  assert.equal(fixture({ remaining: 30, workers }).plan.primary.candidate.modelId, SOL);
  console.log('PASS concurrent same-bucket turns reserved, duplicates/queued/finished/dead/sibling turns excluded');

  r = fixture({ remaining: 1, older: 1 });
  assert.equal(r.plan.primary.candidate.accountId, 'trae');
  assert.equal(r.plan.primary.candidate.modelId, SOL);
  assert.equal(r.rendered.quotaHeadroom.filter(h => h.verdict === 'QUOTA_HEADROOM').length, 2);
  assert.equal(fixture({ remaining:0, older:1 }).plan.primary.candidate.modelId, OLD);
  assert.equal(fixture({ remaining:0, older:0 }).plan.primary.candidate.accountId, 'ttadk');
  console.log('PASS positive buckets retain release order; exhausted buckets need short-start evidence');

  const history = [{ t: now - 10 * minute, trae: { name: 'trae', daily: { gpt_6_2: { ...usage(50) } } } }];
  r = fixture({ remaining: 45, history });
  const burn = r.snapshot.accounts.find(a => a.id === 'trae').quota.find(q => q.bucketId === SOL).priorityBurn.value;
  assert.equal(burn.aggregatePerMin, 0.5);
  assert.equal(burn.perTurnPerMin, null);
  assert.equal(r.row.estimate.headroom.perTurnPerMin, 0.3, 'aggregate must not become the new turn rate');
  r = fixture({ remaining: 2, policy: { ROUTE_QUOTA_BURN_PER_TURN_MIN: '0.5', ROUTE_QUOTA_SAFETY_FACTOR: '1.25' }, workMin: 5 });
  assert.equal(r.row.estimate.headroom.required, 3.125);
  assert.equal(r.row.estimate.headroom.allowed, false);
  const policyRoot = path.join(tmp, 'policy-root');
  fs.mkdirSync(path.join(policyRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(policyRoot, 'scripts/resource-policy.json'), JSON.stringify({
    traePriorityHeadroom: { perTurnPerMin: 0.4, safetyFactor: 1.1 },
  }));
  r = fixture({ policyRoot, remaining: 2, workMin: 5 });
  assert.equal(r.snapshot.priorityQuotaPolicy.perTurnPerMin, 0.4);
  assert.equal(r.snapshot.priorityQuotaPolicy.safetyFactor, 1.1);
  assert.equal(r.row.estimate.headroom.required, 2.2);
  assert.equal(r.row.estimate.headroom.allowed, false);
  console.log('PASS numeric recent history and configurable defaults feed pure admission');

  const sample = (t, used, runningTurns = 2) => ({ t, used, limit: 80, resetsAt: reset, runningTurns });
  assert.equal(priorityBurn([sample(now - 10 * minute, 10), sample(now, 16)], { now, used: 16, limit: 80, resetsAt: reset }).perTurnPerMin, 0.3);
  assert.ok(Math.abs(priorityBurn([sample(now - 10 * minute, 10, 1), sample(now, 16, 2)],
    { now, used: 16, limit: 80, resetsAt: reset }).perTurnPerMin - 0.4) < 1e-10);
  const frequent = Array.from({ length: 11 }, (_, i) => sample(now - (10 - i) * minute, 10 + i * 0.6));
  const frequentRate = priorityBurn(frequent, { now, used: 16, limit: 80, resetsAt: reset });
  assert.ok(Math.abs(frequentRate.perTurnPerMin - 0.3) < 1e-10);
  assert.match(frequentRate.basis, /per-turn/);
  assert.match(priorityBurn([...frequent, { ...frequent.at(-1), runningTurns: undefined }],
    { now, used: 16, limit: 80, resetsAt: reset }).basis, /per-turn/);
  assert.equal(priorityBurn([sample(now - 10 * minute, 20), sample(now, 16)], { now, used: 16, limit: 80, resetsAt: reset }), null);
  assert.equal(priorityBurn([sample(now - 121 * minute, 10), sample(now, 16)], { now, used: 16, limit: 80, resetsAt: reset }), null);
  assert.equal(priorityBurn([sample(now - 10 * minute, 10), { ...sample(now, 16), resetsAt: reset + minute }], { now, used: 16, limit: 80, resetsAt: reset }), null);
  console.log('PASS measured concurrency, aggregate fallback, reset/counter-decrease/stale history boundaries');

  const aggregateWorkers = Array.from({ length: 3 }, (_, i) => running(`aggregate-${i}`, SOL, {
    t: now - minute, startedAt: now - minute, workMin: 44,
  }));
  const aggregateHistory = [{ t: now - 10 * minute + 1500, trae: { name: 'trae', sampledAt: now - 10 * minute,
    daily: { [SOL]: { ...usage(50), used: 22 } } } }];
  r = fixture({ remaining: 50, workers: aggregateWorkers, history: aggregateHistory });
  assert.equal(r.plan.primary.candidate.modelId, SOL);
  assert.ok(Math.abs(r.row.estimate.headroom.required - 44.96) < 1e-9);
  assert.ok(Math.abs(r.row.estimate.headroom.concurrentNeed - 34.4) < 1e-9);
  const warningSamples = { buckets: { sol: { account: 'trae', model: SOL, resetsAt: reset,
    samples: [{ t: now - 10 * minute, used: 22, limit: 80, runningTurns: 3 }] } } };
  r = fixture({ remaining: 50, workers: aggregateWorkers, history: aggregateHistory, warnings: warningSamples });
  assert.equal(r.plan.primary.candidate.modelId, SOL);
  assert.match(r.row.estimate.headroom.burnBasis, /per-turn/);
  assert.ok(Math.abs(r.row.estimate.headroom.perTurnPerMin - 0.8 / 3) < 1e-9);
  const six = Array.from({ length: 6 }, (_, i) => running(`six-${i}`, SOL, { t: now, startedAt: now }));
  r = fixture({ remaining: 80, workers: six });
  assert.equal(r.plan.primary.candidate.modelId, SOL);
  assert.ok(Math.abs(r.row.estimate.headroom.required - 64.56) < 1e-9);
  r = fixture({ remaining: 6, workers: aggregateWorkers, resetsAt: now + 5 * minute });
  assert.equal(r.plan.primary.candidate.modelId, SOL);
  assert.equal(r.row.estimate.headroom.priorityWorkMin, 5);
  assert.ok(r.row.estimate.headroom.required < 6);
  r = fixture({ remaining: 12, workers: [running('recorded', SOL, {
    name: 'fixture-recorded', project: 'fixture', t: now - 42 * minute, startedAt: now - 42 * minute,
  })], routeHistory: [{ kind: 'route', t: now - 43 * minute, project: 'fixture', name: 'recorded', category: 'implement',
    tier: 'normal', pick: { account: 'trae', model: SOL, effort: 'high' }, workEstimateMin: 44 }] });
  assert.ok(Math.abs(r.row.estimate.headroom.concurrentNeed - 0.6) < 1e-9);
  assert.equal(r.plan.primary.candidate.modelId, SOL);
  r = fixture({ remaining: 12, workers: [running('overdue', SOL, { t: now - 60 * minute, startedAt: now - 60 * minute, workMin: 44 })] });
  assert.equal(r.row.estimate.headroom.remainingTurnMin, 1);
  assert.equal(r.row.estimate.headroom.concurrentNeed, 0.3);
  r = fixture({ remaining: 1, resetsAt: now + 0.5 * minute, workers: [running('overdue-reset', SOL, { t: now - 60 * minute, workMin: 44 })] });
  assert.equal(r.row.estimate.headroom.remainingTurnMin, 0.5, 'overdue floor still prorates to reset');
  r = fixture({ remaining: 40, workers: [running('capped', SOL, { t: now, startedAt: now, workMin: 1000 })] });
  assert.equal(r.row.estimate.headroom.remainingTurnMin, 90);
  console.log('PASS aggregate is reserved once, sampledAt joins turn counts, six unknown turns use their estimates, reset prorates work');

  const burst = Array.from({ length: 13 }, (_, i) => sample(now - (12 - i) * 5 * minute, i === 12 ? 15 : i, 1));
  assert.equal(priorityBurn(burst, { now, used: 15, limit: 80, resetsAt: reset }).perTurnPerMin, 0.2);
  console.log('PASS robust longer-window median ignores a five-minute burst');

  r = fixture({ remaining: 0, older: 0.97, workMin: 44 });
  assert.deepEqual([r.plan.primary.candidate.accountId, r.plan.primary.candidate.modelId], ['trae', OLD],
    'a positive older-Sol balance is not exhausted even when it cannot cover the forecast');
  r = fixture({ remaining: 0, older: 0, workMin: 44 });
  assert.deepEqual([r.plan.primary.candidate.accountId, r.plan.primary.candidate.modelId], ['ttadk', OLD],
    'two exhausted modern TRAE lanes without short-start evidence fall through to TTADK');
  for (const [remaining, older, expected] of [[0, 0, SOL], [0, 1, OLD], [1, 1, SOL], [1, 0, SOL]]) {
    r = fixture({ remaining, older, ttadk: false, flags: ['--allow-low-priority-queue'] });
    assert.equal(r.plan.kind, 'launch');
    assert.deepEqual([r.plan.primary.candidate.accountId, r.plan.primary.candidate.modelId], ['trae', expected]);
    assert.deepEqual(r.rendered.needsUserOK, []);
  }
  r = fixture({ remaining: 1, older: 1, ttadk: false, telemetry: { [SOL]: { t: now, state: 'ready', position: 0 } } });
  assert.equal(r.plan.primary.candidate.modelId, SOL, 'positive quota and fresh ready evidence keep the latest lane');
  r = fixture({ remaining: 1, older: 1, ttadk: false });
  // Owner 2026-12-07: capacity-only NORMAL rows remain fallback queues when no granted alternative exists.
  assert.equal(r.plan.kind, 'launch');
  assert.equal(r.plan.primary.candidate.modelId, SOL);
  assert.equal(r.rendered.why.filter(s => s.startsWith(`trae/${SOL} priority quota:`)).length, 1);
  assert.equal(r.rendered.why.filter(s => s.startsWith(`trae/${OLD} priority quota:`)).length, 1);
  console.log('PASS actual 80/80 + 0.97/44 case, empty/positive flag table, fresh start evidence and deduplicated forecast reasons');

  const data = { checkedAt: now, codexAccounts: [{ name: 'trae', kind: 'trae', quota: {
    sampledAt: now, daily: { [SOL]: usage(10) } } }] };
  const file = path.join(tmp, 'warning-fixture.json');
  const emitted = checkQuotaWarnings({ data, rows: [running('one'), running('two')], now, file, alive: () => true, emit: r => r });
  assert.match(emitted[0].text, /subsequent requests can re-enter.*non-priority queue.*mid-turn.*owner's choice.*confirmed cancellation/);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.values(saved.buckets)[0].samples[0].runningTurns, 2);
  const staleData = structuredClone(data);
  staleData.checkedAt = staleData.codexAccounts[0].quota.sampledAt = now - 5 * minute;
  const staleFile = path.join(tmp, 'stale-warning-fixture.json');
  checkQuotaWarnings({ data: staleData, rows: [running('old'), running('new', SOL, { t: now - minute })],
    now, file: staleFile, alive: () => true, emit: r => r });
  assert.equal(Object.values(JSON.parse(fs.readFileSync(staleFile, 'utf8')).buckets)[0].samples[0].runningTurns, 1,
    'cached quota sample must use the turn count at sample time, not the current count');
  const observed = readPriorityQuotaData(tmp, [], now, { warnings: saved, rows: [running('one')], alive: () => true });
  assert.equal(observed('trae', SOL, usage(10), now).runningTurns, 1);
  console.log('PASS warning explains mid-turn queue and safe handoff, saved history records bucket-wide concurrency');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
