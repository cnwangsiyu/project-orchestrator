#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeNightly, resourceLogMetrics, thresholds, metricTable, nightlyBrief } from '../lib/nightly-metrics.mjs';
import { nightlyRecipients, rulesOwner, deliveryPlan, decisionMessage, deliverNightly } from '../lib/nightly-delivery.mjs';
import { readEvents, inbox, eventLine, auditWorkerEvents } from '../lib/worker-events.mjs';
import { resourceUtilisation } from '../lib/resource-utilisation.mjs';
import { rulesAcknowledgements } from '../lib/rules-acknowledgements.mjs';

const now = Date.parse('2026-11-17T12:00:00Z');
const review = {
  reviews: { window: {byProject: {'video-agent': { dispatches: 10, reviews: 2, requiredReviews: 0, secondReviewers: 0, reReviews: 0, yield: {blocking: 0, known: 1, unknown: 0} }}}},
  outcomes: {coverage: {completed: 10, autoCompleted: 8}},
  digestChangedAt: now - 2 * 3600000,
  globalRules: {unrouted: [], launchMismatches: [], personalQuotaWithoutOK: [], coverage: {decisionsWithoutLaunchEvidence: 0}, acknowledgements: [
    {project: 'video-agent', orchestrator: 'Video 主对话', session: 'video-session', current: true},
    {project: 'routing', orchestrator: '全局规则主对话', session: 'routing-session', current: true}]},
  workerInbox: [{owner: 'video-session', finishToAckMs: {p90: 30 * 60000, sampleCount: 5}, acknowledged: 5, unacknowledged: 0, totalUnacknowledged: 0, latencyUnknown: 0, launchesWithoutIdentity: 0}],
  companyHealth: [{name: 'trae', ssoExpiresAt: now + 100 * 3600000, quotaExpiresAt: now + 100 * 3600000}]
};
const resources = {coverage: {coveragePct: 80}, utilisation: {
  cpu: {meanIdlePct: 50, hoursIdleAbove50WithReadyTasks: 0, hoursOverGate: 0}, memory: {meanAvailableGiB: 30, minAvailableGiB: 20, pressureHours: 0},
  localClaims: {claimHours: 50}, queue: {hours: 0}, quota: {ttadk: {tokensUnusedAtReset: 0}}}};
const evidence = {review: '/fixtures/review.json', resources: '/fixtures/resources.json', weekly: '/fixtures/week.json'};
const registry = fs.readFileSync(new URL('./fixtures/nightly-resources.tsv', import.meta.url), 'utf8');
const base = {day: '2026-11-17', review, resources, evidence, now, resourceLog: '', resourceRegistry: registry};
const computed = computeNightly(base);
assert.equal(computed.needsModel, false, JSON.stringify(computed.findings));
assert.ok(metricTable(computed).split('\n').length <= 40);
console.log('PASS observational review share, 30min inbox, 80% outcomes/resources, zero over-gate');
const missingCatalog = computeNightly({ ...base, review: { ...review, catalog: { status: 'UNKNOWN', codexAdded: [], codexRemoved: [] } } });
assert.equal(missingCatalog.metrics.find(m => m.id === 'catalog-changes').status, 'UNKNOWN');
assert.equal(missingCatalog.findings.some(f => f.id === 'catalog-changes'), false);
console.log('PASS missing catalog observation remains UNKNOWN without a false removal finding');


for (const [id, mutate] of [
  ['unrouted', r => r.globalRules.unrouted = Array.from({length: 4}, () => ({project: 'video-agent', name: 'task'}))],
  ['mismatches', r => r.globalRules.launchMismatches = Array.from({length: 6}, () => ({project: 'video-agent', name: 'task'}))],
  ['personal-approval', r => r.globalRules.personalQuotaWithoutOK = [{project: 'video-agent', name: 'task'}]],
  ['inbox-p90/video-session', r => r.workerInbox[0].finishToAckMs.p90++],
  ['auto-outcomes', r => r.outcomes.coverage.autoCompleted = 7],
  ['sso-expiry-hours/trae', r => r.companyHealth[0].ssoExpiresAt = now + 71 * 3600000],
  ['quota-expiry-hours/trae', r => r.companyHealth[0].quotaExpiresAt = now - 3600000],
]) {
  const r = structuredClone(review); mutate(r);
  const result = computeNightly({...base, review: r});
  assert.deepEqual(result.findings.map(f => f.id), [id]);
  const prompt = nightlyBrief(result, '/fixture/attempt');
  assert.match(prompt, new RegExp('"id": "' + id + '"'));
  assert.doesNotMatch(prompt, /"metrics"/);
}
const gate = utilisation => computeNightly({...base, resources: {...resources, utilisation: {
  ...resources.utilisation, cpu: {...resources.utilisation.cpu, ...utilisation}
}}});
const gateFinding = result => result.findings.some(f => f.id === 'resource-over-gate-hours');
for (const hoursOverGate of [.085, 1, 1.01]) {
  const result = gate({hoursOverGate});
  assert.equal(gateFinding(result), hoursOverGate > 1);
  assert.equal(result.metrics.find(m => m.id === 'resource-over-gate-hours').value, hoursOverGate);
}
const gateSample = (minutes, state, observed = true) => ({
  t: now + minutes * 60000, host: 'fixture', heavyGate: {authoritative: observed, state}
});
const closed = [-30, -20, -10].map(minute => gateSample(minute, 'OVERLOADED'));
const open = gateSample(0, 'OK');
assert.equal(gate(resourceUtilisation([...closed, open], {now}).cpu).metrics
  .find(m => m.id === 'resource-longest-over-gate-minutes').value, 30);
