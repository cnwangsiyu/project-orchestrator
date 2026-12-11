#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTaskSpec, routePure, createSnapshot, renderPlan } from '../lib/pipeline/index.mjs';
import { needsReviewer } from '../lib/pipeline/filters.mjs';
import { reviewAfterWrite, reviewDecision } from '../lib/pipeline/review-policy.mjs';
import { hookEventLine } from '../lib/worker-events.mjs';
import { classifyWorkerReport } from '../lib/worker-report.mjs';
import { auditLaunch } from '../lib/global-rules.mjs';
import { recordWorkerOutcome } from '../lib/worker-outcome.mjs';
import { parseReviewVerdict, reviewBriefHash, reviewLaunchProblem } from '../lib/review-contract.mjs';
import { checkReviewGrowth } from '../lib/review-growth.mjs';
import { featureReviewPasses, reviewLaunchHistory, reviewRetrySource } from '../lib/review-policy-data.mjs';

const now = Date.now(), scope = 'feature/checkout-flow';
const task = (category = 'review', flags = {}) => createTaskSpec({ taskId: 'T1', requestId: 'request', project: 'fixture', category,
  flags: { ...(category === 'implement' ? { impact: 'service' } : {}), ...(category === 'second-opinion' ? { against: 'claude' } : {}), ...flags } });
const state = (reviewHistory = []) => ({ decisionAt: now, reviewHistory });
const classified = (category = 'review', cls = 'B', flags = {}) => task(category,
  { 'review-class': cls, 'review-reason': 'approved class basis', 'review-scope': scope, ...flags });
const rows = ['renamed-one', 'renamed-two'].map(name => ({ name, category: 'review', project: 'fixture', t: now - 1000, reviewScope: scope }));
for (const category of ['review', 'review-high', 'second-opinion']) {
  assert.equal(reviewDecision(task(category), state()).code, 'REVIEW_INTENT_REQUIRED');
  assert.equal(reviewDecision(task(category, { 'user-requested-review': 'user:101' }), state()).code, 'REVIEW_SCOPE_REQUIRED');
  assert.equal(reviewDecision(task(category, { 'user-requested-review': 'user:101', 'review-scope': scope }), state()), null);
}
for (const cls of ['A', 'B', 'C', 'D']) {
  assert.throws(() => task('review', { 'review-class': cls }), /review-reason/);
  assert.equal(reviewDecision(classified('review', cls), state(rows)).code, 'REVIEW_ROUND_CAP');
  assert.equal(reviewAfterWrite(classified('implement', cls)), true);
}
assert.equal(reviewAfterWrite(task('implement')), false);
assert.equal(reviewDecision(classified('review', 'B', { 'review-override': 'arbitrary reason' }), state(rows)).code, 'REVIEW_ROUND_CAP');
assert.equal(reviewDecision(classified('review', 'B', { 'user-requested-review': 'user:102' }), state(rows)), null);
assert.equal(reviewDecision(classified('review', 'B', { 'user-requested-review': 'user:102' }), state([...rows, { ...rows[0], userRequestedReview: 'user:102' }])).code, 'REVIEW_ROUND_CAP');
assert.equal(reviewDecision(classified(), state(rows.map(row => ({ ...row, project: 'other' })))), null);
assert.equal(reviewDecision(classified(), state([{ ...rows[0], category: 'implement', reviewRun: true }, { ...rows[1], role: 'second' }])), null);
for (const candidate of [classified('review', 'D'), classified('review-high'), classified('review', 'A', { impact: 'release' })])
  assert.equal(needsReviewer(candidate, state()), true);
console.log('PASS explicit classes/user requests, stable scopes, cap and no optional reviewer');

// A required adversarial pair is an executable two-family set, without GPT.
const models=['kimi-k3','deepseek-v4.1-flash'];
const raw={schemaVersion:'pipeline-v1',collectedFrom:now,collectedThrough:now,decisionAt:now,
  accounts:[{id:'ttadk',kind:'ttadk',catalog:models,auth:true,transport:true,health:true,providerDenied:false,quota:[],capabilities:{}}],
  models:models.map(id=>({id,efforts:['high'],capabilities:{}})),
  lanes:models.map(modelId=>({id:modelId,accountId:'ttadk',modelId,harness:'hub',efforts:['high'],mode:'standard',selectable:true,readyAt:now,capabilities:{}})),
  resources:{held:false,ownedReturned:true},health:[],reviewHistory:[],projectProfiles:{}};
