#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
const root=new URL('../../',import.meta.url).pathname.replace(/\/$/,''),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'queue-decisions-'));
const now=Date.now(),min=60000,owner='c2987dae-1fac-5a84-a312-a29117f1b8c7',SOL='gpt-6.1-sol',TERRA='gpt-5.6-terra',ASTRA='gpt-6-astra';
const handoffOnly=process.argv.includes('--handoff-only');
const batchAt=process.argv.indexOf('--fixture-batch'),batch=batchAt<0?null:process.argv[batchAt+1]?.match(/^([1-4])\/4$/);
if(batchAt>=0&&!batch)throw Error('--fixture-batch requires 1/4..4/4');
const groupAt=process.argv.indexOf('--contract-group'),contractGroup=groupAt<0?null:process.argv[groupAt+1];
if(groupAt>=0&&(!['notices','recovery'].includes(contractGroup)||handoffOnly||batch))
  throw Error('--contract-group requires notices or recovery, without a handoff batch');
const contractsOnly=process.argv.includes('--contracts-only')||contractGroup!==null;
const batchNumber=batch?Number(batch[1]):1,contracts=!handoffOnly&&!batch;
const noticeContracts=contracts&&contractGroup!=='recovery',recoveryContracts=contracts&&contractGroup!=='notices';
const policy=JSON.parse(fs.readFileSync(path.join(root,'references/personal-fallback.json')));
const bin=path.join(tmp,'bin');fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin,'claude'),`#!${process.execPath}
const fs=require('node:fs'),args=process.argv.slice(2),file=process.env.QUEUE_CLAUDE_ARGS;
if(args[0]==='agents'){console.log(fs.existsSync(file+'.agents')?fs.readFileSync(file+'.agents','utf8'):'[]');process.exit(0);}
fs.writeFileSync(file,args.join('\\n')+'\\n');
const id=args[args.indexOf('--session-id')+1];
if(id)fs.writeFileSync(file+'.agents',JSON.stringify([{kind:'background',sessionId:id,id:id.slice(0,8),state:'working',status:'busy'}]));
`,{mode:0o755});
const fixtureEnv={PATH:[bin,path.dirname(process.execPath),'/usr/bin','/bin','/usr/sbin','/sbin'].join(path.delimiter),
  KIT_WORKER_PROVIDERS:'null',HOME:tmp,TMPDIR:tmp,TMP:tmp,TEMP:tmp,ORCHESTRATOR_OWNER:'',ORCH_ROOT:path.join(tmp,'boards'),QUEUE_CLAUDE_ARGS:path.join(tmp,'claude-args.log'),
  ROUTE_APPROVAL_FILE:path.join(tmp,'route-approvals.json'),RULES_SHARED:tmp,RES_DIR:tmp,CODEX_ACCOUNTS:path.join(tmp,'accounts.json'),
  QUOTA_CACHE:path.join(tmp,'quota.json'),ROUTE_SNAPSHOT_FILE:path.join(tmp,'snapshot.json'),ROUTE_LOG_FILE:path.join(tmp,'routes.jsonl'),
  PERSONAL_FALLBACK_FILE:path.join(tmp,'policy.json'),ROUTE_NOW:String(now),TRAE_PROBE:'0',QUOTA_LOG:'0'};
