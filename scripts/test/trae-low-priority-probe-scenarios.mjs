import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { lowPriorityProbeScheduler, probeLowPriorityModel, readLowPriorityProbe } from '../lib/trae-low-priority-probe.mjs';
import { tryHubDrain } from '../lib/hub-admission.mjs';
import { openHubProbeSession } from '../lib/hub-state.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(),'low-priority-probe-test-'));
const model = 'gpt-6.2-sol', min = 60_000;
let t = Date.parse('2026-12-04T18:00Z'), now = () => t;
const resetsAt = t + 120 * min;
const file = path.join(home,'low-priority-probes',`${model}.json`);
const ledger = () => JSON.parse(fs.readFileSync(file,'utf8'));
const hub = 'ws://127.0.0.1:1';
const options = {home,hub,model,resetsAt,now,timeoutMs:30,admissionHome:home};
const requests = [];
let phase = 'instant', status, unconfirmed = false, submitted;
const transport = async (_hub,observe) => {
  const emit = (method, params) => observe({method,params:{threadId:'thread',turnId:'turn',...params}});
  status = 'inProgress';
  return {
    close() {},
    async call(method,params) {
      requests.push({method,params});
      if (method === 'thread/start') {
        assert.equal(params.ephemeral,true);
        assert.equal(params.sandbox,'read-only');
        assert.equal(params.approvalPolicy,'never');
        return {thread:{id:'thread'}};
      }
      if (method === 'turn/start') {
        submitted?.();
        if (phase === 'instant') {
          t += 1000;
          emit('item/started',{threadId:'other',item:{type:'agentMessage'}});
          t += 4000;
          emit('item/agentMessage/delta',{delta:'OK'});
          status = 'completed';
          emit('turn/completed',{turn:{id:'turn',status}});
        } else {
          emit('queue/status',{position:120,state:'waiting',modelQuotaLowPriority:true});
          t += min;
          emit('queue/status',{position:phase === 'flat' ? 120 : 100,state:'queued',modelQuotaLowPriority:true});
        }
        return {turn:{id:'turn'}};
      }
      if (method === 'turn/interrupt') {
        assert.deepEqual(params,{threadId:'thread',turnId:'turn'});
        status = unconfirmed ? 'inProgress' : 'interrupted';
      }
      if (method === 'thread/read') return {thread:{turns:[{id:'turn',status}]}};
    },
  };
};
const run = extra => probeLowPriorityModel({...options,connect:transport,...extra});
const turnRequests = () => requests.filter(r=>r.method === 'turn/start');

try {
  const release = tryHubDrain(home, hub, 1000);
  try {
    await run();
    assert.equal(turnRequests().length, 0);
    assert.equal(ledger().pending, undefined);
    assert.equal(ledger().tiny, undefined, 'draining does not consume a probe cadence');
  } finally { release(); }
  await run();
  assert.equal(turnRequests()[0].params.effort,'low');
  assert.deepEqual(readLowPriorityProbe(home,model,resetsAt,t),
    {state:'started',startMs:5000,sawQueue:false,position:null,drainPerMin:null,resetsAt,kind:'tiny',t});
  assert.equal(readLowPriorityProbe(home,model,resetsAt,t+10*min+1),null);
  assert.equal(readLowPriorityProbe(home,model,resetsAt+min,t),null);

  phase = 'flat';
  const entered = new Promise(resolve=>{submitted = resolve;});
  const first = run();
  await entered;
  await run({connect:()=>{throw Error('duplicate probe connected');}});
  await first;
  submitted = null;
  assert.equal(turnRequests().length,2);
  assert.equal(turnRequests()[1].params.effort,'medium');
  assert.ok(turnRequests()[1].params.input[0].text.length > 85_000);
  assert.equal(ledger().large.outcome,'queued-timeout');
  assert.deepEqual(readLowPriorityProbe(home,model,resetsAt,t),
    {state:'queued',position:120,drainPerMin:0,resetsAt,kind:'large',t});
  assert.equal(ledger().pending,undefined);
  await run();
  assert.equal(turnRequests().length,2,'neither cadence is due');

  t += 10 * min;
  phase = 'moving';
  unconfirmed = true;
  await run();
  assert.equal(turnRequests()[2].params.effort,'low');
  assert.equal(ledger().tiny.sample.drainPerMin,20);
  assert.equal(ledger().tiny.outcome,'queued-timeout-settlement-unconfirmed');
  t += 31 * min;
  await run();
  assert.equal(turnRequests().length,3,'unconfirmed interruption fences the next turn');
  unconfirmed = false;
  phase = 'instant';
  await run({connect:async (...args) => {
    const session = await transport(...args);
    status = 'interrupted';
    return session;
  }});
  assert.equal(turnRequests()[3].params.effort,'medium');

  const events = [];
  const scheduler = lowPriorityProbeScheduler({home,now,readQuota:async ()=>{
    events.push('quota');
    return {sampledAt:t,models:[{model,resetsAt},{model:'expired',resetsAt:t}]};
  },run:({model,signal})=>{
    events.push(model);
    return new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
  }});
  scheduler.tick(); scheduler.tick();
  await delay(0);
  scheduler.tick();
  await delay(0);
  assert.deepEqual(events,['quota',model]);
  await scheduler.stop();
  scheduler.tick();
  assert.deepEqual(events,['quota',model]);
  const originalWebSocket = globalThis.WebSocket, wire = [], observed = [];
  class Socket extends EventTarget {
    constructor(url) {
      super();
      assert.equal(url.hostname,'127.0.0.1');
      queueMicrotask(()=>this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const row = JSON.parse(raw);
      wire.push(row);
      if (row.method === 'initialize' || row.method === 'thread/read')
        queueMicrotask(()=>this.emit({id:row.id,result:{}}));
      if (row.method === 'thread/read') queueMicrotask(()=>{
        this.emit({method:'queue/status',params:{position:2}});
        this.emit({id:'tool',method:'item/tool/call'});
      });
    }
    emit(row) { this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(row)})); }
    close() { this.dispatchEvent(new Event('close')); }
  }
  globalThis.WebSocket = Socket;
  try {
    await assert.rejects(openHubProbeSession('ws://example.com',()=>{}),/must be local/);
    const session = await openHubProbeSession('ws://127.0.0.1',row=>observed.push(row));
    await session.call('thread/read',{});
    assert.deepEqual(observed,[{method:'queue/status',params:{position:2}}]);
    assert.deepEqual(wire.map(r=>r.method ?? r.error.code),['initialize','initialized','thread/read',-32601]);
    session.close();
  } finally { globalThis.WebSocket = originalWebSocket; }
  console.log('PASS TRAE probe cadence, exclusive claim, read-only request, queue drain, interruption and replay fence');
} finally {
  fs.rmSync(home,{recursive:true,force:true});
}