assert.equal(gateFinding(gate(resourceUtilisation([...closed, open], {now}).cpu)), true);
assert.equal(gateFinding(gate(resourceUtilisation([...closed, open], {now, since: now - 1799999}).cpu)), false);
assert.equal(gateFinding(gate(resourceUtilisation([closed[0], closed[2], open], {now}).cpu)), false, 'a telemetry gap breaks the span');
assert.equal(gateFinding(gate(resourceUtilisation([closed[0], gateSample(-20, 'OVERLOADED', false), closed[2], open], {now}).cpu)), false);

const sessionId = 'aaaaaaaa-0000-4000-8000-000000000001';
const retiredId = 'aaaaaaaa-0000-4000-8000-000000000002';
const stale = structuredClone(review);
const staleAck = {...stale.globalRules.acknowledgements[0], current: false, at: now - 72 * 3600000};
stale.globalRules.acknowledgements = [staleAck, {...staleAck, session: retiredId}, {...staleAck, session: sessionId}];
const liveAgents = [{name: staleAck.orchestrator, sessionId, startedAt: now - 48 * 3600000}];
const staleMetrics = () => computeNightly({...base, review: stale, agents: liveAgents});
assert.equal(staleMetrics().findings.some(f => f.class === 'stale-rules'), false, 'fresh digest gets 24h grace');
stale.digestChangedAt = now - 72 * 3600000;
assert.deepEqual(staleMetrics().findings.filter(f => f.class === 'stale-rules').map(f => [f.id, f.value]), [[`stale-rules/${sessionId}`, 48]]);
assert.equal(staleMetrics().metrics.find(m => m.id === 'rules-version-age-hours').value, 72);
assert.equal(staleMetrics().metrics.find(m => m.id === 'rules-acks-skipped').value, 2);
liveAgents[0].startedAt = now - 3 * 3600000;
assert.equal(staleMetrics().findings.some(f => f.class === 'stale-rules'), false, 'a new session gets its own grace period');

const events = Array.from({length: 5}, (_, index) => ({
  owner: sessionId, id: `fixture-${index}`, name: 'worker', event: 'finished', t: now - 180 * 60000,
  ackAt: now - 140 * 60000
}));
const nightly = {...events[0], id: 'nightly', name: 'nightly-review-2026-11-16', event: 'message', ackAt: now};
const inboxMetrics = rows => computeNightly({...base, review: {...review, workerInbox: auditWorkerEvents(rows)}});
const small = inboxMetrics([...events.slice(1), nightly]);
assert.equal(small.findings.some(f => f.class === 'inbox-p90'), false);
assert.equal(small.metrics.find(m => m.id === `inbox-p90/${sessionId}`).sampleCount, 4);
const slow = inboxMetrics([...events, nightly]);
assert.deepEqual(slow.findings.map(f => [f.id, f.value, f.sampleCount]), [[`inbox-p90/${sessionId}`, 40, 5]]);
assert.equal(auditWorkerEvents([...events, nightly])[0].acknowledged, 6, 'acknowledgement accounting still includes nightly notices');
assert.match(metricTable(slow), /40 \(5 samples\)/);
console.log('PASS live rules staleness, minimum worker inbox samples, and continuous or cumulative gate limits');

const missing = computeNightly({...base, resources: null, review: null});
assert.ok(missing.unknownClasses.length); assert.ok(missing.findings.some(f => f.id === 'new-unknown-classes'));
const repeated = computeNightly({...base, resources: null, review: null, previousUnknownClasses: missing.unknownClasses});
assert.equal(repeated.needsModel, false);
const inboxGap = computeNightly({...base, resources: null, previousUnknownClasses: missing.unknownClasses.filter(c => c !== 'inbox-identity'),
  review: {...review, workerInbox: [{...review.workerInbox[0], launchesWithoutIdentity: 1}]}});
assert.deepEqual(inboxGap.newUnknownClasses, ['inbox-identity']);
assert.deepEqual(inboxGap.findings.find(f => f.id === 'new-unknown-classes').evidence, ['/fixtures/review.json#workerInbox'], 'known gaps are not evidence of a new one');
assert.equal(computeNightly({...base, day: '2026-11-16'}).weekly, true);
const crowded = {...computed, metrics: Array.from({length: 100}, (_, i) => ({id: 'metric-' + i, value: i, comparison: 'observe', status: 'OK'}))};
assert.equal(metricTable(crowded).split('\n').length, 40);
console.log('PASS new UNKNOWN classes trigger once, Monday exception, table always <=40 lines');

