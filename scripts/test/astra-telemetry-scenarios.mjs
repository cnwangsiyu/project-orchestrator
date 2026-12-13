#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import { fixtureExclusions } from './helpers/route-fixture.mjs';
// Missing Astra load: fixture-only adapter, public queue/health metadata, no hubs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { noteFailure, noteSuccess } from '../lib/trae-health.mjs';
import { traeTurnQueueHistory } from '../lib/trae-queue-evidence.mjs';

const route = new URL('../route.mjs', import.meta.url).pathname;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-telemetry-'));
const home = path.join(tmp, 'trae'); fs.mkdirSync(home);
const now = 1800000000000, minute = 60000, ASTRA = 'gpt-6-astra', SOL = 'gpt-6.1-sol';
const env = { ...process.env, HOME: tmp, RULES_SHARED: tmp, ROUTE_NOW: String(now),
  CODEX_ACCOUNTS: path.join(tmp, 'accounts.json'), QUOTA_CACHE: path.join(tmp, 'cache.json'),
  ROUTE_LOG_FILE: path.join(tmp, 'routes.jsonl'), QUOTA_LOG_FILE: path.join(tmp, 'quota-log.jsonl'),
  ROUTE_RR: path.join(tmp, 'rotation'), ROUTE_LOG: '0', QUOTA_LOG: '0', TRAE_PROBE: '0' };
delete env.ROUTE_SNAPSHOT_FILE;
fs.writeFileSync(env.CODEX_ACCOUNTS, JSON.stringify({ trae: { kind: 'trae', home },
  ttadk: { kind: 'ttadk', home: path.join(tmp, 'ttadk') } }));
const bucket = (used = 0, limit = 58) => ({ used, limit, remaining: limit - used, depleted: used >= limit, resetsAt: now + 12 * 3600000 });
const fixture = () => ({ checkedAt: now, codexAccounts: [
  { name: 'trae', kind: 'trae', home, healthy: true, live: true, seenAt: now,
    models: [ASTRA, SOL], modelIds: { [ASTRA]: 'GPT-6-Astra', [SOL]: 'GPT-6.1-Sol' },
    load: { [SOL]: { percent: 35, t: now } }, windows: [],
    quota: { sampledAt: now, daily: { [ASTRA]: bucket(), [SOL]: bucket(20, 80) } } },
  { name: 'ttadk', kind: 'ttadk', home: path.join(tmp, 'ttadk'), healthy: true, live: true,
    seenAt: now, models: [SOL], windows: [], usage: { used: 10, limit: 100, resetsAt: now + 12 * 3600000 } },
] });
const write = (file, value) => fs.writeFileSync(path.join(home, file), JSON.stringify(value));
const workerEvents = path.join(tmp, 'worker-events.jsonl');
const clear = () => {
  for (const file of ['queue-status.json', 'thread-models.json', 'lane-state.json', 'queue-state.json', 'worker-health.json']) fs.rmSync(path.join(home, file), { force: true });
  fs.rmSync(workerEvents, { force: true });
};
const prepare = setup => {
  clear(); const raw = fixture(); setup?.(raw.codexAccounts[0], raw);
  fs.writeFileSync(env.QUOTA_CACHE, JSON.stringify(raw));
};
const run = args => JSON.parse(execFileSync(process.execPath, [route, 'implement-hard', '--impact', 'service', '--writes', ...args, '--dry', '--json'],
  { env, encoding: 'utf8', maxBuffer: 16 << 20, stdio: ['ignore','pipe','pipe'] }));
