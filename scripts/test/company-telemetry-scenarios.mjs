#!/usr/bin/env node
// Synthetic telemetry and the real quota/worker entry points with provider I/O stubbed. No live accounts or requests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { BALANCE, parseTraeModels, readTraeModels, freshLoad, freshQueue, readQueueState, writeQueueState,
  companySnapshot, readQuotaHistory, freshTraeQuota, hasTraeDailyQuota, balanceFactors } from '../lib/company-load.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'company-telemetry-'));
// Isolate the shared state: the worker CLI below must never write fixture events into the real owner inbox.
process.env.RULES_SHARED = path.join(tmp, 'shared'); fs.mkdirSync(process.env.RULES_SHARED, { recursive: true });
process.env.PERSONAL_FALLBACK_FILE = path.join(tmp, 'fallback-off.json');
fs.writeFileSync(process.env.PERSONAL_FALLBACK_FILE, '{"enabled":false}');
const now = Date.now(), min = 60000, SOL = 'gpt-6.1-sol';
const catalog = { models: [{ id: 'GPT-6.1-Sol', _meta: { trae: { load: { percent: 35 } } }, message: 'discard-me' },
  { slug: 'DeepSeek-V4.1-Flash', _meta: { trae: { load: { percent: '59' } } } },
  { id: 'bad/id', _meta: { trae: { load: { percent: 20 } } } },
  { id: 'GPT-6.2-Sol', _meta: { trae: { load: { percent: 110 } } } },
  { id: 'GPT-6-Astra', _meta: { trae: { load: { percent: 330 } } } },
  { id: 'GPT-6.1-Terra', _meta: { trae: { load: { percent: null } } } }] };