const recipients = nightlyRecipients(review, [], 'Remote 主对话\n# comment');
const historyLog = fs.readFileSync(new URL('./fixtures/nightly-resource-log.tsv', import.meta.url), 'utf8');
const history = resourceLogMetrics(historyLog, registry, now);
const migratedRegistry = registry + 'heavy-build\tslot\topen\t-\tMain dynamic-local\n';
const migratedHistory = resourceLogMetrics(historyLog + '\n2026-11-17T09:00:00Z\ttake\theavy-build-4\tb (video-agent/new)\tprofile=light\n', migratedRegistry, now);
assert.equal(migratedHistory.occupancy['heavy-lane-1'], undefined);
assert.equal(migratedHistory.occupancy['heavy-build-4'], undefined);
assert.equal(migratedHistory.localClaimMinutes, 180);
assert.equal(history.occupancy['heavy-lane-1'].occupancyPct, 50);
assert.equal(history.occupancy['heavy-lane-2'].occupancyPct, 75);
assert.equal(history.occupancy['devbox-cn-light'].occupancyPct, 100);
assert.equal(history.devboxHeavyPool.occupancyPct, 6.25);
assert.equal(resourceLogMetrics(historyLog.replace('\treturn\tdevbox-cn-1\td\t', '\treturn\tdevbox-cn-1\td (video-agent/remote)\t'), registry, now).devboxHeavyPool.occupancyPct, 6.25);

const multiline = historyLog + '2026-11-01 10:00:00 diagnostic detail\n; old detail continuation\n';
const withDetails = computeNightly({ ...base, resourceLog: multiline, evidence: { ...evidence, metrics: '/fixtures/metrics.json' } });
assert.equal(withDetails.resourceHistory.invalidLines, 0);
assert.equal(withDetails.resourceHistory.ignoredDetailLines, 2);
const occupancyMetric = withDetails.metrics.find(m => m.id === 'resource-log-occupancy-pct/devbox-cn-1');
assert.equal(occupancyMetric.value, withDetails.resourceHistory.occupancy['devbox-cn-1'].occupancyPct);
assert.deepEqual(occupancyMetric.evidence, ['/fixtures/metrics.json#resourceHistory.occupancy.devbox-cn-1.occupancyPct']);
assert.deepEqual(resourceLogMetrics('', registry, now).queues['heavy-lane-any'], { count: 0, p90Minutes: null });
const hostRegistry = 'devbox-host-10.0.0.1\tremote\topen\t-\tcores=8 aliases=devbox-cn-1,devbox-cn-2,devbox-cn-light\n';
const hostPool = resourceLogMetrics(historyLog, hostRegistry, now).devboxHeavyPool;
assert.ok(hostPool.ids.includes('devbox-cn-1'));
assert.deepEqual(hostPool.hosts, ['devbox-host-10.0.0.1']);
assert.equal(hostPool.capacityCores, 8);
assert.equal(hostPool.occupancyPct, null, 'dynamic handle count is not capacity');
assert.match(hostPool.coverageBasis, /reserved cores.*absent/);
const itemExpiry = computeNightly({ ...base, review: { ...review, companyHealth: [
  { name: 'trae', kind: 'trae', sampledAt: now, ssoExpiresAt: now + 3600000, quotaExpiresAt: null },
  { name: 'ttadk', kind: 'ttadk', sampledAt: now, ssoExpiresAt: null, quotaExpiresAt: now + 3600000 }
] } });
assert.deepEqual(itemExpiry.metrics.find(m => m.id === 'sso-expiry-hours/trae').evidence, ['/fixtures/review.json#companyHealth.0.ssoExpiresAt']);
assert.equal(itemExpiry.metrics.find(m => m.id === 'quota-expiry-hours/trae').status, 'UNKNOWN');
assert.equal(itemExpiry.findings.find(m => m.id === 'quota-expiry-hours/ttadk').item.name, 'ttadk');
const costUnknown = computeNightly({ ...base, review: { ...review, quota: { traeReconciliation: { status: 'UNKNOWN' } } } });
assert.ok(costUnknown.findings.find(m => m.id === 'new-unknown-classes').evidence.includes('/fixtures/review.json#quota.traeReconciliation'));
console.log('PASS multiline log details, computed occupancy pointers, empty waits, migrated host capacity and per-item expiry');

const duplicateTake = '2026-11-16T12:00:00Z\ttake\tdevbox-cn-1\tx (routing/task)\tfixture\n' +
  '2026-11-16T13:00:00Z\ttake\tdevbox-cn-1\tx (routing/task)\tduplicate\n' +
  '2026-11-16T14:00:00Z\treclaim\tdevbox-cn-1\towner\tfixture\n';
