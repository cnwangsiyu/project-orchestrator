#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Task-scoped public receipts and frozen quota data; no live provider state.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireRoute } from '../lib/route-data.mjs';
import { parseTaskSpec } from '../lib/pipeline/taskspec.mjs';
import { routePure } from '../lib/pipeline/index.mjs';
import { liveAttempts, liveAttemptText } from '../lib/pipeline/live-attempt.mjs';
import { enumerateCandidates } from '../lib/pipeline/candidates.mjs';
import { estimateCandidate } from '../lib/pipeline/estimate.mjs';
import { notificationHasWork, turnHasWork } from '../lib/worker-reroute.mjs';

const root = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-attempt-1204-'));
const now = Date.parse('2026-12-04T10:00:00Z'), min = 60000;
const old = 'gpt-6-astra', current = 'gpt-6.2-astra';
const home = path.join(tmp, 'trae'), taskDir = path.join(tmp, 'task');
fs.mkdirSync(home); fs.mkdirSync(taskDir);
const write = (name, value) => fs.writeFileSync(path.join(tmp, name), JSON.stringify(value));
const ledger = (name, rows) => fs.writeFileSync(path.join(tmp, name), rows.map(r => JSON.stringify(r)).join('\n'));
const base = {project:'fixture',name:'stale-attempt',category:'implement-hard',role:'primary',account:'trae',thread:'thread',turn:'turn',t:now-2*min};
const launch = {...base,kind:'launch-model',accepted:true,state:'running',actualStatus:'UNKNOWN',actual:null,requestedModel:old,effectiveModel:old};
const knownLaunch = {...launch,actualStatus:'KNOWN',actual:{accountId:'trae',modelId:old,effort:'xhigh'}};
const cancellation = {...base,t:now-min,kind:'queue-cancellation',cancellationResult:'confirmed-interrupted-no-work'};
const parsed = parseTaskSpec(['implement-hard','--impact','service','--failures','1','--failure-kind','infra','--project','fixture','--name',base.name,'--task-dir',taskDir],{taskId:base.name,requestId:'stale-attempt-fixture',sandboxCeiling:'danger-full-access'});
const env = {...process.env,HOME:tmp,RULES_SHARED:tmp,ROUTE_NOW:String(now),ROUTE_SNAPSHOT_FILE:'',
  QUOTA_CACHE:path.join(tmp,'quota.json'),CODEX_ACCOUNTS:path.join(tmp,'accounts.json'),ROUTE_LOG_FILE:path.join(tmp,'route.jsonl')};
write('accounts.json',{trae:{kind:'trae',home}});
const quota = {checkedAt:now,claude:[],codexAccounts:[{name:'trae',kind:'trae',home,healthy:true,live:true,models:[old,current],
  quota:{sampledAt:now,daily:Object.fromEntries([old,current].map(id=>[id,{used:0,limit:58,remaining:58,resetsAt:now+12*60*min}]))}}]};
