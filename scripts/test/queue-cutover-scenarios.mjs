#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { reconcileQueueCutover, resolveQueueOverlap, writeQueueCutover, readQueueCutover, armQueueSourceInterrupt, queueLateInterruptRefusal } from '../lib/queue-cutover.mjs';
import { queueDecisionFile } from '../lib/worker-queue.mjs';
import { saveLaunch, savedLaunch, claimWorkerHandoff, releaseWorkerHandoff, markOwnerInterrupt, recordTurnInterruptRequest } from '../lib/worker-launch.mjs';
import { acquireQueueDispatch, queueDispatchFile, queueDispatchTaskDir, verifyQueueDispatch } from '../lib/queue-dispatch.mjs';

import { acquireLock } from '../lib/shared-file.mjs';
import { processIdentity } from '../lib/process-identity.mjs';

const source={account:'trae',thread:'source',turn:'original-turn'};
const successor={account:'ttadk',thread:'replacement',turn:'replacement-turn'};
const record={source,successor,status:'accepted'};
const idle={status:'inProgress',items:[{type:'userMessage'}]}, working={status:'inProgress',items:[{type:'commandExecution'}]};
for (const [original,replacement,expected,stop] of [
  [idle,working,'committed',source],
  [working,idle,'rolled-back',successor],
  [{status:'completed'},idle,'rolled-back',successor],
  [{status:'interrupted'},idle,'committed',null],
  [idle,{status:'failed'},'rolled-back',null],
  [working,working,'rolled-back',successor],
  [null,idle,null,null],
  [{status:'inProgress'},idle,null,null],
]) {
  const stopped=[];
  const result=await reconcileQueueCutover({...record},{
    readTurn:async target=>target===source?original:replacement,
    stopTurn:async target=>{stopped.push(target);return {status:'interrupted'};},
  });
  assert.equal(result,expected);
  assert.deepEqual(stopped,stop?[stop]:[]);
}
assert.equal(await reconcileQueueCutover({...record},{readTurn:async()=>idle,stopTurn:async()=>false}),null);
for (const refuses of [false,true]) {
  const stopped=[];
  assert.equal(await reconcileQueueCutover({...record},{
    readTurn:async target=>target===source?working:{...working,items:[{type:'fileChange',status:'completed'}]},
    stopTurn:async target=>{stopped.push(target);return refuses&&target===source?null:{status:'interrupted'};},
  }),refuses?'rolled-back':'committed');
  assert.deepEqual(stopped,refuses?[source,successor]:[source]);
}
console.log('PASS lost controller reconciliation uses the deterministic overlap rule');

for (const landsDuringStop of [false,true]) {
  let original=working,replacement={...working,items:[{type:'fileChange',status:'completed'}]};
  const attempt={...record},stopped=[];
  const result=await resolveQueueOverlap(attempt,{
    readTurn:async target=>target===source?original:replacement,
    stopTurn:async target=>{
      stopped.push(target);
      if(target===source)return null; // The provider still owns the timed-out interrupt.
      replacement={status:'interrupted',items:[]};
      if(landsDuringStop)original={status:'interrupted',items:[]};
      return replacement;
    },
  });
  assert.equal(result,landsDuringStop?'late-interrupt':'rolled-back');
  assert.equal(attempt.sourceInterruptOutstanding,true);
  assert.deepEqual(stopped,[source,successor]);
  original={status:'interrupted',items:[]};
  assert.equal(await resolveQueueOverlap(attempt,{readTurn:async target=>target===source?original:replacement}),'late-interrupt',
    'a source interrupt landing after successor rollback must not commit the stopped successor');
}
console.log('PASS overlap rollback detects source interrupts landing during or after successor stop');