assert.equal(resourceLogMetrics(duplicateTake, registry, now).occupancy['devbox-cn-1'].occupiedMinutes, 120);
assert.deepEqual(history.devboxHeavyPool.ids, ['devbox-cn-1', 'devbox-cn-2', 'devbox-cn-3', 'devbox-cn-4']);
assert.deepEqual(history.queues['heavy-lane-any'], { count: 3, p90Minutes: 40 });
assert.deepEqual(history.queues['devbox-cn-any'], { count: 1, p90Minutes: 4 });
assert.deepEqual(history.topMiniProjects.map(p => p.project), ['routing', 'video-agent']);
const imbalance = computeNightly({...base, resourceLog: historyLog});
assert.deepEqual(imbalance.findings.map(f => f.id), ['lane-devbox-imbalance']);
assert.equal(imbalance.needsModel, false);
assert.doesNotMatch(nightlyBrief(imbalance, '/fixture'), /"id": "lane-devbox-imbalance"/);
assert.match(imbalance.findings[0].value, /video-agent.*wait-pool devbox-cn/);
const imbalancePlan = deliveryPlan(imbalance, {actions: [], decisions: []}, recipients, '/fixture/report');
assert.deepEqual(imbalancePlan.messages.map(m => m.owner).sort(), ['routing-session', 'video-session']);
assert.ok(imbalancePlan.messages.every(m => /portable \(non-macOS\).*wait-pool devbox-cn/.test(m.text)));
assert.doesNotMatch(imbalancePlan.messages.find(m => m.owner === 'video-session').text, /routing \(/);
const forbiddenAdvice = deliveryPlan(imbalance, {actions: [{orchestrator: 'Video 主对话', findingIds: ['lane-devbox-imbalance'], text: 'model advice'}]}, recipients, '/fixture/report');
assert.equal(forbiddenAdvice.droppedActions.length, 1);
assert.ok(forbiddenAdvice.messages.every(m => !m.text.includes('model advice')));
for (const config of [{...thresholds, laneWaitP90MinutesMax: 40}, {...thresholds, devboxIdlePctMin: 6.25}])
  assert.equal(computeNightly({...base, resourceLog: historyLog, config}).findings.length, 0, 'strict threshold boundaries');
const busyLog = historyLog + '2026-11-16T12:00:00Z\ttake\tdevbox-cn-2\tbusy2 (routing/b2)\tfixture\n' +
  '2026-11-16T12:00:00Z\ttake\tdevbox-cn-3\tbusy3 (routing/b3)\tfixture\n';
assert.equal(computeNightly({...base, resourceLog: busyLog}).findings.length, 0, 'busy devbox does not trigger');
assert.ok(computeNightly({...base, resourceLog: null}).unknownClasses.includes('resource-log'));
assert.ok(computeNightly({...base, resourceLog: 'bad data\n'}).unknownClasses.includes('resource-log'));
assert.equal(resourceLogMetrics(historyLog, 'malformed registry\n', now), null);
const abandonedWait = '2026-11-16T12:00:00Z\twaiter-start\theavy-lane-any\tw (routing/task)\tpid=1\n' +
  '2026-11-16T14:00:00Z\twaiter-start\theavy-lane-any\tw (routing/task)\tpid=2\n' +
  '2026-11-16T14:02:00Z\twaiter-acquire\theavy-lane-any\tw (routing/task)\tlane=heavy-lane-1\n';
assert.equal(resourceLogMetrics(abandonedWait, registry, now).queues['heavy-lane-any'].p90Minutes, 2);
assert.equal(resourceLogMetrics(historyLog, registry + 'devbox-cn-5\tremote\topen\t-\tfixture\n', now).devboxHeavyPool.occupancyPct, 5);
console.log('PASS resource log replay: crossing/open holds, repeated waits/rejoin, dynamic pool, strict imbalance thresholds and script-only owned delivery');
const withLegacyAck = structuredClone(review);
withLegacyAck.globalRules.acknowledgements.unshift({project: 'routing', orchestrator: '工作秘书 mini', session: 'retired-session'});
const refreshed = nightlyRecipients(withLegacyAck, [{name: 'Video 主对话', sessionId: 'new-video-session'},
  {name: '工作秘书主对话', sessionId: 'retired-agent'}, {name: 'routing-nightly-worker', sessionId: 'review-worker'}], 'secretary\nRemote 主对话');
assert.equal(refreshed.find(r => r.project === 'video-agent').owner, 'new-video-session');
assert.equal(rulesOwner(refreshed).owner, 'routing-session');
assert.deepEqual(refreshed.map(r => r.name), ['Video 主对话', '全局规则主对话', 'Remote 主对话']);
assert.equal(rulesOwner([{project: 'routing', owner: 'routing-alias'}]).owner, 'routing-alias');
const r = structuredClone(review); r.globalRules.unrouted = [{project: 'video-agent', name: 'v1'}, {project: 'routing', name: 'r1'}, {project: 'video-agent', name: 'v2'}, {project: 'routing', name: 'r2'}];
const result = computeNightly({...base, review: r});
const decision = {id: 'd1', question: '是否调整?', options: [{label: '保持', description: '沿用当前策略'}, {label: '调整', description: '另行评估'}], recommended: 0, default: '不回答则保持现状'};
const plan = deliveryPlan(result, {actions: [], decisions: [decision]}, recipients, '/fixture/report.md');
assert.equal(plan.messages.length, 3);
assert.match(plan.messages.find(m => m.owner === 'video-session').text, /v1, v2/);
assert.doesNotMatch(plan.messages.find(m => m.owner === 'video-session').text, /r1|r2/);
assert.match(plan.messages.find(m => m.owner === 'routing-session').text, /r1, r2/);
const decisionBundle = plan.messages.find(m => m.type === 'decisions');
assert.equal(decisionBundle.owner, 'routing-session');
assert.match(decisionBundle.text, /全局规则主对话[\s\S]*保持（推荐）[\s\S]*不回答则保持现状/);
assert.throws(() => decisionMessage(base.day, [{...decision, default: ''}], '/report'), /explicit default/);
const invalidAction = deliveryPlan(result, {actions: [{orchestrator: 'Video 主对话', findingIds: ['made-up'], text: 'act'}]}, recipients, '/report');
assert.equal(invalidAction.droppedActions.length, 1);
assert.deepEqual(invalidAction.droppedActions[0].findingIds, ['made-up']);
assert.equal(invalidAction.messages.length, 2, 'deterministic findings survive bad model advice');
assert.match(invalidAction.droppedActions[0].reason, /owned/);
const unknownActions = deliveryPlan(result, {actions: [
  {orchestrator: 'Missing 主对话', findingIds: ['unrouted'], text: 'missing recipient advice'},
  {orchestrator: 'Remote 主对话', findingIds: ['unrouted'], text: 'recipient without session advice'}
]}, recipients, '/report');
assert.deepEqual(unknownActions.droppedActions.map(a => a.reason), ['unknown recipient', 'unknown recipient']);
assert.equal(unknownActions.messages.length, 2, 'unknown recipients do not stop valid deterministic messages');
const weeklyResult = computeNightly({...base, day: '2026-11-16'});
const weeklyPlan = deliveryPlan(weeklyResult, {actions: [{orchestrator: 'Video 主对话', findingIds: ['weekly-full-review/video-session'], project: 'video-agent', evidence: ['/fixtures/week.json#video-agent'], text: 'own weekly proposal'}]}, recipients, '/report');
assert.equal(weeklyPlan.messages.length, 1); assert.equal(weeklyPlan.messages[0].owner, 'video-session');
console.log('PASS recipient isolation, one direct rules-owner decision bundle, validated defaults and model action scope');

const migrated = structuredClone(review);
migrated.globalRules.acknowledgements.push(
  {orchestrator: 'Video 主对话', session: 'new-video-session', at: 2},
  {orchestrator: 'Dora Android 主对话', session: 'dora-session', project: 'dora-android', at: 1},
  {orchestrator: 'Dora iOS 主对话', session: 'dora-ios-session', project: 'dora-ios', at: 1},
  {orchestrator: '全局规则主对话', session: 'routing-session', project: 'orchestrator', at: 1},
  {orchestrator: 'mini 工作秘书', session: 'retired-mini', project: 'routing', at: 99});
const migratedRows = nightlyRecipients(migrated, [{name: 'Renamed Video 主对话', sessionId: 'new-video-session'}], 'mini 工作秘书\n');
assert.ok(!migratedRows.some(r => r.owner === 'retired-mini'));
assert.ok(migratedRows.find(r => r.owner === 'new-video-session').aliases.includes('video-session'));
assert.equal(migratedRows.find(r => r.owner === 'new-video-session').project, 'video-agent');
const migratedPlan = deliveryPlan(result, {actions: [
  {orchestrator: 'Video 主对话', findingIds: ['unrouted'], text: 'consume own old-session result'},
  {orchestrator: 'mini 工作秘书', findingIds: ['unrouted'], text: 'retired advice'},
  {orchestrator: '全局规则主对话', findingIds: ['unrouted', 'made-up'], text: 'mixed wrong advice'},
  {orchestrator: 'Video 主对话', findingIds: ['unrouted'], text: 'independent valid advice'},
  null, {text: ''}
]}, migratedRows, '/report');
const videoMessage = migratedPlan.messages.find(m => m.owner === 'new-video-session');
assert.match(videoMessage.text, /consume own old-session result.*independent valid advice/);
assert.ok(migratedPlan.messages.every(m => !/retired advice|mixed wrong advice/.test(m.text)));
assert.equal(migratedPlan.droppedActions.length, 4);
assert.equal(migratedPlan.unresolved.length, 0);
const overdue = structuredClone(review);
overdue.overdueQuestions = [
  {owner: 'video-session', name: 'video-question'},
  {owner: 'routing-session', name: 'routing-question'}
];
const overdueResult = computeNightly({...base, review: overdue, config: {...thresholds, overdueQuestionsMax: 0}});
const overduePlan = deliveryPlan(overdueResult, {actions: [
  {orchestrator: 'Video 主对话', findingIds: ['overdue-questions'], text: 'resolve video question'},
  {orchestrator: '全局规则主对话', findingIds: ['overdue-questions'], text: 'resolve routing question'}
]}, migratedRows, '/report');
assert.equal(overduePlan.droppedActions.length, 0);
assert.match(overduePlan.messages.find(m => m.owner === 'new-video-session').text, /video-question.*resolve video question/);
assert.doesNotMatch(overduePlan.messages.find(m => m.owner === 'new-video-session').text, /routing-question/);
// The Dec 14 shape: exact rules and VAK sessions with no project metadata, alongside known projects.
const weeklyAgents = [{name: '全局规则主对话', sessionId: 'exact-rules'}, {name: 'VAK 主对话', sessionId: 'exact-vak'},
  {name: 'Dora Android 主对话', sessionId: 'dora-session', project: 'dora-android'},
  {name: 'Dora iOS 主对话', sessionId: 'dora-ios-session', project: 'dora-ios'}];
const weeklyReview = {...review, globalRules: {...review.globalRules, acknowledgements: []}};
const weeklyInput = {...base, review: weeklyReview, day: '2026-11-16', agents: weeklyAgents, roster: 'Missing 主对话'};
const multiWeeklyResult = computeNightly(weeklyInput);
const scopes = multiWeeklyResult.findings.filter(f => f.class === 'weekly');
assert.deepEqual(scopes, computeNightly({...weeklyInput, agents: weeklyAgents.toReversed()}).findings.filter(f => f.class === 'weekly'));
assert.deepEqual(scopes.map(f => f.owner), ['dora-ios-session', 'dora-session', 'exact-rules', 'exact-vak']);
const weeklyPrompt = nightlyBrief(multiWeeklyResult, '/fixture/attempt');
for (const f of scopes) assert.ok(weeklyPrompt.includes(`"id": "${f.id}"`));
const week = (orchestrator, scope, text, extra = {}) => ({orchestrator, findingIds: [`weekly-full-review/${scope}`],
  evidence: ['/fixtures/week.json#evidence'], text, ...extra});
const multiProjectWeekly = deliveryPlan(multiWeeklyResult, {actions: [
  week('exact-rules', 'exact-rules', 'own rules weekly'),
  week('exact-vak', 'exact-vak', 'own VAK weekly'),
  week('Dora Android 主对话', 'dora-session', 'own Android weekly', {project: 'dora-android'}),
  week('Dora iOS 主对话', 'dora-ios-session', 'own iOS weekly', {project: 'dora-ios'}),
  week('exact-vak', 'exact-rules', 'foreign scope'),
  week('exact-rules', 'exact-rules', 'legacy scope', {findingIds: ['weekly-full-review']}),
  week('exact-rules', 'exact-rules', 'mixed scope', {findingIds: ['weekly-full-review/exact-rules', 'weekly-full-review/exact-vak']}),
  week('exact-vak', 'exact-vak', 'unknown project', {project: 'dora-android'}),
  week('Dora Android 主对话', 'dora-session', 'wrong project', {project: 'dora-ios'}),
  week('Dora Android 主对话', 'dora-session', 'wrong evidence', {project: 'dora-android', evidence: ['/fixtures/other.json']})
]}, nightlyRecipients(weeklyReview, weeklyAgents), '/report');
const weeklyOwners = {'exact-rules': 'rules', 'exact-vak': 'VAK', 'dora-session': 'Android', 'dora-ios-session': 'iOS'};
assert.equal(multiProjectWeekly.messages.length, 4);
for (const m of multiProjectWeekly.messages) assert.equal(m.text, `夜间复盘 2026-11-16：own ${weeklyOwners[m.owner]} weekly。报告 /report。无需回复。`);
assert.equal(multiProjectWeekly.droppedActions.length, 6);
const changed = deliveryPlan(multiWeeklyResult, {actions: [week('VAK 主对话', 'exact-vak', 'old scope')]},
  nightlyRecipients(weeklyReview, [{name: 'VAK 主对话', sessionId: 'new-vak'}]), '/report');
assert.equal(changed.messages.length, 0);
assert.equal(changed.droppedActions.length, 1);
console.log('PASS historical session aliases, renamed owners, retired mini secretary, own overdue questions and evidenced multi-project weekly scope');

const sharedTitle = 'Shared 主对话';
const separateProjects = nightlyRecipients({globalRules: {acknowledgements: [
  {orchestrator: sharedTitle, session: 'android-old', project: 'dora-android', at: 1},
  {orchestrator: sharedTitle, session: 'ios-old', project: 'dora-ios', at: 2},
  {orchestrator: sharedTitle, session: 'android-new', project: 'dora-android', at: 3}
]}}, [{name: sharedTitle, sessionId: 'ios-new', project: 'dora-ios'}]);
assert.equal(separateProjects.length, 2, 'different known projects must not merge by title');
const androidRow = separateProjects.find(r => r.project === 'dora-android');
const iosRow = separateProjects.find(r => r.project === 'dora-ios');
assert.equal(androidRow.owner, 'android-new'); assert.equal(iosRow.owner, 'ios-new');
assert.deepEqual(androidRow.projects, ['dora-android']); assert.deepEqual(iosRow.projects, ['dora-ios']);
assert.ok(androidRow.aliases.includes('android-old') && !androidRow.aliases.includes('ios-old'));
assert.ok(iosRow.aliases.includes('ios-old') && !iosRow.aliases.includes('android-new'));
const agentConflict = nightlyRecipients({globalRules: {acknowledgements: [
  {orchestrator: sharedTitle, session: 'android-owner', project: 'dora-android'}
]}}, [{name: sharedTitle, sessionId: 'ios-owner', project: 'dora-ios'}]);
assert.equal(agentConflict.length, 2, 'agent title match must also respect a different known project');
console.log('PASS unknown-recipient reasons and project isolation for acknowledgement and agent title matches');

// Dec 8/9: retain the captured counts and proposal-to-finding links, replacing session IDs,
// question names and proposal text with synthetic equivalents. Replay the usage collector's old shape.
const captured = JSON.parse(fs.readFileSync(new URL('./fixtures/nightly-action-ownership.json', import.meta.url), 'utf8'));
const fakeSession = prefix => `${prefix}-0000-4000-8000-000000000000`;
const captureFindingId = id => id.replace(/^inbox-p90\/([0-9a-f]{8})$/, (_, prefix) => `inbox-p90/${fakeSession(prefix)}`);
const snapshotReview = { globalRules: { acknowledgements: captured.historicalAcknowledgements.map(({prefix, ...ack}) => ({...ack, session: fakeSession(prefix)})) } };
const snapshotAgents = captured.agents.map(({prefix, ...agent}) => ({...agent, sessionId: fakeSession(prefix)}));
const snapshotRecipients = nightlyRecipients(snapshotReview, snapshotAgents);
const [vak, webview, lynx, rules] = snapshotAgents;
for (const [index, snap] of captured.snapshots.entries()) {
  const usage = {orchestrators: snap.usage};
  const input = { ...base, day: snap.day, review: snapshotReview, agents: snapshotAgents, usage };
  const otherFindings = snap.otherFindings.map(({id, itemCounts, ownerPrefix, ...f}) => ({ ...f, id: captureFindingId(id),
    owner: ownerPrefix ? fakeSession(ownerPrefix) : null, class: id.split('/')[0], evidence: ['snapshot'],
    items: Object.entries(itemCounts ?? {}).flatMap(([prefix, count]) => Array.from({length: count}, (_, j) => ({owner: fakeSession(prefix), name: `Question ${j + 1}`}))) }));
  const replay = (config) => {
    const result = computeNightly({...input, config});
    const usageFindings = result.findings.filter(f => f.class.startsWith('usage-'));
    assert.ok(usageFindings.length > 0);
    for (const f of usageFindings) assert.equal(f.owner, snapshotAgents.find(a => f.id.endsWith('/' + a.name)).sessionId, f.id);
    return {...result, findings: [...otherFindings, ...usageFindings]};
  };
  const actions = snap.actions.map(([orchestrator, ...findingIds], i) => ({orchestrator: /^[0-9a-f]{8}$/.test(orchestrator) ? fakeSession(orchestrator) : orchestrator,
    findingIds: findingIds.map(captureFindingId), text: `proposal-${i};`}));
  const plan = (result, proposed = actions) => deliveryPlan(result, {actions: proposed}, snapshotRecipients, '/report');
  const originalThreshold = replay({...thresholds, orchestratorUsage: {...thresholds.orchestratorUsage, compactions: 1}});
  const historical = plan(originalThreshold);
  const rejected = index === 0 ? [] : [4, 9]; // VAK targeting a global finding; rules action mixed in project findings.
  assert.deepEqual(historical.droppedActions.map(a => a.index), rejected, snap.day);
  assert.equal(historical.unresolved.length, 0);
  actions.forEach((action, i) => {
    const deliveries = historical.messages.filter(m => m.text.includes(action.text));
    if (rejected.includes(i)) assert.equal(deliveries.length, 0);
    else {
      const addressed = snapshotRecipients.find(r => r.aliases.includes(action.orchestrator));
      assert.deepEqual(deliveries.map(m => m.owner), [addressed.owner], `${snap.day} proposal ${i}`);
    }
  });
  assert.ok(historical.messages.find(m => m.owner === rules.sessionId).text.includes('resource-over-gate-hours'));
  assert.ok(!historical.messages.find(m => m.owner === vak.sessionId).text.includes('resource-over-gate-hours'));

  const current = replay(thresholds);
  assert.ok(!current.findings.some(f => f.id === `usage-compactions/${webview.name}`), '2 does not exceed the limit');
  assert.equal(current.findings.find(f => f.id === `usage-compactions/${vak.name}`).value, index === 0 ? 3 : 8);
  assert.equal(current.findings.some(f => f.id === `usage-compactions/${lynx.name}`), index === 1);
  assert.deepEqual(plan(current).droppedActions.map(a => a.index), index === 0 ? [6, 8] : [2, 4, 9]);
  const stillLegitimate = actions[index === 0 ? 6 : 2].findingIds.filter(id => current.findings.some(f => f.id === id));
  const split = plan(current, [{orchestrator: webview.sessionId, findingIds: stillLegitimate, text: 'webview-only action'}]);
  assert.equal(split.droppedActions.length, 0);
  assert.match(split.messages.find(m => m.owner === webview.sessionId).text, /webview-only action/);
}

const prefix = vak.sessionId.slice(0, 8);
const collision = {...vak, sessionId: `${prefix}-1111-4000-8000-000000000000`};
const retired = {name: 'mini 工作秘书', sessionId: fakeSession('77777777')};
const agents = [vak, collision, rules, retired];
const unsafe = computeNightly({...base, agents, usage: {orchestrators: [
  {name: 'Ambiguous', id: prefix, compactions: 3},
  {name: 'Known', id: prefix, sessionId: vak.sessionId, compactions: 3},
  {name: retired.name, id: retired.sessionId.slice(0, 8), compactions: 3},
  {name: 'Missing', id: 'abcdef99', compactions: 3},
]}});
const scoped = unsafe.findings.filter(f => f.class === 'usage-compactions');
assert.deepEqual(scoped.map(f => f.owner), [null, vak.sessionId, null, null]);
const unsafePlan = deliveryPlan({...unsafe, findings: scoped}, {actions: [
  {orchestrator: vak.name, findingIds: ['usage-compactions/Known'], text: 'ambiguous title'},
  {orchestrator: prefix, findingIds: ['usage-compactions/Known'], text: 'short recipient'},
  {orchestrator: retired.name, findingIds: [`usage-compactions/${retired.name}`], text: 'retired recipient'},
  {orchestrator: rules.sessionId, findingIds: ['usage-compactions/Ambiguous'], text: 'not a global finding'},
  {orchestrator: vak.sessionId, findingIds: ['usage-compactions/Known'], text: 'exact active session'},
]}, nightlyRecipients(null, agents), '/report');
assert.deepEqual(unsafePlan.droppedActions.map(a => a.reason), ['ambiguous recipient', 'unknown recipient', 'retired recipient', 'model action must reference only findings owned by its recipient']);
assert.deepEqual(unsafePlan.unresolved.map(a => a.reason), ['ambiguous usage owner', 'retired usage owner', 'unmatched usage owner']);
assert.deepEqual(unsafePlan.messages.map(m => m.owner), [vak.sessionId]);
assert.match(unsafePlan.messages[0].text, /exact active session/);
assert.doesNotMatch(unsafePlan.messages[0].text, /ambiguous title|short recipient|retired recipient|not a global finding/);
console.log('PASS Dec 8/9 replay, shared compaction boundary, and fail-closed ownership');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-delivery-'));
const saved = process.env.RULES_SHARED; process.env.RULES_SHARED = tmp;
try {
  const ledgerRoot = path.join(tmp, 'ledgers'), shared = path.join(tmp, 'public');
  fs.mkdirSync(path.join(ledgerRoot, 'lynx-view'), {recursive: true}); fs.mkdirSync(shared);
  fs.writeFileSync(path.join(ledgerRoot, 'lynx-view', 'ledger.md'), '- Orchestrator session: "Lynx Game 主对话" (id old; renamed from "Lynx Game"). Migrated ledger\n');
  fs.writeFileSync(path.join(shared, 'rules-seen.json'), JSON.stringify({
    'lynx-old': {orchestrator: true, title: 'Lynx Game 主对话', version: '2026-12-04.7', at: 1},
    'lynx-new': {orchestrator: true, title: 'Lynx Game 主对话', version: '2026-12-04.7', at: 2}
  }));
  const ledgerRows = rulesAcknowledgements({ledgerRoot, shared});
  assert.equal(ledgerRows[0].orchestrator, 'Lynx Game 主对话');
  assert.equal(ledgerRows[0].project, 'lynx-view');
  assert.equal(ledgerRows[0].session, 'lynx-new');
  assert.ok(nightlyRecipients({globalRules: {acknowledgements: ledgerRows}})[0].aliases.includes('lynx-old'));
  const badRecipient = await deliverNightly({messages: [{owner: 'retired-mini', recipient: 'mini 工作秘书', text: 'must not deliver'}], unresolved: []},
    {day: base.day, outFile: path.join(tmp, 'retired-outbox.json')});
  assert.equal(badRecipient.delivery, 'blocked'); assert.equal(readEvents().length, 0);
  let receipt = await deliverNightly(plan, {day: base.day, outFile: path.join(tmp, 'outbox.json')});
  assert.equal(receipt.delivery, 'sent'); assert.equal(readEvents().length, 3);
  receipt = await deliverNightly(plan, {day: base.day, outFile: path.join(tmp, 'outbox.json')});
  assert.equal(readEvents().length, 3, 'replay after receipt loss stays deduplicated');
  assert.equal(inbox(readEvents(), 'video-session').pending.length, 1);
  const ownerInbox = inbox(readEvents(), 'routing-session').pending;
  assert.equal(ownerInbox.length, 2, 'findings and decisions have distinct deduplication IDs');
  assert.match(eventLine(ownerInbox.find(e => e.runId.endsWith('/decisions'))), /不回答则保持现状/);
  const longText = '选项说明'.repeat(1000) + '\n不回答则保持现状';
  const longReceipt = await deliverNightly({messages: [{...decisionBundle, text: longText}], unresolved: []},
    {day: '2026-11-18', outFile: path.join(tmp, 'outbox.json')});
  assert.equal(longReceipt.delivery, 'sent');
  const longEvent = readEvents().find(e => e.id === longReceipt.sent[0].eventId);
  assert.ok(longEvent.text.length < 2000); assert.match(longEvent.text, /必须读取/);
  assert.equal(fs.readFileSync(longEvent.outFile, 'utf8'), longText + '\n');
  const missingOwner = deliveryPlan(computed, {decisions: [decision]}, [], '/report');
  receipt = await deliverNightly(missingOwner, {day: base.day, outFile: path.join(tmp, 'outbox.json')});
  assert.equal(receipt.delivery, 'blocked');
  assert.equal(receipt.unresolved[0].recipient, '全局规则主对话');
  assert.equal(readEvents().length, 4);
  console.log('PASS fixture inbox API, replay dedup, long outbox and missing-owner block without fallback');
} finally { if (saved === undefined) delete process.env.RULES_SHARED; else process.env.RULES_SHARED = saved; fs.rmSync(tmp, {recursive: true, force: true}); }
