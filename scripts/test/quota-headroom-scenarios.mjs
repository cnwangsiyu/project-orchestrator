#!/usr/bin/env node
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
function fixture({ remaining = 1, older = 60, workMin = 44, workers = [], policy = {}, history = [], policyRoot = root } = {}) {
  fs.writeFileSync(path.join(tmp, 'worker-events.jsonl'), workers.map(r => JSON.stringify(r)).join('\n'));
  fs.writeFileSync(path.join(tmp, 'worker-quota-warnings.json'), JSON.stringify({ buckets: {} }));
  fs.writeFileSync(env.QUOTA_LOG_FILE, history.map(r => JSON.stringify(r)).join('\n'));
  fs.writeFileSync(path.join(home, 'lane-state.json'), JSON.stringify(Object.fromEntries([SOL, OLD].map(model =>
    [model, { t: now, state: 'ready', position: 0, lastProgressAt: now }]))));
  fs.writeFileSync(env.QUOTA_CACHE, JSON.stringify({ checkedAt: now, claude: [], codexAccounts: [
    { name: 'ttadk', kind: 'ttadk', home: path.join(tmp, 'ttadk'), healthy: true, live: true,
      models: [OLD], windows: [], usage: { used: 10, limit: 100, resetsAt: reset } },
    { name: 'trae', kind: 'trae', home, healthy: true, live: true, models: [SOL, OLD], windows: [],
      quota: { sampledAt: now, daily: { gpt_6_2: usage(remaining), [OLD]: usage(older) } } },
  ] }));
  const parsed = parseTaskSpec(['implement', '--impact', 'throwaway', '--dry'], { taskId: 'fixture', requestId: 'fixture' });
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
  assert.equal(r.row.predicates.find(p => p.ruleId === 'pAvailable').reason.code, 'QUOTA_HEADROOM');
  assert.equal(r.plan.primary.candidate.modelId, OLD);
  assert.equal(r.plan.primary.candidate.accountId, 'trae');
  assert.match(r.rendered.shortWhy.join('\n'), /remaining 1 units; estimated task need 13.2 units.*required 10.56 units.*QUOTA_HEADROOM/);
  assert.equal(r.rendered.quotaHeadroom.find(h => h.model === SOL).verdict, 'QUOTA_HEADROOM');
  assert.ok(validatePlan(r.plan, r.snapshot).ok);
  assert.ok(!r.rendered.eta.some(e => e.account === 'trae' && e.model === SOL), 'skipped lane must not be advertised as an ETA alternative');
  console.log('PASS 1 unit / 44 minute task skips latest Sol with visible reason and uses older TRAE Sol');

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
  r = fixture({ remaining: 30, workers });
  assert.equal(r.row.estimate.headroom.runningTurns, 2);
  assert.ok(Math.abs(r.row.estimate.headroom.concurrentNeed - 26.4) < 1e-10);
  assert.equal(r.row.estimate.headroom.allowed, false);
  assert.equal(r.plan.primary.candidate.modelId, OLD);
  console.log('PASS concurrent same-bucket turns reserved, duplicates/queued/finished/dead/sibling turns excluded');

  r = fixture({ remaining: 1, older: 1 });
  assert.equal(r.plan.primary.candidate.accountId, 'ttadk');
  assert.equal(r.plan.primary.candidate.modelId, OLD);
  assert.equal(r.rendered.quotaHeadroom.filter(h => h.verdict === 'QUOTA_HEADROOM').length, 2);
  console.log('PASS both Sol buckets short proceeds to TTADK Sol in existing company order');

  const history = [{ t: now - 10 * minute, trae: { name: 'trae', daily: { gpt_6_2: { ...usage(50) } } } }];
  r = fixture({ remaining: 45, history });
  assert.equal(r.row.estimate.headroom.perTurnPerMin, 0.5);
  assert.match(r.row.estimate.headroom.burnBasis, /recent bucket history/);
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
  assert.equal(priorityBurn([sample(now - 10 * minute, 10, 1), sample(now, 16, 2)], { now, used: 16, limit: 80, resetsAt: reset }).perTurnPerMin, 0.6);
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

  const data = { checkedAt: now, codexAccounts: [{ name: 'trae', kind: 'trae', quota: {
    sampledAt: now, daily: { [SOL]: usage(10) } } }] };
  const file = path.join(tmp, 'warning-fixture.json');
  const emitted = checkQuotaWarnings({ data, rows: [running('one'), running('two')], now, file, alive: () => true, emit: r => r });
  assert.match(emitted[0].text, /subsequent requests can re-enter.*non-priority queue.*mid-turn.*owner's choice.*confirmed cancellation/);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.values(saved.buckets)[0].samples[0].runningTurns, 2);
  const observed = readPriorityQuotaData(tmp, [], now, { warnings: saved, rows: [running('one')], alive: () => true });
  assert.equal(observed('trae', SOL, usage(10), now).runningTurns, 1);
  console.log('PASS warning explains mid-turn queue and safe handoff, saved history records bucket-wide concurrency');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