const guardTmp=fs.mkdtempSync(path.join(os.tmpdir(),'queue-recovery-guards-')),guardShared=process.env.RULES_SHARED;
try {
  process.env.RULES_SHARED=guardTmp;
  const attempt={...record,owner:'fixture-owner',id:randomUUID(),rollbackAt:Date.now(),rollbackCompletedItems:[]};
  armQueueSourceInterrupt(attempt);
  assert.equal(queueLateInterruptRefusal(attempt,idle,attempt.rollbackAt+119999),null);
  assert.match(queueLateInterruptRefusal(attempt,idle,attempt.rollbackAt+130000),/120-second/);
  assert.match(queueLateInterruptRefusal(attempt,{...idle,items:[{id:'new-tool',type:'commandExecution',status:'completed'}]}),/completed non-message/);
  recordTurnInterruptRequest(source.account,source.thread,source.turn,{kind:'foreign',at:Date.now()});
  assert.match(queueLateInterruptRefusal(attempt,idle),/does not belong/);
  armQueueSourceInterrupt(attempt);markOwnerInterrupt(source.account,source.thread,source.turn);
  assert.match(queueLateInterruptRefusal(attempt,idle),/owner requested/);
  const scope={owner:'fixture-owner',project:'fixture',taskDir:guardTmp,name:'fixture'};
  const hold=acquireQueueDispatch(scope),borrow=acquireQueueDispatch(scope);
  assert.ok(hold&&borrow&&verifyQueueDispatch(borrow.receipt));
  const script=`import {acquireQueueDispatch} from ${JSON.stringify(new URL('../lib/queue-dispatch.mjs',import.meta.url).href)};
    const hold=acquireQueueDispatch(${JSON.stringify(scope)}); if(hold)hold.release(); process.exit(hold?17:0);`;
  const rival=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',env:{...process.env,WORKER_TASK_DISPATCH:''}});
  assert.equal(rival.status,0,'another controller/manual relaunch cannot acquire the active cutover claim');
  borrow.release();hold.release();
  assert.equal(spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8'}).status,17,'claim is returned after all followers finish');
  const queueScope={...scope,name:'queued',taskDir:path.join(guardTmp,'queued')};
  const predecessor=acquireQueueDispatch(queueScope);
  const queuedChildren=new Set();
  const queueScript=`import fs from 'node:fs';
    import {waitQueueDispatch} from ${JSON.stringify(new URL('../lib/queue-dispatch.mjs',import.meta.url).href)};
    const [label,hold]=process.argv.slice(1);
    const claim=await waitQueueDispatch(${JSON.stringify(queueScope)},{pollMs:20});
    fs.appendFileSync(${JSON.stringify(path.join(guardTmp,'queue-order'))},label+'\\n');
    await new Promise(resolve=>setTimeout(resolve,Number(hold)));claim.release();`;
  const launchQueued=(label,hold=50)=>{
    const child=spawn(process.execPath,['--input-type=module','-e',queueScript,label,String(hold)],{env:{...process.env,WORKER_TASK_DISPATCH:''},stdio:['ignore','pipe','pipe']});
    queuedChildren.add(child);let stdout='',stderr='';
    child.stdout.on('data',data=>{stdout+=data;});child.stderr.on('data',data=>{stderr+=data;});
    const done=new Promise(resolve=>child.on('close',code=>{queuedChildren.delete(child);resolve({code,stdout,stderr});}));
    return {child,done,output:()=>stdout};
  };
  const until=async predicate=>{
    const end=Date.now()+5000;
    while(!predicate() && Date.now()<end)await new Promise(resolve=>setTimeout(resolve,20));
    assert.ok(predicate(),'queued fixture reached its checkpoint');
  };
  try {
    const first=launchQueued('first');await until(()=>first.output().includes('queued position=1'));
    const cancelled=launchQueued('cancelled');await until(()=>cancelled.output().includes('queued position=2'));
    cancelled.child.kill('SIGTERM');await cancelled.done;
    const second=launchQueued('second');await until(()=>second.output().includes('queued position=2'));
    assert.match(first.output(),/ETA: starts within.*predecessor exit/);
    assert.equal(fs.existsSync(path.join(guardTmp,'queue-order')),false,'queued dispatches do not start while predecessor lives');
    const unrelated=acquireQueueDispatch({...queueScope,role:'review:independent'});
    assert.ok(unrelated,'an unrelated reviewer role is not serialized');unrelated.release();
    predecessor.release();
    for(const result of await Promise.all([first.done,second.done]))assert.equal(result.code,0,result.stderr);
    assert.equal(fs.readFileSync(path.join(guardTmp,'queue-order'),'utf8'),'first\nsecond\n','release starts surviving waiters in FIFO order');
    assert.equal(fs.existsSync(queueDispatchFile(queueScope)+'.queue.json'),false,'queue entries are returned on finish and cancellation');
    console.log('PASS task dispatch queues with ETA, preserves roles, removes cancelled waiters and automatically starts FIFO successors');
  } finally {
    predecessor.release();
    for(const child of queuedChildren)child.kill('SIGTERM');
  }
  const bare={owner:scope.owner,project:scope.project,cwd:guardTmp,name:'bare'};
  const workerScope={...bare,taskDir:queueDispatchTaskDir(bare)};
  assert.equal(queueDispatchFile(bare),queueDispatchFile(workerScope),'bare source and explicit reroute task directory share a key');
  const withLog={...bare,log:path.join(guardTmp,'dedicated','worker.log')};
  assert.equal(queueDispatchFile(withLog),queueDispatchFile(bare),'a shared log directory is not task identity');
  assert.notEqual(queueDispatchFile(withLog),queueDispatchFile({...withLog,name:'another-worker'}));
  const sourceHold=acquireQueueDispatch(bare);
  const successorHold=acquireQueueDispatch(workerScope,{inherited:sourceHold.receipt});
  assert.ok(successorHold&&verifyQueueDispatch(successorHold.receipt));
  successorHold.release();sourceHold.release();
  const reused={...processIdentity(process.pid),started:'a previously exited process'};
  const lock=path.join(guardTmp,'reused-pid'), lockDir=lock+'.lock';
  fs.mkdirSync(lockDir);fs.writeFileSync(path.join(lockDir,'pid'),JSON.stringify(reused));
  const old=new Date(Date.now()-31000);fs.utimesSync(lockDir,old,old);
  const unlock=acquireLock(lock,{timeoutMs:0,ownerPid:true});
  assert.ok(unlock,'a PID with a different start time does not hold a stale lock');unlock();
  const staleFile=queueDispatchFile(bare);
  fs.mkdirSync(staleFile+'.dispatch.lock');
  fs.writeFileSync(path.join(staleFile+'.dispatch.lock','pid'),String(process.pid));
  const stale={id:randomUUID(),controller:reused,followers:[]};
  fs.writeFileSync(staleFile,JSON.stringify(stale));
  const adopted=acquireQueueDispatch(bare);
  assert.ok(adopted&&adopted.receipt.id!==stale.id,'dead dispatch participants are reaped even with a fresh legacy PID lock');
  adopted.release();
  console.log('PASS recovery requires cutover ownership, bounded no-work evidence and the shared dispatch claim');
} finally {
  if(guardShared===undefined)delete process.env.RULES_SHARED;else process.env.RULES_SHARED=guardShared;
  fs.rmSync(guardTmp,{recursive:true,force:true});
}

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'queue-claude-rollback-'));
try {
  const thread=randomUUID(), other=randomUUID(), agent='abc01234';
  const sessions=path.join(tmp,'agents.json'), stop=path.join(tmp,'stop.txt');
  const running={kind:'background',sessionId:thread,id:agent,state:'working',status:'busy'};
  const stopped={...running,state:'stopped',status:null};
  fs.writeFileSync(path.join(tmp,'claude'),`#!/bin/sh
case "$1" in
agents) exec /bin/dd if="$FIXTURE_AGENTS" status=none;;
stop) printf '%s\\n' "$2" > "$FIXTURE_STOP"; if test "$FIXTURE_MODE" = confirm; then printf '%s' "$FIXTURE_STOPPED" > "$FIXTURE_AGENTS"; fi;;
esac
`,{mode:0o755});
  const launch=new URL('../launch-claude-worker.mjs',import.meta.url);
  const run=(rows, mode)=>{
    fs.writeFileSync(sessions,JSON.stringify(rows));
    fs.rmSync(stop,{force:true});
    return spawnSync(process.execPath,[launch.pathname,'--stop',thread],{encoding:'utf8',timeout:6000,
      env:{HOME:tmp,PATH:`${tmp}:/usr/bin:/bin`,FIXTURE_AGENTS:sessions,FIXTURE_STOP:stop,FIXTURE_MODE:mode,FIXTURE_STOPPED:JSON.stringify([stopped])}});
  };
  assert.equal(run([running],'confirm').status,0);
  assert.equal(fs.readFileSync(stop,'utf8').trim(),agent);
  assert.equal(run([running],'no-change').status,1,'zero exit from stop alone is not readback');
  assert.equal(run([running,{...running,sessionId:other}],'confirm').status,1,'never send an ambiguous short ID');
  assert.ok(!fs.existsSync(stop));
  console.log('PASS Claude stops only the exact session via unique short ID and verifies terminal readback');
} finally {fs.rmSync(tmp,{recursive:true,force:true});}

