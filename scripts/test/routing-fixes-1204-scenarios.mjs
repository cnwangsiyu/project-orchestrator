#!/usr/bin/env node
import { reviewFlags } from './helpers/review-intent.mjs';
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Frozen public quota/queue fixtures; no provider calls, login data or live writes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createSnapshot, createTaskSpec, routePure, validatePlan, renderPlan } from '../lib/pipeline/index.mjs';
import { normalizeTraeDaily } from '../lib/trae-quota-aliases.mjs';
import { candidateAudit, queueAuditRecord } from '../lib/route-audit.mjs';
import { queueOptions, queueOptionPlan } from '../lib/queue-decision.mjs';
import { companyCannotServeApprovalRef, companyUnavailableQueueGrant } from '../lib/pipeline/personal-fallback.mjs';

const root = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'routing-fixes-1204-')));
const now = Date.parse('2026-12-04T06:10:30Z'), min = 60000, reset = now + 12 * 60 * min;
const sol = 'gpt-6.2-sol', oldSol = 'gpt-6.1-sol', astra = 'gpt-6.2-astra', oldAstra = 'gpt-6-astra';
const flash = 'deepseek-v4.1-flash', old = 'gpt-5.6-sol', terra = 'gpt-5.6-terra';
const ids = [sol, oldSol, astra, oldAstra, old, terra, flash], efforts = ['medium','high','xhigh','max'];
const policy = JSON.parse(fs.readFileSync(path.join(root, 'references/personal-fallback.json')));
const spec = extra => createTaskSpec({ category:'implement', impact:'service', project:'fixture', taskId:'routing-fixes', requestId:'routing-fixes', sandboxCeiling:'danger-full-access', ...extra, flags: reviewFlags(extra?.category, extra?.flags) });
function fixture() {
  const accounts = [['trae','trae',ids],['ttadk','ttadk',[oldSol]],['cursor','cursor',[sol]],['main','chatgpt',[sol,astra]]];
  return { schemaVersion:'pipeline-v1',decisionAt:now,collectedFrom:now,collectedThrough:now,personalFallback:policy,
    accounts:accounts.map(([id,kind,catalog])=>({id,kind,catalog,auth:true,transport:true,health:true,providerDenied:kind==='ttadk'||kind==='cursor',denialResetAt:reset,capabilities:{},
      quota:catalog.map(bucketId=>({bucketId,unit:'requests',priority:'available',usage:{used:0,limit:80,remaining:80,depleted:false,resetsAt:reset}}))})),
    models:ids.map(id=>({id,efforts,capabilities:{}})),
    lanes:accounts.flatMap(([accountId,kind,catalog])=>catalog.map(modelId=>({id:`${accountId}:${modelId}`,accountId,modelId,
      harness:kind==='cursor'?'cursor':'hub',efforts,mode:'priority',selectable:true,readyAt:now,position:0,drainPerMin:1,
      queueState:'ready',loadPercent:10,loadSource:'model',capabilities:{}}))),
    health:[],approvals:[],dependencies:[],resources:{held:false,ownedReturned:true} };
}
const lane=(raw,id,account='trae')=>raw.lanes.find(l=>l.accountId===account&&l.modelId===id);
const quota=(raw,id,account='trae')=>raw.accounts.find(a=>a.id===account).quota.find(q=>q.bucketId===id);
function exhaust(raw,id,{wait=5,load=19}={}) {
  Object.assign(quota(raw,id),{priority:'depleted'});
  Object.assign(quota(raw,id).usage,{used:80,remaining:0,depleted:true});
  Object.assign(lane(raw,id),{mode:'low-priority',readyAt:null,position:wait,drainPerMin:1,queueState:'queued',loadPercent:load});
}
function denyCompany(raw) {
  raw.accounts.filter(a=>['trae','ttadk','cursor'].includes(a.kind)).forEach(a=>{a.providerDenied=true;});
}
function run(raw,t=spec()) {
  const snapshot=createSnapshot(raw),plan=routePure(t,snapshot);
  if(plan.kind==='launch') assert.equal(validatePlan(plan,snapshot).ok,true);
  return {plan,snapshot};
}
function pick(raw,t=spec()) { const {plan}=run(raw,t); assert.equal(plan.kind,'launch',JSON.stringify(plan.trace.candidates.filter(r=>r.candidate.effort==='high').map(r=>({account:r.candidate.accountId,model:r.candidate.modelId,codes:r.predicates.filter(p=>!p.ok).map(p=>p.reason.code)})))); return plan.primary.candidate; }
let count=0;
function check(name,fn) { fn();count++;console.log(`PASS ${name}`); }
try {
  check('all four TRAE 6.x aliases preserve separate daily pools',()=>{
    const raw={gpt_6:{used:0,limit:58},gpt_6_1:{used:33.59205,limit:80},gpt_6_2:{used:80,limit:80},gpt_6_2_astra:{used:0,limit:58}};
    const daily=normalizeTraeDaily(raw);
    assert.deepEqual(Object.keys(daily).sort(),[sol,oldSol,astra,oldAstra].sort());
    for(const [alias,id] of [['gpt_6',oldAstra],['gpt_6_1',oldSol],['gpt_6_2',sol],['gpt_6_2_astra',astra]]) {
      const explicit={used:1,limit:58};
      assert.equal(normalizeTraeDaily({[alias]:raw[alias],[id]:explicit})[id],explicit);
      assert.equal(normalizeTraeDaily({[id]:explicit,[alias]:raw[alias]})[id],explicit);
    }
  });
  // User 2026-12-07: “优先额度用完的 sol 如果 15 分钟内能开始就与有限额度没用完的 sol 优先级一样，不要靠后”.
  check('exhausted 6.2-Sol with a fresh five-minute queue precedes ready 6.1-Sol',()=>{
    const raw=fixture();exhaust(raw,sol);Object.assign(quota(raw,oldSol).usage,{used:33.59205,remaining:46.40795});
    assert.equal(pick(raw).modelId,sol);
    const {plan,snapshot}=run(raw);const rows=candidateAudit(plan,snapshot);
    assert.equal(rows.find(r=>r.model===oldSol&&r.account==='trae'&&r.effort==='high').bucket,'gpt_6_1');
    assert.equal(rows.find(r=>r.model===sol&&r.account==='trae'&&r.effort==='high').highPriority,false);
    assert.ok(rows.every(r=>r.predicates.every(p=>['pass','exclude'].includes(p.result)&&p.code)));
  });
  const queueSol = (raw, wait, drain = 1) => Object.assign(lane(raw, sol), {
    readyAt: null, position: wait, drainPerMin: drain, queueState: 'queued',
  });
  const fasterOldSol = (raw, category = 'implement', effort = 'high') => {
    raw.etaHistory = [sol, oldSol].flatMap(modelId => [1, 2, 3].map(i => ({
      attemptId: `${modelId}-${i}`, accountId: 'trae', modelId, category, effort, attributed: true,
      minutes: modelId === sol ? 30 : 25,
    })));
  };
  const solCases = [
    ['both startable', () => {}, sol, /user decision 2026-12-07/],
    ['5-minute queue', raw => queueSol(raw, 5), sol],
    ['20-minute queue', raw => queueSol(raw, 20), sol],
    ['21-minute queue', raw => queueSol(raw, 21), oldSol, /21 min exceeds 20 min/],
    // Same user decision: a fresh short depleted queue keeps the 6.2-before-6.1 order.
    ['depleted with short queue', raw => exhaust(raw, sol), sol],
    ['6.1 bucket expiring', raw => { quota(raw, oldSol).usage.resetsAt = now + 60 * min; }, sol],
    ['6.2 lane excluded', () => {}, oldSol, /excluded/, { 'exclude-lane': `trae:${sol}` }],
    ['6.2 model excluded', () => {}, oldSol, /excluded/, { 'exclude-model': sol }],
    ['ETA favours 6.1', fasterOldSol, sol],
    ['observed stall', raw => queueSol(raw, 5, 0), oldSol, /stall/],
    ['supplier cooldown', raw => raw.health.push({ accountId: 'trae', modelId: sol, restricted: true }), oldSol, /restriction|cooldown/],
  ];
  for (const [name, setup, expected, why, flags] of solCases) check(`TRAE Sol order: ${name}`, () => {
    const raw = fixture(); setup(raw);
    const { plan, snapshot } = run(raw, spec({ flags }));
    assert.deepEqual([plan.primary.candidate.accountId, plan.primary.candidate.modelId], ['trae', expected]);
    const result = renderPlan(plan, { snapshot, root });
    if (why) assert.match(result.why.find(line => line.includes('2026-12-07')) ?? '', why);
    if (name === '20-minute queue') {
      assert.equal(result.queuePatienceMin, 20);
      const argv = result.queueAlternative.routeArgs;
      assert.equal(argv[argv.indexOf('--exclude-lane')+1], `trae:${sol}`);
      assert.ok(argv[argv.indexOf('--exclude-reason')+1]);
      const reroute = spec({ flags: { 'exclude-lane': `trae:${sol}` }, autoRerouteDepth: 1, previousAttempts: [{
        id: 'queued-sol', taskId: 'routing-fixes', role: 'primary', actualStatus: 'KNOWN',
        actual: { accountId: 'trae', modelId: sol, effort: 'high' }, state: 'cancelled-no-work', usefulWork: false,
        rerouteReason: 'queue-too-slow', rerouteDecision: result.queueAlternative.decision, cancellationEvidenceId: 'fixture-cancel',
      }] });
      const next = run(raw, reroute).plan;
      assert.deepEqual([next.primary.candidate.accountId, next.primary.candidate.modelId], ['trae', oldSol]);
      assert.match(renderPlan(next, { snapshot, root }).why.join('\n'), /6\.2 did not start within 20 min/);
    }
  });
  check('automatic queue choice keeps 6.2 until a capacity exception, not merely a faster 6.1', () => {
    const raw = fixture();
    raw.accounts = raw.accounts.filter(a => a.id === 'trae');
    raw.accounts[0].catalog = [sol, oldSol];
    fasterOldSol(raw);
    const row = { owner: 'fixture-owner', account: 'trae', model: sol, effort: 'high', thread: 'queued', turn: 'initial' };
    const options = ({ waited = 5, position = 5, drainPerMin = 1, sinceProgress = 0 } = {}) => queueOptions(row, {
      state: 'queued', since: now - waited * min, position, drainPerMin, drainMeasuredMinutes:5,drainMeasuredAt:now,lastAdvanceAt: now - sinceProgress * min,
    }, {}, now, { snapshot: createSnapshot(raw), task: spec(), root, now });
    const previous = list => list.find(o => o.account === 'trae' && o.model === oldSol && o.type === 'switch');
    assert.equal(previous(options()).bestEligible, true, 'the owner can still explicitly switch');
    assert.notEqual(previous(options()).automaticDefault, true, 'do not auto-switch for a faster finish');
    assert.notEqual(previous(options({ position: 20 })).automaticDefault, true);
    assert.equal(previous(options({ position:21 })).automaticDefault,true,'remaining wait above 20 measured over five minutes cannot serve');
    assert.notEqual(previous(options({ drainPerMin: 0, sinceProgress: 2 })).automaticDefault, true);
    assert.equal(previous(options({ drainPerMin: 0, sinceProgress: 5 })).automaticDefault, true);
    assert.notEqual(previous(options({ waited: 16 })).automaticDefault, true);
    assert.equal(previous(options({ waited: 20 })).automaticDefault, true);
    exhaust(raw, sol);
    assert.notEqual(previous(options({ position:20 })).automaticDefault,true,'exhausted quota with exactly 20 measured minutes remaining can still serve');
    assert.equal(previous(options({drainPerMin:null})).automaticDefault,true,'unknown remaining wait after five minutes with exhausted quota may switch');
  });
  check('hard, light fallback and background use the Sol order only within that rung', () => {
    const raw = fixture();
    queueSol(raw, 5);
    assert.equal(pick(raw, spec({ category: 'implement-hard' })).modelId, astra);
    assert.equal(pick(raw, spec({ category: 'implement-hard', flags: { 'exclude-model': `${astra},${oldAstra}` } })).modelId, sol);
    for (const task of [spec({ category: 'lookup' }), spec({ category: 'analysis', flags: { background: true } })]) {
      assert.equal(pick(raw, task).modelId, terra);
      const onlySol = structuredClone(raw);
      onlySol.accounts = onlySol.accounts.filter(a => a.id === 'trae');
      onlySol.accounts[0].catalog = [sol, oldSol];
      assert.equal(pick(onlySol, task).modelId, sol);
    }
  });
  // User 2026-12-07: “优先额度用完的 sol 如果 15 分钟内能开始就与有限额度没用完的 sol 优先级一样，不要靠后”.
  check('startable depleted 6.2-Sol precedes ready 6.1 and a faster lower-tier company model',()=>{
    const raw=fixture();exhaust(raw,sol);
    raw.etaHistory=[oldSol,flash].flatMap(modelId=>[1,2,3].map(i=>({attemptId:`${modelId}-${i}`,accountId:'trae',modelId,
      category:'implement',effort:'high',attributed:true,minutes:modelId===oldSol?100:1})));
    assert.equal(pick(raw).modelId,sol);
  });
  for (const wait of [null,14,20]) check(`admitted high-priority Sol ${wait ?? 'unknown'} start retains tier before Flash`,()=>{
    const raw=fixture();exhaust(raw,sol,{wait:21});
    Object.assign(lane(raw,oldSol),{readyAt:null,position:wait,drainPerMin:wait===null?null:1,queueState:wait===null?null:'queued'});
    raw.etaHistory=[oldSol,flash].flatMap(modelId=>[1,2,3].map(i=>({attemptId:`${modelId}-${i}`,accountId:'trae',modelId,
      category:'implement',effort:'high',attributed:true,minutes:modelId===oldSol?100:1})));
    assert.equal(pick(raw).modelId,oldSol);
  });
  check('hard 6.2-Astra 0/58 at 495 percent load is admitted',()=>{
    const raw=fixture();Object.assign(quota(raw,astra).usage,{used:0,limit:58,remaining:58});lane(raw,astra).loadPercent=495;
    assert.equal(pick(raw,spec({category:'implement-hard'})).modelId,astra);
  });
  check('hard ready old Astra pool precedes exhausted new Astra',()=>{
    const raw=fixture();exhaust(raw,astra);
    assert.equal(pick(raw,spec({category:'implement-hard'})).modelId,oldAstra);
  });
  check('hard release picks company Sol over a faster personal Astra, then falls back when company is out',()=>{
    const raw=fixture(),t=spec({category:'implement-hard',impact:'release'});
    raw.accounts.find(a=>a.id==='ttadk').providerDenied=false;
    for (const model of [sol,oldSol,astra,oldAstra]) exhaust(raw,model,{wait:21});
    raw.etaHistory=[['ttadk',oldSol,75],['main',astra,5]].flatMap(([accountId,modelId,minutes])=>[1,2,3].map(i=>({
      attemptId:`${accountId}-${i}`,accountId,modelId,category:'implement-hard',effort:'xhigh',attributed:true,minutes
    })));
    const companyPlan=run(raw,t).plan, companyPick=companyPlan.primary.candidate;
    assert.deepEqual([companyPick.accountId,companyPick.modelId],['ttadk',oldSol],JSON.stringify(companyPlan.trace.candidates
      .filter(r=>r.candidate.accountId==='ttadk').map(r=>[r.candidate.effort,r.estimate.startDelayMin,r.predicates.filter(p=>!p.ok).map(p=>p.reason.code)])));
    denyCompany(raw);
    const {plan}=run(raw,t);
    assert.deepEqual([plan.primary.candidate.accountId,plan.primary.candidate.modelId],['main',astra]);
    assert.equal(plan.primary.personalFallback.astraApprovalRef,policy.hardAstraDecisionRef);
  });
  for (const [account, model] of [['ttadk', oldSol], ['cursor', sol]]) for (const wait of [20,21,800])
  check(`${account} ${wait}-minute start observes the company service boundary`,()=>{
    const raw=fixture();denyCompany(raw);raw.accounts.find(a=>a.id===account).providerDenied=false;
    Object.assign(lane(raw,model,account),{readyAt:null,position:wait,queueState:'queued'});
    const {plan}=run(raw,spec({category:account==='cursor'?'review':'implement'}));
    assert.equal(plan.primary.candidate.accountId,wait<=20?account:'main');
    if(wait>20)assert.equal(plan.primary.personalFallback.approvalRef,companyCannotServeApprovalRef);
  });
  for(const fallback of [flash,old,terra]) check(`ready Cursor Sol precedes company downgrade ${fallback} and personal`,()=>{
    const raw=fixture();denyCompany(raw);
    const trae=raw.accounts.find(a=>a.id==='trae');trae.providerDenied=false;trae.catalog=[fallback];
    raw.accounts.find(a=>a.id==='cursor').providerDenied=false;
    assert.equal(pick(raw,spec({category:'review'})).accountId,'cursor');
  });
  check('environment-blocked company recovery can use authorized same-tier personal',()=>{
    const raw=fixture();denyCompany(raw);
    const t=spec({previousAttempts:[{id:'env',taskId:'routing-fixes',role:'primary',actualStatus:'KNOWN',actual:{accountId:'trae',modelId:sol,effort:'high'},state:'failed',failureKind:'infra',environmentBlocked:true}]});
    const {plan}=run(raw,t);assert.equal(plan.kind,'launch');assert.equal(plan.primary.candidate.accountId,'main');assert.equal(plan.primary.candidate.modelId,sol);
    assert.equal(plan.primary.personalFallback.approvalRef,companyCannotServeApprovalRef);
    raw.accounts.find(a=>a.id==='trae').providerDenied=false;
    exhaust(raw,sol,{wait:21});exhaust(raw,oldSol,{wait:21});
    const recovered=run(raw,t).plan;
    assert.equal(recovered.kind,'launch');
    assert.deepEqual([recovered.primary.candidate.accountId,recovered.primary.candidate.modelId],['trae',old],
      'the available 5.6-Sol pool serves when both modern Sol queues exceed the deadline');
    assert.ok(recovered.trace.candidates.some(r=>r.candidate.accountId==='trae'&&r.candidate.modelId===astra
      &&r.predicates.some(p=>p.reason?.code==='ENVIRONMENT_RETRY_NO_TIER_UPGRADE')), 'environment failure does not escalate to company Astra');
  });
  for (const [account, model] of [['trae', sol], ['ttadk', oldSol], ['cursor', sol], ['trae', astra]]) {
    for (const category of account==='cursor'?['review']:['implement', 'review']) check(`normal ${category} selects ${account}/${model} in Sol-before-Astra order`,()=>{
      const raw=fixture();
      raw.accounts.filter(a=>['ttadk','cursor'].includes(a.kind)).forEach(a=>{a.providerDenied=false;});
      if (model!==sol || account!=='trae') {
        exhaust(raw,sol,{wait:21});exhaust(raw,oldSol,{wait:21});
      }
      if (account==='cursor' || model===astra) {
        Object.assign(lane(raw,oldSol,'ttadk'),{readyAt:null,position:21,queueState:'queued'});
      }
      // User 2026-12-07: “5.6-Sol 排到有优先额度的 Astra 之前吧”; this fixture targets the later Astra rung.
      if (model===astra) exhaust(raw,old,{wait:21});
      if (model===astra && category==='review') raw.accounts.find(a=>a.id==='cursor').providerDenied=true;
      raw.etaHistory=[['trae',sol,60],['ttadk',oldSol,40],['cursor',sol,5],['trae',astra,1]]
        .flatMap(([accountId,modelId,minutes])=>[1,2,3].map(i=>({attemptId:`${accountId}-${modelId}-${i}`,accountId,modelId,
          category,effort:'high',attributed:true,minutes})));
      const {plan}=run(raw,spec({category}));
      const primary=plan.primary?.candidate;
      assert.deepEqual([primary?.accountId,primary?.modelId],[account,model],JSON.stringify(
        plan.trace.candidates.filter(r=>r.candidate.effort==='high').map(r=>[r.candidate.accountId,r.candidate.modelId,
          r.estimate.startDelayMin,r.predicates.filter(p=>!p.ok).map(p=>p.reason.code)])));
    });
  }
  check('own-route replay: measured low-priority 6.2-Sol beats faster TTADK; 6.1-Sol start is unknown',()=>{
    const raw=fixture();
    const ttadk=raw.accounts.find(a=>a.id==='ttadk');
    ttadk.providerDenied=false;
    ttadk.catalog=[sol];
    Object.assign(lane(raw,oldSol,'ttadk'),{id:`ttadk:${sol}`,modelId:sol,position:null,drainPerMin:null,progressAt:now});
    raw.accounts.find(a=>a.id==='cursor').providerDenied=false;
    exhaust(raw,oldSol,{wait:null,load:26});exhaust(raw,sol,{wait:1,load:97});
    const measured=0.07489444444444444, current=lane(raw,sol);
    for (const id of [oldSol,sol]) Object.assign(lane(raw,id),{position:null,drainPerMin:null,queueState:null,
      familyQueue:{state:'ready',position:null,t:now}});
    current.lowQueue={position:1,drainPerMin:1/measured};
    raw.etaHistory=[['ttadk',sol,24.715400000000002],['trae',oldSol,44.81578333333333],
      ['trae',sol,35.15161666666667],['main',sol,29.56185]]
      .flatMap(([accountId,modelId,minutes])=>[1,2,3].map(i=>({attemptId:`${accountId}-${modelId}-${i}`,accountId,modelId,
        category:'implement',effort:'high',attributed:true,minutes})));
    const route=(account, start)=>{
      const {plan,snapshot}=run(raw);
      assert.deepEqual([plan.primary.candidate.accountId,plan.primary.candidate.modelId,plan.primary.candidate.effort],[account,sol,'high']);
      const estimate=model=>plan.trace.candidates.find(r=>r.candidate.accountId==='trae'&&r.candidate.modelId===model
        && r.candidate.effort==='high').estimate;
      assert.equal(estimate(oldSol).balance.admission.startUnconfirmed,true);
      assert.equal(estimate(oldSol).balance.admission.allowed,false);
      assert.equal(estimate(sol).balance.admission.allowed,start!==null);
      for(const [model,wait] of [[oldSol,null],[sol,start]]) {
        assert.equal(estimate(model).startDelayMin,wait);
        assert.equal(estimate(model).balance.admission.queueEstimateMin,wait);
      }
      const view=renderPlan(plan,{snapshot,root});
      assert.doesNotMatch(view.why.join('\n'),/TRAE lane demoted by normal route order/);
      assert.match(view.why.join('\n'),/gpt-6\.1-sol admission: .*queue estimate unknown; .*start cannot be confirmed within 20 min/);
    };
    route('trae',measured);
    current.lowQueue={position:1,drainPerMin:null};
    route('ttadk',null);
  });
  check('normal unavailable Sol pools choose high-priority 6.2-Astra before downgrades and personal',()=>{
    const raw=fixture();exhaust(raw,sol,{wait:21});exhaust(raw,oldSol,{wait:21});
    // User 2026-12-07: “5.6-Sol 排到有优先额度的 Astra 之前吧”; make 5.6 unavailable to test Astra.
    exhaust(raw,old,{wait:21});
    Object.assign(quota(raw,astra).usage,{used:0,limit:58,remaining:58});
    assert.equal(pick(raw).modelId,astra);
  });
  check('normal Astra needs priority quota and light excludes Astra',()=>{
    const raw=fixture();exhaust(raw,sol,{wait:21});exhaust(raw,oldSol,{wait:21});exhaust(raw,astra,{wait:0});exhaust(raw,oldAstra,{wait:0});
    // User 2026-12-07: “5.6-Sol 排到有优先额度的 Astra 之前吧”; personal follows unavailable 5.6 too.
    exhaust(raw,old,{wait:21});
    assert.equal(pick(raw).accountId,'main');
    const light=pick(fixture(),spec({category:'lookup'}));assert.ok(![astra,oldAstra].includes(light.modelId));
  });
  check('separate pools never step down after a genuine newer-release quality failure',()=>{
    const raw=fixture();exhaust(raw,sol);
    const {plan}=run(raw,spec({previousAttempts:[{id:'quality',taskId:'routing-fixes',role:'primary',actualStatus:'KNOWN',actual:{accountId:'trae',modelId:sol,effort:'high'},state:'failed',failureKind:'quality',qualityFailure:true}]}));
    assert.ok(plan.trace.candidates.filter(r=>r.candidate.accountId==='trae'&&r.candidate.modelId===oldSol).every(r=>r.predicates.some(p=>p.reason?.code==='RETRY_BELOW_ACTUAL_FLOOR')));
  });
  check('standing personal approval does not make a queue choice automatic',()=>{
    const approved={approvalRef:companyCannotServeApprovalRef,personalFallback:{approvalRef:companyCannotServeApprovalRef,quotaApproved:true}};
    assert.equal(companyUnavailableQueueGrant(approved,policy,16),false);
    assert.equal(companyUnavailableQueueGrant(approved,policy,20),true);
    assert.equal(companyUnavailableQueueGrant(approved,{...policy,enabled:false},21),false);
    assert.equal(companyUnavailableQueueGrant({...approved,approvalRef:'unscoped'},policy,21),false);
    const raw=fixture();denyCompany(raw);
    const profiles=Object.fromEntries(raw.accounts.map(a=>[a.id,{kind:a.kind,home:tmp,hub:'ws://127.0.0.1:1'}]));
    const row={owner:'c2987dae-1fac-5a84-a312-a29117f1b8c7',account:'trae',model:sol,effort:'high',thread:'fixture',turn:'turn',name:'routing-fixes',project:'fixture'};
    const args=['implement','--impact','service','--project','fixture','--name',row.name,'--cwd',tmp,'--task-dir',tmp];
    const context={task:spec({flags:{cwd:tmp,'task-dir':tmp,name:row.name}}),snapshot:createSnapshot(raw),profiles,root,now,args};
    const launch={defaults:{'route-args':JSON.stringify(args)}};
    const options=(age,extra={})=>queueOptions(row,{state:'queued',since:now-age*min,position:100,drainPerMin:0,...extra},launch,now,context);
    assert.ok(!options(16).some(o=>o.automaticDefault));
    const deadline=options(20);
    const personal=deadline.find(o=>o.account==='main'&&o.approvalRef===companyCannotServeApprovalRef);
    assert.ok(personal,'the standing grant still allows an explicit choice');
    assert.ok(!deadline.some(o=>o.automaticDefault));
    assert.ok(!options(21,{workStarted:true}).some(o=>o.automaticDefault));
    context.task=spec({flags:{cwd:tmp,'task-dir':tmp,name:row.name,signing:true}});
    assert.ok(!options(21).some(o=>o.automaticDefault));
  });
  check('queue-choice does not offer Cursor for Git writes or revalidate a stale Cursor option',()=>{
    const raw=fixture();denyCompany(raw);
    raw.accounts.find(a=>a.id==='cursor').providerDenied=false;
    const row={owner:'c2987dae-1fac-5a84-a312-a29117f1b8c7',account:'trae',model:sol,effort:'high',thread:'fixture',turn:'turn',name:'routing-fixes',project:'fixture'};
    const queue={state:'queued',since:now-20*min,position:100,drainPerMin:0};
    const profiles=Object.fromEntries(raw.accounts.map(a=>[a.id,{kind:a.kind,home:tmp,hub:'ws://127.0.0.1:1'}]));
    const context={task:spec({category:'review',flags:{cwd:tmp,'task-dir':tmp}}),snapshot:createSnapshot(raw),profiles,root,now};
    const options=()=>queueOptions(row,queue,null,now,context);
    const cursor=options().find(o=>o.account==='cursor');
    assert.ok(cursor?.bestEligible,'a review can use the ready Cursor lane');
    for (const task of [spec({flags:{cwd:tmp,'task-dir':tmp}}), spec({category:'review',flags:{cwd:tmp,'task-dir':tmp,'needs-git-write':true}})]) {
      context.task=task;
      assert.ok(!options().some(o=>o.account==='cursor'));
      const stale=queueOptionPlan(context,row,queue,cursor.candidateId,'stale-cursor');
      assert.ok(stale.blocked && !stale.pick?.command);
      assert.ok(stale.plan.reasons.some(r=>r.code==='CAPABILITY_GIT_WRITE'));
    }
  });
  check('route CLI persists candidate reasons and numeric bucket evidence',()=>{
    const raw=fixture();const snapshot=path.join(tmp,'snapshot.json'),log=path.join(tmp,'route.jsonl');fs.writeFileSync(snapshot,JSON.stringify(raw));
    const result=spawnSync(process.execPath,[path.join(root,'scripts/route.mjs'),'implement','--impact','service','--name','routing-fixes','--json'],{encoding:'utf8',
      env:{...process.env,HOME:tmp,RULES_SHARED:tmp,ROUTE_SNAPSHOT_FILE:snapshot,ROUTE_NOW:String(now),ROUTE_LOG_FILE:log,QUOTA_CACHE:path.join(tmp,'missing.json'),CODEX_ACCOUNTS:path.join(tmp,'missing-accounts.json')}});
    assert.equal(result.status,0,result.stderr);
    const record=JSON.parse(fs.readFileSync(log,'utf8').trim());assert.ok(record.candidates.length>0);
    const astraRow=record.candidates.find(r=>r.account==='trae'&&r.model===astra&&r.effort==='high');
    assert.equal(astraRow.bucket,'gpt_6_2_astra');assert.ok(astraRow.reasonCodes.includes('NORMAL_ASTRA_SOL_SERVING'));
    const work=queueAuditRecord('worker-first-work',{now,name:'fixture',firstWorkAt:now,submittedAt:now-3*min});assert.equal(work.waitMinutes,3);
    assert.equal(queueAuditRecord('queue-cancellation',{now,cancellationResult:'unconfirmed'}).firstWorkAt,null);
  });
  console.log(`PASS ${count} routing-fixes-1204 scenarios`);
} finally {fs.rmSync(tmp,{recursive:true,force:true});}