write('quota.json',quota);
const acquire = () => acquireRoute(parsed,{env,now,root});
let count=0;
const check = (name, fn) => { fn();count++;console.log('PASS '+name); };
try {
  check('unknown live tuple displays the accepted account and requested model without attesting execution',()=>{
    ledger('route.jsonl',[launch]);ledger('worker-events.jsonl',[]);
    const {task}=acquire();assert.equal(liveAttempts(task).length,1);
    assert.match(liveAttemptText(task,now),/account=trae model=gpt-6-astra/);
    assert.equal(task.previousAttempts[0].actualStatus,'UNKNOWN');
  });
  for(const type of ['cancellation','reroute','retired','interrupted-status','owner-interrupted','saved-reroute']) check(type+' closes an ordinary retry',()=>{
    const reroute={...base,t:now-min,kind:'reroute',depth:1,reason:'queue-too-slow',cancellationResult:'confirmed-interrupted-no-work',
      from:{account:'trae',threadId:'thread',turnId:'turn',workStarted:false}};
    ledger('route.jsonl',[launch,...(type==='cancellation'?[cancellation]:type==='reroute'?[reroute]:[])]);
    ledger('worker-events.jsonl',type==='retired'?[{...base,t:now-min,event:'retired'}]:
      type==='interrupted-status'?[{...base,t:now-min,event:'running',status:'interrupted'}]:
      type==='owner-interrupted'?[{...base,t:now-min,event:'owner-interrupted',status:'interrupted'}]:[]);
    if(type==='saved-reroute')fs.writeFileSync(path.join(taskDir,'reroute.json'),JSON.stringify({...reroute,cancellationEvidenceId:'cancelled-no-work:receipt'}));
    const {task,snapshot}=acquire();assert.equal(liveAttempts(task).length,0);
    assert.equal(routePure(task,snapshot).kind,'launch');
    fs.rmSync(path.join(taskDir,'reroute.json'),{force:true});
  });
  check('confirmed cancellation retains a known execution tuple as cancelled-no-work',()=>{
    ledger('route.jsonl',[knownLaunch,cancellation]);ledger('worker-events.jsonl',[]);
    const {task}=acquire();assert.equal(task.previousAttempts[0].state,'cancelled-no-work');
    assert.equal(task.previousAttempts[0].usefulWork,false);
  });
  check('newest interrupted launch evidence supersedes older task-owned running metadata',()=>{
    fs.writeFileSync(path.join(taskDir,'attempts.json'),JSON.stringify([knownLaunch]));
    ledger('route.jsonl',[knownLaunch,{...knownLaunch,t:now-min,state:'interrupted'}]);
    const {task}=acquire();assert.equal(task.previousAttempts[0].state,'interrupted');
    fs.rmSync(path.join(taskDir,'attempts.json'));
  });
  for(const extra of [{turn:'other'},{account:'peer'},{project:'other'},{name:'other'},{t:now-3*min},
    {t:now+min},{cancellationResult:'unconfirmed'}]) check('unmatched/unconfirmed receipt cannot close a live attempt '+JSON.stringify(extra),()=>{
    ledger('route.jsonl',[launch,{...cancellation,...extra}]);ledger('worker-events.jsonl',[]);
    assert.equal(liveAttempts(acquire().task).length,1);
  });
  check('a cancellation for an older turn does not close a later turn on the same thread',()=>{
    ledger('route.jsonl',[launch,cancellation,{...launch,t:now,turn:'new-turn'}]);
    assert.equal(liveAttempts(acquire().task)[0].turn,'new-turn');
  });
  for(const drain of [null,0,1])check('fresh low-priority queue overrides ready/priority fallback with drain '+drain,()=>{
    // Low-priority queue evidence applies after priority quota is exhausted.
    const priority=structuredClone(quota.codexAccounts[0].quota.daily[old]);
    quota.codexAccounts[0].quota.daily[old]={...priority,used:priority.limit,remaining:0,depleted:true};write('quota.json',quota);
    ledger('route.jsonl',[]);ledger('worker-events.jsonl',[]);
    fs.writeFileSync(path.join(home,'lane-state.json'),JSON.stringify({[old]:{t:now,state:'ready',position:0,lastProgressAt:now,
      lowQueue:{t:now,position:780,drainPerMin:drain}}}));
    const {task,snapshot}=acquire();
    const c=enumerateCandidates(task,snapshot).candidates.find(c=>c.modelId===old);
    const e=estimateCandidate(task,snapshot,c);assert.equal(e.balance.admission.highPriority,false);
    assert.equal(e.balance.admission.allowed,false);assert.notEqual(e.startDelayMin,0);
    assert.equal(e.stalled,drain===0);
    if(drain===null)assert.equal(e.balance.admission.startUnconfirmed,true);
    if(drain===1)assert.equal(e.startDelayMin,780);
    quota.codexAccounts[0].quota.daily[old]=priority;write('quota.json',quota);
  });
  check('numeric exhaustion selects the low-priority mode even without a depleted flag',()=>{
    quota.codexAccounts[0].quota.daily[old]={used:58,limit:58,remaining:0,resetsAt:now+12*60*min};write('quota.json',quota);
    assert.equal(acquire().snapshot.lanes.find(l=>l.modelId===old).mode,'low-priority');
  });
  check('ready/metadata events are not work; output and tool activity protect active turns',()=>{
    for(const m of [{method:'queue/status',params:{state:'ready'}},{method:'item/status/updated',params:{}},
      {method:'item/started',params:{item:{type:'userMessage'}}}])assert.ok(!notificationHasWork(m));
    for(const m of [{method:'item/agentMessage/delta',params:{delta:'working'}},
      {method:'item/started',params:{item:{type:'commandExecution'}}},
      {method:'item/tool/call',id:1,params:{}}])assert.ok(notificationHasWork(m));
    assert.equal(turnHasWork({items:[{id:'metadata'}]}),false);
  });
  console.log(`PASS ${count} stale-attempt-1204 scenarios`);
} finally { fs.rmSync(tmp,{recursive:true,force:true}); }