const recovery=fs.mkdtempSync(path.join(os.tmpdir(),'queue-controller-recovery-'));
const priorShared=process.env.RULES_SHARED;
try {
  process.env.RULES_SHARED=recovery;
  const owner='c2987dae-1fac-5a84-a312-a29117f1b8c7', id=randomUUID(), noticeId=randomUUID();
  const store=path.join(recovery,'turns.json'), rpc=path.join(recovery,'rpc.jsonl'), profiles=path.join(recovery,'profiles.json');
  const env={HOME:recovery,PATH:process.env.PATH,RULES_SHARED:recovery,CODEX_ACCOUNTS:profiles,ORCH_ROOT:path.join(recovery,'boards'),
    REROUTE_FIXTURE:JSON.stringify({cutoverStore:store,rpc})};
  for (const account of [source.account,successor.account]) fs.mkdirSync(path.join(recovery,account));
  fs.writeFileSync(profiles,JSON.stringify(Object.fromEntries([source,successor].map(target=>[target.account,
    {kind:target.account,home:path.join(recovery,target.account),hub:'ws://127.0.0.1:1'}]))));
  const run=(original,replacement,next=successor,cutoverProps={},refuseThread=null)=>{
    env.REROUTE_FIXTURE=JSON.stringify({cutoverStore:store,rpc,cutoverRefuseThread:refuseThread});
    fs.writeFileSync(store,JSON.stringify({[source.thread]:{id:source.turn,...original},[next.thread]:{id:next.turn,...replacement}}));
    fs.rmSync(rpc,{force:true});
    const cutover={owner,id,name:'fixture-recovery',project:'fixture',pid:99999999,noticeId,status:'accepted',source,successor:next,...cutoverProps};
    if(cutover.sourceInterruptOutstanding){armQueueSourceInterrupt(cutover);cutover.rollbackAt=Date.now();cutover.rollbackCompletedItems=[];}
    if(cutoverProps.followerStopped)recordTurnInterruptRequest(source.account,source.thread,source.turn,{kind:'follower-stop',at:Date.now(),signal:'SIGTERM'});
    writeQueueCutover(cutover);
    const decision=queueDecisionFile(source);fs.mkdirSync(path.dirname(decision),{recursive:true});
    fs.writeFileSync(decision,JSON.stringify({row:{...source,owner,name:'fixture-recovery'},noticeId,status:'choosing',choicePid:99999999,
      choice:{id:randomUUID(),owner,decidedBy:'auto',option:{id:'replacement',type:'switch'}},since:Date.now()-20*60000}));
    const result=spawnSync(process.execPath,['--import',new URL('./fixtures/reroute-transport.mjs',import.meta.url).pathname,
      new URL('../codex-worker.mjs',import.meta.url).pathname,'mine','--owner',owner],{env,encoding:'utf8',timeout:10000});
    assert.equal(result.status,0,result.stderr);
    const calls=fs.readFileSync(rpc,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    return {receipt:readQueueCutover(owner,id),notice:JSON.parse(fs.readFileSync(decision)),calls,turns:JSON.parse(fs.readFileSync(store))};
  };
  let result=run(idle,working);
  assert.equal(result.receipt.status,'committed');assert.equal(result.notice.status,'selected');
  const visible=fs.readFileSync(path.join(recovery,'worker-events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(visible.some(row=>row.thread===successor.thread&&row.event==='running'&&row.mayRun),'accepted orphan successor becomes visible');
  assert.deepEqual(result.calls.filter(call=>call.method==='turn/interrupt').map(call=>call.params),[{threadId:source.thread,turnId:source.turn}]);
  result=run({status:'interrupted',items:[]},working);
  assert.equal(result.receipt.status,'committed');assert.equal(result.receipt.delivery.successor,'live');
  assert.equal(result.calls.filter(call=>call.method==='turn/interrupt').length,0,'an already interrupted source commits the invisible accepted successor');
  result=run(working,idle);
  assert.equal(result.receipt.status,'rolled-back');assert.equal(result.notice.status,'waiting');
  assert.deepEqual(result.calls.filter(call=>call.method==='turn/interrupt').map(call=>call.params),[{threadId:successor.thread,turnId:successor.turn}]);
  result=run({status:'completed',items:[{type:'agentMessage',text:'DONE original recovery result'}]},idle);
  assert.equal(result.receipt.status,'rolled-back');
  assert.equal(result.receipt.delivery.source,'completed');
  const delivered=fs.readFileSync(path.join(recovery,'worker-events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(delivered.some(row=>row.kind==='queue-cutover-recovery'&&row.text.includes('DONE original recovery result')),
    'completed original result is delivered after follower loss');
  result=run(working,working);
   assert.equal(result.receipt.status,'rolled-back');
   assert.deepEqual(result.calls.filter(call=>call.method==='turn/interrupt').map(call=>call.params),[{threadId:successor.thread,turnId:successor.turn}]);
  const alerts=fs.readFileSync(path.join(recovery,'worker-events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
   assert.ok(alerts.some(row=>row.kind==='queue-cutover-resolved'&&row.text.includes(source.thread)&&row.text.includes(successor.thread)));
   result=run(working,{...working,items:[{type:'fileChange',status:'completed'}]});
   assert.equal(result.receipt.status,'committed');
   assert.deepEqual(result.calls.filter(call=>call.method==='turn/interrupt').map(call=>call.params),[{threadId:source.thread,turnId:source.turn}]);
   assert.equal(Object.values(result.turns).filter(turn=>turn.status==='inProgress').length,1);
   result=run(working,{...working,items:[{type:'fileChange',status:'completed'}]},successor,{},source.thread);
   assert.equal(result.receipt.status,'rolled-back-following');
   assert.equal(result.notice.status,'choosing','outstanding interrupt keeps the owner receipt pending');
   assert.equal(Object.values(result.turns).filter(turn=>turn.status==='inProgress').length,1);
   assert.deepEqual(result.calls.filter(call=>call.method==='turn/interrupt').map(call=>call.params),[source,successor].map(t=>({threadId:t.thread,turnId:t.turn})));
   result=run({status:'interrupted',items:[]},{status:'interrupted',items:[]},successor,
     {status:'rolled-back-following',sourceInterruptOutstanding:true,relaunchCommand:'node fixture-relaunch.mjs'});
   assert.equal(result.receipt.status,'late-interrupt-blocked');assert.equal(result.notice.status,'blocked');
   assert.equal(Object.values(result.notice.choiceResults).at(-1).exitCode,7);
   assert.ok(fs.readFileSync(path.join(recovery,'worker-events.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
     .some(row=>row.kind==='queue-late-interrupt'&&row.text.includes('node fixture-relaunch.mjs')));
   result=run({status:'interrupted',items:[]},{status:'interrupted',items:[]},successor,
     {status:'rolled-back-following',sourceInterruptOutstanding:true,relaunchCommand:'node fixture-relaunch.mjs',followerStopped:true});
   assert.equal(result.receipt.sourceInterruptOutstanding,false);assert.equal(result.receipt.delivery.source,'interrupted');
   const signalAlerts=fs.readFileSync(path.join(recovery,'worker-events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
   assert.ok(signalAlerts.some(row=>row.kind==='queue-late-interrupt'&&row.text.includes('Automatic recovery disabled:')));
   assert.ok(!signalAlerts.some(row=>row.text?.includes('interrupt landed after rollback')),'follower SIGTERM is never labelled as our late cutover interrupt');
   result=run({status:'completed',items:[{type:'agentMessage',text:'DONE original after rollback'}]},{status:'interrupted',items:[]},successor,
     {status:'rolled-back-following',sourceInterruptOutstanding:true});
   assert.equal(result.receipt.status,'rolled-back');assert.equal(result.notice.status,'ended');
   assert.equal(result.receipt.delivery.source,'completed');
  const claude={account:'claude',thread:randomUUID()};
  const agents=path.join(recovery,'claude-agents.json');
  fs.writeFileSync(agents,JSON.stringify([{kind:'background',sessionId:claude.thread,id:'abc01234',state:'working',status:'busy'}]));
  fs.writeFileSync(path.join(recovery,'claude'),'#!/bin/sh\nexec /bin/dd if="$FIXTURE_AGENTS" status=none\n',{mode:0o755});
  env.PATH=recovery+path.delimiter+env.PATH;env.FIXTURE_AGENTS=agents;
  result=run(idle,working,claude);
  assert.equal(result.receipt.status,'committed');assert.equal(result.notice.status,'selected');
  assert.deepEqual(result.calls.filter(call=>call.method==='turn/interrupt').map(call=>call.params),[{threadId:source.thread,turnId:source.turn}]);
   saveLaunch(source.account,source.thread,{},owner,{turn:source.turn});
   assert.equal(claimWorkerHandoff(source.account,source.thread,source.turn,{}),true);
   const claimedAt=savedLaunch(source.account,source.thread).handoffClaims['turn:'+source.turn];
   assert.equal(releaseWorkerHandoff(source.account,source.thread,source.turn,claimedAt+1),false,'a different attempt cannot release the claim');
   assert.equal(claimWorkerHandoff(source.account,source.thread,source.turn,{}),false);
   assert.equal(releaseWorkerHandoff(source.account,source.thread,source.turn,claimedAt),true);
   assert.equal(claimWorkerHandoff(source.account,source.thread,source.turn,{}),true);
   console.log('PASS mine reconciles durable accepted successors after controller loss and blocks ambiguous work');
} finally {
  if (priorShared===undefined) delete process.env.RULES_SHARED;else process.env.RULES_SHARED=priorShared;
  fs.rmSync(recovery,{recursive:true,force:true});
}