let checks = 0;
const check = (label, setup, expected = ASTRA, account = 'trae', args = []) => {
  prepare(setup);
  const o = run(fixtureExclusions(args,tmp,now));
  assert.equal(o.kind, 'launch', label); assert.equal(o.pick.model, expected, label); assert.equal(o.pick.account, account, label);
  assert.ok(o.pick.command); assert.equal(o.needsUserOK.length, 0, label);
  checks++; console.log(`PASS ${label}: ${expected}@${account}`); return o;
};
try {
  const noLoad = check('no load, fresh units, no queue');
  assert.match(noLoad.why.join('\n'), /admission: high-priority yes; load unknown;.*eligible/);
  assert.equal(noLoad.plan.primary.estimate.balance.load, null);
  assert.deepEqual(noLoad.plan.primary.estimate.balance.astraUnitsEvidence, { used: 0, limit: 58 });
  const newer = 'gpt-6.2-astra';
  const upgraded = tr => { tr.models.push(newer); tr.quota.daily[newer] = bucket(1); };
  const excludeAstra = ['--exclude-model', newer];
  const waiting = ({ at = now - minute, span = 120, from = 156, to = 149,
    lowPriority = false, depleted = false, lastAdvanceAt = at, event = {}, model = newer, rollup = {} } = {}) => tr => {
    tr.models = [newer, SOL]; tr.quota.daily[newer] = bucket(depleted ? 58 : 1);
    const thread = 'live-astra-thread', turnId = 'live-astra-turn', since = at - span * minute;
    const first = { modelId:model, turnId, state:'queued', since, at:since, position:from, modelQuotaLowPriority:lowPriority };
    const latest = { ...first, at, position:to, lastAdvanceAt };
    write('queue-status.json', { [thread]: { ...latest, ...traeTurnQueueHistory(latest,{...first,...traeTurnQueueHistory(first)}) } });
    write('lane-state.json', { [newer]: { t:now, state:'ready', position:0, lastProgressAt:now, ...rollup } });
    fs.writeFileSync(workerEvents, JSON.stringify({ id:'live-event', runId:'live-run', t:at, event:'running', account:'trae',
      owner:'fixture-owner', thread, turn:turnId, ...event }) + '\n');
  };
  const astraEstimate = o => o.plan.trace.candidates.find(r => r.candidate.accountId === 'trae' && r.candidate.modelId === newer).estimate;
  const live = check('live Astra 156 -> 149 over two hours overrides a sibling turn ready sample', waiting(), SOL);
  assert.equal(astraEstimate(live).startDelayMin, 149 / (7 / 120));
  prepare(waiting());
  const excluded = run(excludeAstra);
  assert.equal(excluded.pick.model, SOL);
  assert.equal(excluded.exclusions[0].status, 'observed');
  assert.deepEqual(excluded.exclusions[0].liveQueues.map(q => [q.account,q.model,q.thread,q.position,q.ageMin,q.pool]),
    [['trae',newer,'live-astra-thread',149,121,'priority']]);
  assert.match(excluded.why.join('\n'), /thread live-astra-thread, position 149, 121\.0 min queued; estimated remaining 2554\.3 min/);
  prepare(waiting({ depleted:true, lowPriority:true }));
  const low = run(['--exclude-lane', `trae:${newer}`]);
  assert.equal(low.exclusions[0].liveQueues[0].pool,'low-priority');
  assert.equal(low.exclusions[0].liveQueues[0].remainingMin,149 / (7 / 120));

  prepare(waiting({ span:21, from:149, lastAdvanceAt:now - 22 * minute }));
  const stalled = run(excludeAstra);
  assert.equal(stalled.exclusions[0].liveQueues[0].stalled,true);
  assert.match(stalled.why.join('\n'), /position 149, 22\.0 min queued; no queue progress/);
  const recent = check('a live queue without a measured drain is not a stall at exactly twenty minutes',
    waiting({ span:20, from:149, lastAdvanceAt:now - 21 * minute }), newer);
  assert.equal(astraEstimate(recent).startDelayMin,null);
  assert.equal(astraEstimate(recent).stalled,false);
  const rejectUnproved = () => assert.throws(() => run(excludeAstra), error => error.status === 2
    && /EXCLUSION_UNJUSTIFIED/.test(error.stderr));
  prepare(waiting({ span:10, from:60, to:40 }));
  assert.equal(astraEstimate(run([])).startDelayMin,20);
  rejectUnproved();
  for (const [label, options] of [
    ['different priority pool', { lowPriority:true, rollup:{state:'waiting',position:149,drainPerMin:0,lowPriority:true} }],
    ['different model', { model:SOL }],
    ['stale sample', { at:now - 10 * minute - 1 }],
    ['terminal turn', { event:{event:'observed',status:'interrupted'} }],
    ['superseded turn', { event:{turn:'replacement-turn'} }],
    ['different account', { event:{account:'ttadk'} }],
  ]) {
    check(`ignore queue from ${label}`, waiting(options), newer);
    rejectUnproved();
  }
  console.log('PASS observed exclusion includes exact account/model/pool and thread, position, age and remaining wait');
  check('TRAE selects its newest listed Astra with fresh daily units', upgraded, newer);
  const retry = check('quality retry on upgraded Astra advances effort', upgraded, newer, 'trae',
    ['--failures', '1', '--actual', `codex:${ASTRA}:high@trae`]);
  assert.equal(retry.pick.effort, 'xhigh');
  check('unversioned Astra exclusion covers the upgraded TRAE lane', upgraded, SOL, 'trae', ['--exclude-model', 'astra']);
  check('upgraded Astra retains queue evidence across Sol success', tr => {
    upgraded(tr); noteFailure(home, 'stalled', now - minute, newer); noteSuccess(home, SOL, now);
  }, ASTRA);
  const shortQuota = check('one priority unit still admits Astra', tr => { tr.quota.daily[ASTRA] = bucket(57); });
  assert.equal(shortQuota.plan.primary.estimate.headroom.allowed, false);
  assert.equal(shortQuota.plan.primary.estimate.balance.admission.highPriority, true);
  check('Sol retry uses free Astra when no Sol company lane is free', (tr, raw) => {
    write('lane-state.json', { [SOL]: { t: now, state: 'queued', position: 21, drainPerMin: 1 } });
    raw.codexAccounts.find(a=>a.kind==='ttadk').healthy=false;
  }, ASTRA, 'trae',
    ['--failures', '1', '--actual', `codex:${SOL}:xhigh@trae`]);
  check('sibling load cannot stand in for Astra', tr => { tr.load[SOL].percent = 95; });
  check('no load, depleted and no measured start', tr => { tr.quota.daily[ASTRA] = bucket(58); }, SOL);
  check('no load, explicit zero remaining and no measured start', tr => { tr.quota.daily[ASTRA].remaining = 0; }, SOL);
  check('no load, expired units', tr => { tr.quota.daily[ASTRA].resetsAt = now - 1; }, SOL);
  check('no load, stale quota sample and no measured start', tr => { tr.quota.sampledAt = now - 30 * minute - 1; }, SOL, 'ttadk');
  check('no load, missing bucket', tr => { delete tr.quota.daily[ASTRA]; }, SOL);
  check('healthy hub required', tr => { tr.healthy = false; }, SOL, 'ttadk');
  const unhealthy = check('explicit transport permits an unmeasured Astra start even with unhealthy hub evidence', tr => {
    tr.healthy = false; tr.auth = true; tr.transport = true;
  });
  assert.equal(unhealthy.plan.primary.estimate.balance.astraUnitsEvidence, null);
  const unknownHub = check('unknown hub health cannot prove a start from Astra units', tr => {
    delete tr.healthy; tr.auth = true; tr.transport = true;
  });
  assert.equal(unknownHub.plan.primary.estimate.balance.astraUnitsEvidence, null);
  check('priority Astra ignores load above 100%', tr => { tr.load[ASTRA] = { percent: 150, t: now }; });
  check('depleted Astra skips above 100%', tr => { tr.load[ASTRA] = { percent: 101, t: now }; tr.quota.daily[ASTRA] = bucket(58); }, SOL);
  const loaded = check('published Astra load 55', tr => { tr.load[ASTRA] = { percent: 55, t: now }; });
  assert.match(loaded.why.join('\n'), /TRAE gpt-6-astra admission: high-priority yes; load 55%/);
  check('published low-priority load and short-start evidence are compatible', tr => {
    tr.load[ASTRA] = { percent: 55, t: now }; tr.quota.daily[ASTRA] = bucket(58);
    write('lane-state.json', { [ASTRA]: { t: now, position: 0, state: 'ready', lowStart: {t:now,minutes:0} } });
  });
  check('depleted Astra stays eligible with unknown load and no stall', tr => {
    tr.quota.daily[ASTRA] = bucket(58); write('lane-state.json', { [ASTRA]: { t: now, position: 0, state: 'ready' } });
  }, ASTRA);
  for (const state of ['queued', 'waiting']) check(`fresh Astra lane ${state}`, () => {
    write('lane-state.json', { [ASTRA]: { t: now, position: 10, state, drainPerMin: state === 'waiting' ? 0 : 5 } });
  }, state === 'waiting' ? SOL : ASTRA);
  check('unattributed family queue is not lane evidence', () => { write('queue-state.json', { gpt: { t: now, position: 16, drainPerMin: 1, state: 'queued' } }); });
  check('another Astra release cannot stall this Astra', () => {
    write('queue-status.json', { thread: { at: now - minute, modelId: 'gpt-6.2-astra', position: 133, state: 'waiting' } });
    noteFailure(home, 'stalled', now - minute, 'gpt-6.2-astra');
  });
  for (const state of ['queued', 'waiting', 'stalled']) check(`recent Astra turn ${state}`, () => {
    write('thread-models.json', { thread: 'GPT-6-Astra' });
    write('queue-status.json', { thread: { at: now - minute, position: 10, state, turnId: 'fixture' } });
  }, SOL);
  check('recent Sol queue does not veto Astra', () => {
    write('thread-models.json', { thread: SOL }); write('queue-status.json', { thread: { at: now - minute, position: 10, state: 'queued' } });
  });
  check('cleared recent Astra turn', () => {
    write('thread-models.json', { thread: ASTRA }); write('queue-status.json', { thread: { at: now - minute, position: 0, state: 'ready' } });
  });
  check('stale recent queue ignored', () => {
    write('thread-models.json', { thread: ASTRA }); write('queue-status.json', { thread: { at: now - 30 * minute - 1, position: 10, state: 'queued' } });
  });
  for (const why of ['request queue size is exceed', 'stalled 1 min (queued for capacity?)', 'queuing for capacity', 'queues full', 'REQUEST_QUEUE_FULL']) check(`recent health ${why}`, () => {
    noteFailure(home, why, now - minute, 'GPT-6-Astra');
  }, SOL);
  check('an unattributed failure cannot inherit the family record model', () => {
    write('worker-health.json', { pools: { gpt: { model: ASTRA, failures: [{ t: now - minute, why: 'stalled' }] } } });
  });
  check('older Astra failure remains attributed after Sol failure', () => {
    noteFailure(home, 'request queue size is exceed', now - minute, ASTRA);
    noteFailure(home, 'gateway error', now - minute / 2, SOL);
  }, SOL, 'ttadk');
  check('Sol success retains recent Astra queue evidence', () => {
    noteFailure(home, 'request queue size is exceed', now - minute, ASTRA); noteSuccess(home, SOL, now);
  }, SOL);
  check('Astra success clears its queue evidence', () => {
    noteFailure(home, 'request queue size is exceed', now - minute, ASTRA); noteSuccess(home, ASTRA, now);
  });
  check('expired Astra pause still records its recent queue', () => {
    noteFailure(home, 'request queue size is exceed', now - 9 * minute, ASTRA);
    noteFailure(home, 'request queue size is exceed', now - 8 * minute, ASTRA);
    noteFailure(home, 'gateway error', now - minute, SOL);
  }, SOL);
  check('Sol pause reason is not attributed to later Astra failure', () => {
    noteFailure(home, 'request queue size is exceed', now - 9 * minute, SOL);
    noteFailure(home, 'request queue size is exceed', now - 8 * minute, SOL);
    noteFailure(home, 'gateway error', now - minute, ASTRA);
  });
  check('stale health signal ignored', () => { noteFailure(home, 'stalled', now - 30 * minute - 1, ASTRA); });
  check('installation error is not a stall signal', () => { noteFailure(home, 'package installation failed', now - minute, ASTRA); });
  check('corrupt recent queue cannot assert a clear lane', () => { fs.writeFileSync(path.join(home, 'queue-status.json'), '{bad'); }, SOL);
  check('corrupt lane telemetry cannot assert a clear lane', () => { fs.writeFileSync(path.join(home, 'lane-state.json'), '{bad'); }, SOL);
  check('missing load does not exclude a depleted Astra', tr => {
    delete tr.load[SOL]; tr.quota.daily[ASTRA] = bucket(58);
    write('lane-state.json', { [ASTRA]: { t: now, position: 0, state: 'ready' } });
  });
  console.log(`Astra telemetry: ${checks} scenarios passed`);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