const plan=routePure(classified('review','D',{security:true,'artifact-ref':'revision-1'}),createSnapshot(raw));
assert.equal(plan.kind,'launch');assert.equal(plan.primary.candidate.modelId,'kimi-k3');
assert.equal(plan.reviewers[0].candidate.modelId,'deepseek-v4.1-flash');
const rendered=renderPlan(plan,{snapshot:createSnapshot(raw),root:'/fixture',owner:'fixture-owner'});
const value=(args,key)=>args[args.indexOf(key)+1];
assert.notEqual(value(rendered.pick.workerArgs,'--name'),value(rendered.secondOpinion.workerArgs,'--name'));
for(const key of ['--log','--out']) assert.notEqual(value(rendered.pick.workerArgs,key),value(rendered.secondOpinion.workerArgs,key));
assert.ok(rendered.pick.workerArgs.includes('--route-args'));
assert.ok(!rendered.secondOpinion.workerArgs.includes('--route-args'),'secondary recovery must preserve the reviewer-set independence');
assert.match(rendered.secondOpinion.command,/independent second reviewer/);
console.log('PASS classified adversarial review keeps independent Kimi and DeepSeek seats');

const brief = ['Task type: review', `Review scope: ${scope}`, 'Accepted artifact: build-1', 'Acceptance: PASS',
  'Acceptance target: Android test device', 'Acceptance steps: Open checkout and confirm the total',
  'Acceptance evidence: device-receipt.json', 'Shipped path: cart/checkout.ts', 'Load path: app launch loads checkout module'].join('\n');
const recheck = `${brief}\nBlocking findings to re-check: P1 total after reopening checkout`;
const intent = { category: 'review', project: 'fixture', reviewClass: 'B', reviewReason: 'declared risk', reviewScope: scope,
  artifactRevision: 'build-1' };
assert.equal(reviewLaunchProblem(intent, brief), null);
assert.equal(reviewLaunchProblem(intent, undefined).code, 'REVIEW_TASK_DIR_REQUIRED');
assert.equal(reviewLaunchProblem(intent, brief.replace('PASS', 'FAIL')).code, 'REVIEW_ACCEPTANCE_REQUIRED');
assert.equal(reviewLaunchProblem(intent, brief.replace('build-1', 'different-build')).code, 'REVIEW_ACCEPTANCE_REQUIRED');
assert.equal(reviewLaunchProblem(intent, brief.replace('cart/checkout.ts', '[path]')).code, 'REVIEW_ACCEPTANCE_REQUIRED');
assert.equal(reviewLaunchProblem(intent, brief, '', { priorPasses: 1 }).code, 'REVIEW_RECHECK_SCOPE_REQUIRED');
assert.equal(reviewLaunchProblem(intent, recheck, '', { priorPasses: 1 }), null);
assert.equal(reviewLaunchProblem({ category: 'implement' }, '# T345 — review\nReview the frozen diff.').code, 'REVIEW_CATEGORY_REQUIRED');
assert.equal(reviewLaunchProblem({ category: 'implement' }, '# Fix review policy\nImplement the rules.'), null);
assert.equal(reviewLaunchProblem({ category: 'implement' }, '# Implement checkout', 'Verdict: BLOCK').code, 'REVIEW_CATEGORY_REQUIRED');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-policy-'));
const script = fileURLToPath(new URL('../route.mjs', import.meta.url));
const records = path.join(tmp, 'route-log.jsonl');
const append = row => fs.appendFileSync(records, JSON.stringify(row) + '\n');
const read = () => fs.readFileSync(records, 'utf8').trim().split('\n').map(JSON.parse);
const reportFile = path.join(tmp, 'report.md');
const pick = { account: 'trae', model: 'gpt-6.2-sol', effort: 'high', sandbox: 'read-only' };
const saved = (name, text, extra = {}) => ({ ...intent, kind: 'route', t: now - 1, name, routeId: `route:${name}`, executable: true,
  pick, reviewBriefHash: reviewBriefHash(text), ...extra });
