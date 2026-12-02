#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeNightly, resourceLogMetrics, thresholds, metricTable, nightlyBrief } from '../lib/nightly-metrics.mjs';
import { nightlyRecipients, secretaryRecipient, deliveryPlan, decisionMessage, deliverNightly } from '../lib/nightly-delivery.mjs';
import { appendEvent, readEvents, inbox, eventLine } from '../lib/worker-events.mjs';

const now = Date.parse('2026-11-17T12:00:00Z');
const review = {
  reviews: { window: {byProject: {'video-agent': { dispatches: 10, reviews: 1, targetPct: 10, requiredReviews: 0, secondReviewers: 0, reReviews: 0, yield: {blocking: 0, known: 1, unknown: 0} }}}},
  outcomes: {coverage: {completed: 10, autoCompleted: 8}},
  digestChangedAt: now - 2 * 3600000,
  globalRules: {unrouted: [], launchMismatches: [], personalQuotaWithoutOK: [], coverage: {decisionsWithoutLaunchEvidence: 0}, acknowledgements: [
    {project: 'video-agent', orchestrator: 'Video 主对话', session: 'video-session', current: true},
    {project: 'routing', orchestrator: '全局规则主对话', session: 'routing-session', current: true}]},
  workerInbox: [{owner: 'video-session', finishToAckMs: {p90: 30 * 60000}, acknowledged: 1, unacknowledged: 0, totalUnacknowledged: 0, latencyUnknown: 0, launchesWithoutIdentity: 0}],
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
console.log('PASS exact threshold boundaries: 10% review, 30min inbox, 80% outcomes/resources, zero over-gate');

for (const [id, mutate] of [
  ['review-share/video-agent', r => r.reviews.window.byProject['video-agent'].reviews = 2],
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
const overloaded = structuredClone(resources); overloaded.utilisation.cpu.hoursOverGate = .01;
assert.deepEqual(computeNightly({...base, resources: overloaded}).findings.map(f => f.id), ['resource-over-gate-hours']);
const stale = structuredClone(review); stale.globalRules.acknowledgements[0] = {...stale.globalRules.acknowledgements[0], current: false, at: now - 72 * 3600000};
assert.equal(computeNightly({...base, review: stale}).findings.some(f => f.class === 'stale-rules'), false, 'fresh digest gets 24h grace');
stale.digestChangedAt = now - 25 * 3600000;
assert.equal(computeNightly({...base, review: stale}).findings.some(f => f.class === 'stale-rules'), true);
console.log('PASS every configured anomaly triggers with evidence; digest age determines stale-ack grace');

const missing = computeNightly({...base, resources: null, review: null});
assert.ok(missing.unknownClasses.length); assert.ok(missing.findings.some(f => f.id === 'new-unknown-classes'));
const repeated = computeNightly({...base, resources: null, review: null, previousUnknownClasses: missing.unknownClasses});
assert.equal(repeated.needsModel, false);
assert.equal(computeNightly({...base, day: '2026-11-16'}).weekly, true);
const crowded = {...computed, metrics: Array.from({length: 100}, (_, i) => ({id: 'metric-' + i, value: i, comparison: 'observe', status: 'OK'}))};
assert.equal(metricTable(crowded).split('\n').length, 40);
console.log('PASS new UNKNOWN classes trigger once, Monday exception, table always <=40 lines');

const recipients = nightlyRecipients(review, [{name: '工作秘书 mini', sessionId: 'secretary-session', host: 'mini'}], 'Remote 主对话\n# comment');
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
assert.throws(() => deliveryPlan(imbalance, {actions: [{orchestrator: 'Video 主对话', findingIds: ['lane-devbox-imbalance'], text: 'model advice'}]}, recipients, '/fixture/report'), /owned/);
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
const refreshed = nightlyRecipients(review, [{name: 'Video 主对话', sessionId: 'new-video-session'},
  {name: '工作秘书 mini', sessionId: 'secretary-session'}, {name: 'routing-nightly-secretary-relay', sessionId: 'relay-worker'}]);
assert.equal(refreshed.find(r => r.project === 'video-agent').owner, 'new-video-session');
assert.equal(secretaryRecipient(refreshed).owner, 'secretary-session');
assert.ok(!refreshed.some(r => r.owner === 'relay-worker'));
const r = structuredClone(review); r.globalRules.unrouted = [{project: 'video-agent', name: 'v1'}, {project: 'routing', name: 'r1'}, {project: 'video-agent', name: 'v2'}, {project: 'routing', name: 'r2'}];
const result = computeNightly({...base, review: r});
const decision = {id: 'd1', question: '是否调整?', options: [{label: '保持', description: '沿用当前策略'}, {label: '调整', description: '另行评估'}], recommended: 0, default: '不回答则保持现状'};
const plan = deliveryPlan(result, {actions: [], decisions: [decision]}, recipients, '/fixture/report.md');
assert.equal(plan.messages.length, 3);
assert.match(plan.messages.find(m => m.owner === 'video-session').text, /v1, v2/);
assert.doesNotMatch(plan.messages.find(m => m.owner === 'video-session').text, /r1|r2/);
assert.match(plan.messages.find(m => m.owner === 'routing-session').text, /r1, r2/);
assert.match(plan.messages.find(m => m.secretary).text, /保持（推荐）[\s\S]*不回答则保持现状/);
assert.throws(() => decisionMessage(base.day, [{...decision, default: ''}], '/report'), /explicit default/);
assert.throws(() => deliveryPlan(result, {actions: [{orchestrator: 'Video 主对话', findingIds: ['made-up'], text: 'act'}]}, recipients, '/report'), /owned/);
const weeklyResult = computeNightly({...base, day: '2026-11-16'});
const weeklyPlan = deliveryPlan(weeklyResult, {actions: [{orchestrator: 'Video 主对话', findingIds: ['weekly-full-review'], project: 'video-agent', evidence: ['/fixtures/week.json#video-agent'], text: 'own weekly proposal'}]}, recipients, '/report');
assert.equal(weeklyPlan.messages.length, 1); assert.equal(weeklyPlan.messages[0].owner, 'video-session');
console.log('PASS recipient isolation, one secretary decision bundle, validated defaults and model action scope');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-delivery-'));
const saved = process.env.RULES_SHARED; process.env.RULES_SHARED = tmp;
try {
  let receipt = await deliverNightly(plan, {day: base.day, outFile: path.join(tmp, 'outbox.json')});
  assert.equal(receipt.delivery, 'sent'); assert.equal(readEvents().length, 3);
  receipt = await deliverNightly(plan, {day: base.day, outFile: path.join(tmp, 'outbox.json')});
  assert.equal(readEvents().length, 3, 'replay after receipt loss stays deduplicated');
  assert.equal(inbox(readEvents(), 'video-session').pending.length, 1);
  assert.equal(inbox(readEvents(), 'secretary-session').pending.length, 1);
  assert.match(eventLine(inbox(readEvents(), 'secretary-session').pending[0]), /不回答则保持现状/);
  const longText = '选项说明'.repeat(1000) + '\n不回答则保持现状';
  const longReceipt = await deliverNightly({messages: [{owner: 'long-secretary', recipient: '工作秘书 mini', secretary: true, text: longText}], unresolved: []},
    {day: base.day, outFile: path.join(tmp, 'outbox.json')});
  assert.equal(longReceipt.delivery, 'sent');
  const longEvent = readEvents().find(e => e.owner === 'long-secretary');
  assert.ok(longEvent.text.length < 2000); assert.match(longEvent.text, /必须读取/);
  assert.equal(fs.readFileSync(longEvent.outFile, 'utf8'), longText + '\n');
  let relays = 0;
  receipt = await deliverNightly({messages: [{...plan.messages.at(-1), owner: null}], unresolved: []}, {
    day: base.day, outFile: '/outbox', append: appendEvent, relaySecretary: async m => { relays++; assert.equal(m.recipient, '工作秘书 mini'); }});
  assert.equal(relays, 1); assert.equal(receipt.sent[0].delivery, 'secretary-relay');
  receipt = await deliverNightly({messages: [{owner: null, recipient: null, secretary: true}], unresolved: []}, {day: base.day, outFile: '/outbox'});
  assert.equal(receipt.delivery, 'blocked');
  console.log('PASS real fixture inbox API, replay dedup, secretary-only relay and missing-identity block');
} finally { if (saved === undefined) delete process.env.RULES_SHARED; else process.env.RULES_SHARED = saved; fs.rmSync(tmp, {recursive: true, force: true}); }