// Some routing modules capture HOME and cache paths when imported.
for (const k of Object.keys(process.env)) delete process.env[k];
Object.assign(process.env,fixtureEnv);
const {createSnapshot,parseTaskSpec,createTaskSpec}=await import('../lib/pipeline/index.mjs');
const {notifyQueueOwner,queueSourceArgs,queueRouteContext,queueOptions,queueOptionPlan,queueDecisionFile,requestQueueChoice,queueChoiceResult,claimQueueChoice,settleQueueChoice,queueChoiceSafety,automaticQueueOption,initialQueueSwitchDue,queueNoticeDue,flushQueueChoiceEvents}=await import('../lib/queue-decision.mjs');
const {queueStallLabel}=await import('../lib/queue-stall-watch.mjs');
const {saveQueue}=await import('../lib/worker-queue.mjs');
const {companyCannotServeApprovalRef}=await import('../lib/pipeline/personal-fallback.mjs');
const {readEvents,eventLine,hookEventLine,saveWorkerContext}=await import('../lib/worker-events.mjs');
const {linkTask,readBoard}=await import('../lib/task-board.mjs');
fs.writeFileSync(process.env.PERSONAL_FALLBACK_FILE,JSON.stringify(policy));fs.writeFileSync(process.env.QUOTA_CACHE,'{}');
function fixture(ttReady=false,models=[SOL,ASTRA],personalEfforts=['medium','high','xhigh','max'],bothPersonal=false,fixtureAt=now,artifactDir=path.join(tmp,'task-artifacts')) {
  const now=fixtureAt;
  const caps={search:true,vision:true},accounts=[['trae','trae',[SOL,TERRA]],['ttadk','ttadk',[SOL]],['main','chatgpt',models],...(bothPersonal ? [['b','chatgpt',models]] : []),['claude','claude',['opus','fable']]];
  const raw={schemaVersion:'pipeline-v1',collectedFrom:now,collectedThrough:now,decisionAt:now,personalFallback:policy,
    resources:{held:false,ownedReturned:true},health:[],approvals:[],dependencies:[],
    accounts:accounts.map(([id,kind,catalog])=>({id,kind,catalog,auth:true,transport:true,health:true,capabilities:caps,
      providerDenied:id==='ttadk'&&!ttReady,denialResetAt:now+2*3600000,quota:[],budget:{deadline:id==='b'?24:72}})),
    models:[...new Set(accounts.flatMap(a=>a[2]))].map(id=>({id,efforts:['medium','high','xhigh','max'],capabilities:caps,largeOutput:true})),
    lanes:accounts.flatMap(([id,kind,catalog])=>catalog.map(modelId=>({id:`${id}:${modelId}`,accountId:id,modelId,harness:kind==='claude'?'claude-bg':'hub',
      efforts:['main','b'].includes(id)?personalEfforts:['medium','high','xhigh','max'],mode:id==='trae'&&modelId===SOL?'low-priority':'priority',
      selectable:true,readyAt:id==='trae'&&modelId===SOL?null:now,position:id==='trae'&&modelId===SOL?4:0,drainPerMin:1,
      queueState:id==='trae'&&modelId===SOL?'queued':'ready',loadPercent:id==='trae' && modelId===SOL?70:10,loadSource:'model',capabilities:caps}))) };
  const profiles=Object.fromEntries(accounts.filter(a=>a[0]!=='claude').map(([id,kind])=>{
    const home=path.join(tmp,id);fs.mkdirSync(home,{recursive:true});return[id,{kind,home,hub:'ws://127.0.0.1:1',id:`fixture-${id}`,email:`${id}@example.com`,plan:'prolite'}];}));
  fs.writeFileSync(process.env.CODEX_ACCOUNTS,JSON.stringify(profiles));fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(raw));
  fs.mkdirSync(artifactDir,{recursive:true});
  const args=['analysis','--impact','service','--name','queue-test','--project','fixture','--cwd',tmp,'--task-dir',artifactDir,'--owner',owner];
  const task=parseTaskSpec(args,{taskId:'queue-test',requestId:'fixture-request',sandboxCeiling:'danger-full-access'});
  const row={owner,account:'trae',model:SOL,effort:'high',thread:'fixture',turn:'turn',runId:'fixture-run',name:'queue-test',project:'fixture',pid:process.pid};
  const queue={state:'queued',since:now-6*min,turnId:'turn',position:100,drainPerMin:0,lastAdvanceAt:now-6*min};
  const launch={defaults:{'route-args':JSON.stringify(args),cwd:tmp,name:row.name,owner,project:'fixture','auto-reroute-depth':0}};
  const context={task,snapshot:createSnapshot(raw),profiles,root,now,routeLog:process.env.ROUTE_LOG_FILE};
  saveQueue(profiles.trae.home,row.thread,queue);
  return{raw,row,queue,launch,context,profiles};
}
const addLane = (fixture, account, model, capacity = {}) => {
  const {raw} = fixture;
  const template = raw.lanes.find(l => l.accountId === account);
  raw.accounts.find(a => a.id === account).catalog.push(model);
  if (!raw.models.some(m => m.id === model)) raw.models.push({...raw.models[0],id:model});
  raw.lanes.push({...template,id:`${account}:${model}`,modelId:model,readyAt:now,position:0,queueState:'ready',...capacity});
};
try {
  let f=fixture();const events=[];
  if (noticeContracts) {
  const {retryQueueControl}=await import('../lib/queue-control.mjs');
  const retryOptions={timeoutMs:10,backoffMs:1};
  let reads=0;
  assert.equal(await retryQueueControl('thread/read',()=>++reads===1?new Promise(()=>{}):'readback',retryOptions),'readback');
  assert.equal(reads,2,'a transport timeout retries its read');
  reads=0;
  await assert.rejects(retryQueueControl('thread/read',()=>{reads++;return new Promise(()=>{});},retryOptions),
    e=>e.code==='QUEUE_CONTROL_TIMEOUT'&&e.method==='thread/read'&&e.attempts===3);
  assert.equal(reads,3,'persistent transport timeouts are bounded');
  let interrupts=0,readbacks=0;
  await retryQueueControl('turn/interrupt',()=>{interrupts++;return new Promise(()=>{});},
    {...retryOptions,beforeRetry:async()=>{readbacks++;return false;}});
  assert.equal(interrupts,1,'terminal/work readback prevents a duplicate interrupt');assert.equal(readbacks,1);
  interrupts=0;
  await retryQueueControl('turn/interrupt',()=>++interrupts===1?new Promise(()=>{}):'ack',
    {...retryOptions,beforeRetry:async()=>true});
  assert.equal(interrupts,2,'a still-idle exact source can retry its interrupt');
  let rejected=0;
  await assert.rejects(retryQueueControl('thread/read',()=>{rejected++;throw Object.assign(Error('RPC timeout rejection'),{rpcError:{}});},retryOptions));
  assert.equal(rejected,1,'RPC rejections are never retried as transport timeouts');
  await assert.rejects(retryQueueControl('turn/start',()=>{throw Error('must not dispatch');},retryOptions),/require a read/);
  console.log('PASS bounded transport retries and interrupt readback idempotency');
  const personal=fixture();
  personal.raw.accounts.find(a=>a.id==='trae').catalog=[SOL];
  personal.raw.lanes=personal.raw.lanes.filter(l=>l.accountId!=='trae' || l.modelId===SOL);
  personal.context.snapshot=createSnapshot(personal.raw);
  const main=automaticQueueOption(personal.row,personal.queue,personal.launch,personal.context,'personal');
  assert.equal(main,null,'an approved personal option still requires an explicit switch');
  personal.raw.personalFallback={...policy,enabled:false}; personal.context.snapshot=createSnapshot(personal.raw);
  assert.equal(automaticQueueOption(personal.row,personal.queue,personal.launch,personal.context,'gated'),null);
  f=fixture();
  const emit=e=>(events.push(e),e);
  for (const change of ['none','option','reset']) {
    f=fixture();
    const queue={...f.queue,workStarted:true};
    saveQueue(f.profiles.trae.home,f.row.thread,queue);
    const usage = change === 'reset' ? { resetsAt: now + 5 * min } : { used: 10, limit: 10, resetsAt: now + 90 * min };
    f.raw.accounts.find(a=>a.id==='trae').quota=[{bucketId:SOL,priority:'depleted',usage}];
    f.context.snapshot=createSnapshot(f.raw);
    const poll = minutes => notifyQueueOwner(f.row,queue,f.launch,{now:now+minutes*min,policy,context:f.context,emit});
    const first=poll(0);
    requestQueueChoice(f.row,first.noticeId,'wait',null,now);
    assert.equal(claimQueueChoice(f.row),null,'wait is durable without a follower');
    assert.equal(poll(1),null);
    if(change==='option') f=fixture(true);
    if(change==='none') {
      assert.equal(poll(59),null);
      assert.equal(JSON.parse(fs.readFileSync(queueDecisionFile(f.row))).noticeCount,1);
      assert.equal(poll(60).noticeCount,2);
    } else {
      const material=poll(5);
      assert.equal(material.noticeCount,2); assert.doesNotMatch(material.summary,/still pending/);
      assert.equal(poll(15),null);
      assert.equal(claimQueueChoice(f.row,{policy,since:f.queue.since,now:now+15*min}),null);
    }
    fs.rmSync(queueDecisionFile(f.row));
  }
  f=fixture(true);
  const slowTerra=f.raw.lanes.find(l=>l.accountId==='trae' && l.modelId===TERRA);
  Object.assign(slowTerra,{readyAt:null,position:20,drainPerMin:1,queueState:'queued'});
  f.context.snapshot=createSnapshot(f.raw);
  assert.equal(queueOptions(f.row,f.queue,f.launch,now,f.context)[0].account,'ttadk',
    'the owner best command ranks executable options by expected finish');
  const immediate = notifyQueueOwner(f.row,{...f.queue,since:now},f.launch,{now,policy,context:f.context,emit});
  assert.equal(immediate,null,'do not announce a stalled queue at 0.0 minutes');
  assert.equal(claimQueueChoice(f.row,{policy,since:now,now}),null,'an advisory first notice is not a deadline');
  f=fixture(true);
  const traeOption=queueOptions(f.row,f.queue,f.launch,now,f.context).find(o=>o.account==='trae');
  assert.ok(traeOption);
  f.raw.accounts.find(a=>a.id==='trae').hubDrain={expiresAt:now+min};
  f.context.snapshot=createSnapshot(f.raw);
  const drainOptions=queueOptions(f.row,f.queue,f.launch,now,f.context);
  assert.ok(drainOptions.every(o=>o.account!=='trae'));
  assert.equal(drainOptions[0].account,'ttadk');
  assert.equal(automaticQueueOption(f.row,f.queue,f.launch,f.context,'drain')?.account,'ttadk');
  const drained=queueOptionPlan(f.context,f.row,f.queue,traeOption.candidateId,'drain',null,true);
  assert.equal(drained.blocked,true);
  assert.ok(drained.plan.reasons.some(r=>r.code==='hub-draining'));
  const chooseBest = notice => {
    const result = spawnSync(process.execPath, [path.join(root,'scripts/codex-worker.mjs'),
      'queue-choice','--notice',notice.noticeId,'--best','--owner',owner], {env:process.env,encoding:'utf8'});
    return {...JSON.parse(result.stdout),status:result.status};
  };
  for (const category of ['analysis','implement-hard']) {
    fs.rmSync(queueDecisionFile(f.row),{force:true});
    f=fixture(true,[SOL,'gpt-6.2-astra'],['medium','high','xhigh','max'],true);
    const source = category === 'analysis' ? 'gpt-6.2-sol' : 'gpt-6.2-astra';
    addLane(f,'trae',source,{mode:'low-priority',readyAt:null,position:500,drainPerMin:0,queueState:'queued'});
    Object.assign(f.raw.lanes.find(l=>l.accountId==='trae'&&l.modelId===SOL),
      {mode:'priority',readyAt:now,position:0,queueState:'ready',loadPercent:4});
    f.raw.personalPriority={account:'b',mode:'prefer-first',userDecisionRef:'standing:personal-priority-fixture',
      quote:'fixture personal seat is already approved',from:new Date(now-min).toISOString(),until:new Date(now+60*min).toISOString(),revoked:false};
    f.raw.accounts.find(a=>a.id==='trae').quota=[{bucketId:source,priority:'depleted',usage:{used:100,limit:100,depleted:true,resetsAt:now+60*min}},
      {bucketId:SOL,priority:'available',usage:{used:4,limit:100,remaining:96,resetsAt:now+60*min}}];
    Object.assign(f.row,{model:source,effort:'xhigh'});
    const args=JSON.parse(f.launch.defaults['route-args']);args[0]=category;
    f.launch.defaults['route-args']=JSON.stringify(args);
    fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(f.raw));
    const context=queueRouteContext(f.row,f.launch,now);
    const immediateQueue={...f.queue,since:now-5*min};
    assert.equal(initialQueueSwitchDue(f.row,immediateQueue,context),true);
    const option=automaticQueueOption(f.row,immediateQueue,f.launch,context,'depleted');
    assert.equal(option?.account,'trae',category);assert.equal(option?.model,SOL,category);
    saveQueue(f.profiles.trae.home,f.row.thread,immediateQueue);
    const notice=notifyQueueOwner(f.row,immediateQueue,f.launch,{now,policy,context,emit});
    const best=chooseBest(notice);assert.equal(best.status,3,best.reason);assert.equal(best.option.model,SOL);
  }
  fs.rmSync(queueDecisionFile(f.row),{force:true});f=fixture(true);
  for (const rawDepth of ['2',2]) {
    f.launch.defaults['auto-reroute-depth']=rawDepth;
    f.launch.defaults['route-args']=JSON.stringify([...JSON.parse(f.launch.defaults['route-args']).slice(0,13),'--auto-reroute-depth','2']);
    const midQueue={...f.queue,workStarted:true};saveQueue(f.profiles.trae.home,f.row.thread,midQueue);
    const context=queueRouteContext(f.row,f.launch,now);
    assert.equal(context.depth,2);
    const notice=notifyQueueOwner(f.row,midQueue,f.launch,{now,policy,emit});
    assert.doesNotMatch(notice.text,/Invalid auto-reroute-depth/);
    const best=chooseBest(notice);assert.equal(best.status,10,best.reason);assert.equal(best.applied,false);
    assert.match(best.reason,/two reroute hops/);assert.equal(JSON.parse(fs.readFileSync(queueDecisionFile(f.row))).status,'waiting');
    const parked=requestQueueChoice(f.row,notice.noticeId,'park',null,now);assert.equal(parked.pending,true);
    fs.rmSync(queueDecisionFile(f.row));
  }
  f=fixture(true);
  f.queue={...f.queue,since:now-20*min,position:null,drainPerMin:null};
  Object.assign(f.raw.lanes.find(l=>l.accountId==='ttadk'),{readyAt:null,position:null,drainPerMin:null,queueState:null});
  f.context.snapshot=createSnapshot(f.raw);
  assert.equal(initialQueueSwitchDue(f.row,{...f.queue,since:now-19.9*min},f.context),false);
  assert.equal(initialQueueSwitchDue(f.row,f.queue,f.context),true);
  assert.equal(initialQueueSwitchDue(f.row,{...f.queue,workStarted:true},f.context),false);
  assert.equal(initialQueueSwitchDue(f.row,{...f.queue,workedMinutesBefore:1},f.context),false);
  assert.equal(initialQueueSwitchDue(f.row,{...f.queue,runningTools:1},f.context),false);
  const unknownChoice=automaticQueueOption(f.row,f.queue,f.launch,f.context,'deadline');
  assert.equal(unknownChoice?.account,'ttadk');
  assert.equal(queueOptionPlan(f.context,f.row,f.queue,unknownChoice.candidateId,'deadline',null,true)
    .plan.primary.estimate.confidence,'UNKNOWN','admitted TTADK does not require a queue probe');
  const deadlinePolicy={...policy,queueAutoChoiceAfterNotices:99};
  const deadlineNotice=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy:deadlinePolicy,context:f.context,emit});
  assert.equal(deadlineNotice.noticeCount,1);
  assert.equal(claimQueueChoice(f.row,{policy:deadlinePolicy,since:f.queue.since,now})?.choice.option.account,'ttadk');
  fs.rmSync(queueDecisionFile(f.row));
  for (const legacyWait of [false,true]) {
    const atFive=now-15*min, atSixteen=now-4*min;
    const queue={...f.queue,position:20,lastAdvanceAt:atFive};
    saveQueue(f.profiles.trae.home,f.row.thread,queue);
    const advisory=notifyQueueOwner(f.row,queue,f.launch,{now:atFive,policy,context:f.context,emit});
    assert.equal(claimQueueChoice(f.row,{policy,since:queue.since,now:atFive}),null);
    assert.equal(requestQueueChoice(f.row,advisory.noticeId,'wait',null,atFive).applied,true);
    const file=queueDecisionFile(f.row), waiting=JSON.parse(fs.readFileSync(file));
    assert.equal(waiting.explicitWait.until,now);
    if(legacyWait) fs.writeFileSync(file,JSON.stringify({...waiting,ownerAnswered:true,
      explicitWait:{...waiting.explicitWait,until:atFive+60*min}}));
    const moving={...queue,position:9,lastAdvanceAt:atSixteen};
    assert.equal(notifyQueueOwner(f.row,moving,f.launch,{now:atSixteen,policy,context:f.context,emit}),null);
    assert.equal(claimQueueChoice(f.row,{policy,since:queue.since,now:atSixteen}),null,'16 minutes without work does not switch a moving queue');
    const deadline=notifyQueueOwner(f.row,moving,f.launch,{now,policy,context:f.context,emit});
    assert.equal(deadline.noticeId,advisory.noticeId);
    assert.equal(claimQueueChoice(f.row,{policy,since:queue.since,now})?.choice.option.account,'ttadk','20 minutes without work switches even after an explicit wait');
    fs.rmSync(file);
  }
  console.log('PASS current and persisted legacy waits cannot hide an initial queue deadline');
  const hardQueue = withAstra => {
    const f = fixture(true, []);
    const doubao = 'doubao-seed-2.1-pro';
    addLane(f, 'trae', ASTRA, {readyAt:null,queueState:'queued',position:100,drainPerMin:0,mode:'low-priority'});
    addLane(f, 'trae', doubao, {mode:'priority',loadPercent:10});
    if (withAstra) addLane(f, 'ttadk', 'gpt-6.2-astra');
    f.raw.accounts.find(a=>a.id==='trae').quota=[{bucketId:ASTRA,priority:'depleted',
      usage:{used:100,limit:100,depleted:true,resetsAt:now+60*min}}];
    Object.assign(f.row,{model:ASTRA,effort:'xhigh'});
    const args = JSON.parse(f.launch.defaults['route-args']);
    args[0]='implement-hard';
    f.launch.defaults['route-args']=JSON.stringify(args);
    fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE, JSON.stringify(f.raw));
    return f;
  };
  for (const withAstra of [true, false]) {
    f=hardQueue(withAstra);
    const notice=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,emit});
    const downgrade=notice.options.find(o=>o.model==='doubao-seed-2.1-pro');
    assert.ok(downgrade?.belowTier);
    assert.match(notice.text,new RegExp(`${downgrade.id}: .*start=0 min; .*below tier; explicit choice only`));
    const first=notice.options[0];
    assert.ok(notice.text.split('\n')[2].startsWith(`${first.id}: `));
    assert.equal(first.model,SOL,'a queued Astra with no work falls through to the qualified company Sol lane');
    assert.equal(first.effort,'xhigh');
    assert.equal(JSON.parse(fs.readFileSync(queueDecisionFile(f.row))).autoOption?.id,first.id);
    const best=chooseBest(notice);
    assert.equal(best.status,3,best.reason);
    assert.equal(best.option.id,first.id);
    settleQueueChoice(f.row,'waiting',now);
    const explicit=requestQueueChoice(f.row,notice.noticeId,downgrade.id,null,now);
    assert.equal(explicit.exitCode,3);
    assert.equal(explicit.option.id,downgrade.id);
    fs.rmSync(queueDecisionFile(f.row));
  }
  for (const legacyOnly of [false,true]) {
    f=hardQueue(false);
    addLane(f,'trae','gpt-5.6-sol',{mode:'priority',loadPercent:25});
    const legacy='gpt-5.6-sol', newest='gpt-6.2-sol';
    addLane(f,'trae',newest,{mode:'low-priority',readyAt:null,queueState:'queued',position:150,drainPerMin:2});
    const account=f.raw.accounts.find(a=>a.id==='trae');
    const depleted={used:100,limit:100,depleted:true,resetsAt:now+60*min};
    account.quota.push({bucketId:newest,priority:'depleted',usage:depleted});
    const qualified=legacyOnly?legacy:SOL;
    if(legacyOnly) {
      account.catalog=account.catalog.filter(id=>id!==SOL);
      f.raw.lanes=f.raw.lanes.filter(l=>l.modelId!==SOL);
      f.raw.accounts.find(a=>a.id==='ttadk').catalog=[];
    }
    Object.assign(f.queue,{since:now-15*min,position:150,drainPerMin:2,drainMeasuredMinutes:5,drainMeasuredAt:now});
    fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(f.raw));
    const context=queueRouteContext(f.row,f.launch,now);
    const options=queueOptions(f.row,f.queue,f.launch,now,context);
    assert.deepEqual([options[0].account,options[0].model,options[0].effort],['trae',qualified,'xhigh']);
    assert.equal(options[0].automaticDefault,true);
    const mid={...f.queue,workStarted:true}, midOptions=queueOptions(f.row,mid,f.launch,now,context);
    assert.deepEqual([midOptions[0].model,midOptions[0].effort,midOptions[0].automaticDefault],[qualified,'xhigh',undefined]);
    const sourceArgs=JSON.parse(f.launch.defaults['route-args']);
    f.launch.defaults['route-args']=JSON.stringify([...sourceArgs,'--failures','1','--failure-kind','quality','--actual',`codex:${ASTRA}:xhigh@trae`]);
    assert.ok(!queueOptions(f.row,f.queue,f.launch,now).some(o=>o.model===qualified&&o.bestEligible),'a genuine Astra quality retry still blocks Sol');
  }
  console.log('PASS hard queue defaults keep the actual tier and effort; an exact downgrade ID stays selectable');
  f=fixture(true,[SOL,'gpt-6.2-astra']);
  addLane(f,'trae',ASTRA,{readyAt:null,queueState:'queued',position:501,drainPerMin:0,mode:'low-priority'});
  f.raw.personalPriority={account:'main',mode:'prefer-first',userDecisionRef:'standing:personal-priority-fixture',
    quote:'fixture personal seat is already approved',from:new Date(now-min).toISOString(),until:new Date(now+min).toISOString(),revoked:false};
  f.raw.accounts.find(a=>a.id==='main').budget.weekly={used:10,projected:20,resetsAt:now+2*min};
  f.row.effort='xhigh';
  const hardSolArgs=JSON.parse(f.launch.defaults['route-args']);
  hardSolArgs[0]='implement-hard';
  f.launch.defaults['route-args']=JSON.stringify(hardSolArgs);
  fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(f.raw));
  const hardSolNotice=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,emit});
  assert.equal(hardSolNotice.options[0].account,'ttadk');
  assert.ok(hardSolNotice.options.some(o=>o.account==='main'&&o.model==='gpt-6.2-astra'&&o.bestEligible),
    'personal Astra is also executable');
  const hardSolBest=chooseBest(hardSolNotice);
  assert.equal(hardSolBest.status,3,hardSolBest.reason);
  assert.equal(hardSolBest.option.account,'ttadk');
  assert.equal(hardSolBest.option.model,SOL);
  fs.rmSync(queueDecisionFile(f.row));
  console.log('PASS hard --best chooses startable company Sol before personal Astra');
  for (const capacity of ['priority', 'priority-short', 'priority-21-minute', '20-minute', '21-minute']) {
    f=fixture(true);
    const latest='gpt-6.2-sol';
    addLane(f,'trae',latest,{mode:'low-priority',readyAt:null,queueState:'queued',position:71,drainPerMin:0});
    addLane(f,'ttadk',latest);
    const older=f.raw.lanes.find(l=>l.accountId==='trae'&&l.modelId===SOL);
    const usage=(used)=>({used,limit:100,resetsAt:now+90*min});
    const priority=capacity.startsWith('priority');
    f.raw.accounts.find(a=>a.id==='trae').quota=[{bucketId:latest,priority:'depleted',usage:usage(100)},
      {bucketId:SOL,priority:priority?'available':'depleted',usage:capacity==='priority'?usage(0):priority
        ? {used:73,limit:80,remaining:7,resetsAt:now+90*min} : usage(100)}];
    if(capacity==='priority')Object.assign(older,{mode:'priority',readyAt:now,position:0,queueState:'ready'});
    else if(priority) {
      Object.assign(older,{mode:'priority',readyAt:null,position:null,drainPerMin:null,queueState:null,loadPercent:108});
      if(capacity==='priority-21-minute')older.lowQueue={position:21,drainPerMin:1};
      f.raw.etaHistory=Array.from({length:3},(_,i)=>({attemptId:`short-${i}`,category:'implement',
        effort:'high',minutes:50,accountId:'trae',modelId:SOL,attributed:true}));
    }
    else Object.assign(older,{lowQueue:{position:capacity==='20-minute'?20:21,drainPerMin:1}});
    Object.assign(f.row,{model:latest});
    Object.assign(f.queue,{position:71,workStarted:false});
    const args=JSON.parse(f.launch.defaults['route-args']);
    args[0]='implement';
    f.launch.defaults['route-args']=JSON.stringify(args);
    fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(f.raw));
    const context=queueRouteContext(f.row,f.launch,now), expected=capacity.endsWith('21-minute')?['ttadk',latest]:['trae',SOL];
    const options=queueOptions(f.row,f.queue,f.launch,now,context);
    assert.deepEqual([options[0].account,options[0].model],expected);
    assert.equal(options[0].bestEligible,true);
    assert.equal(options[0].automaticDefault,true);
    if (capacity==='priority-short' || capacity==='priority-21-minute') {
      const notice=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,context,emit});
      assert.equal(notice.skippedLanes[`trae:${latest}`],'no queue movement for 5 min');
      assert.equal(claimQueueChoice(f.row,{policy,since:f.queue.since,now}).choice.option.model,expected[1]);
      fs.rmSync(queueDecisionFile(f.row));
      if (capacity==='priority-short') {
        const estimate=queueOptionPlan(context,f.row,f.queue,options[0].candidateId,notice.noticeId,null,true)
          .plan.primary.estimate;
        assert.equal(estimate.headroom.allowed,false);
        assert.equal(estimate.balance.admission.highPriority,true);
        assert.equal(estimate.balance.admission.loadExceeded,false);
        assert.equal(notice.skippedLanes[`trae:${SOL}`],undefined);
      } else {
        assert.match(notice.text,/Skipped trae:gpt-6\.1-sol: predicted start 21 min exceeds 20 min/);
        const second={...f.row,model:SOL};
        const secondArgs=[...args,'--exclude-lane',`trae:${latest}`,'--auto-reroute-depth','1'];
        const launch={defaults:{...f.launch.defaults,'route-args':JSON.stringify(secondArgs),'auto-reroute-depth':1}};
        const secondContext=queueRouteContext(second,launch,now);
        const held={...f.queue,since:now-16*min,lastAdvanceAt:now,position:10};
        assert.equal(automaticQueueOption(second,held,launch,secondContext,'second-advisory'),null);
        const deadline=notifyQueueOwner(second,{...held,since:now-20*min},launch,{now,policy,context:secondContext,emit});
        assert.equal(deadline.skippedLanes[`trae:${SOL}`],'20 min without work');
        assert.equal(claimQueueChoice(second,{policy,since:now-20*min,now}).choice.option.account,'ttadk');
        fs.rmSync(queueDecisionFile(second));
      }
    }
    if (capacity==='priority') {
      assert.equal(options[0].candidateTrace.predicates.find(p=>p.ruleId==='pPreviousFloor').ok,true);
      const olderPlan=queueOptionPlan(context,f.row,f.queue,options[0].candidateId,'no-work-sol',null,true);
      assert.equal(olderPlan.plan.task.flags.actual,undefined,'the queue source is not carried as an actual tuple');
      const olderOtherAccount=context.snapshot.lanes.find(l=>l.accountId==='ttadk'&&l.modelId===SOL);
      const olderCandidate=olderPlan.plan.trace.candidates.find(r=>r.candidate.laneId===olderOtherAccount.id&&r.candidate.effort==='high').candidate;
      const midTurn=queueOptionPlan(context,f.row,{...f.queue,workStarted:true},olderCandidate.id,'mid-turn-sol',null,true);
      assert.equal(midTurn.plan.trace.candidates.find(r=>r.candidate.id===olderCandidate.id).predicates
        .find(p=>p.ruleId==='pPreviousFloor').reason.code,'RETRY_BELOW_ACTUAL_FLOOR',
        'useful work keeps the actual floor outside the existing same-account release fallback');
    }
  }
  console.log('PASS owner best and auto options use NORMAL Sol order for no-work turns');
  f=fixture(true, []);
  const savedArgs=JSON.parse(f.launch.defaults['route-args']);
  savedArgs[0]='implement-hard';
  savedArgs.push('--actual',`codex:${ASTRA}:xhigh@trae`);
  f.launch.defaults['route-args']=JSON.stringify(savedArgs);
  f.row.effort='xhigh';
  const olderFloor=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,emit});
  assert.equal(olderFloor.options[0].id,'wait','a saved actual floor survives a later explicit downgrade');
  assert.equal(olderFloor.options.find(o=>o.account==='ttadk')?.belowTier,true);
  fs.rmSync(queueDecisionFile(f.row));
  f=fixture(false,undefined,undefined,true);
  f.raw.personalFallback={...policy,enabled:false};
  f.raw.accounts.find(a => a.id === 'b').budget.weekly = { used:10, projected:20, resetsAt:now + 86400000 };
  fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE, JSON.stringify(f.raw));
  const quotaFirst=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,emit});
  assert.equal(quotaFirst.options[0].account,'b');
  assert.equal(quotaFirst.options[0].approvalRef,'standing:normal-tier-main-2026-11-24');
  assert.ok(quotaFirst.options.some(o=>o.model===TERRA && o.belowTier));
  assert.equal(JSON.parse(fs.readFileSync(queueDecisionFile(f.row))).autoOption,null);
  const quotaBest=chooseBest(quotaFirst);
  assert.equal(quotaBest.status,3,quotaBest.reason);
  assert.equal(quotaBest.option.id,quotaFirst.options[0].id);
  fs.rmSync(queueDecisionFile(f.row));
  console.log('PASS --best chooses b by quota ahead of a light company fallback');
  f=fixture(false,undefined,undefined,true);
  const legacy = {defaults:{...f.launch.defaults,'route-args':undefined,'routed-seat':JSON.stringify({
    name:f.row.name,project:f.row.project,category:'build-run',role:'primary',routeId:'route:fixture',effort:'high'})}};
  const incompleteRow = { ...f.row, effort: undefined };
  const legacyNotice = notifyQueueOwner(incompleteRow,f.queue,legacy,{now,policy,emit});
  assert.equal(JSON.parse(fs.readFileSync(queueDecisionFile(f.row))).row.effort, 'high');
  assert.match(legacyNotice.text,/derived from saved launch metadata/);
  assert.ok(legacyNotice.options.some(o => o.type === 'switch'));
  const exact = ['build-run','--impact','throwaway','--needs-cli','adb','--exclude-model','gemini'];
  fs.writeFileSync(process.env.ROUTE_LOG_FILE,JSON.stringify({kind:'route',routeId:'route:fixture',project:f.row.project,name:f.row.name,routeArgs:exact}));
  assert.deepEqual(queueSourceArgs(f.row,legacy),{args:exact});
  assert.deepEqual(queueSourceArgs(f.row,{defaults:{...legacy.defaults,'route-args':'truncated['}}),{args:exact});
  const secondSeat = {defaults:{...legacy.defaults,'routed-seat':JSON.stringify({
    ...JSON.parse(legacy.defaults['routed-seat']),category:'review',role:'second',needsGitWrite:true})}};
  const secondArgs = queueSourceArgs(f.row,secondSeat);
  assert.ok(secondArgs.derived && secondArgs.args.includes('--needs-git-write'), 'seats without standalone argv retain the Git requirement');
  fs.rmSync(queueDecisionFile(f.row)); fs.rmSync(process.env.ROUTE_LOG_FILE);
  let notice=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,context:f.context,emit});
  const choiceCommand=`codex-worker queue-choice --notice ${notice.noticeId} --best --owner ${owner}`;
  const short=hookEventLine({...notice,choiceCommand,summary:'long description '.repeat(200)});
  assert.ok(short.length<=500 && short.endsWith('\n'+choiceCommand));
  assert.ok(hookEventLine(notice).endsWith('\n'+notice.choiceCommand),'absolute devbox paths must not truncate an executable command');
  assert.ok(notice.text.startsWith(notice.choiceCommand));
  assert.ok(notice.choiceCommand.includes('--notice '+notice.noticeId+' --best'));
  assert.equal(notice.wake,true);assert.match(notice.text,/queued 6.0 min position=100 drain=0/);
  assert.ok(notice.options.some(o=>o.account==='trae'&&o.model===TERRA&&o.context==='fresh worker with the same brief'));
  assert.ok(notice.options.some(o=>o.account==='main'&&o.approvalRef&&!o.needsUserApproval),
    'an eligible standing personal approval remains available behind proper-tier company lanes');
  const bOption = notice.options.find(o => o.account === 'b' && o.bestEligible);
  assert.ok(bOption);
  assert.equal(queueOptionPlan(f.context,f.row,f.queue,bOption.candidateId,notice.noticeId).pick.account,'b');
  assert.ok(notice.options.every(o=>o.model!==ASTRA),'normal work cannot invent a personal Astra escalation');
  assert.ok(notice.options.some(o=>o.model==='opus'&&o.needsUserApproval));
  const hardContext={...f.context,task:createTaskSpec({...f.context.task,category:'debug'})};
  assert.ok(queueOptions(f.row,f.queue,f.launch,now,hardContext).some(o=>o.model==='fable'&&o.needsUserApproval));
  assert.deepEqual(notice.options.slice(-2).map(o=>o.id),['wait','park']);
  for(const o of notice.options)assert.ok(o.command.includes('queue-choice')&&o.command.includes('--owner')&&o.command.includes('--option'));
  assert.equal(notifyQueueOwner(f.row,f.queue,f.launch,{now:now+8*min,policy,context:f.context,emit}),null);
  const second=notifyQueueOwner(f.row,f.queue,f.launch,{now:now+10*min,policy,context:f.context,emit});
  assert.equal(second.wake,false,'an unchanged reminder does not wake the owner before the deadline');
  assert.equal(second.noticeCount,2);assert.match(second.text,/SECOND NOTICE/);
  assert.match(eventLine(second),/Your queue decision is still pending/);
  assert.equal(notifyQueueOwner(f.row,f.queue,f.launch,{now:now+13*min,policy,context:f.context,emit}),null);
  const deadline=notifyQueueOwner(f.row,f.queue,f.launch,{now:now+14*min,policy,context:f.context,emit});
  assert.equal(deadline.noticeCount,3);
  assert.equal(deadline.wake,true,'the 20-minute no-work deadline wakes before the next reminder');
  assert.equal(notifyQueueOwner(f.row,f.queue,f.launch,{now:now+23*min,policy,context:f.context,emit}),null);
  assert.equal(notifyQueueOwner(f.row,f.queue,f.launch,{now:now+24*min,policy,context:f.context,emit}).noticeCount,4);
  assert.equal(requestQueueChoice(f.row,notice.noticeId,notice.options.find(o=>o.model==='opus').id,null,now).exitCode,8);
  const approvedOption=notice.options.find(o=>o.model==='opus');
  assert.equal(requestQueueChoice(f.row,notice.noticeId,approvedOption.id,null,now).exitCode,8);
  const grant=approvedOption.approvalCommand.replace('<actual user decision reference>','fixture-user-decision')
    .replace('<approval expiry ISO>',new Date(Date.now()+3600000).toISOString());
  const approved=spawnSync('/bin/sh',['-c',grant],{encoding:'utf8',timeout:10000});
  assert.equal(approved.status,0,approved.stderr+approved.stdout);
  f.raw.approvals=JSON.parse(fs.readFileSync(path.join(tmp,'route-approvals.json')));
  fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(f.raw));
  assert.equal(requestQueueChoice(f.row,notice.noticeId,approvedOption.id,approved.stdout.trim(),Date.now()).exitCode,3);
  settleQueueChoice(f.row,'waiting',now);
  assert.equal(requestQueueChoice(f.row,notice.noticeId,'park',null,now).exitCode,3);
  assert.ok(claimQueueChoice(f.row));assert.equal(claimQueueChoice(f.row),null,'only one follower may execute an owner choice');
  settleQueueChoice(f.row,'waiting',now);assert.equal(JSON.parse(fs.readFileSync(queueDecisionFile(f.row))).choice,null);
  assert.equal(requestQueueChoice(f.row,notice.noticeId,notice.options.find(o=>o.account==='main'&&o.model===SOL).id,null,now).exitCode,3);
  settleQueueChoice(f.row,'selected',now);assert.equal(requestQueueChoice(f.row,notice.noticeId,'park',null,now).exitCode,2);
  fs.rmSync(queueDecisionFile(f.row));
  // A mistaken ending must not silence the same queue episode forever.
  f=fixture();
  const endedNotice=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,context:f.context,emit});
  settleQueueChoice(f.row,'ended',now);
  assert.equal(notifyQueueOwner(f.row,f.queue,f.launch,{now:now+9*min,policy,context:f.context,emit}),null);
  const renewed=notifyQueueOwner(f.row,f.queue,f.launch,{now:now+10*min,policy,context:f.context,emit});
  assert.notEqual(renewed.noticeId,endedNotice.noticeId);assert.equal(renewed.noticeCount,2);
  assert.throws(()=>requestQueueChoice(f.row,endedNotice.noticeId,'wait',null,now),/stale/);
  const stale=spawnSync(process.execPath,[path.join(root,'scripts/codex-worker.mjs'),'queue-choice','--notice',endedNotice.noticeId,'--best','--owner',owner],{env:process.env,encoding:'utf8'});
  assert.equal(stale.status,12);assert.equal(JSON.parse(stale.stdout).applied,false);assert.match(stale.stderr,/stale/);
  assert.equal(requestQueueChoice(f.row,renewed.noticeId,'park',null,now).exitCode,3);
  assert.equal(notifyQueueOwner(f.row,f.queue,f.launch,{now:now+20*min,policy,context:f.context,emit}),null,'pending choice is not replaced');
  assert.ok(claimQueueChoice(f.row));
  assert.equal(notifyQueueOwner(f.row,f.queue,f.launch,{now:now+20*min,policy,context:f.context,emit}),null,'claimed choice is not replaced');
  settleQueueChoice(f.row,'selected',now);
  settleQueueChoice(f.row,'ended',now);
  assert.equal(notifyQueueOwner(f.row,f.queue,f.launch,{now:now+20*min,policy,context:f.context,emit}),null,'executed choice is not reopened');
  fs.rmSync(queueDecisionFile(f.row));
  f=fixture(true);assert.ok(queueOptions(f.row,f.queue,f.launch,now,f.context).some(o=>o.account==='ttadk'&&!o.needsUserApproval));
  const tt=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,context:f.context,emit});
  assert.equal(requestQueueChoice(f.row,tt.noticeId,tt.options.find(o=>o.account==='ttadk').id,null,now).exitCode,3);
  settleQueueChoice(f.row,'ended',now);fs.rmSync(queueDecisionFile(f.row));
  const orphan={...f.row,thread:'orphan-choice-fixture',pid:null};
  saveQueue(f.profiles.trae.home,orphan.thread,f.queue);
  const orphanNotice=notifyQueueOwner(orphan,f.queue,f.launch,{now,policy,context:f.context,emit});
  const pending=requestQueueChoice(orphan,orphanNotice.noticeId,orphanNotice.options.find(o=>o.account==='ttadk').id,null,now,
    {deferSwitchValidation:true});
  assert.ok(pending.pending);
  flushQueueChoiceEvents(owner,now+min-1);
  assert.equal(queueChoiceResult(orphan,pending.choiceId),null,'reattachment gets time to register');
  const followerContext=saveWorkerContext({...orphan,pid:process.pid});
  flushQueueChoiceEvents(owner,now+min);
  assert.equal(queueChoiceResult(orphan,pending.choiceId),null,'the newly attached follower still owns dispatch');
  fs.rmSync(followerContext);
  flushQueueChoiceEvents(owner,now+min);
  flushQueueChoiceEvents(owner,now+min);
  assert.match(queueChoiceResult(orphan,pending.choiceId).reason,/no live follower/);
  assert.deepEqual(readEvents().filter(e=>e.choiceId===pending.choiceId).map(e=>e.kind),['queue-choice-failed']);
  fs.rmSync(queueDecisionFile(orphan));
  // A reminder drops the old TTADK option. Its ID cannot silently select a below-tier company lane.
  f=fixture(true);
  const beforeChange=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,context:f.context,emit});
  const gone=beforeChange.options.find(o=>o.account==='ttadk');
  f=fixture(false);
  const changed=notifyQueueOwner(f.row,f.queue,f.launch,{now:now+10*min,policy,context:f.context,emit});
  assert.ok(!changed.options.some(o=>o.id===gone.id));
  assert.equal(requestQueueChoice(f.row,changed.noticeId,gone.id,null,now).reasonCode,'noEligible');
  const compact=spawnSync(process.execPath,[path.join(root,'scripts/codex-worker.mjs'),'queue-choice','--notice',changed.noticeId,'--best'],
    {env:{...process.env,ORCHESTRATOR_OWNER:owner},encoding:'utf8'});
  assert.equal(compact.status,3,compact.stderr);assert.equal(JSON.parse(compact.stdout).pending,true);
  assert.equal(JSON.parse(compact.stdout).resultFile,queueDecisionFile(f.row));
  assert.ok(JSON.parse(compact.stdout).resultCommand.includes(queueDecisionFile(f.row)));
  assert.equal(JSON.parse(compact.stdout).option.id,changed.options[0].id);
  fs.rmSync(queueDecisionFile(f.row));
  f=fixture(false,[SOL],['max']);assert.ok(queueOptions(f.row,f.queue,f.launch,now,f.context).some(o=>o.account==='main'&&o.effort==='max'&&o.needsUserApproval));
  const midQueue={...f.queue,workStarted:true,workedMinutesBefore:24};
  assert.match(queueStallLabel(midQueue,now,f.row),/notice=none/);
  const midNotice=notifyQueueOwner(f.row,midQueue,f.launch,{now,policy,context:f.context,emit});
  assert.equal(midNotice.phase,'mid-turn');assert.equal(midNotice.workedMinutesBefore,24);assert.equal(midNotice.queuedMinutes,6);
  assert.match(queueStallLabel(midQueue,now,f.row),/notice=1/);
  for(const option of midNotice.options.filter(o=>o.type!=='wait'))assert.match(option.interruptionNote,/interrupt.*uncommitted/);
  const midTurn={status:'inProgress',items:[{type:'commandExecution',status:'completed'}]};
  assert.equal(queueChoiceSafety(midTurn,midQueue,{workStarted:true}),null);
  assert.match(queueChoiceSafety(midTurn,{...midQueue,completing:true}),/no longer queued/);
  assert.match(queueChoiceSafety(midTurn,midQueue,{runningTools:1}),/tool call is still running/);
  assert.match(queueChoiceSafety({...midTurn,items:[{type:'mcpToolCall',status:'inProgress'}]},midQueue),/tool call is still running/);
  assert.match(queueChoiceSafety({...midTurn,items:[{type:'commandExecution'}]},midQueue),/tool call is still running/,'unknown tool status cannot confirm idle');
  saveQueue(f.profiles.trae.home,f.row.thread,{...midQueue,runningTools:1});
  const busyChoice=requestQueueChoice(f.row,midNotice.noticeId,'park',null,now);
  assert.equal(busyChoice.busy,true);assert.equal(busyChoice.pending,true);assert.equal(busyChoice.exitCode,3);
  settleQueueChoice(f.row,'waiting',now);
  assert.equal(requestQueueChoice(f.row,midNotice.noticeId,'wait',null,now).exitCode,0);
  settleQueueChoice(f.row,'waiting',now);
  saveQueue(f.profiles.trae.home,f.row.thread,midQueue);
  assert.equal(requestQueueChoice(f.row,midNotice.noticeId,'park',null,now).exitCode,3);
  settleQueueChoice(f.row,'waiting',now);
  assert.equal(notifyQueueOwner(f.row,midQueue,f.launch,{now:now+9*min,policy,context:f.context,emit}),null);
  assert.equal(notifyQueueOwner(f.row,midQueue,f.launch,{now:now+10*min,policy,context:f.context,emit}).noticeCount,2);
  for(const ending of [{reporting:true},{completing:true},{state:'ready'}]) {
    assert.equal(notifyQueueOwner(f.row,{...midQueue,...ending},f.launch,{now:now+20*min,policy,context:f.context,emit}),null);
  }
  assert.equal(notifyQueueOwner(f.row,f.queue,f.launch,{now,policy:{...policy,enabled:false},context:f.context,emit}),null);
  fs.rmSync(queueDecisionFile(f.row),{force:true});f=fixture();
  assert.throws(()=>notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,context:f.context,emit:()=>{throw Error('fixture event write failed');}}));
  assert.equal(JSON.parse(fs.readFileSync(queueDecisionFile(f.row))).pendingNotice,true);
  const retried=notifyQueueOwner(f.row,f.queue,f.launch,{now:now+1,policy,context:f.context,emit});
  assert.equal(retried.noticeCount,1,'a failed emission is retried without suppressing or mislabelling the first notice');

  // A follower can miss the queue event while another observer publishes the
  // current notice. Detaching that follower must leave the owner command usable.
  for(const reason of ['stall','disconnect']) {
    const detachedAt=Date.now();
    process.env.ROUTE_NOW=String(detachedAt);
    fs.rmSync(queueDecisionFile(f.row),{force:true});f=fixture(undefined,undefined,undefined,undefined,detachedAt);
    saveQueue(f.profiles.trae.home,f.row.thread,{state:'ready',turnId:f.row.turn});
    const detachedRpc=path.join(tmp,`detached-${reason}.rpc.jsonl`);
    const detached=spawnSync(process.execPath,['--import',path.join(root,'scripts/test/fixtures/reroute-transport.mjs'),
      path.join(root,'scripts/codex-worker.mjs'),'--account','trae','start','--cwd',tmp,'--model',SOL,'--effort','high',
      '--sandbox','workspace-write','--name',f.row.name,'--owner',owner,'--project','fixture',
      '--route-args',f.launch.defaults['route-args'],'--stall-min',reason==='disconnect'?'0.1':'0.01',
      '--log',path.join(tmp,`detached-${reason}.log`),'--out',path.join(tmp,`detached-${reason}.md`),'Read the same brief.'],
      {env:{...process.env,REROUTE_FIXTURE:JSON.stringify({source:SOL,rpc:detachedRpc,watcherOnlyQueue:true,
        ...(reason==='stall'?{functionalSetupBudget:[600,8000]}:{disconnect:true})})},encoding:'utf8',timeout:15000});
    assert.equal(detached.error,undefined);assert.equal(detached.status,reason==='stall'?4:11,detached.stdout+detached.stderr);
    if(reason==='stall')assert.match(detached.stdout,/stalled: no events/);
    const detachedNotice=JSON.parse(fs.readFileSync(queueDecisionFile(f.row)));
    assert.equal(detachedNotice.status,'waiting','follower exit is not a queue episode ending');
    assert.throws(()=>requestQueueChoice({...f.row,owner:'another-owner'},detachedNotice.noticeId,'park'),/owned by another/);
    assert.throws(()=>requestQueueChoice(f.row,'old-notice','park'),/stale/);
    for(const changed of [{turnId:'another-turn'},{since:detachedNotice.since+1},{state:'ready'},{reporting:true}]) {
      saveQueue(f.profiles.trae.home,f.row.thread,{...detachedNotice.queue,turnId:f.row.turn,...changed});
      assert.throws(()=>requestQueueChoice(f.row,detachedNotice.noticeId,'park'),/no longer in this queue episode/);
    }
    saveQueue(f.profiles.trae.home,f.row.thread,{...detachedNotice.queue,turnId:f.row.turn});
    assert.equal(requestQueueChoice(f.row,detachedNotice.noticeId,'wait').exitCode,0);
    settleQueueChoice(f.row,'waiting');
    const parkCommand=detachedNotice.options.find(o=>o.id==='park').command;
    assert.equal(typeof parkCommand,'string',`${reason}: notice did not include an executable park command`);
    const parked=spawnSync('/bin/sh',['-c',parkCommand],
      {env:{...process.env,NODE_OPTIONS:`--import=${path.join(root,'scripts/test/fixtures/reroute-transport.mjs')}`,
        REROUTE_FIXTURE:JSON.stringify({source:SOL,rpc:detachedRpc})},encoding:'utf8',timeout:10000});
    assert.equal(parked.status,0,parked.stdout+parked.stderr);assert.equal(JSON.parse(parked.stdout).applied,true);
    assert.equal(JSON.parse(fs.readFileSync(queueDecisionFile(f.row))).status,'parked');
    const different=requestQueueChoice(f.row,detachedNotice.noticeId,'wait');
    assert.deepEqual([different.exitCode,different.applied,different.option.id],[2,false,'park']);
    assert.equal(requestQueueChoice(f.row,detachedNotice.noticeId,'park').applied,true);
    assert.equal(fs.readFileSync(detachedRpc,'utf8').trim().split('\n').map(JSON.parse).filter(c=>c.method==='turn/interrupt').length,1);
    console.log(`PASS watcher notice survives ${reason}; exact command reattaches and applies once`);
  }
  process.env.ROUTE_NOW=String(now);

  // A confirmed terminal turn retires its notice, including historical wait
  // followers that never set activeTurn.
  for(const status of ['completed','failed','interrupted']) {
    fs.rmSync(queueDecisionFile(f.row),{force:true});f=fixture();
    const endedNotice=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,context:f.context,emit});
    const ended=spawnSync(process.execPath,['--import',path.join(root,'scripts/test/fixtures/reroute-transport.mjs'),
      path.join(root,'scripts/codex-worker.mjs'),'--account','trae','wait','--thread','fixture'],
      {env:{...process.env,REROUTE_FIXTURE:JSON.stringify({source:SOL,rpc:path.join(tmp,`ended-${status}.rpc.jsonl`),readStatus:status})},encoding:'utf8',timeout:10000});
    assert.equal(ended.error,undefined);assert.equal(ended.status,status==='completed'?0:1,ended.stdout+ended.stderr);
    assert.equal(JSON.parse(fs.readFileSync(queueDecisionFile(f.row))).status,'ended');
    assert.throws(()=>requestQueueChoice(f.row,endedNotice.noticeId,'wait'),/ended notice/);
  }
  console.log('PASS queue notice options, owner choices, approval gates, +10m repeats, and work/disabled guards');

  // Real worker follower, fake hub, and the exact one-line owner command.
  f=fixture(true,[SOL,'gpt-6.2-astra']);
  f.raw.accounts.find(a=>a.id==='trae').catalog.push(ASTRA);
  f.raw.models.push({...f.raw.models[0],id:ASTRA});
  f.raw.lanes.push({...f.raw.lanes[0],id:`trae:${ASTRA}`,modelId:ASTRA,position:501,drainPerMin:0});
  f.row.model=ASTRA;f.row.effort='xhigh';
  const hardMid={...f.queue,workStarted:true,workedMinutesBefore:24};
  const hardMidContext={...f.context,snapshot:createSnapshot(f.raw),task:createTaskSpec({...f.context.task,category:'implement-hard',tier:'hard'})};
  const unavailableSol={...f.raw,accounts:f.raw.accounts.map(a=>['trae','ttadk'].includes(a.kind)?{...a,providerDenied:true}:a)};
  hardMidContext.snapshot=createSnapshot(unavailableSol);
  const hardOptions=queueOptions(f.row,hardMid,f.launch,now,hardMidContext);
  assert.ok(hardOptions.some(o=>o.model==='gpt-6.2-astra'&&o.approvalRef===companyCannotServeApprovalRef&&!o.needsUserApproval),
    'mid-turn hard queues list standing-approved personal Astra when no company Sol can serve');
  const hardPlan=queueOptionPlan(hardMidContext,f.row,hardMid,hardOptions.find(o=>o.model==='gpt-6.2-astra').candidateId,'fixture-mid-hard');
  assert.equal(hardPlan.plan.task.previousAttempts[0].usefulWork,true);
  assert.equal(hardPlan.plan.task.previousAttempts[0].state,'interrupted');
  assert.equal(hardPlan.blocked,false);
  console.log('PASS mid-turn hard queue lists personal Astra with honest interrupted-work evidence');
  f=fixture(true);
  f.raw.accounts.find(a=>a.id==='trae').catalog.push('gpt-6.2-astra');
  f.raw.models.push({...f.raw.models[0],id:'gpt-6.2-astra'});
  f.raw.lanes.push({...f.raw.lanes[0],id:'trae:gpt-6.2-astra',modelId:'gpt-6.2-astra',position:0,readyAt:now,mode:'priority',loadPercent:10,queueState:'ready'});
  f.raw.accounts.find(a=>a.id==='trae').quota.push({bucketId:'gpt-6.2-astra',priority:'available',usage:{used:0,limit:100,remaining:100,resetsAt:now+min}});
  const normalContext={...f.context,snapshot:createSnapshot(f.raw),task:createTaskSpec({...f.context.task,category:'implement',tier:'normal'})};
  const normalOptions=queueOptions(f.row,f.queue,f.launch,now,normalContext);
  assert.ok(normalOptions.every(o=>o.model!=='gpt-6.2-astra'),'neither manual nor automatic preview invents normal Astra overflow while Sol serves');
  f.raw.lanes.filter(l=>l.modelId===SOL).forEach(l=>{l.selectable=false;});
  const overflowContext={...normalContext,snapshot:createSnapshot(f.raw)};
  assert.ok(queueOptions(f.row,f.queue,f.launch,now,overflowContext).some(o=>o.model==='gpt-6.2-astra'&&o.bestEligible),'the real scoped normal overflow remains eligible when Sol cannot serve');
  console.log('PASS normal Astra options use the dispatch overflow filters');
  }
  if (recoveryContracts) {
  f=fixture(true);
  for (const drainPerMin of [null, 96, 1]) {
    const moving = {...f.queue,since:now-5*min,lastAdvanceAt:now-min,position:359,drainPerMin};
    const notice = notifyQueueOwner(f.row,moving,f.launch,{now,policy,context:f.context,emit:e=>e});
    assert.match(notice.summary,/^queue-waiting/);
    assert.equal(initialQueueSwitchDue(f.row,moving,f.context),false);
    assert.equal(automaticQueueOption(f.row,moving,f.launch,f.context,notice.noticeId),null);
    assert.equal(claimQueueChoice(f.row,{policy,since:moving.since,now}),null);
    fs.rmSync(queueDecisionFile(f.row));
  }
  const flat = {...f.queue,since:now-5*min,lastAdvanceAt:now-5*min,position:359,drainPerMin:0};
  assert.equal(initialQueueSwitchDue(f.row,flat,f.context),true);
  assert.equal(initialQueueSwitchDue(f.row,{...flat,lastAdvanceAt:flat.lastAdvanceAt+1},f.context),false);
  f=fixture(true);fs.rmSync(queueDecisionFile(f.row),{force:true});
  const moving={...f.queue,since:now-19.9*min,lastAdvanceAt:now-min};
  assert.equal(initialQueueSwitchDue(f.row,moving,f.context,{...policy,queueWaitMinutes:1}),false);
  assert.equal(initialQueueSwitchDue(f.row,{...moving,since:now-20*min},f.context,{...policy,queueWaitMinutes:60}),true);
  assert.equal(initialQueueSwitchDue({...f.row,model:'missing-catalog-model'},{...moving,since:now-5*min},f.context),false);
  const retryQueue={...f.queue,since:now-20*min};let clock=now,retryNotice;
  for (const delay of [2,4,8,16,30]) {
    const context={...f.context,now:clock,snapshot:createSnapshot({...f.raw,collectedFrom:clock,collectedThrough:clock,decisionAt:clock})};
    retryNotice=notifyQueueOwner(f.row,retryQueue,f.launch,{now:clock,policy,context,emit:e=>e});
    assert.ok(retryNotice);assert.ok(claimQueueChoice(f.row,{policy,since:retryQueue.since,now:clock}));
    settleQueueChoice(f.row,'waiting',clock,null,{exitCode:7,reason:'fixture replacement rejected'});
    const state=JSON.parse(fs.readFileSync(queueDecisionFile(f.row)));
    assert.equal(state.retryAt-clock,delay*min);
    assert.equal(queueNoticeDue(f.row,retryQueue,state.retryAt-1,policy),false,'reminders never shorten failed-attempt backoff');
    assert.equal(queueNoticeDue(f.row,retryQueue,state.retryAt,policy),true);
    clock=state.retryAt;
  }
  const failures=readEvents().filter(e=>e.kind==='queue-choice-failed'&&e.noticeId===retryNotice.noticeId);
  assert.equal(failures.filter(e=>e.wake).length,1,'only the first failed automatic attempt wakes the owner');
  fs.rmSync(queueDecisionFile(f.row));
  console.log('PASS shared 20-minute eligibility and exponential retry pacing preserve the queued source');
  f=fixture(true);
  const oldNotice=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,context:f.context,emit:e=>e});
  const oldChoice=requestQueueChoice(f.row,oldNotice.noticeId,'best',null,now);
  claimQueueChoice(f.row,{policy,since:f.queue.since,now});
  settleQueueChoice(f.row,'ended',now,null,{exitCode:7,code:'QUEUE_CONTROL_TIMEOUT',reason:'queue control RPC thread/read timed out after 3 attempts'},{choiceId:oldChoice.choiceId});
  const failed=queueChoiceResult(f.row,oldChoice.choiceId);
  const recoveryTransport=path.join(root,'scripts/test/fixtures/reroute-transport.mjs');
  const recoveryRpc=path.join(tmp,'manual-recovery-rpc.log');
  const recoverStatus=status=>spawnSync('/bin/sh',['-c',failed.relaunchCommand],{encoding:'utf8',timeout:15000,
    env:{...process.env,NODE_OPTIONS:`--import=${recoveryTransport}`,REROUTE_FIXTURE:JSON.stringify({source:'no-worker',rpc:recoveryRpc,readStatus:status})}});
  const activeRecovery=recoverStatus('inProgress');assert.notEqual(activeRecovery.status,0);assert.match(activeRecovery.stderr,/source interruption/);
  const stoppedRecovery=recoverStatus('interrupted');assert.equal(stoppedRecovery.status,0,stoppedRecovery.stderr);
  assert.match(stoppedRecovery.stdout,/route\.mjs.*--exclude-lane/);assert.match(stoppedRecovery.stdout,/queue-choice-recovery\..*\.json/);
  assert.ok(!fs.readFileSync(recoveryRpc,'utf8').split('\n').filter(Boolean).map(JSON.parse).some(r=>r.method==='turn/start'),
    'the recovery command prints a checked handoff launch after readback; it does not dispatch');
  const renewalAt=now+11*min;
  const renewedFacts={...f.raw,collectedFrom:renewalAt,collectedThrough:renewalAt,decisionAt:renewalAt};
  fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(renewedFacts));
  f.context.snapshot=createSnapshot(renewedFacts);
  const renewed=notifyQueueOwner(f.row,f.queue,f.launch,{now:now+11*min,policy,context:f.context,emit:e=>e});
  assert.ok(renewed&&renewed.noticeId!==oldNotice.noticeId);
  const reapplied=requestQueueChoice(f.row,oldNotice.noticeId,'best',null,now+11*min);
  assert.equal(reapplied.pending,true,reapplied.reason);assert.notEqual(reapplied.choiceId,oldChoice.choiceId);
  assert.equal(requestQueueChoice(f.row,renewed.noticeId,'best',null,now+11*min).choiceId,reapplied.choiceId);
  assert.equal(JSON.parse(fs.readFileSync(queueDecisionFile(f.row))).retryAt,null);
  claimQueueChoice(f.row,{policy,since:f.queue.since,now:now+11*min});
  settleQueueChoice(f.row,'selected',now+11*min);
  assert.equal(requestQueueChoice(f.row,oldNotice.noticeId,'best',null,now+11*min).applied,true);
  saveQueue(f.profiles.trae.home,f.row.thread,{...f.queue,since:now+12*min});
  const another=notifyQueueOwner(f.row,{...f.queue,since:now+12*min},f.launch,{now:now+18*min,policy,context:f.context,emit:e=>e});
  assert.ok(another);assert.throws(()=>requestQueueChoice(f.row,oldNotice.noticeId,'best',null,now+18*min),e=>e.exitCode===12);
  fs.rmSync(queueDecisionFile(f.row));
  console.log('PASS failed notice aliases reapply only in their exact queue episode');
  for(const cutoverStatus of ['starting','committed']) {
  f=fixture(true);
  const unresolvedNotice=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,context:f.context,emit:e=>e});
  const unresolvedChoice=requestQueueChoice(f.row,unresolvedNotice.noticeId,'best',null,now);
  claimQueueChoice(f.row,{policy,since:f.queue.since,now});
  const {randomUUID}=await import('node:crypto');
  const {writeQueueCutover,queueCutoverFile}=await import('../lib/queue-cutover.mjs');
  const {linkQueueChoiceCutover}=await import('../lib/queue-decision.mjs');
  const cutoverId=randomUUID();
  writeQueueCutover({id:cutoverId,owner:f.row.owner,status:cutoverStatus,source:f.row,...(cutoverStatus==='starting'
    ?{starting:{account:'ttadk',thread:'unacknowledged-successor'}}
    :{successor:{account:'ttadk',thread:'committed-successor',turn:'turn'}})});
  linkQueueChoiceCutover(f.row,unresolvedChoice.choiceId,cutoverId);
  const unresolvedResult=settleQueueChoice(f.row,'waiting',now,null,{exitCode:7,code:'QUEUE_CONTROL_TIMEOUT',reason:'queue control RPC thread/read timed out after 3 attempts'},
    {choiceId:unresolvedChoice.choiceId});
  assert.equal(JSON.parse(fs.readFileSync(queueDecisionFile(f.row))).status,'blocked');
  assert.throws(()=>requestQueueChoice(f.row,unresolvedNotice.noticeId,'best',null,now),e=>e.exitCode===13);
  assert.equal(queueNoticeDue(f.row,f.queue,now+20*min,policy),false,'an unconfirmed dispatch cannot produce another choice');
  const unresolvedRecovery=spawnSync('/bin/sh',['-c',unresolvedResult.relaunchCommand],{encoding:'utf8',timeout:15000,
    env:{...process.env,NODE_OPTIONS:`--import=${recoveryTransport}`,REROUTE_FIXTURE:JSON.stringify({source:'no-worker',rpc:recoveryRpc,readStatus:cutoverStatus==='starting'?'interrupted':'inProgress'})}});
  assert.notEqual(unresolvedRecovery.status,0);assert.match(unresolvedRecovery.stderr,cutoverStatus==='starting'?/successor dispatch is unconfirmed/:/successor must be terminal/);
  fs.rmSync(queueDecisionFile(f.row));fs.rmSync(queueCutoverFile(f.row.owner,cutoverId));
  }
  console.log('PASS unconfirmed and committed cutovers block duplicate dispatch after a failed receipt');
  f=fixture(true);fs.rmSync(queueDecisionFile(f.row),{force:true});
  const rooted=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,context:f.context,emit:e=>e});
  const waitCommand=rooted.options.find(o=>o.id==='wait').command;
  assert.match(waitCommand,/RULES_SHARED=/,'published commands pin the notice store');
  const foreignEnv={...process.env,ORCH_ROOT:path.join(tmp,'another-project')};delete foreignEnv.RULES_SHARED;
  const rootedWait=spawnSync('/bin/sh',['-c',waitCommand],{env:foreignEnv,encoding:'utf8',timeout:5000});
  assert.equal(rootedWait.status,0,rootedWait.stderr);assert.equal(JSON.parse(rootedWait.stdout).applied,true);
  const wrongOwner=spawnSync(process.execPath,[path.join(root,'scripts/codex-worker.mjs'),'queue-choice','--notice',rooted.noticeId,
    '--owner','b52dfe18-a840-414e-84e0-e21b3f9926af','--best'],{env:process.env,encoding:'utf8',timeout:5000});
  assert.equal(wrongOwner.status,14);assert.equal(JSON.parse(wrongOwner.stdout).reasonCode,'wrongOwner');
  const stale=spawnSync(process.execPath,[path.join(root,'scripts/codex-worker.mjs'),'queue-choice','--notice','missing-fixture-notice',
    '--owner',owner,'--best'],{env:process.env,encoding:'utf8',timeout:5000});
  assert.equal(stale.status,12);assert.equal(JSON.parse(stale.stdout).reasonCode,'stale');
  let endedState=JSON.parse(fs.readFileSync(queueDecisionFile(f.row)));endedState.status='ended';
  fs.writeFileSync(queueDecisionFile(f.row),JSON.stringify(endedState));
  assert.equal(requestQueueChoice(f.row,rooted.noticeId,'wait',null,now).applied,true,'ended observer notice reattaches the exact retained queue');
  endedState=JSON.parse(fs.readFileSync(queueDecisionFile(f.row)));endedState.status='ended';
  fs.writeFileSync(queueDecisionFile(f.row),JSON.stringify(endedState));saveQueue(f.profiles.trae.home,f.row.thread,{...f.queue,state:'ready'});
  assert.throws(()=>requestQueueChoice(f.row,rooted.noticeId,'best',null,now),e=>e.exitCode===13&&/ended/.test(e.message));
  f=fixture(true);fs.rmSync(queueDecisionFile(f.row),{force:true});
  for(const lane of f.raw.lanes)lane.selectable=false;
  fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(f.raw));
  const emptyContext={...f.context,snapshot:createSnapshot(f.raw)};
  const unavailable=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,context:emptyContext,emit:e=>e});
  assert.equal(unavailable.choiceCommand,null);assert.ok(unavailable.options.every(o=>!o.command));
  assert.match(unavailable.text,/no eligible alternative.*turn stays queued/);
  const noEligible=requestQueueChoice(f.row,unavailable.noticeId,'best',null,now);
  assert.equal(noEligible.exitCode,15);assert.ok(noEligible.optionDiagnostics.length);
  assert.ok(noEligible.optionDiagnostics.every(o=>!o.eligible&&o.reasons.length));
  f=fixture(true);fs.rmSync(queueDecisionFile(f.row),{force:true});
  const switching=notifyQueueOwner(f.row,f.queue,f.launch,{now,policy,context:f.context,emit:e=>e});
  const ttadkOption=switching.options.find(o=>o.type==='switch'&&o.account==='ttadk');
  const currentFile=queueDecisionFile(f.row);
  const requested=requestQueueChoice(f.row,switching.noticeId,ttadkOption.id,null,now);
  assert.ok(claimQueueChoice(f.row,{policy,since:f.queue.since,now}));
  const orphan=JSON.parse(fs.readFileSync(currentFile));delete orphan.choiceProcess;orphan.choicePid=99999999;
  fs.writeFileSync(currentFile,JSON.stringify(orphan));
  assert.equal(queueChoiceResult(f.row,requested.choiceId).applied,false);
  assert.equal(JSON.parse(fs.readFileSync(currentFile)).status,'waiting','dead pre-acceptance claim clears');
  f.raw.lanes.find(l=>l.accountId==='ttadk'&&l.modelId===ttadkOption.model).selectable=false;
  fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(f.raw));
  const expiredLane=requestQueueChoice(f.row,switching.noticeId,ttadkOption.id,null,now);
  assert.equal(expiredLane.reasonCode,'noEligible');assert.match(expiredLane.reason,/no substitute/);
  assert.ok(expiredLane.currentOptions.some(o=>o.id==='wait'));assert.ok(!expiredLane.currentOptions.some(o=>o.id===ttadkOption.id));
  const atLimit=JSON.parse(fs.readFileSync(currentFile));atLimit.launch.defaults['auto-reroute-depth']=2;
  fs.writeFileSync(currentFile,JSON.stringify(atLimit));
  const refusal=requestQueueChoice(f.row,switching.noticeId,'best',null,now);
  assert.equal(refusal.exitCode,10);assert.equal(refusal.reasonCode,'hopLimit');
  assert.deepEqual(refusal.availableActions.slice(0,2).map(o=>o.action),['wait','park']);
  assert.match(refusal.availableActions.at(-1).command,/route\.mjs.*--worker/);
  const refused=spawnSync(process.execPath,[path.join(root,'scripts/codex-worker.mjs'),'queue-choice','--notice',switching.noticeId,
    '--owner',owner,'--best'],{env:process.env,encoding:'utf8',timeout:5000});
  assert.equal(refused.status,10,refused.stderr);
  const recovery=JSON.parse(refused.stdout);
  assert.match(recovery.reason,/at most two reroute hops/);
  assert.match(recovery.relaunchCommand,/route\.mjs.*--worker/);
  assert.ok(refused.stderr.includes(recovery.relaunchCommand));
  assert.doesNotMatch(recovery.relaunchCommand,/--auto-reroute-depth/);
  f=fixture(true);fs.rmSync(queueDecisionFile(f.row),{force:true});
  const exhausted=f.raw.accounts.find(a=>a.id==='trae');exhausted.quota=[{bucketId:SOL,usage:{used:100,limit:100,remaining:0,depleted:true,resetsAt:now+60*min}}];
  const immediateQueue={...f.queue,since:now,lastAdvanceAt:now,position:295};
  const early=notifyQueueOwner(f.row,immediateQueue,f.launch,{now,policy,context:{...f.context,snapshot:createSnapshot(f.raw)},emit:e=>e});
  assert.equal(early,null,'quota exhaustion cannot produce a zero-minute notice or handoff');
  fs.rmSync(queueDecisionFile(f.row),{force:true});f=fixture(true);
  console.log('PASS fresh notice namespace, distinct rejection codes, unavailable option diagnostics and zero-minute waiting label');
  const due={...f.queue,since:now-20*min,position:359,drainPerMin:null};
  const ladder=fixture(true);
  const addTraeLane = (modelId, capacity) => {
    ladder.raw.accounts.find(a=>a.id==='trae').catalog.push(modelId);
    ladder.raw.models.push({...ladder.raw.models.find(m=>m.id===SOL),id:modelId});
    ladder.raw.lanes.push({...ladder.raw.lanes.find(l=>l.id===`trae:${SOL}`),id:`trae:${modelId}`,modelId,...capacity});
  };
  addTraeLane('gpt-6.2-sol',{selectable:false});
  addTraeLane('gpt-6.2-astra',{mode:'priority',position:0,loadPercent:10,queueState:'ready',readyAt:now});
  ladder.raw.accounts.find(a=>a.id==='trae').quota.push({bucketId:'gpt-6.2-astra',priority:'available',usage:{used:0,limit:100,remaining:100,resetsAt:now+min}});
  ladder.raw.lanes.find(l=>l.id===`trae:${SOL}`).selectable=false;
  ladder.raw.lanes.find(l=>l.id===`ttadk:${SOL}`).readyAt=now+min;
  ladder.context.snapshot=createSnapshot(ladder.raw);
  const withAstra = queueOptions({...f.row,model:'gpt-6.2-sol'},due,f.launch,now,ladder.context);
  assert.ok(!withAstra.some(o=>o.model==='gpt-6.2-astra'&&o.bestEligible),'Astra must not precede admitted Sol');
  assert.equal(withAstra.find(o=>o.automaticDefault)?.account,'ttadk','admitted Sol precedes immediate Astra');
  ladder.raw.lanes.find(l=>l.id===`ttadk:${SOL}`).selectable=false;ladder.context.snapshot=createSnapshot(ladder.raw);
  assert.equal(queueOptions({...f.row,model:'gpt-6.2-sol'},due,f.launch,now,ladder.context).find(o=>o.automaticDefault)?.model,'gpt-6.2-astra');

  f=fixture(true);
  const raceNotice=notifyQueueOwner(f.row,due,f.launch,{now,policy,context:f.context,emit:e=>e});
  const claimed=claimQueueChoice(f.row,{policy,since:due.since,now});
  const manual=requestQueueChoice(f.row,raceNotice.noticeId,'best',null,now);
  assert.equal(manual.pending,true);
  assert.equal(manual.choiceId,claimed.choice.id);
  assert.equal(manual.option.id,claimed.choice.option.id);
  settleQueueChoice(f.row,'selected',now);
  assert.equal(requestQueueChoice(f.row,raceNotice.noticeId,'best',null,now).option.id,manual.option.id);
  console.log('PASS moving/unknown 5-minute queue stays put; racing --best follows the same receipt');
  }
  const contractShared=process.env.RULES_SHARED;
  const contractApprovals=process.env.ROUTE_APPROVAL_FILE;
  let episodeIndex=0, queueWakeObserved=false;
  for(const [label,selection,ttReady] of [['dispatch-rejected',null,true],['accepted-dispatch-rejected',null,true],
    ['thread-dispatch-rejected',null,true],...['work-then-interrupt-0','work-then-interrupt-700','work-then-interrupt-1500','overlap-newer-no-committed-work','overlap-productive-source-stops','overlap-productive-source-refuses'].map(label=>[label,{account:'ttadk'},true]),['late-interrupt-4600',{account:'ttadk'},true],['late-interrupt-unavailable',{account:'ttadk'},true],['late-interrupt-8000',{account:'ttadk'},true],['late-interrupt-30000',{account:'ttadk'},true],['late-interrupt-owner',{account:'ttadk'},true],['late-interrupt-130000',{account:'ttadk'},true],['late-interrupt-tool',{account:'ttadk'},true],['late-interrupt-foreign',{account:'ttadk'},true],['late-interrupt-completed-first',{account:'ttadk'},true],['late-interrupt-completed-first-source-failed',{account:'ttadk'},true],['cancel-delayed',{account:'ttadk'},true],['cancel-late-work',{account:'ttadk'},true],['first-auto',null,true],['hard-first-auto',null,true],['depleted-first-auto',null,true],['deadline-first-auto',null,true],['strong-first-auto',null,true],['mid-auto',null,true],['mid-strong-auto',null,true],['no-switch',null,false],['continued',null,false],['work-started',null,false],['legacy-disabled',null,true],
    ['mid-wait',null,false],['mid-threshold',null,false],['mid-repeat',null,false],['mid-resume',{model:TERRA},false],
    ['mid-fresh',{account:'ttadk'},true],['mid-best',{account:'trae',model:SOL},true],
    ['mid-best-rejected',{account:'trae',model:SOL},true],['mid-park',{id:'park'},true],['mid-tool-running',null,false],
    ['mid-tool-race',null,false],['mid-stale',null,false],
    ['mid-deferred',{id:'park'},false],['mid-no-fresh',{id:'park'},false],['mid-ended-pending',{id:'park'},false],['mid-reporting',null,false],['mid-items-only',null,false],['mid-server-request',null,false],
    ['mid-complete-race',{id:'park'},false],
    ['dispatch-filter-rejected',{account:'ttadk'},true],['trae-resume',{model:TERRA},false],['ttadk',{account:'ttadk'},true],['best-second-hop',{account:'ttadk'},true],['personal',{account:'main',model:SOL},false],
    ['claude-approved',{model:'opus'},false],['cancel-silent',{id:'park'},false],['cancel-failed',{account:'ttadk'},true],['cancel-unverified-rollback',{account:'ttadk'},true],['cancel-unconfirmed',{account:'main',model:SOL},false],
    ['rpc-read-delayed',{account:'ttadk'},true],['rpc-read-once',{account:'ttadk'},true],['rpc-read-persistent',{account:'ttadk'},true],['rpc-interrupt-ack-lost',{account:'ttadk'},true],['rpc-interrupt-retry',{account:'ttadk'},true],['work-during-readback',{account:'ttadk'},true],['ready-notice-wait',{id:'wait'},true],['wait',{id:'wait'},false],['park',{id:'park'},false],['mid-note',null,false]]) {
    if(contractsOnly)continue;
    if(batch&&episodeIndex++%4!==batchNumber-1)continue;
    const caseIndex=process.argv.indexOf('--case');if(caseIndex>=0&&label!==process.argv[caseIndex+1])continue;
    if (handoffOnly && caseIndex<0 && !/^(work-then-interrupt|overlap-|late-interrupt)/.test(label) && !['dispatch-rejected','accepted-dispatch-rejected','thread-dispatch-rejected','work-during-readback','ready-notice-wait','cancel-delayed','cancel-late-work','cancel-failed','cancel-unverified-rollback','cancel-unconfirmed','deadline-first-auto','ttadk'].includes(label)) continue;
    // Every episode reuses fixture turn IDs. Its durable events and cutovers
    // must not depend on which earlier episodes share this batch.
    process.env.RULES_SHARED=path.join(tmp,'episodes',label);
    fs.mkdirSync(process.env.RULES_SHARED,{recursive:true});
    process.env.ROUTE_APPROVAL_FILE=path.join(process.env.RULES_SHARED,'route-approvals.json');
    const episodeNow=Date.now();
    process.env.ROUTE_NOW=String(episodeNow);
    const taskDir=path.join(process.env.RULES_SHARED,'task');
    const rerouteFile=path.join(taskDir,'reroute.json');
    fs.rmSync(queueDecisionFile(f.row),{force:true});f=fixture(ttReady,undefined,undefined,undefined,episodeNow,taskDir);
    // These independent scenarios reuse one public fixture turn ID. Do not
    // inherit an earlier scenario's durable owner-interrupt evidence.
    if(label.startsWith('late-interrupt'))fs.rmSync(path.join(tmp,'worker-launches','trae','fixture.json'),{force:true});
    fs.writeFileSync(process.env.ROUTE_LOG_FILE,'');
    const log=path.join(tmp,`${label}.log`),rpc=path.join(tmp,`${label}.rpc.jsonl`),out=path.join(tmp,`${label}.md`);
    if (label==='claude-approved') {
      linkTask('fixture','claude-link-fixture','fixture','trae');
      fs.writeFileSync(path.join(taskDir,'task.md'),'Do not inline this task prose across providers.\nLocal commit only; no push.\n');
    }
    const sharedTransport=path.join(root,'scripts/test/fixtures/reroute-transport.mjs');
    let transport=sharedTransport;
    if(label.startsWith('rpc-')) {
      transport=path.join(tmp,'queue-control-timeout-transport.mjs');
      fs.writeFileSync(transport,`import ${JSON.stringify(new URL('fixtures/reroute-transport.mjs',import.meta.url).href)};
import fs from 'node:fs';
import {queueDecisionFile} from ${JSON.stringify(new URL('../lib/queue-decision.mjs',import.meta.url).href)};
const config=JSON.parse(process.env.REROUTE_FIXTURE),flag=name=>{const at=process.argv.indexOf('--'+name);return at<0?null:process.argv[at+1];};
const account=flag('account'),model=flag('model'),source=account===(config.sourceAccount??'trae')&&model===config.source;
const original=WebSocket.prototype.send;
WebSocket.prototype.send=function(raw){
 const m=JSON.parse(raw),sourceRead=source&&m.method==='thread/read'&&m.params.threadId==='fixture';
 let state;try{state=JSON.parse(fs.readFileSync(queueDecisionFile({account,thread:'fixture',turn:'turn'})));}catch{}
 const record=()=>fs.appendFileSync(config.rpc,JSON.stringify({pid:process.pid,model,account,...m})+'\\n');
 if(sourceRead&&state?.status==='choosing'){
  if(config.queueReadTimeouts&&(this.queueReadTimeouts??0)<config.queueReadTimeouts){this.queueReadTimeouts=(this.queueReadTimeouts??0)+1;record();return;}
  if(config.queueReadDelayMs){setTimeout(()=>original.call(this,raw),config.queueReadDelayMs);return;}
 }
 if(source&&m.method==='turn/interrupt'&&m.params.threadId==='fixture'&&config.queueInterruptTimeout&&!this.queueInterruptDropped){
  this.queueInterruptDropped=true;if(config.queueInterruptTimeout==='ack-lost')this.interrupted=true;record();return;
 }
 return original.call(this,raw);
};
`);
    }
    const rejectedDispatch=['dispatch-rejected','thread-dispatch-rejected','accepted-dispatch-rejected'].includes(label);
    const firstAuto=label.endsWith('first-auto'), midAuto=['mid-auto','mid-strong-auto'].includes(label);
    const strongQueue=['strong-first-auto','mid-strong-auto'].includes(label), mid=label.startsWith('mid-');
    const bestSecondHop=label==='best-second-hop', hardAuto=label==='hard-first-auto';
    const midBest=label==='mid-best'||label==='mid-best-rejected', bestRejected=label==='mid-best-rejected';
    const sourceModel=midBest?'gpt-6.2-sol':bestSecondHop?'gpt-5.6-sol':hardAuto?ASTRA:SOL, sourceEffort=hardAuto?'xhigh':'high';
    if(midBest) {
      addLane(f,'trae',sourceModel,{readyAt:null,queueState:'queued',position:100,mode:'low-priority'});
      addLane(f,'ttadk',sourceModel,{readyAt:episodeNow+5*min});
      Object.assign(f.raw.lanes.find(l=>l.id===`trae:${SOL}`),{readyAt:episodeNow,queueState:'ready',position:0,mode:'priority',loadPercent:10});
      const usage=used=>({used,limit:100,resetsAt:episodeNow+90*min});
      f.raw.accounts.find(a=>a.id==='trae').quota=[{bucketId:sourceModel,priority:'depleted',usage:usage(100)},
        {bucketId:SOL,priority:'available',usage:usage(0)}];
      const sourceArgs=JSON.parse(f.launch.defaults['route-args']);sourceArgs[0]='implement';
      f.launch.defaults['route-args']=JSON.stringify(sourceArgs);
      fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(f.raw));
    }
    if(bestSecondHop) {
      addLane(f,'trae',sourceModel,{readyAt:null,queueState:'queued',position:100,mode:'low-priority'});
      f.raw.lanes.find(l=>l.id===`trae:${SOL}`).selectable=false;
      fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(f.raw));
    }
    if(hardAuto) {
      addLane(f,'trae',ASTRA,{readyAt:null,queueState:'queued',position:150,mode:'low-priority'});
      const sourceArgs=JSON.parse(f.launch.defaults['route-args']);sourceArgs[0]='implement-hard';
      f.launch.defaults['route-args']=JSON.stringify(sourceArgs);
      fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(f.raw));
    }
    const age=rejectedDispatch||firstAuto&&label!=='depleted-first-auto' ? 20 : mid ? (label==='mid-threshold' ? 5 : strongQueue ? 21 : 6)
      : firstAuto ? 5 : ['no-switch','continued'].includes(label) ? 40 : 6;
    // Each integration episode starts with the requested age, independently
    // of how long the preceding scenarios took to run.
    saveQueue(f.profiles.trae.home,'fixture',{...f.queue,since:episodeNow-age*min,lastAdvanceAt:episodeNow-age*min});
    fs.writeFileSync(process.env.PERSONAL_FALLBACK_FILE,JSON.stringify(label==='legacy-disabled'?{...policy,enabled:false}:['deadline-first-auto','depleted-first-auto','dispatch-rejected','thread-dispatch-rejected','accepted-dispatch-rejected'].includes(label)?{...policy,queueAutoChoiceAfterNotices:99}:!firstAuto&&!midAuto?{...policy,queueAutoChoiceAfterNotices:0}:policy));
    const depletedBucket={used:100,limit:100,remaining:0,depleted:true,resetsAt:episodeNow+60*min};
    if(label==='depleted-first-auto') {
      f.raw.accounts.find(a=>a.id==='trae').quota=[{bucketId:SOL,priority:'depleted',usage:depletedBucket}];
      fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(f.raw));
    }
    fs.writeFileSync(process.env.QUOTA_CACHE,JSON.stringify(label==='depleted-first-auto'||label==='continued'
      ? {codexAccounts:[{name:'trae',quota:{sampledAt:episodeNow,daily:{[SOL]:depletedBucket}}}]} : {}));
    const args=['--import',transport,path.join(root,'scripts/codex-worker.mjs'),'--account','trae',label==='continued'?'turn':'start',
      ...(label==='continued'?['--thread','fixture']:[]),'--cwd',tmp,'--model',sourceModel,
      '--effort',sourceEffort,'--sandbox','workspace-write','--name','queue-test','--owner',owner,'--project','fixture','--task-dir',taskDir,
      ...(bestSecondHop?['--auto-reroute-depth','1']:[]),
      ...(label==='ttadk' ? ['--routed-seat',JSON.stringify({category:'analysis',role:'primary',name:f.row.name,project:f.row.project,account:'trae',model:SOL,effort:'high',sandbox:'workspace-write'})]
        : ['--route-args',f.launch.defaults['route-args'],'--queue-patience-min',label==='legacy-disabled'?'0.01':strongQueue?'20':'30']),
      ...(strongQueue?['--queue-alternative',JSON.stringify({decision:'C-20261201-25'})]:[]),'--log',log,'--out',out,'Read the same brief.'];
    const lateInterrupt=label.startsWith('late-interrupt'), workRace=label.startsWith('work-then-interrupt-'), overlap=label.startsWith('overlap-');
    const overlapRetainsSource=overlap && !label.endsWith('source-stops');
    const noRecovery=['late-interrupt-owner','late-interrupt-130000','late-interrupt-tool','late-interrupt-foreign'].includes(label);
    const sourceFailed=label==='late-interrupt-completed-first-source-failed';
    const completedFirst=label==='late-interrupt-completed-first'||sourceFailed;
    const cancelCase=label.startsWith('cancel-')||overlap||lateInterrupt;
    const fixtureCancel = {'cancel-silent':'silent','cancel-delayed':'delayed','cancel-late-work':'work-race','cancel-unconfirmed':'unconfirmed','cancel-failed':'failed','cancel-unverified-rollback':'work-race'}[label];
    const manualInterrupt=selection && selection.id!=='wait' && !['mid-no-fresh','mid-ended-pending'].includes(label);
    const expectInterrupt=!bestRejected&&label!=='work-during-readback'&&label!=='dispatch-filter-rejected'&&label!=='rpc-read-persistent'&&(firstAuto||label==='legacy-disabled'||manualInterrupt);
    // This subprocess watchdog also covers routing, startup, and result cleanup
    // at low scheduling priority. Queue/cutover deadlines are asserted below.
    const followerTimeoutMs=60000;
    // Don't let a fake natural completion race the approval/choice subprocesses
    // or the follower's next queue poll. Only passive cases complete on a timer.
    const config={source:sourceModel,rpc,quiet:true,quietKeepAliveMs:followerTimeoutMs,queueAgeMin:age,
      queueChooseBest:bestSecondHop||midBest||label.startsWith('rpc-'),
      waitForPendingReceipt:label==='ttadk'||label==='dispatch-filter-rejected',
      complete:overlapRetainsSource||['cancel-silent','cancel-late-work','cancel-unverified-rollback'].includes(label)||!selection&&!expectInterrupt,completeDelayMs:label==='cancel-silent' ? 8500 : ['cancel-late-work','cancel-unverified-rollback'].includes(label) ? 14500 : 3500,
      completeAfterOwnerChoice:!!selection&&!expectInterrupt,
      workDuringSuccessorRead:label==='work-during-readback',rollbackUnconfirmed:label==='cancel-unverified-rollback',readyAfterNotice:label==='ready-notice-wait',acceptedReplacementFailure:label==='accepted-dispatch-rejected',childFails:label==='accepted-dispatch-rejected',rejectReplacementStart:label==='dispatch-rejected',rejectReplacementThread:label==='thread-dispatch-rejected',queueOwnerSelect:selection,queueOwnerApprove:label==='claude-approved',progress:label==='work-started',
      // Exercise an approval arriving after the passive completion deadline.
      ...(label==='claude-approved'?{queueOwnerDelayMs:4000}:{}),
      ...(mid?{midTurn:true,midWorkMinutes:24,midToolRunning:label==='mid-tool-running',midToolType:'mcpToolCall',
        midReadRunning:label==='mid-tool-race',queueWhileReporting:label==='mid-reporting',
        midWithoutReady:['mid-items-only','mid-server-request'].includes(label),midServerRequest:label==='mid-server-request',
        midSamples:strongQueue ? [5,20,21] : midAuto||label==='mid-repeat' ? [5,5.01,15.01] : [5]}:{}),
      ...(fixtureCancel?{cancel:fixtureCancel}:{})};
    if(lateInterrupt)Object.assign(config,{cancel:'work-then-interrupt',sourceWorkInterruptDelayMs:label==='late-interrupt-4600'||label.endsWith('unavailable')?4600:8000,
      lateInterruptRecovery:true,rejectRecoveryLane:label.endsWith('unavailable'),completedFirstSuccessor:completedFirst,sourceTerminalStatus:sourceFailed?'failed':null,
      manualRelaunchAtMs:label==='late-interrupt-owner'?7000:null,
      lateGuard:({'late-interrupt-owner':'owner','late-interrupt-tool':'completed-work','late-interrupt-foreign':'foreign','late-interrupt-130000':'expired'})[label],
      virtualLateMs:label==='late-interrupt-130000'?130000:label==='late-interrupt-30000'||label==='late-interrupt-tool'?30000:null,
      idleLookingSource:['late-interrupt-8000','late-interrupt-30000'].includes(label)});
    if(workRace)Object.assign(config,{cancel:'work-then-interrupt',sourceWorkInterruptDelayMs:Number(label.split('-').at(-1))});
    if(overlap)Object.assign(config,{cancel:'overlap',overlap:label.slice('overlap-'.length)});
    if (label==='mid-note') config.midNote=true;
    if (label==='mid-stale') config.readyDuringRead=true;
    if (['mid-deferred','mid-no-fresh','mid-ended-pending'].includes(label)) config.chooseDuringTool=true;
    if (label==='mid-no-fresh') config.noFreshQueue=true;
    if (label==='mid-ended-pending') config.endWithPending=true;
    if(label==='mid-complete-race')config.cancel='completed';
    if(label==='rpc-read-delayed')config.queueReadDelayMs=3500;
    else if(label.startsWith('rpc-read-'))config.queueReadTimeouts=label==='rpc-read-once'?1:3;
    if(label==='rpc-interrupt-ack-lost')config.queueInterruptTimeout='ack-lost';
    if(label==='rpc-interrupt-retry')config.queueInterruptTimeout='retry';
    if(label==='dispatch-filter-rejected'||bestRejected)config.rejectSelectedOptionBeforeInterrupt=true;
    const r=spawnSync(process.execPath,args,{env:{...process.env,REROUTE_FIXTURE:JSON.stringify(config)},encoding:'utf8',timeout:followerTimeoutMs});
    if(r.error?.code==='ETIMEDOUT') {
      let state, dispatch;
      try {state=JSON.parse(fs.readFileSync(queueDecisionFile(f.row)));} catch {}
      try {dispatch=JSON.parse(fs.readFileSync(rerouteFile));} catch {}
      if(dispatch?.t<episodeNow)dispatch=undefined;
      const {readQueueCutover}=await import('../lib/queue-cutover.mjs');
      const cutover=dispatch?.queueCutoverId&&readQueueCutover(owner,dispatch.queueCutoverId);
      console.error(`${label} state notice=${state?.status} dispatch=${dispatch?.status} cutover=${cutover?.status}`);
      console.error(`${label} watchdog: ${JSON.stringify({notice:state?.status, auto:state?.autoOption?.id,
        options:state?.options?.map(option=>option.id), dispatch:dispatch?.status, error:dispatch?.error?.message})}`);
    }
    if(label==='depleted-first-auto'||label==='continued') assert.match(r.stderr,/lane-depleted: trae:gpt-6.1-sol.*--exclude-lane trae:gpt-6.1-sol/);
    assert.equal(r.error===undefined,true,`${label}: ${r.error?.message??''}\n${r.stderr??''}\n${r.stdout?.slice(-3500)??''}`);assert.equal(r.status,label==='late-interrupt-unavailable'||noRecovery||sourceFailed?1:0,r.stderr+r.stdout);
    const calls=fs.readFileSync(rpc,'utf8').trim().split('\n').map(JSON.parse);
    const interrupts=calls.filter(c=>c.method==='turn/interrupt');
    const suppressed=['legacy-disabled','mid-tool-running','mid-note','mid-stale','work-started'].includes(label);
    if(label==='ready-notice-wait'){const retained=calls.find(c=>c.method==='fixture/retained-notice');assert.ok(retained);assert.equal(retained.before,retained.after,'ready metadata preserves the choosable notice');}
    const sourceInterrupts=interrupts.filter(c=>c.params.threadId==='fixture');
    if(overlap||label==='cancel-unconfirmed')assert.ok(sourceInterrupts.length>=2,label);
    else assert.equal(sourceInterrupts.length,expectInterrupt?(['rpc-interrupt-retry','cancel-silent'].includes(label)?2:1):0,label);
    if (sourceInterrupts.length && (firstAuto || selection?.account) && !cancelCase) {
      const replacement = calls.findIndex(c=>c.method==='turn/start' && c.pid!==sourceInterrupts[0].pid);
      assert.ok(replacement>=0 && (mid?replacement>calls.indexOf(sourceInterrupts[0]):replacement<calls.indexOf(sourceInterrupts[0])),
        mid?'mid-turn successor starts after source interrupt':'no-work successor starts before source interrupt');
    }
    const decisionFile=queueDecisionFile(f.row);
    assert.equal(fs.existsSync(decisionFile),!suppressed,`${label}: queue notice state`);
    const decision=suppressed?null:JSON.parse(fs.readFileSync(decisionFile));
    if(decision) assert.ok(decision.noticeCount>=1,label);
    if(mid&&decision) {
      assert.equal(decision.queue.workStarted,true,label);
      assert.equal(decision.queue.workedMinutesBefore,24,label);
      if(midAuto) {
        assert.equal(decision.autoOption,null,label);
        assert.equal(calls.filter(c=>c.method==='turn/start').length,1,label);
        const reminder=readEvents().find(e=>e.noticeId===decision.noticeId && e.phase==='mid-turn' && e.wake && e.owner===owner);
        assert.ok(reminder,label);
        if(strongQueue) assert.ok(reminder.queuedMinutes>=20,'a mid-turn requeue remains advisory past the initial deadline');
      }
      if(config.chooseDuringTool) {
        const result=calls.find(c=>c.method==='fixture/choice-result');
        assert.equal(result?.status,3,result?.stderr??label);assert.deepEqual(
          [JSON.parse(result.stdout).applied,JSON.parse(result.stdout).pending],[false,true]);
        assert.equal(decision.status,label==='mid-deferred'?'parked':'ended');
        assert.equal(Object.values(decision.choiceResults).at(-1).applied,label==='mid-deferred');
      }
    }
    // Park and Claude dispatch can exit the fixture follower before its
    // asynchronous owner subprocess's close callback; their outcomes are
    // covered by the reattach receipt and tracked launcher assertions.
    if(selection && !config.chooseDuringTool && !cancelCase && selection.id!=='park' && !['claude-approved','dispatch-filter-rejected'].includes(label)) {
      const result=calls.find(c=>c.method==='fixture/choice-result');
      if(selection.id==='wait') {
        assert.equal(result?.status,0,result?.stderr??label);assert.equal(JSON.parse(result.stdout).applied,true,label);
      } else {
        assert.equal(result?.status,3,result?.stderr??label);
        const pending=JSON.parse(result.stdout);
        assert.equal(pending.pending,true);
        assert.equal(decision.choiceResults[pending.choiceId]?.applied,!bestRejected&&label!=='work-during-readback'&&label!=='rpc-read-persistent',label);
      }
    }
    if(rejectedDispatch) {
      const diagnostic=JSON.parse(fs.readFileSync(rerouteFile));
      assert.ok(diagnostic.selection.option.model);assert.ok(diagnostic.candidateTrace);
      assert.ok(calls.some(c=>c.method===(label==='thread-dispatch-rejected'?'thread/start':'turn/start')&&c.account==='ttadk'));
      assert.match(r.stderr,label==='accepted-dispatch-rejected'?/replacement (?:failed before source interruption|turn failed or is unconfirmed before source interruption|exited .* before source interruption)/:/replacement exited .* before hub acceptance/);
      assert.ok(Object.values(decision.choiceResults).some(receipt=>!receipt.applied&&!receipt.pending));
      assert.ok(!readEvents().some(e=>e.account==='ttadk'&&e.event==='failed'),'provisional failure must not mark the task failed');
      assert.match(fs.readFileSync(out,'utf8'),/DONE original/);
    }
    if(label==='work-during-readback'){assert.equal(sourceInterrupts.length,0);assert.match(fs.readFileSync(out,'utf8'),/DONE original/);}
    if(label==='cancel-failed') {
      assert.match(fs.readFileSync(out,'utf8'),/DONE automatic replacement/,'failed original never rolls back the accepted successor');
      const diagnostic=JSON.parse(fs.readFileSync(rerouteFile));
      assert.equal(diagnostic.from.cancellationResult,'confirmed-failed-no-work');
    }
    if(label==='cancel-unverified-rollback') {
      const diagnostic=JSON.parse(fs.readFileSync(rerouteFile));
      const {readQueueCutover}=await import('../lib/queue-cutover.mjs');
      assert.equal(readQueueCutover(owner,diagnostic.queueCutoverId).status,'blocked');
      const {readEventHistory}=await import('../lib/worker-events.mjs');const blocked=readEventHistory().filter(e=>e.kind==='queue-cutover-blocked');assert.ok(blocked.some(e=>e.text.includes('fixture')&&e.text.includes('fresh-successor')),JSON.stringify({error:diagnostic.error,alerts:blocked.map(e=>({kind:e.kind,thread:e.thread,hasSource:e.text?.includes('fixture'),hasNext:e.text?.includes('fresh-successor')}))}));
    }
    if(firstAuto) {
      const state=decision;
      assert.equal(state.noticeCount,1,label);
      assert.equal(state.decision.decidedBy,'auto'); assert.equal(state.decision.option.account,hardAuto?'trae':'ttadk');
      if(hardAuto) assert.deepEqual([state.decision.option.model,state.decision.option.effort],[SOL,'xhigh']);
      if (strongQueue) {
        const recovery=JSON.parse(fs.readFileSync(rerouteFile));
        assert.equal(recovery.route.queuePatienceMin,20,'the successor keeps the confirmed no-work deadline');
      }
      const audit=fs.readFileSync(process.env.ROUTE_LOG_FILE,'utf8').trim().split('\n').map(JSON.parse);
      for(const kind of ['route','launch','reroute']) assert.ok(audit.some(r=>r.kind===kind && r.decidedBy==='auto' && r.ownerDecision===state.noticeId),kind);
      const decisionEvents = readEvents().filter(e=>e.noticeId===state.noticeId && e.decidedBy==='auto' && e.wake);
      assert.equal(decisionEvents.length,1);
      assert.equal(decisionEvents[0].owner,f.row.owner);
      assert.match(decisionEvents[0].text,/^Automatic queue decision/);
      assert.ok(!('secretaryRelay' in decisionEvents[0]));
    }
    if(label==='mid-tool-race')assert.ok(readEvents().some(e=>e.noticeId===decision.noticeId && e.owner===owner && e.wake
      && /Confirm live turn status before interrupting/.test(e.summary)), 'unconfirmed snapshots permit an owner reminder, not interruption');
    if(['mid-resume','mid-fresh','mid-best'].includes(label)) {
      const turns=calls.filter(c=>c.method==='turn/start');
      assert.equal(turns.length,2,'exactly one fresh worker continues a mid-turn source');
      const sourceRead=calls.findIndex((c,i)=>i>calls.indexOf(sourceInterrupts[0])&&c.method==='thread/read'&&c.params.threadId==='fixture');
      assert.ok(sourceRead>0 && sourceRead<calls.indexOf(turns[1]),'source is read back before successor work');
      const prompt=turns[1].params.input.map(i=>i.text??'').join(' ');
      assert.match(prompt,/Recent assistant messages[\s\S]*completed predecessor stage/);
      assert.match(prompt,/git status --short/);
      assert.match(prompt,/git diff --stat HEAD/);
      assert.equal(turns[1].params.cwd,turns[0].params.cwd);
    }
    if(midBest) {
      const {choiceId,requested,option}=JSON.parse(calls.find(c=>c.method==='fixture/choice-result').stdout);
      assert.equal(requested,'best');
      assert.deepEqual([option.account,option.model,option.effort],['trae',SOL,'high']);
      const receipt=decision.choiceResults[choiceId];
      const event=readEvents().find(e=>e.choiceId===choiceId&&e.wake);
      if(bestRejected) {
        assert.equal(receipt.exitCode,8);
        assert.match(receipt.reason,/recheck before source interruption.*(?:LANE_NOT_EVIDENCED|selected tuple is no longer)/);
        assert.match(receipt.retryCommand,/queue-choice.*--best/);
        assert.match(receipt.relaunchCommand,/route\.mjs.*implement.*--worker/);
        assert.match(receipt.relaunchInstructions,/every involved turn is confirmed terminal/);
        assert.ok(event?.text.includes(receipt.reason)&&event.text.includes(receipt.relaunchCommand));
        assert.ok(r.stderr.includes(receipt.relaunchCommand));
        assert.equal(calls.filter(c=>c.method==='thread/start').length,1,'refusal leaves only the original turn');
        assert.match(fs.readFileSync(out,'utf8'),/DONE original/);
      } else {
        assert.equal(receipt.successorThread,'fresh-successor-trae');
        assert.equal(event?.kind,'queue-choice-applied');
      }
    }
    if(label==='mid-park') {
      const receipt=Object.values(decision.choiceResults).at(-1);
      assert.match(receipt.relaunchCommand,/--exclude-lane.{1,6}trae:gpt-6\.1-sol/);
      assert.match(receipt.relaunchCommand,/route\.mjs.*codex-worker\.mjs/s);
      assert.equal(calls.filter(c=>c.method==='turn/start').length,1);
      const relaunchRpc=rpc+'.park-relaunch';
      const relaunched=spawnSync('/bin/sh',['-c',receipt.relaunchCommand],{encoding:'utf8',timeout:20000,
        env:{...process.env,ROUTE_NOW:String(Date.now()),NODE_OPTIONS:`--import=${transport}`,REROUTE_FIXTURE:JSON.stringify({source:'no-original',rpc:relaunchRpc})}});
      assert.equal(relaunched.error,undefined);assert.equal(relaunched.status,0,relaunched.stderr+relaunched.stdout);
      const runs=fs.readFileSync(relaunchRpc,'utf8').trim().split('\n').map(JSON.parse).filter(c=>c.method==='turn/start');
      assert.equal(runs.length,1,'the parked receipt launches exactly one replacement');
      assert.equal(runs[0].account,'ttadk');
      assert.match(runs[0].params.input.map(i=>i.text??'').join(' '),/Recent assistant messages[\s\S]*completed predecessor stage/);
    }
    if(label==='mid-complete-race') {
      assert.match(r.stdout,/final: DONE original completed during queue choice/);
      assert.doesNotMatch(r.stderr,/queue-choice-blocked/);
      assert.equal(calls.filter(c=>c.method==='thread/start').length,1,'completion wins without a replacement');
    }
    if(label==='trae-resume')assert.ok(calls.some(c=>c.method==='thread/start'&&c.model===TERRA),'chosen TRAE model starts separately');
    if(label==='personal'){
      assert.ok(calls.some(c=>c.method==='thread/start'&&c.account==='main'));
      const reroute=JSON.parse(fs.readFileSync(rerouteFile));
      assert.ok(reroute.route.pick.approvalRef?.startsWith('standing:'));assert.equal(reroute.route.needsUserOK.length,0);
    }
    if(label==='dispatch-filter-rejected') {
      assert.equal(calls.filter(call=>call.method==='turn/start').length,2,'the accepted successor is rolled back when eligibility changes before cutover');
      assert.equal(interrupts.length,1,'only the successor receives a rollback interrupt');
      const choice=calls.find(call=>call.method==='fixture/choice-result');
      assert.equal(choice.status,3);
      const {choiceId}=JSON.parse(choice.stdout);
      assert.equal(decision.choiceResults[choiceId]?.exitCode,8);
      assert.match(fs.readFileSync(out,'utf8'),/DONE original/);
    }
    if(label.startsWith('rpc-')) {
      const pending=JSON.parse(calls.find(c=>c.method==='fixture/choice-result').stdout);
      const result=decision.choiceResults[pending.choiceId];
      if(label==='rpc-read-delayed') {
        const rows=fs.readFileSync(log,'utf8').split('\n').flatMap(line=>{try{return[JSON.parse(line)];}catch{return[];}});
        assert.ok(rows.some(row=>row.rpc==='late-reply'),'expired read replies are observed only as metadata');
        assert.ok(!rows.some(row=>row.id!==undefined&&!row.method&&Object.hasOwn(row,'result')),'expired replies never log their payload');
      }
      if(label==='rpc-read-persistent') {
        assert.equal(result.applied,false);assert.match(result.reason,/thread\/read timed out after 3 attempts/);
        assert.match(result.interruptCommand,/interrupt.*--thread fixture.*--turn turn/);
        assert.match(result.relaunchInstructions,/--exclude-lane.*handoff/);
        assert.ok(r.stderr.includes(result.interruptCommand));
        assert.equal(calls.filter(c=>c.method==='turn/start').length,1,'persistent read timeout dispatches no successor');
      } else {
        assert.equal(result.applied,true);assert.equal(calls.filter(c=>c.method==='turn/start').length,2,'retry launches one successor');
        for(let replay=0;replay<3;replay++)assert.equal(requestQueueChoice(f.row,decision.noticeId,'best',null,Date.now()).applied,true);
        assert.equal(calls.filter(c=>c.method==='turn/start').length,2,'replaying an applied choice never launches again');
      }
    }
    if(label==='ttadk')assert.ok(calls.some(c=>c.method==='thread/start'&&c.account==='ttadk'));
    if(config.waitForPendingReceipt) {
      const returned=calls.find(c=>c.method==='fixture/choice-result');
      const {choiceId,pending}=JSON.parse(returned.stdout);
      assert.ok(choiceId&&pending);
      assert.ok(returned.elapsedMs<4000,`choice took ${returned.elapsedMs}ms`);
      assert.ok(calls.indexOf(returned)<calls.findIndex(c=>c.method==='fixture/released-replacement'));
      const result=decision.choiceResults[choiceId];
      assert.equal(result.applied,label==='ttadk');
      // Replay the durable event after simulating a crash before its acknowledgement.
      fs.writeFileSync(decisionFile,JSON.stringify({...decision,choiceResultEvents:{[choiceId]:{noticeId:decision.noticeId,result}}}));
      flushQueueChoiceEvents(owner);flushQueueChoiceEvents(owner);
      const outcomeEvents=readEvents().filter(e=>e.choiceId===choiceId&&e.wake);
      assert.deepEqual(outcomeEvents.map(e=>e.kind),[result.applied?'queue-choice-applied':'queue-choice-failed']);
    }
    if(bestSecondHop) {
      const receipt=JSON.parse(calls.find(c=>c.method==='fixture/choice-result').stdout);
      assert.equal(receipt.requested,'best');
      assert.equal(receipt.pending,true);
      assert.equal(receipt.option.id,decision.options.find(o=>o.account==='ttadk').id);
      assert.equal(decision.choiceResults[receipt.choiceId].successorThread,'fresh-successor-ttadk');
      assert.equal(JSON.parse(fs.readFileSync(rerouteFile)).depth,2);
    }
    if(label==='claude-approved') {
      assert.equal(decision.status,'selected');
      const launch=fs.readFileSync(process.env.QUEUE_CLAUDE_ARGS,'utf8');
      assert.ok(launch.includes('--model\nopus\n'),'the approved option uses the tracked Claude launcher');
      assert.match(launch,/Original task instructions: .*task\.md.*contents not included/);
      assert.doesNotMatch(launch,/Do not inline this task prose across providers/);
      const thread=launch.match(/--session-id\n([^\n]+)\n/)[1];
      assert.deepEqual(readBoard('fixture').tasks.find(task=>task.id==='claude-link-fixture').links,
        [{thread:'fixture',account:'trae'},{thread,account:'claude'}]);
      fs.unlinkSync(path.join(taskDir,'task.md'));
    }
    if(label==='cancel-delayed') {
      assert.equal(decision.status,'selected');
      const recovery=JSON.parse(fs.readFileSync(rerouteFile));
      assert.equal(recovery.from.cancellationResult,'confirmed-interrupted-no-work');
    }
    if(label==='cancel-late-work') {
      assert.equal(interrupts.length,2,'only roll back the accepted successor when the source actually starts');
      assert.ok(calls.some(call=>call.method==='fixture/source-work-race'),'rollback follows observed source work');
      assert.match(fs.readFileSync(out,'utf8'),/DONE original/);
    }
    if(label==='cancel-unconfirmed') {
      assert.ok(interrupts.length>=2,'unknown source status must keep the follower retrying');
      assert.equal(decision.status,'selected');
      const recovery=JSON.parse(fs.readFileSync(rerouteFile));
      assert.equal(recovery.from.cancellationResult,'confirmed-after-reconciliation');
      assert.equal(recovery.cancellationEvidenceId,null);
    }
    if(lateInterrupt) {
      const diagnostic=JSON.parse(fs.readFileSync(rerouteFile));
      const turns=JSON.parse(fs.readFileSync(rpc+'.turns.json'));
      const completed=Object.values(turns).filter(turn=>turn.status==='completed');
      const inProgress=Object.values(turns).filter(turn=>turn.status==='inProgress');
      assert.equal(inProgress.length,0,'fixture finishes without overlapping live turns');
      if(sourceFailed) {
        assert.equal(completed.length,1);
        assert.equal(calls.filter(c=>c.method==='turn/start').length,2,'never rerun a completed successor');
        assert.equal(diagnostic.status,'source-retained','legacy receipt exits rolled-back-following');
        assert.ok(readEvents().some(e=>e.event==='finished'&&e.account==='ttadk'&&e.thread==='fresh-successor-ttadk'&&e.finalLine.includes('DONE automatic replacement')),
          'publish the completed successor even though the source also ended without a refusal');
        console.log(`PASS one-step queue choice ${label}`);
        continue;
      }
      const unavailable=label.endsWith('unavailable');
      assert.equal(completed.length,unavailable||noRecovery?0:1,`at most one replacement result is delivered (${label}; completed=${JSON.stringify(Object.entries(turns).filter(([,turn])=>turn.status==='completed').map(([id])=>id))}; status=${diagnostic.status})`);
      assert.equal(calls.filter(c=>c.method==='turn/start').length,noRecovery||completedFirst||unavailable?2:3,'ineligible or completed attempts are never re-dispatched');
      assert.equal(diagnostic.depth,1,'late recovery counts as the original hop');
      const receipts=Object.values(decision.choiceResults);
      assert.equal(receipts.length,1);assert.equal(receipts[0].applied,!unavailable&&!noRecovery);
      if(unavailable)assert.equal(receipts[0].exitCode,8,'current dispatchability refusal preserves the approval/unavailable exit');
      if(!unavailable&&!noRecovery) {
        assert.equal(receipts[0].successorThread,completedFirst?'fresh-successor-ttadk':'fresh-successor-ttadk-recovery-2');
        assert.match(fs.readFileSync(out,'utf8'),/DONE automatic replacement/);
      }
      if(!completedFirst)assert.ok(readEvents().some(e=>e.kind==='queue-late-interrupt'&&e.wake===(label!=='late-interrupt-tool')&&e.text.includes('fixture/turn')&&e.text.includes('fresh-successor-ttadk/turn')));
      if(label==='late-interrupt-owner') {const manual=calls.find(c=>c.method==='fixture/manual-relaunch');assert.ok(manual&&manual.status!==0);assert.match(manual.stderr,/task dispatch is already claimed/);assert.equal(calls.filter(c=>c.pid===manual.pid&&c.method==='thread/start').length,0);}
      if(noRecovery) {assert.ok(readEvents().some(e=>e.kind==='queue-late-interrupt'&&e.text.includes('Automatic recovery disabled:')&&e.text.includes('codex-worker.mjs')));
        const {readQueueCutover}=await import('../lib/queue-cutover.mjs');const record=readQueueCutover(owner,diagnostic.queueCutoverId);assert.equal(record.sourceInterruptOutstanding,false);
        const reasons={'late-interrupt-owner':/owner requested/,'late-interrupt-130000':/120-second/,'late-interrupt-tool':/completed non-message/,'late-interrupt-foreign':/does not belong/};
        assert.match(record.recoveryError,reasons[label],label);}

      if(unavailable)assert.ok(readEvents().some(e=>e.kind==='queue-late-interrupt'&&e.text.includes('Automatic re-dispatch is unavailable')&&e.text.includes('codex-worker.mjs')));
      const ownerReceipt=calls.find(c=>c.method==='fixture/choice-result');
      if(ownerReceipt) {
        const result=JSON.parse(ownerReceipt.stdout);
        if(result.pending) {
          assert.equal(result.exitCode,3);assert.equal(result.resultFile,decisionFile);
          assert.ok(result.resultCommand.includes(decisionFile));
          const readback=spawnSync('/bin/sh',['-c',result.resultCommand],{encoding:'utf8'});
          assert.equal(readback.status,0);assert.equal(JSON.parse(readback.stdout).applied,!unavailable&&!noRecovery);
        } else assert.equal(result.applied,!unavailable&&!noRecovery);
      }
    }
    if(workRace || overlap) {
      const {readQueueCutover}=await import('../lib/queue-cutover.mjs');
      const diagnostic=JSON.parse(fs.readFileSync(rerouteFile));
      assert.equal(readQueueCutover(owner,diagnostic.queueCutoverId).status,overlapRetainsSource?'rolled-back':'committed');
      const failures=Object.values(decision.choiceResults);
      assert.equal(failures.length,1,'work-start cannot write a second receipt');
      assert.equal(failures[0].applied,!overlapRetainsSource,label);
      if(!overlapRetainsSource)assert.equal(failures[0].successorThread,'fresh-successor-ttadk');
      if(workRace)assert.equal(decision.choiceResults[JSON.parse(calls.find(c=>c.method==='fixture/choice-result').stdout).choiceId].successorThread,failures[0].successorThread);
      assert.match(fs.readFileSync(out,'utf8'),overlapRetainsSource?/DONE original/:/DONE automatic replacement/);
      const other=interrupts.filter(c=>c.params.threadId==='fresh-successor-ttadk');
      assert.equal(other.length===0,!overlapRetainsSource,'only the losing turn is rolled back');
      if(overlap)assert.ok(readEvents().some(e=>e.kind==='queue-cutover-resolved'&&e.text.includes(tmp)));
    }
    if((!selection&&!firstAuto&&label!=='legacy-disabled')||selection?.id==='wait')assert.match(fs.readFileSync(out,'utf8'),/DONE original/);
    queueWakeObserved ||= readEvents().some(e=>e.kind==='queue-stalled'&&e.wake);
    console.log(`PASS one-step queue choice ${label}`);
  }
  if(!contractsOnly&&!handoffOnly&&!process.argv.includes('--case')) assert.ok(queueWakeObserved,
    'integration episodes retain the original stalled-queue wake assertion across isolated stores');
  process.env.RULES_SHARED=contractShared;
  process.env.ROUTE_APPROVAL_FILE=contractApprovals;
  if (recoveryContracts) {
  process.env.RULES_SHARED=path.join(tmp,'same-turn-shared');
  f=fixture();
  fs.writeFileSync(process.env.PERSONAL_FALLBACK_FILE,JSON.stringify({...policy,queueAutoChoiceAfterNotices:2}));
  saveQueue(f.profiles.trae.home,f.row.thread,{state:'ready',turnId:f.row.turn});
  const requeueRpc=path.join(tmp,'same-turn.rpc.jsonl');
  const requeued=spawnSync(process.execPath,['--import',path.join(root,'scripts/test/fixtures/reroute-transport.mjs'),
    path.join(root,'scripts/codex-worker.mjs'),'--account','trae','start','--cwd',tmp,'--model',SOL,'--effort','high',
    '--sandbox','workspace-write','--name',f.row.name,'--owner',owner,'--project','fixture',
    '--route-args',f.launch.defaults['route-args'],'Read the same brief.'],
    {env:{...process.env,REROUTE_FIXTURE:JSON.stringify({source:SOL,rpc:requeueRpc,sameTurnRequeue:true})},encoding:'utf8',timeout:10000});
  assert.equal(requeued.status,0,requeued.stderr+requeued.stdout);
  const requeueCalls=fs.readFileSync(requeueRpc,'utf8').trim().split('\n').map(JSON.parse);
  const steps=Object.fromEntries(requeueCalls.filter(c=>c.method==='fixture/episode-check').map(c=>[c.name,c]));
  assert.equal(steps.initial.status,undefined,'a zero-minute initial queue is not a stalled notice');
  assert.equal(steps.cleared.status,undefined,'work before the first notice has nothing to retire');
  assert.equal(steps['just-before'].noticeId,steps.initial.noticeId);
  assert.notEqual(steps.first.noticeId,steps.initial.noticeId);
  assert.equal(steps.first.noticeCount,1);
  assert.equal(steps['before-reminder'].noticeCount,1);
  assert.equal(steps.reminder.noticeCount,2);
  assert.equal(steps.repeat.noticeCount,3);
  const requeueNotices=readEvents().filter(e=>['queue-stalled','queue-waiting'].includes(e.kind) && e.phase==='mid-turn');
  assert.ok(requeueNotices.every(e=>e.kind==='queue-waiting'),'a moving requeue remains labelled waiting');
  assert.deepEqual(requeueNotices.map(e=>[e.noticeId,e.queuedMinutes,e.workedMinutesBefore,e.wake,e.owner]),
    [5,15,25].map(waited=>[steps.first.noticeId,waited,24,true,owner]));
  assert.equal(requeueCalls.filter(c=>c.method==='turn/interrupt').length,0);
  assert.equal(requeueCalls.filter(c=>c.method==='thread/start').length,1);
  console.log('PASS same-turn requeue starts a new owner-only episode at 5m and wakes again every 10m');
  // Give the steer fixture a fresh event store: prior fake turns reused its IDs and ended.
  process.env.RULES_SHARED=path.join(tmp,'steer-shared');
  // A steer is accepted without interrupting, but acceptance is not an answer while queued.
  for(const state of ['queued','waiting','ready']) {
    f=fixture();saveQueue(f.profiles.trae.home,f.row.thread,{...f.queue,state,workStarted:true});
    const rpc=path.join(tmp,`steer-${state}.rpc.jsonl`);
    const r=spawnSync(process.execPath,['--import',path.join(root,'scripts/test/fixtures/reroute-transport.mjs'),
      path.join(root,'scripts/codex-worker.mjs'),'--account','trae','steer','--thread','fixture','Continue when ready.'],
      {env:{...process.env,REROUTE_FIXTURE:JSON.stringify({source:SOL,rpc})},encoding:'utf8',timeout:10000});
    assert.equal(r.status,0,r.stderr+r.stdout);assert.match(r.stdout,/steered turn turn/);
    if(state!=='ready')assert.match(r.stdout,/queued \d+\.\d min at position 100.*delivered only when the turn runs/);
    else assert.doesNotMatch(r.stdout,/delivered only when/);
    assert.ok(!fs.readFileSync(rpc,'utf8').includes('turn/interrupt'));
  }
  }
} finally {
  // Rescan after late choice callers finish writing, as in the outcome suites.
  await fs.promises.rm(tmp,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