const start = (route, name = route.name, role = 'primary') => auditLaunch({ name, project: 'fixture', ...pick, role, taskDir: tmp, cwd: tmp,
  seat: { routeId: route.routeId, name, project: 'fixture' }, log: records });
try {
  const missingDir = saved('missing-dir', brief);
  append(missingDir);
  const audit = (extra = {}) => auditLaunch({ name: missingDir.name, project: 'fixture', ...pick,
    log: records, ...extra });
  const directoryError = error => error.code === 'REVIEW_TASK_DIR_REQUIRED'
    && /scripts\/route.mjs.*review.*--cwd.*--task-dir/.test(error.message)
    && !/REVIEW_ACCEPTANCE_REQUIRED|launch: --route/.test(error.message);
  assert.throws(() => audit({ cwd: tmp }), directoryError);
  assert.throws(() => audit({ taskDir: tmp }), directoryError);
  assert.throws(() => audit({ taskDir: path.join(tmp, 'no-brief'), cwd: tmp }), directoryError);
  assert.equal(reviewLaunchHistory(read()).length, 0, 'missing paths must not consume a review pass');

  const snapshot = path.join(tmp, 'snapshot.json');
  const routing = JSON.parse(fs.readFileSync(new URL('./fixtures/free-trae-fresh-ttadk-2026-11-15.json', import.meta.url)));
  fs.writeFileSync(snapshot, JSON.stringify(routing));
  const cwdReview = path.join(tmp, 'review-worktree'); fs.mkdirSync(cwdReview);
  const cli = args => spawnSync(process.execPath, [script, ...args, '--json'], { encoding: 'utf8',
    env: { ...process.env, RULES_SHARED: tmp, ROUTE_SNAPSHOT_FILE: snapshot, ROUTE_LOG_FILE: path.join(tmp, 'cli-routes.jsonl'),
      ROUTE_NOW: String(routing.decisionAt), ROUTE_LOG: '0' }, timeout: 15_000, maxBuffer: 16 * 2 ** 20 });
  for (const category of ['review', 'review-high', 'second-opinion']) {
    const args = [category, '--review-class', 'B', '--review-reason', 'classified fixture risk',
      '--review-scope', scope, '--artifact-ref', 'build-1', '--name', 'directory-fixture',
      ...(category === 'second-opinion' ? ['--against', 'claude'] : [])];
    const dir = path.join(tmp, category); fs.mkdirSync(dir);
    for (const paths of [[], ['--cwd', cwdReview], ['--task-dir', dir], ['--cwd', cwdReview, '--task-dir', dir]]) {
      const result = cli([...args, ...paths, '--dry']);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /REVIEW_TASK_DIR_REQUIRED/);
      assert.match(result.stderr, /scripts\/route.mjs.*--cwd.*--task-dir/);
      assert.doesNotMatch(result.stderr, /REVIEW_ACCEPTANCE_REQUIRED/);
    }
    fs.writeFileSync(path.join(dir, 'brief.md'), brief);
    const result = cli([...args, '--cwd', cwdReview, '--task-dir', dir]);
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    const view = JSON.parse(result.stdout);
    assert.equal(view.executable, true, JSON.stringify(view.plan.reasons));
    assert.equal(fs.realpathSync(view.launchContract.cwd), fs.realpathSync(cwdReview));
    assert.equal(fs.realpathSync(view.launchContract.taskDir), fs.realpathSync(dir));
    assert.ok(view.pick.command.includes('--cwd'));
    assert.ok(view.pick.command.includes('--task-dir'));
    fs.writeFileSync(path.join(dir, 'brief.md'), brief.replace('PASS', 'FAIL'));
    const rejected = cli([...args, '--cwd', cwdReview, '--task-dir', dir, '--dry']);
    assert.equal(rejected.status, 2, rejected.stderr);
    assert.match(rejected.stderr, /REVIEW_ACCEPTANCE_REQUIRED/);
  }
  fs.writeFileSync(path.join(tmp, 'brief.md'), brief);
  const contracted = saved('contracted', brief, { launchContract: { cwd: cwdReview, taskDir: tmp } });
  const contractLog = path.join(tmp, 'contracted.jsonl');
  fs.writeFileSync(contractLog, JSON.stringify(contracted) + '\n');
  assert.equal(auditLaunch({ name: contracted.name, project: 'fixture', ...pick, log: contractLog }).routeId, contracted.routeId);
  console.log('PASS missing review directories/briefs fail distinctly; valid review routes carry both launch paths');

  const one = saved('T101', brief, { second: pick });
  const two = saved('T205', recheck);
  const three = saved('T310', recheck);
  const explicit = saved('T415', recheck, { userRequestedReview: 'user:103' });
  for (const r of [one, two, three, explicit]) append(r);
  assert.equal(reviewLaunchHistory(read()).length, 0, 'route-only rows do not consume a pass');
  fs.writeFileSync(path.join(tmp, 'brief.md'), `${brief}\nChanged after routing.`);
  assert.throws(() => start(one), { code: 'REVIEW_BRIEF_CHANGED' });
  fs.writeFileSync(path.join(tmp, 'brief.md'), brief);
  start(one);
  start(one, 'T101-second', 'second');
  assert.throws(() => start(one, 'T101-second', 'second'), { code: 'REVIEW_PAIR_REQUIRED' });
  fs.writeFileSync(path.join(tmp, 'brief.md'), recheck);
  start(two);
  assert.throws(() => start(three), { code: 'REVIEW_ROUND_CAP' });
  start(explicit);
  assert.throws(() => start(explicit), { code: 'REVIEW_ROUND_CAP' });
  assert.equal(featureReviewPasses(reviewLaunchHistory(read()), intent).length, 3);
  const retryTask = { ...intent, flags: { name: two.name }, autoRerouteDepth: 1, briefHash: reviewBriefHash(recheck),
    previousAttempts: [{ state: 'cancelled-no-work', usefulWork: false, cancellationEvidenceId: 'fixture-cancelled', rerouteReason: 'queue-too-slow',
      actual: { accountId: pick.account, modelId: pick.model, effort: pick.effort } }] };
  const retry = reviewRetrySource(retryTask, reviewLaunchHistory(read()));
  assert.equal(retry.routeId, two.routeId);
  assert.equal(reviewRetrySource({ ...retryTask, briefHash: reviewBriefHash(brief) }, reviewLaunchHistory(read())), null);
  assert.equal(reviewRetrySource({ ...retryTask, flags: { name: three.name } }, reviewLaunchHistory(read())), null);
  const handoff = saved(two.name, recheck, { routeId: 'route:handoff', reviewResumeOf: retry.auditId });
  append(handoff);
  start(handoff);
  assert.throws(() => start(handoff), { code: 'REVIEW_ROUND_CAP' });
  assert.equal(featureReviewPasses(reviewLaunchHistory(read()), intent).length, 3, 'a verified retry shares the original pass');
  for (const args of [['implement', '--impact', 'service'], ['review', '--review-scope', scope], ['second-opinion', '--against', 'claude']]) {
    const r = spawnSync(process.execPath, [script, ...args, '--cwd', tmp, '--task-dir', tmp, '--dry', '--json'],
      { encoding: 'utf8', env: { ...process.env, RULES_SHARED: tmp } });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /REVIEW_(?:CATEGORY|INTENT)_REQUIRED/);
  }
  console.log('PASS launch admission rechecks pinned brief, explicit request, category, paired seats and renamed passes');

  const notes = 'BLOCKED\n## Summary\nNotes only.\n\n## Findings\nVerdict: BLOCK\n- P2: Rename a helper\nScenario: Open checkout\nEvidence: cart/checkout.ts:3\n- P1: unproven condition\nEvidence: cart/checkout.ts:7\n';
  const valid = `${notes}\n### P1: Total does not update\nScenario: Reopen checkout after adding another item; total stays stale.\nEvidence: cart/checkout.ts:24 skips recalculation.\n`;
  assert.equal(parseReviewVerdict(notes).verdict, 'MERGE-WITH-NOTES');
  assert.equal(parseReviewVerdict(valid).verdict, 'BLOCK');
  fs.writeFileSync(reportFile, notes);
  const event = classifyWorkerReport({ event: 'needs-user', status: 'completed', reportFile, finalLine: 'BLOCKED: notes only' });
  assert.equal(event.event, 'finished');
  assert.equal(event.reportStatus, 'DONE');
  assert.match(event.finalLine, /MERGE-WITH-NOTES/);
  assert.match(hookEventLine(event), /downgraded to MERGE-WITH-NOTES/);
  const outcome = recordWorkerOutcome({ project: 'fixture', name: one.name, terminal: true, exit: 0,
    final: 'BLOCKED\nREVIEW-RESULT: blocking', reportStatus: event.reportStatus, reportReview: event.reportReview, log: records });
  assert.deepEqual([outcome.result, outcome.reviewVerdict, outcome.reviewResult], ['pass', 'MERGE-WITH-NOTES', 'none']);
  assert.match(outcome.reviewNotice, /Backlog/);
  fs.writeFileSync(reportFile, 'BLOCKED\n## Summary\nDevice offline.\nWORKER-RESULT: blocked-environment\n');
  assert.equal(classifyWorkerReport({ event: 'needs-user', status: 'completed', reportFile, finalLine: 'BLOCKED: device offline' }).event, 'needs-user');
  console.log('PASS report and outcome downgrade notes-only BLOCK and preserve real blockers and environment failures');

  const cwd = path.join(tmp, 'repo');
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture');
  const commit = msg => { git('add', '.'); git('commit', '-qm', msg); return git('rev-parse', 'HEAD'); };
  const write = (file, length) => fs.writeFileSync(path.join(cwd, file), Array.from({ length }, (_, i) => `line ${i}\n`).join(''));
  const base = (git('commit', '--allow-empty', '-qm', 'base'), git('rev-parse', 'HEAD'));
  write('feature.ts', 100); const accepted = commit('first acceptance');
  const budget = `Feature base: ${base}\nFirst accepted source: ${accepted}\n`;
  const size = () => checkReviewGrowth({ cwd, task: intent, brief: budget });
  fs.mkdirSync(path.join(cwd, 'test'));
  write('feature.ts', 150); write('test/feature.test.ts', 1000); commit('exactly 50 percent plus tests');
  assert.equal(size().exceeded, false); assert.match(size().text, /100 → 150/);
  write('feature.ts', 151); const tooBig = commit('growth');
  assert.equal(size().exceeded, true);
  const unsupportedGrowth = checkReviewGrowth({ cwd, candidate: tooBig, task: intent, brief: '', history: [{ ...rows[0], acceptedSource: { base, accepted } }] });
  assert.match(unsupportedGrowth.text, /\+51 lines; 51.0%/);
  fs.writeFileSync(path.join(tmp, 'brief.md'), `Review scope: ${scope}\n${budget}`);
  const fix = saved('T520-fix', '', { category: 'implement', launchContract: { cwd, taskDir: tmp } });
  append(fix);
  assert.throws(() => start(fix), { code: 'FIX_GROWTH_LIMIT' });
  const home = path.join(tmp, 'home'), live = path.join(home, '.agents', 'skills', 'project-orchestrator');
  fs.mkdirSync(live, { recursive: true });
  execFileSync('git', ['-C', live, 'init', '-q']);
  const land = spawnSync(process.execPath, [fileURLToPath(new URL('../land.mjs', import.meta.url)), '--task', tmp, '--project', 'fixture', '--dry-run'],
    { encoding: 'utf8', env: { ...process.env, HOME: home, RULES_SHARED: tmp } });
  assert.equal(land.status, 1, land.stderr);
  assert.match(land.stdout, /FIX_GROWTH STOP.*100 → 151/, land.stderr);
  write('feature.ts', 400); const largerBase = commit('another accepted size');
  write('feature.ts', 550); assert.equal(checkReviewGrowth({ cwd, task: intent, brief: `Feature base: ${base}\nFirst accepted source: ${largerBase}` }).exceeded, false);
  write('feature.ts', 551); assert.equal(checkReviewGrowth({ cwd, task: intent, brief: `Feature base: ${base}\nFirst accepted source: ${largerBase}` }).exceeded, true);
  console.log('PASS growth excludes tests, keeps the first accepted baseline and enforces strict 50%/150-line stops');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
