#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Review-budget and TRAE points↔tokens telemetry against isolated route/quota/session fixtures.
import { extrema, collectReviewSection } from '../lib/review-collection.mjs';
import { canonicalTraeModel, normalizeTraeDaily } from '../lib/trae-quota-aliases.mjs';
import { quotaUtilisation } from '../lib/resource-utilisation.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { readWorkerItems, recordWorkerItem } from '../lib/worker-disposition.mjs';
import { fileURLToPath } from 'node:url';

const scripts = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const review = path.join(scripts, 'review-data.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-data-test-'));
const home = path.join(tmp, 'home'), bin = path.join(tmp, 'bin'), sessions = path.join(tmp, 'sessions');
const routeLog = path.join(tmp, 'routes.jsonl'), quotaLog = path.join(tmp, 'quota.jsonl'), cache = path.join(tmp, 'cache.json');
const now = Date.now(), h = 3600000, reset = now + h, start = reset - 24 * h;
for (const dir of [home, bin, sessions]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
if (process.argv[2] === '--help') {
  console.log("  --model <model> 'fixture-model'");
  console.log('  --help Show help');
}
else if (process.argv[2] === '--version') console.log('fixture-version');
else process.exitCode = 8;
`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nprintf \'{"models":[]}\\n\'\n', { mode: 0o755 });
fs.writeFileSync(cache, JSON.stringify({ checkedAt: now, claude: null, codexAccounts: [], errors: {}, history: {} }));
fs.writeFileSync(path.join(tmp, 'profiles.json'), '{}');

const pick = { vendor: 'codex', model: 'gpt-6.1-sol', effort: 'high', account: 'ttadk' };
const row = (minutes, project, name, category, extra = {}) => ({ t: now - minutes * 60000, project, name, category, pick, ...extra });
const routes = [
  row(50, 'p', 'T1', 'implement'),
  row(40, 'p', 'T1-R', 'review', { second: { ...pick, model: 'kimi-k3' }, reviewResult: 'found P1', secondFindings: 'no P0/P1 findings' }),
  row(30, 'p', 'T1-R2', 'review-high', { reviewClass:'B',reviewReason:'authentication logic',reviewResult: 'no P0/P1 findings' }),
  row(20, 'p', 'T2', 'implement', { reviewClass:'A',reviewReason:'irreversible release',impact: 'release', second: { ...pick, model: 'gpt-6-astra' } }),
  row(10, 'q', 'Q1', 'analysis'),
];
fs.writeFileSync(routeLog, routes.map((r) => JSON.stringify(r)).join('\n') + '\n');

const daily = (used) => ({
  'gpt-5.6-sol': { used, limit: 80, resetsAt: reset },
  'gpt-6.2-astra': { used: used ? 58 : 0, limit: 58, resetsAt: reset },
  'gpt-6.2-sol': { used, limit: 80, resetsAt: reset },
  'gpt-6.1-sol': { used, limit: 80, resetsAt: reset },
});
const quotaRows = [
  { t: start + 10 * 60000, trae: { sampledAt: start + 10 * 60000, daily: daily(0) } },
  { t: now, trae: { sampledAt: now, daily: daily(80) } },
];
fs.writeFileSync(quotaLog, quotaRows.map((r) => JSON.stringify(r)).join('\n') + '\n');

const session = (file, model, input) => {
  const half = Math.floor(input / 2);
  const rows = [
    { timestamp: new Date(start + 20 * 60000).toISOString(), type: 'turn_context', payload: { model } },
    { timestamp: new Date(start + 30 * 60000).toISOString(), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: half, cached_input_tokens: 0, output_tokens: 0 } } } },
    { timestamp: new Date(now - 10 * 60000).toISOString(), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 0 } } } },
  ];
  fs.writeFileSync(path.join(sessions, file), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
};
session('sol56.jsonl', 'GPT-5.6-Sol', 20_000_000); // $80 at the public $4/M input price.
session('sol62.jsonl', 'GPT-6.2-Sol', 10_000_000);
session('astra.jsonl', 'GPT-6.2-Astra', 5_800_000); // $58 at the public $10/M input price.

const env = { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, ROUTE_LOG_FILE: routeLog,
  QUOTA_LOG_FILE: quotaLog, QUOTA_CACHE: cache, CODEX_ACCOUNTS: path.join(tmp, 'profiles.json'),
  TRAE_SESSIONS_DIR: sessions, RESOURCE_LOG_FILE: path.join(tmp, 'no-resources.jsonl'), RULES_LEDGER_ROOT: path.join(tmp, 'no-ledgers'),
  ROUTE_LOG: '0', QUOTA_LOG: '0', TRAE_PROBE: '0' };

try {
  const json = JSON.parse(execFileSync(process.execPath, [review, '--hours', '168', '--json'], { env, encoding: 'utf8' }));
  assert.deepEqual(json.catalog.claudeAliases, ['fixture-model']);
  assert.equal(json.catalog.claudeVersion, 'fixture-version');
  const p = json.reviews.rolling24h.byProject.p;
  assert.deepEqual([p.dispatches, p.reviews, p.reviewSharePct], [6, 4, 66.7]);
  assert.deepEqual([p.secondReviewers, p.secondReviewerSharePct, p.reReviews, p.reReviewSharePct], [2, 50, 1, 25]);
  assert.deepEqual(p.tasksAtLeast3, [{ task: 'p/T1', reviews: 3 }]);
  assert.deepEqual(p.yield, { foundP0P1: 1, none: 2, unknown: 1, blocking:1,known:3,blockingRatePct:33.3 });
  assert.deepEqual([p.requiredReviews, p.requiredReviewSharePct], [2, 33.3]);
  assert.equal(json.reviews.rolling24h.byProject.q.reviewSharePct, 0);
  assert.ok(Object.keys(json.reviews.rolling7d.byProjectDay).some((k) => k.endsWith('/p')));
  console.log('PASS per-project/day review share, second/re-review shares, yield, required reviews and ≥3 flags');

  execFileSync(process.execPath,[path.join(scripts,'outcome.mjs'),'--project','p','--name','T1-R','--result','pass','--review-result','none'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe']});
  let recorded=JSON.parse(execFileSync(process.execPath,[review,'--hours','24','--json'],{env,encoding:'utf8'}));
  assert.equal(recorded.reviews.rolling24h.byProject.p.yield.blocking,0,'explicit outcome none overrides route P1 text');
  execFileSync(process.execPath,[path.join(scripts,'outcome.mjs'),'--project','p','--name','T1-R','--review-result','blocking'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe']});
  recorded=JSON.parse(execFileSync(process.execPath,[review,'--hours','24','--json'],{env,encoding:'utf8'}));
  assert.equal(recorded.reviews.rolling24h.byProject.p.yield.blocking,1);
  const meta=fs.readFileSync(routeLog,'utf8').trim().split('\n').map(JSON.parse).at(-1);assert.equal(meta.kind,'outcome');assert.ok(!Object.hasOwn(meta,'result'),'metadata-only result preserves accepted outcome');
  const targets=JSON.parse(fs.readFileSync(path.join(scripts,'../references/project-risk-profiles.json'),'utf8'));
  assert.ok(Object.values(targets).every(profile => !Object.hasOwn(profile, 'reviewTargetPct')));
  assert.ok(!Object.hasOwn(recorded.reviews.rolling24h, 'targetPct'), 'aggregate share is observational');
  fs.appendFileSync(routeLog,['evelyns-world','acq','autotrader'].map(project=>JSON.stringify(row(5,project,'private-feature','implement'))).join('\n')+'\n');
  recorded=JSON.parse(execFileSync(process.execPath,[review,'--hours','24','--json'],{env,encoding:'utf8'}));
  for(const project of ['evelyns-world','acq','autotrader']) {const p=recorded.reviews.rolling24h.byProject[project];assert.deepEqual([p.dispatches, p.reviews], [1, 0]);assert.ok(!Object.hasOwn(p, 'targetPct'));}
  console.log('PASS explicit outcome yield/correction precedence and per-project targets');
  const windows = json.quota.traeReconciliation.windows;
  const byModel = (model) => windows.find((w) => w.model === model);
  assert.deepEqual([byModel('gpt-5.6-sol').publicListCostUsd, byModel('gpt-5.6-sol').dollarsPerUnit, byModel('gpt-5.6-sol').coveragePct], [80, 1, 100]);
  assert.deepEqual([byModel('gpt-6.2-astra').publicListCostUsd, byModel('gpt-6.2-astra').dollarsPerUnit, byModel('gpt-6.2-astra').coveragePct], [58, 1, 100]);
  assert.equal(byModel('gpt-6.2-sol').publicListCostUsd, 20);
  assert.equal(byModel('gpt-6.1-sol').status, 'UNKNOWN'); assert.equal(byModel('gpt-6.1-sol').coveragePct, null);
  assert.ok(byModel('gpt-5.6-sol').quotaLogSpanPct > 90); assert.ok(byModel('gpt-5.6-sol').sessionTelemetrySpanPct > 90);
  console.log('PASS TRAE reset-window units, token pricing, ratio, coverage and UNKNOWN gaps');


  const historySize = 150_000;
  const large = Array.from({ length: historySize }, (_, i) => ({ t: i }));
  assert.deepEqual(extrema(large, r => r.t), { min: 0, max: historySize - 1 });
  assert.deepEqual(extrema([], r => r.t), { min: null, max: null });
  const errors = {};
  assert.equal(await collectReviewSection('quota', errors, () => { throw Error('fixture collector failure'); }), null);
  assert.deepEqual(await collectReviewSection('reviews', errors, () => ({ total: 4 })), { total: 4 });
  assert.deepEqual(errors, { quota: 'fixture collector failure' });
  const hugeQuota = Array.from({ length: historySize }, (_, i) => ({ t: now - 25 * h + i / historySize,
    trae: { sampledAt: now - 25 * h + i / historySize, daily: { gpt_56_sol: { used: 80, limit: 80, resetsAt: reset } } } }));
  fs.writeFileSync(quotaLog, hugeQuota.map(JSON.stringify).join('\n') + '\n');
  const hugeResult = JSON.parse(execFileSync(process.execPath, [review, '--cached', '--hours', '24', '--until', String(now), '--json'], { env, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 }));
  assert.equal(hugeResult.quota.traeReconciliation.windows.length, 1);
  assert.equal(hugeResult.quota.traeReconciliation.windows[0].model, 'gpt-5.6-sol');
  assert.equal(hugeResult.quota.traeReconciliation.windows[0].unitsUsed, 80);
  for (const name of ['reviews', 'globalRules', 'workerInbox', 'outcomes']) assert.ok(hugeResult[name], name);
  assert.deepEqual(hugeResult.window, { since: now - 24 * h, until: now });
  fs.writeFileSync(quotaLog, '');
  fs.writeFileSync(cache, JSON.stringify({ checkedAt: now + h, claude: null, codexAccounts: [{ name: 'trae', kind: 'trae', ssoExpiresAt: now + 10 * h, healthy: true }], errors: {}, history: {} }));
  const emptyResult = JSON.parse(execFileSync(process.execPath, [review, '--cached', '--until', String(now), '--json'], { env, encoding: 'utf8' }));
  assert.equal(emptyResult.quota.traeReconciliation.status, 'UNKNOWN');
  assert.deepEqual(emptyResult.quota.traeReconciliation.windows, []);
  assert.equal(emptyResult.companyHealth[0].ssoExpiresAt, null);
  assert.equal(emptyResult.companyHealth[0].healthy, null);
  assert.match(emptyResult.companyHealth[0].observationStatus, /UNKNOWN/);
  assert.equal(emptyResult.companyHealth[0].quotaResets, null);
  fs.writeFileSync(cache, JSON.stringify({ checkedAt: now, claude: null, codexAccounts: [
    { name: 'ttadk', kind: 'ttadk', healthy: true, ssoExpiresAt: now + 10 * h, usage: { resetsAt: reset } },
    { name: 'trae', kind: 'trae', healthy: true, quota: { sampledAt: now - 1000, daily: daily(0), weekly: { resetsAt: reset + 2 * h } } },
  ], errors: {}, history: {} }));
  const candidateRoute = row(2, 'p', 'candidate', 'implement', { routeId: 'route:candidate', kindResult: 'launch' });
  const otherRoute = { ...candidateRoute, routeId: 'route:other' };
  const voidedRoute = { ...candidateRoute, name: 'abandoned', routeId: 'route:abandoned' };
  fs.appendFileSync(routeLog, [candidateRoute, otherRoute,
    { ...candidateRoute, name: 'blocked', routeId: 'route:blocked', kindResult: 'blocked' },
    { ...candidateRoute, name: 'R-route-check', routeId: 'route:check', routeArgs: ['implement', '--name', 'R-route-check'] },
    { ...candidateRoute, name: 'R-route-check', routeId: 'route:task', routeArgs: ['implement', '--task-dir', '/fixture'] },
    { ...candidateRoute, name: 'route-check', routeId: 'route:scratch', routeArgs: ['implement', '--task-dir', '/h/.claude/jobs/1/tmp/rt'],
      launchContract: { taskDir: '/h/.claude/jobs/1/tmp/rt' } },
    voidedRoute, { t: now - 1000, kind: 'void', routeId: voidedRoute.routeId },
    { kind: 'launch', t: now - 60000, project: 'p', name: 'candidate',
    routeAt: otherRoute.t, routeId: otherRoute.routeId, ...pick }].map(JSON.stringify).join('\n') + '\n');
  const evidenceResult = JSON.parse(execFileSync(process.execPath, [review, '--cached', '--until', String(now), '--json'], { env, encoding: 'utf8' }));
  const [ttadk, trae] = evidenceResult.companyHealth;
  assert.equal(ttadk.ssoExpiresAt, now + 10 * h);
  assert.deepEqual(ttadk.quotaResets, { source: 'llmbox', sampledAt: now, dailyAt: reset });
  assert.match(trae.ssoExpirySource, /unsupported/);
  assert.equal(trae.quotaResets.dailyByModel['gpt-5.6-sol'], reset);
  assert.equal(trae.quotaResets.weeklyAt, reset + 2 * h);
  for (const account of [ttadk, trae]) {
    assert.equal(account.quotaExpiresAt, null);
    assert.match(account.quotaExpirySource, /unsupported/);
  }
  const coverage = evidenceResult.globalRules.coverage;
  assert.equal(coverage.decisionsWithoutLaunchEvidence, coverage.launchEvidenceGaps.length);
  assert.ok(coverage.launchEvidenceGaps.some(gap => gap.routeId === 'route:task'));
  assert.ok(!coverage.launchEvidenceGaps.some(gap => ['route:blocked', 'route:check', 'route:abandoned'].includes(gap.routeId)));
  assert.deepEqual(coverage.launchEvidenceGaps.filter(gap => gap.name === 'candidate'), [
    { t: candidateRoute.t, routeId: candidateRoute.routeId, project: 'p', name: 'candidate', kindResult: 'launch', status: 'UNKNOWN' },
  ]);
  fs.writeFileSync(cache, JSON.stringify({ checkedAt: now, claude: null, codexAccounts: [], errors: {}, history: {} }));
  fs.writeFileSync(quotaLog, quotaRows.map(JSON.stringify).join('\n') + '\n');
  console.log('PASS 150k quota readings, empty input, pinned window, and isolated collector failure');

  const resetAt = now - h;
  const bucket = { used: 10, limit: 80, resetsAt: resetAt };
  const canonical = { ...bucket, used: 20 };
  assert.equal(canonicalTraeModel('GPT_56_SOL'), 'gpt-5.6-sol');
  assert.deepEqual(normalizeTraeDaily({ gpt_56_sol: bucket }), { 'gpt-5.6-sol': bucket });
  for (const daily of [{ gpt_56_sol: bucket, 'gpt-5.6-sol': canonical }, { 'gpt-5.6-sol': canonical, gpt_56_sol: bucket }]) {
    const stats = quotaUtilisation([
      { t: resetAt - 1000, trae: { name: 'trae', sampledAt: resetAt - 1000, daily } },
      { t: resetAt + 1000, trae: { name: 'trae', sampledAt: resetAt + 1000, daily: { 'gpt-5.6-sol': { ...bucket, used: 0, resetsAt: resetAt + 24 * h } } } }
    ], { now, since: now - 24 * h });
    assert.deepEqual(stats.trae.highPriorityUnitsUnusedAtResetByModel, { 'gpt-5.6-sol': 60 });
    assert.equal(stats.trae.resets.length, 1);
    assert.deepEqual(stats.trae.resets[0].rawModels.sort(), ['gpt-5.6-sol', 'gpt_56_sol']);
  }
  const missingReadings = quotaUtilisation([{ t: now, trae: { name: 'trae', daily: { gpt_56_sol: {} } } }], { now });
  assert.deepEqual(missingReadings.trae.highPriorityUnitsUnusedAtResetByModel, {});
  console.log('PASS quota alias normalization, raw-name provenance, canonical precedence and missing readings');

  const text = execFileSync(process.execPath, [review, '--hours', '24'], { env, encoding: 'utf8' });
  assert.match(text, /## reviews/); assert.match(text, /traeReconciliation/);
  console.log('PASS review-data text and JSON expose observational review metrics and reconciliation');

  const old = { kind: 'outcome', project: 'p', name: 'old-finished', t: now - 30 * h, result: 'rework', cause: 'spec', rounds: 2, first: pick };
  const recent = { kind: 'outcome', project: 'p', name: 'non-code', t: now - h, result: 'rework', cause: 'infra', rounds: 2, first: pick };
  fs.appendFileSync(routeLog, [old, { ...old, t: now, correction: true, note: 'Corrected after completion' }, recent].map(JSON.stringify).join('\n') + '\n');
  const eventShared = path.join(home, '.claude/orchestrator/_shared'); fs.mkdirSync(eventShared, { recursive: true });
  const owner = 'b48e3f93-9bd2-4aee-8ce8-67675bfe28f4';
  const makeQuestion = (questionId, extra = {}) => ({ id: `ask-${questionId}`, questionId, event: 'question', owner, account: 'trae',
    thread: `thread-${questionId}`, runId: `run-${questionId}`, turn: `turn-${questionId}`, project: 'p', task: `task-${questionId}`,
    t: now - h, expiresAt: now - 20 * 60000, ...extra });
  const askIds = ['open', 'default', 'empty-default', 'answered', 'completed', 'reporting', 'retired', 'reused-thread',
    'untracked', 'item-disposal', 'task-disposal', 'manual-close', 'future'];
  const asks = Object.fromEntries(askIds.map(id => [id, makeQuestion(id, {
    ...(id === 'default' ? { default: 'continue' } : id === 'empty-default' ? { default: '' } : {}),
    ...(id === 'future' ? { expiresAt: now + h } : {})
  })]));
  const lifecycle = (question, event, extra = {}) => ({ ...question, id: `${event}-${question.questionId}`, event,
    t: event === 'running' ? now - 2 * h : now - 1000, ...extra });
  const running = askIds.map(id => lifecycle(asks[id], 'running'));
  const history = path.join(eventShared, 'worker-event-history');
  fs.mkdirSync(history);
  const writeRows = (file, rows) => fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  writeRows(path.join(history, 'questions.jsonl'), [...Object.values(asks), ...running,
    lifecycle(asks.answered, 'answered'), lifecycle(asks.completed, 'needs-user', { status: 'completed', settled: true }),
    lifecycle(asks['reused-thread'], 'completed')]);
  const hotLog = path.join(eventShared, 'worker-events.jsonl');
  writeRows(hotLog, [...running.filter(row => !['untracked', 'reused-thread'].includes(row.questionId)),
    lifecycle(asks.reporting, 'running', { id: 'reporting', t: now - 1000, status: 'completed', reporting: true }),
    lifecycle(asks.retired, 'retired'), lifecycle(asks['reused-thread'], 'running', {
      id: 'next-turn', turn: 'next-turn', runId: 'next-run', t: now - 500
    })]);
  const reviewEnv = { ...env, RULES_SHARED: eventShared };
  const runWorker = (...args) => spawnSync(process.execPath, [path.join(scripts, 'codex-worker.mjs'), ...args], { env: reviewEnv, encoding: 'utf8' });
  const item = recordWorkerItem(asks['item-disposal'], { shared: eventShared });
  recordWorkerItem(asks['task-disposal'], { shared: eventShared });
  for (const args of [[item], ['--task', asks['task-disposal'].task, '--project', 'p']]) {
    const disposed = runWorker('dispose', ...args, '--as', 'cancelled', '--owner', owner);
    assert.equal(disposed.status, 0, disposed.stderr);
  }
  const collect = () => JSON.parse(execFileSync(process.execPath, [review, '--hours', '24', '--json', '--cached'], { env: reviewEnv, encoding: 'utf8' }));
  const workerIds = results => results.overdueQuestions.filter(row => row.account).map(row => row.questionId).sort();
  const statistics = collect();
  assert.ok(!statistics.outcomes.byCause.spec, 'a correction does not move old completion into the current report window');
  assert.equal(statistics.outcomes.byVendor.codex.nonCodeRework, 1);
  assert.equal(statistics.outcomes.byVendor.codex.firstPass, '0/1');
  assert.equal(statistics.outcomes.corrected.find(r => r.task.endsWith('/old-finished')).completedAt, old.t);
  assert.deepEqual(workerIds(statistics), ['manual-close', 'open']);
  const close = (id, by = owner, reason = 'Already resolved') => runWorker('close-question', '--question', id, '--owner', by, '--reason', reason);
  assert.match(close('manual-close', 'effe5869-40d8-4a1c-8401-1221fa3e239f').stderr, /no such question for this launching owner/);
  assert.match(close('future').stderr, /only for expired questions/);
  assert.match(close('manual-close', owner, ' ').stderr, /needs --question/);
  const beforeEvents = fs.readFileSync(hotLog, 'utf8');
  for (const id of ['manual-close', 'untracked']) {
    const closed = close(id);
    assert.equal(closed.status, 0, closed.stderr);
    assert.match(closed.stdout, new RegExp(`closed question ${id}`));
  }
  assert.equal(close('manual-close', owner, 'duplicate request').status, 0);
  assert.equal(fs.readFileSync(hotLog, 'utf8'), beforeEvents, 'closure neither answers nor wakes the worker');
  assert.ok(!fs.existsSync(path.join(eventShared, 'worker-replies')));
  const items = await readWorkerItems({ owner, shared: eventShared, includeDisposed: true });
  assert.equal(items.find(row => row.questionId === 'manual-close').disposition.reason, 'Already resolved');
  assert.deepEqual(workerIds(collect()), ['open']);
  assert.equal(statistics.residents.status, 'UNCONFIGURED');
  assert.match(statistics.reviews.evidenceBasis, /routing decisions/);
  console.log('PASS completion windows, non-code rework, overdue lifecycle, owner closure and missing resident registration');

  const completed = ['auto-task', 'missing-task', 'review-R'].map((name, i) => ({id: `done-${i}`, runId: `run-${i}`, owner: 'owner',
    event: 'finished', t: now - 1000, project: 'p', name, category: name === 'review-R' ? 'review' : 'implement'}));
  fs.writeFileSync(path.join(eventShared, 'worker-events.jsonl'), [...completed,
    {id: 'unknown-done', runId: 'unknown-run', owner: 'owner', event: 'finished', t: now - 1000},
    {id: 'still-running', runId: 'active-run', owner: 'owner', event: 'failed', mayRun: true, project: 'p', name: 'active', t: now - 1000}].map(JSON.stringify).join('\n') + '\n');
  fs.appendFileSync(routeLog, JSON.stringify({kind: 'outcome', project: 'p', name: 'auto-task', t: now - 1000, auto: true, result: 'pass', first: pick}) + '\n');
  fs.appendFileSync(routeLog, JSON.stringify({kind: 'outcome', project: 'p', name: 'auto-task', t: now, correction: true, result: 'rework', rounds: 1, first: pick}) + '\n');
  const beforeCache = fs.readFileSync(cache, 'utf8');
  const machine = JSON.parse(execFileSync(process.execPath, [review, '--hours', '24', '--json', '--cached'], {env: {...env, RULES_SHARED: eventShared}, encoding: 'utf8'}));
  assert.deepEqual([machine.outcomes.autoCoverage.completed, machine.outcomes.autoCoverage.autoCompleted, machine.outcomes.autoCoverage.unknownTerminalIdentity], [2, 1, 1]);
  assert.equal(fs.readFileSync(cache, 'utf8'), beforeCache, 'cached collection never refreshes or rewrites public quota state');
  assert.ok(Number.isFinite(machine.collectedAt)); assert.ok(Number.isFinite(machine.digestChangedAt));
  console.log('PASS terminal-task denominator retains missing outcomes, excludes reviews/active turns, preserves cached state');

  console.log('\nall pass');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