const exec = childProcess.execFileSync, spawn = childProcess.spawnSync;
try {
  const parsed = parseTraeModels(catalog, now);
  assert.equal(parsed.load[SOL].percent, 35);
  assert.equal(parsed.load['deepseek-v4.1-flash'].percent, 59);
  assert.equal(parsed.load['gpt-6.2-sol'].percent, 110);
  assert.equal(parsed.load['gpt-6-astra'].percent, 330);
  assert.equal(parsed.load['gpt-6.1-terra'], undefined);
  assert.equal(parsed.modelIds['bad/id'], undefined);
  let invocation;
  const read = readTraeModels('fixture-cli', (...args) => { invocation = args; return JSON.stringify(catalog); });
  assert.equal(read.load[SOL].percent, 35);
  assert.deepEqual(invocation.slice(0, 2), ['fixture-cli', ['models', '--json']]);
  assert.equal(invocation[2].timeout, 30000);
  assert.deepEqual(readTraeModels('fixture-cli', () => { throw Error('discard-me'); }), { modelIds: {}, load: {}, error: 'TRAE models/load read failed (query error)' });
  assert.deepEqual(readTraeModels('fixture-cli', () => 'malformed'), { modelIds: {}, load: {}, error: 'TRAE models/load read failed (query error)' });
  assert.deepEqual(freshLoad({ [SOL]: { percent: 99, t: now - 31 * min } }, now), {});
  assert.deepEqual(freshLoad({ [SOL]: { percent: 99, t: now + min } }, now), {});
  assert.equal(freshLoad({ [SOL]: { percent: 0, t: now - 30 * min } }, now)[SOL].percent, 0);
  assert.deepEqual(freshQueue({ gpt: { t: now - 31 * min, position: 999 } }, now), {});
  const bucket = { used: 100, limit: 100, depleted: true, resetsAt: now - 1 };
  const quota = { sampledAt: now, daily: { expired: bucket, boundary: { ...bucket, resetsAt: now },
    active: { ...bucket, resetsAt: now + 1 }, unknown: { ...bucket, resetsAt: null } }, weekly: bucket };
  const current = freshTraeQuota(quota, now);
  assert.equal(current.daily.expired, null); assert.equal(current.daily.boundary, null); assert.equal(current.weekly, null);
  assert.equal(current.daily.active, quota.daily.active); assert.equal(current.daily.unknown, quota.daily.unknown);
  assert.ok(Object.hasOwn(current.daily, 'expired')); assert.equal(quota.daily.expired, bucket);
  const longLived = { sampledAt: now, daily: { [SOL]: { used: 20, limit: 80, depleted: false, resetsAt: now + 72 * 60 * min } } };
  assert.ok(hasTraeDailyQuota({ ...longLived, sampledAt: now - 30 * min }, now));
  for (const sampledAt of [null, undefined, now + 1, now - 30 * min - 1, now - 48 * 60 * min]) {
    const old = { ...longLived, sampledAt }, fresh = freshTraeQuota(old, now);
    assert.equal(fresh.daily[SOL], null); assert.ok(Object.hasOwn(fresh.daily, SOL));
    assert.equal(hasTraeDailyQuota(old, now), false);
    for (const model of [SOL, 'gpt-5.5']) {
      const factors = balanceFactors({ trae: { quota: old }, model, category: 'lookup', stakes: 'normal', allowBucketFree: true, now });
      assert.equal(factors.bucketFree, false); assert.equal(factors.reserveOK, false); assert.equal(factors.eligible, false);
    }
  }
  assert.equal(freshTraeQuota(longLived, now).daily[SOL], longLived.daily[SOL]);

  const queueFile = path.join(tmp, 'queue-state.json');
  const event = { t: now, position: 3100, state: 'queued', lowPriority: true, message: 'discard-me' };
  assert.equal(writeQueueState(tmp, 'gpt', event, now), 0);
  let saved = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
  assert.equal(saved.gpt.high.position, 3100);
  assert.equal(saved.gpt.lowPriority, true);
  assert.equal(saved.gpt.message, undefined);
  assert.ok(writeQueueState(tmp, 'deepseek', event, now + 1) > 0); // shared throttle across families
  assert.equal(JSON.parse(fs.readFileSync(queueFile, 'utf8')).deepseek, undefined);
  fs.utimesSync(queueFile, new Date(now - 2 * min), new Date(now - 2 * min));
  assert.equal(writeQueueState(tmp, 'gpt', { t: now, state: 'ready', position: null, lowPriority: false }, now), 0);
  saved = readQueueState(tmp, now);
  assert.equal(saved.gpt.position, null);
  assert.equal(saved.gpt.high.position, 3100); // ready cannot hide recent congestion
  fs.utimesSync(queueFile, new Date(now - 2 * min), new Date(now - 2 * min));
  assert.equal(writeQueueState(tmp, 'deepseek', { t: now, position: 4, state: 'waiting', lowPriority: false }, now), 0);
  assert.deepEqual(Object.keys(readQueueState(tmp, now)).sort(), ['deepseek', 'gpt']);
  assert.equal(readQueueState(tmp, now + 31 * min).gpt, undefined);
  assert.ok(!fs.readdirSync(tmp).some((s) => s.endsWith('.lock') || /\.\d+$/.test(s)));
  const snap = companySnapshot([{ kind: 'ttadk', name: 'ttadk', usage: { used: 10, limit: 100, resetsAt: now + min, raw: 'discard-me' } },
    { kind: 'trae', name: 'trae', home: tmp, load: parsed.load,
      quota: { sampledAt: now, daily: { [SOL]: { used: 20, limit: 80, depleted: false, resetsAt: now + min, raw: 'discard-me' } }, weekly: { used: 5, limit: 300 } } }], now);
  assert.deepEqual(snap.ttadk, { name: 'ttadk', used: 10, limit: 100, resetsAt: now + min });
  assert.equal(snap.trae.daily[SOL].used, 20);
  assert.equal(snap.trae.sampledAt, now);
  assert.equal(snap.trae.weekly.limit, 300);
  assert.equal(snap.trae.load[SOL].percent, 35);
  assert.equal(snap.trae.queue.gpt.high.position, 3100);
  assert.ok(!JSON.stringify(snap).includes('discard-me'));
  console.log('ok   telemetry parsing, atomic shared throttle, family isolation, freshness and safe fields');

  // Exercise readState's real refresh/cache/log path. Only a synthetic TRAE profile exists; every subprocess is stubbed.
  const profiles = path.join(tmp, 'accounts.json'), cache = path.join(tmp, 'quota.json'), log = path.join(tmp, 'quota-log.jsonl');
  fs.writeFileSync(profiles, JSON.stringify({ trae: { kind: 'trae', home: tmp, hub: 'ws://127.0.0.1:1', bin: process.execPath, models: [SOL] } }));
  Object.assign(process.env, { CODEX_ACCOUNTS: profiles, QUOTA_CACHE: cache, QUOTA_LOG_FILE: log, QUOTA_LOG: '1', TRAE_PROBE: '0' });
  let catalogs = 0;
  childProcess.spawnSync = (bin, args, options) => bin === process.execPath && args.join(' ') === 'login status'
    ? { status: 0, stdout: 'Logged in\n', stderr: '' } : spawn(bin, args, options);
  childProcess.execFileSync = (bin, args) => {
    if (path.basename(bin) === 'claude') return 'Current week (all models): 10% used\n';
    if (bin === '/bin/sh') return 'Logged in\n';
    if (bin === 'lsof') return '';
    if (args[0] === 'models') { catalogs++; return JSON.stringify(catalog); }
    if (args.includes('usage')) return JSON.stringify({ dailyUsage: [{ quotaKey: 'sol', quotaUsed: '20', quotaLimit: '80',
      quotaRemaining: '60', isDepleted: false, resetTime: Math.floor(now / 1000) + 3600 }], modelQuotas: { [SOL]: 'sol' },
      usage: { quota_remaining: 295, quota_limit: 300 } });
    if (args.includes('list')) return '';
    throw Error('unexpected subprocess in telemetry fixture');
  };
  syncBuiltinESMExports();
  const { readState, analyze } = await import('../lib/state.mjs');
  const data = readState({ fresh: true });
  assert.equal(data.codexAccounts[0].healthy, true);
  assert.equal(catalogs, 1);
  assert.equal(analyze(data).codex.trae.load[SOL].percent, 35);
  const sampledAt = data.codexAccounts[0].quota.sampledAt;
  assert.ok(sampledAt >= now && sampledAt <= Date.now());
  const staleData = structuredClone(data);
  staleData.codexAccounts[0].quota.sampledAt = now - 31 * min;
  assert.equal(analyze(staleData).codex.trae.quota.daily[SOL], null);
  assert.equal(analyze(staleData).codex.trae.usable, true); // stale telemetry never pauses the account
  const records = readQuotaHistory(log);
  assert.equal(records.length, 1);
  assert.equal(records[0].trae.daily[SOL].used, 20);
  assert.equal(records[0].trae.sampledAt, sampledAt);
  assert.equal(records[0].trae.weekly.limit, 300);
  assert.equal(records[0].trae.queue.gpt.high.position, 3100);
  assert.equal(records[0].trae.load[SOL].percent, 35);
  assert.equal(readState().codexAccounts[0].quota.sampledAt, sampledAt);
  assert.equal(catalogs, 1); // cache does not issue a new load query or log a refresh
  assert.equal(readQuotaHistory(log).length, 1);
  readState({ fresh: true });
  assert.equal(readQuotaHistory(log).length, 2);
  childProcess.execFileSync = exec; childProcess.spawnSync = spawn; syncBuiltinESMExports();
  const env = { ...process.env, QUOTA_LOG: '0', TRAE_PROBE: '0' };
  const shown = exec(process.execPath, [path.join(root, 'quota.mjs')], { env, encoding: 'utf8' });
  assert.match(shown, /gpt-6.1-sol load 35%/);
  assert.match(shown, /gpt-6.2-sol load 110%/);
  assert.match(shown, /gpt-6-astra load 330%/);
  assert.match(shown, /gpt queue \? \(ready/);
  const shownJson = JSON.parse(exec(process.execPath, [path.join(root, 'quota.mjs'), '--json'], { env, encoding: 'utf8' }));
  assert.equal(shownJson.trae.queue.gpt.high.position, 3100);
  console.log('ok   real quota refresh, cached reads, append-only snapshots and text/JSON display');

  // Real worker CLI/follow path, replacing only its WebSocket transport; no hub or provider is contacted.
  const workerHome = path.join(tmp, 'worker'); fs.mkdirSync(workerHome);
  fs.writeFileSync(profiles, JSON.stringify({ trae: { kind: 'trae', home: workerHome, hub: 'ws://127.0.0.1:1' } }));
  fs.writeFileSync(path.join(workerHome, 'thread-models.json'), JSON.stringify({ fixture: 'GPT-6.1-Sol' }));
  const transport = path.join(tmp, 'transport.mjs');
  fs.writeFileSync(transport, `
import fs from 'node:fs';
const thread = process.env.FIXTURE_QUEUE_THREAD || 'fixture';
globalThis.WebSocket = class {
  constructor() { setImmediate(() => this.onopen()); }
  close() {}
  send(raw) {
    const m = JSON.parse(raw);
    if (m.id == null) return;
    setImmediate(() => {
      const result = m.method === 'thread/read' ? {thread:{turns:[{id:'turn',status:'inProgress'}]}} : {};
      this.onmessage({data:JSON.stringify({id:m.id,result})});
      if (m.method === 'thread/read') setTimeout(() => {
        const notify = (params) => this.onmessage({data:JSON.stringify({method:'queue/status',params})});
        notify({threadId:'another-thread',state:'queued',position:9999});
        notify({state:'queued',position:8888});
        notify({threadId:thread,turnId:'other-turn',state:'queued',position:7777});
        const base = Date.now(); let clock = base; Date.now = () => clock;
        const events = JSON.parse(process.env.FIXTURE_QUEUE_EVENTS || '[[0,"waiting",42]]');
        for (const [offset, state, position] of events) {
          clock = base + offset;
          notify({threadId:thread,turnId:'turn',state,position,modelQuotaLowPriority:true,message:'discard-me'});
        }
        if (process.env.FIXTURE_QUEUE_RECEIPT) fs.copyFileSync(process.env.FIXTURE_QUEUE_FILE, process.env.FIXTURE_QUEUE_RECEIPT);
        this.onmessage({data:JSON.stringify({method:'turn/completed',params:{threadId:thread,turnId:'turn',turn:{id:'turn',status:'completed',items:[{type:'agentMessage',text:'done'}]}}})});
      }, 10);
    });
  }
};
`);
  const output = exec(process.execPath, ['--import', transport, path.join(root, 'codex-worker.mjs'), '--account', 'trae', 'wait', '--thread', 'fixture'],
    { env, encoding: 'utf8', timeout: 5000 });
  assert.match(output, /queued: position 42/);
  assert.ok(!/9999|8888|7777/.test(output));
  const recorded = JSON.parse(fs.readFileSync(path.join(workerHome, 'queue-state.json'), 'utf8'));
  assert.equal(recorded.gpt.position, 42);
  assert.equal(recorded.gpt.lowPriority, true);
  assert.equal(recorded.gpt.message, undefined);
  assert.equal(recorded.gpt.high, undefined);
  console.log('ok   real worker follow records only its own queue/status against the remembered model family');
  let queueCase = 0;
  for (const [events, positions] of [
    [[[0, 'queued', 1000], [61000, 'queued', 950], [122000, 'queued', 900], [183000, 'queued', 850]], [1000, 900]],
    [[[0, 'queued', 1000], [1000, 'waiting', 1000], [61000, 'waiting', 1000]], [1000, 1000]],
    [[[0, 'queued', 1000], [1000, 'queued', 500], [59000, 'queued', 400], [60000, 'queued', 300]], [1000, 300]],
    [[[0, 'queued', 1000], [1000, 'ready', 0], [2000, 'waiting', 900], [61000, 'waiting', 900]], [1000, 900]],
  ]) {
    const thread = `queue-fixture-${++queueCase}`;
    fs.writeFileSync(path.join(workerHome, 'thread-models.json'), JSON.stringify({ [thread]: 'GPT-6.1-Sol' }));
    const queueReceipt = path.join(tmp, `queue-${queueCase}.json`);
    const followed = exec(process.execPath, ['--import', transport, path.join(root, 'codex-worker.mjs'), '--account', 'trae',
      'wait', '--thread', thread], { env: { ...env, FIXTURE_QUEUE_THREAD: thread, FIXTURE_QUEUE_EVENTS: JSON.stringify(events),
        FIXTURE_QUEUE_FILE: path.join(workerHome, 'queue-status.json'), FIXTURE_QUEUE_RECEIPT: queueReceipt }, encoding: 'utf8', timeout: 5000 });
    assert.deepEqual([...followed.matchAll(/queued: position (\d+)/g)].map((m) => Number(m[1])), positions);
    assert.equal(JSON.parse(fs.readFileSync(queueReceipt, 'utf8'))[thread].position, events.at(-1)[2]);
    const terminal = JSON.parse(fs.readFileSync(path.join(workerHome, 'queue-status.json'), 'utf8'))[thread];
    assert.equal(terminal.state, 'ready'); assert.equal(terminal.position, undefined);
  }
  console.log('ok   real worker queue printing: cumulative 10% moves, pending state changes, minute throttle and ready/requeue');
  // Optimistic-launch patience (addendum, 2026-11-13 night): a measured drain predicts a start later than the deadline
  // passed by route.mjs, so the worker interrupts its queued turn, prints the re-route line and exits 7. No turn/completed
  // is sent: the point is the clean stop, not a finished turn.
  const patienceTransport = path.join(tmp, 'patience-transport.mjs');
  let patienceCase = 0;
  const freshPatienceThread = () => {
    const thread = `patience-fixture-${++patienceCase}`;
    fs.writeFileSync(path.join(workerHome, 'thread-models.json'), JSON.stringify({ [thread]: 'GPT-6.1-Sol' }));
    return thread;
  };
  fs.writeFileSync(patienceTransport, `
import fs from 'node:fs';
const thread = process.env.FIXTURE_PATIENCE_THREAD;
globalThis.WebSocket = class {
  constructor() { setImmediate(() => this.onopen()); }
  close() {}
  send(raw) {
    const m = JSON.parse(raw);
    if (m.id == null) return;
    if (m.method === 'turn/interrupt') {
      fs.appendFileSync(process.env.FIXTURE_INTERRUPT_LOG, JSON.stringify(m.params)+'\\n');
      if (process.env.FIXTURE_INTERRUPT_MODE === 'silent') return;
      if (process.env.FIXTURE_INTERRUPT_MODE === 'close') { setTimeout(() => this.onclose(), 50); return; }
      setTimeout(() => this.onmessage({data:JSON.stringify({id:m.id,
        ...(process.env.FIXTURE_INTERRUPT_MODE === 'error' ? {error:{code:-1,message:'fixture cancel failure'}} : {result:{}})})}), 50);
      return;
    }
    setImmediate(() => {
      this.onmessage({data:JSON.stringify({id:m.id,result:{thread:{turns:[{id:'turn',status:'inProgress'}]}}})});
      if (m.method !== 'thread/read') return;
      setTimeout(() => {
        const notify = (params) => this.onmessage({data:JSON.stringify({method:'queue/status',params})});
        const base = Date.now(); let clock = base; Date.now = () => clock;
        for (const [offset, state, position] of JSON.parse(process.env.FIXTURE_QUEUE_EVENTS || '[]')) {
          clock = base + offset;
          notify({threadId:thread,turnId:'turn',state,position});
        }
        if (process.env.FIXTURE_COMPLETE) setTimeout(()=>this.onmessage({data:JSON.stringify({method:'turn/completed',
          params:{threadId:thread,turnId:'turn',turn:{id:'turn',status:'completed',items:[{type:'agentMessage',text:'done'}]}}})}),Number(process.env.FIXTURE_COMPLETE_DELAY||0));
      }, 10);
    });
  }
};
`);
  let tooSlow;
  const interruptLog = path.join(tmp, 'interrupt-log.jsonl');
  const slowThread = freshPatienceThread();
  try {
    tooSlow = exec(process.execPath, ['--import', patienceTransport, path.join(root, 'codex-worker.mjs'), '--account', 'trae',
      'wait', '--thread', slowThread, '--queue-patience-min', '5', '--alt', 'route.mjs --exclude-model gpt-6-astra'],
    { env: { ...env, FIXTURE_PATIENCE_THREAD: slowThread, FIXTURE_INTERRUPT_LOG: interruptLog,
      FIXTURE_QUEUE_EVENTS: JSON.stringify([[0, 'queued', 100], [300000, 'queued', 90], [360000, 'queued', 89], [420000, 'queued', 88]]) }, encoding: 'utf8', timeout: 5000 });
  } catch (e) { tooSlow = e; }
  assert.equal(tooSlow.status, 7);
  assert.match(tooSlow.stdout, /queue-too-slow: position 90, drain 2\.0\/min, elapsed wait 5\.0 min >= patience 5 — re-route: route\.mjs --exclude-model gpt-6-astra/);
  assert.equal(tooSlow.stdout.match(/queue-too-slow:/g)?.length, 1);
  assert.ok(!/turn completed|final:/.test(tooSlow.stdout), 'completion during cancellation cannot change the exit');
  assert.deepEqual(fs.readFileSync(interruptLog, 'utf8').trim().split('\n').map(JSON.parse), [{threadId:slowThread,turnId:'turn'}]);
  for (const mode of ['silent', 'error', 'close']) {
    fs.writeFileSync(interruptLog, '');
    const started = performance.now();
    let result; const cancelThread = freshPatienceThread();
    try { const stdout=exec(process.execPath, ['--import', patienceTransport, path.join(root, 'codex-worker.mjs'), '--account', 'trae',
      'wait', '--thread', cancelThread, '--queue-patience-min', '30', '--alt', 'schedule TTADK at its reset'],
    {env:{...env, FIXTURE_PATIENCE_THREAD:cancelThread, FIXTURE_INTERRUPT_LOG:interruptLog, FIXTURE_INTERRUPT_MODE:mode,FIXTURE_COMPLETE:'1',FIXTURE_COMPLETE_DELAY:'3500',
      FIXTURE_QUEUE_EVENTS:JSON.stringify([[0,'queued',887],[300000,'queued',879],[360000,'queued',875],[420000,'queued',872]])},
      encoding:'utf8',timeout:12000}); result={status:0,stdout,stderr:''}; } catch (e) { result = e; }
    assert.equal(result?.status??0, mode==='close'?7:0, mode);
    assert.ok(performance.now() - started < 11000, `${mode}: wrapper follows the retained source through completion without manual interruption`);
    assert.equal(result.stdout.match(/queue-too-slow:/g)?.length, 1, mode);
    if(mode==='close')assert.ok(result.stderr.includes(`Source trae/${cancelThread}/turn may still be running without its follower`),'disconnect names the retained source in its loud recovery alert');
    else assert.match(result.stdout, /turn completed/,'an unknown cancellation keeps the source followed until completion');
    assert.equal(fs.readFileSync(interruptLog,'utf8').trim().split('\n').length,1, mode);
  }
  fs.writeFileSync(interruptLog,'');
  let rapid; const rapidThread = freshPatienceThread();
  try { exec(process.execPath,['--import',patienceTransport,path.join(root,'codex-worker.mjs'),'--account','trae',
    'wait','--thread',rapidThread,'--queue-patience-min','30'],{env:{...env,FIXTURE_PATIENCE_THREAD:rapidThread,FIXTURE_INTERRUPT_LOG:interruptLog,
      FIXTURE_QUEUE_EVENTS:JSON.stringify(Array.from({length:301},(_,i)=>[i*1000,'queued',887-i/15]))},encoding:'utf8',timeout:5000});
  } catch(e) { rapid=e; }
  assert.equal(rapid?.status,7,'frequent status notifications retain enough history to estimate drain');
  assert.equal(rapid.stdout.match(/queue-too-slow:/g)?.length,1);
  // A rising or stalled queue has no usable drain: the worker keeps waiting instead of inventing a prediction.
  // End the synthetic turn explicitly: the referenced idle guard now keeps a quiet follower alive.
  fs.writeFileSync(interruptLog, '');
  const risingThread = freshPatienceThread();
  const stillQueued = exec(process.execPath, ['--import', patienceTransport, path.join(root, 'codex-worker.mjs'), '--account', 'trae',
    'wait', '--thread', risingThread, '--queue-patience-min', '5', '--alt', 'route.mjs --exclude-model gpt-6-astra'],
  { env: { ...env, FIXTURE_PATIENCE_THREAD: risingThread, FIXTURE_INTERRUPT_LOG: interruptLog, FIXTURE_COMPLETE: '1',
    FIXTURE_QUEUE_EVENTS: JSON.stringify([[0, 'queued', 90], [120000, 'queued', 100]]) }, encoding: 'utf8', timeout: 5000 });
  assert.ok(!/queue-too-slow/.test(stillQueued));
  assert.match(stillQueued, /turn completed/); assert.equal(fs.readFileSync(interruptLog, 'utf8'), '');
  console.log('ok   real worker patience: measured drain past the deadline interrupts and exits 7; stalled/rising queues wait');
  console.log('\nall pass');
} finally {
  childProcess.execFileSync = exec; syncBuiltinESMExports();
  fs.rmSync(tmp, { recursive: true, force: true });
}
