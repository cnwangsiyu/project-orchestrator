import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { sweepMini2Leases } from '../lib/mini2-lease-sweep.mjs';
import { suiteParallelism } from '../lib/suite-placement.mjs';
import { reconcileRun, cancelAndCollect } from '../mini2-run.mjs';
import { claimOutputDirectory } from '../lib/masking-scope.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'mini2-lease-sweep-'));
const saved={RULES_SHARED:process.env.RULES_SHARED,RES_DIR:process.env.RES_DIR};
Object.assign(process.env,{RULES_SHARED:root,RES_DIR:root});
const owner='b0000000-0000-4000-b000-000000000001', fallback='9850afbb-edd7-492b-b885-913ccbf40020';
const failures=[1,2].map(i=>({slot:`mini2-exec-${i}`,runId:randomUUID(),generation:randomUUID(),project:i===1?'fixture':'unknown',task:'fixture',reason:'cleanup-not-ready'}));
let now=Date.now(), attempts=0, failDelivery=false, retained=failures;
const alerts=[], ids=new Set();
const recover=async()=>{attempts++;return {retained:retained.length,released:failures.length-retained.length,failures:retained};};
const notify=(row,id)=>{if(failDelivery) throw Error('fixture unavailable'); if(!ids.has(id)){ids.add(id);alerts.push(row);}return {id};};
const sweep=()=>sweepMini2Leases({sessions:[{project:'fixture',sessionId:owner}],clock:()=>now,recover,notify});
try {
  await sweep(); await sweep();
  assert.equal(attempts,2,'reconcile retries on each five-minute invocation');
  assert.equal(alerts.length,2,'one owner alert per lease per day');
  assert.equal(alerts[0].owner,owner); assert.equal(alerts[1].owner,fallback);
  now+=86400000; await sweep(); assert.equal(alerts.length,4);
  failures[0].generation=randomUUID(); failDelivery=true; await sweep();
  failDelivery=false; await sweep(); assert.equal(alerts.length,5,'failed delivery retries');
  retained=[]; await sweep();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'session-health/mini2-dead-holders.json'),'utf8')).holders,{});
  assert.equal(suiteParallelism(64,'mini2',{MINI2_JOBS:'1'}),1);
  assert.equal(suiteParallelism(64,'mini2',{MINI2_JOBS:'4'}),4);
  assert.equal(suiteParallelism(2,'mini2',{MINI2_JOBS:'4'}),2);
  assert.equal(suiteParallelism(6,'devbox',{}),6);
  for(const value of [undefined,'0','-1','4.5','NaN']) assert.throws(()=>suiteParallelism(4,'mini2',{MINI2_JOBS:value}),/admitted/);
  const {directory:out,runId}=claimOutputDirectory(path.join(root,'recovery'));
  const candidate={out,runId,slot:'mini2-exec-1',generation:randomUUID(),by:'fixture'};
  const lease={...candidate};
  for (const selector of [runId,JSON.stringify(candidate)]) {
    const result=spawnSync(process.execPath,[path.resolve('scripts/mini2-run.mjs'),'auto-reconcile',selector],
      {env:{...process.env,RES_DIR:root},encoding:'utf8'});
    assert.equal(result.status,1);
    assert.equal(JSON.parse(result.stdout).reason,'holder-unverified',
      'both UUID and legacy candidate inputs reach the exact pending-holder lookup');
  }
  fs.writeFileSync(path.join(out,'intent.json'),JSON.stringify({runId,lease,requestedArtifacts:[]}));
  const calls=[],control=[];
  let collectFails=true, failure='process-identity-changed';
  const runRemote=async(op,data,options)=>{
    calls.push(op);
    if(op==='inspect') return JSON.stringify([{runId,state:'terminal',terminal:{exit:1,cleanupReady:false,failure}}]);
    if(op==='collect') {
      assert.deepEqual(data.artifacts,[]);
      if(collectFails) throw Error('fixture collect failed');
      return JSON.stringify({receipt:{runId,exit:1},artifacts:[]});
    }
    if(op==='fetch') {fs.writeFileSync(options.outputFile,'fixture log\n');return {};}
    assert.equal(op,'reconcile');
    assert.deepEqual(data,{runId,artifactsVerified:true,automatic:true,retryTerminal:true});
    return JSON.stringify({runId,clean:true,autoReconciled:true});
  };
  const runControl=async(exe,args)=>{control.push(args);return {code:0,stdout:'',stderr:''};};
  await assert.rejects(reconcileRun(out,'fixture',{candidate,runRemote,runControl}),/collect failed/);
  assert.equal(control.length,0,'failed collection cannot release a lease');
  assert.deepEqual(calls,['inspect','collect']);
  collectFails=false;
  assert.equal(await reconcileRun(out,'fixture',{candidate,runRemote,runControl}),0);
  assert.equal(control.length,1);
  assert.ok(control[0].includes('return-pending'));
  assert.deepEqual(calls,['inspect','collect','inspect','collect','fetch','reconcile']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out,'summary.json'),'utf8')).clean,true);
  failure='process-or-metric-evidence-unavailable';
  assert.equal(await reconcileRun(out,'fixture',{candidate,runRemote,runControl}),0);
  assert.equal(control.length,2,'dead terminal evidence failure uses the guarded automatic retry');
  const missing=async(op)=>{assert.equal(op,'inspect');return JSON.stringify([{runId,state:'missing'}]);};
  assert.equal(await reconcileRun(out,'fixture',{candidate,runRemote:missing,runControl}),0);
  assert.equal(control.length,3,'matching prior clean receipt permits return after remote directory retirement');
  fs.writeFileSync(path.join(out,'reconciled.json'),JSON.stringify({runId:randomUUID(),clean:true}));
  await assert.rejects(reconcileRun(out,'fixture',{candidate,runRemote:missing,runControl}),/cleanup evidence missing/);
  assert.equal(control.length,3,'foreign receipt cannot release a missing run');
  const cancellation=[]; let reads=0;
  const cancelled=await cancelAndCollect(async(op,data)=>{
    cancellation.push(op); assert.equal(data.runId,runId);
    if(op==='request_cancel'){assert.equal(data.slot,candidate.slot);return JSON.stringify({runId,requested:true});}
    assert.equal(op,'collect'); assert.deepEqual(data.artifacts,[]);
    if(reads++===0)throw Error('terminal is still settling');
    return JSON.stringify({receipt:{runId,exit:143,cleanupReady:true},artifacts:[]});
  },runId,candidate.slot,{timeoutMs:1000,pollMs:1});
  assert.equal(cancelled.receipt.exit,143); assert.deepEqual(cancellation,['request_cancel','collect','collect']);
  await assert.rejects(cancelAndCollect(async()=>JSON.stringify({runId:randomUUID(),requested:true}),runId,candidate.slot),/cancel identity mismatch/);
  await assert.rejects(cancelAndCollect(async op=>op==='request_cancel'?JSON.stringify({runId,requested:true}):Promise.reject(Error('no terminal')),
    runId,candidate.slot,{timeoutMs:0,pollMs:1}),/cancel terminal evidence unavailable/);
  for (const requestedArtifacts of [[],['result.zip']]) {
    const claimed=claimOutputDirectory(path.join(root,'abort-'+requestedArtifacts.length));
    const aborted={out:claimed.directory,runId:claimed.runId,slot:'mini2-exec-1',generation:randomUUID(),by:'fixture'};
    fs.writeFileSync(path.join(aborted.out,'intent.json'),JSON.stringify({runId:aborted.runId,lease:aborted,requestedArtifacts}));
    const abortedReceipt={runId:aborted.runId,clean:true,abortedWithoutTerminal:true,terminalExit:null};
    const abortCalls=[],abortReturns=[];
    let recovered=false;
    const abortRemote=async(op,data,options)=>{
      abortCalls.push(op);
      if(op==='inspect') return JSON.stringify([{runId:aborted.runId,state:recovered?'clean':'launched',
        receipt:recovered?abortedReceipt:null,sameBoot:true,scratch:recovered?[]:['work'],
        recorded:{leader:{alive:false},supervisor:{alive:false}},openFiles:{status:'clear'}}]);
      if(op==='fetch') {fs.writeFileSync(options.outputFile,'retained fixture diagnostic\n');return {};}
      assert.equal(op,'recover_aborted');
      assert.deepEqual(data,{runId:aborted.runId,slot:aborted.slot,artifactRequestEmpty:true});
      recovered=true;return JSON.stringify(abortedReceipt);
    };
    const abortControl=async(exe,args)=>{abortReturns.push(args);return {code:0,stdout:'',stderr:''};};
    const recover=()=>reconcileRun(aborted.out,'fixture',{candidate:aborted,runRemote:abortRemote,runControl:abortControl});
    if(requestedArtifacts.length) {
      await assert.rejects(recover(),{recoveryReason:'artifact-request-unknown'});
      assert.deepEqual(abortCalls,['inspect']);assert.equal(abortReturns.length,0);
    } else {
      assert.equal(await recover(),0);
      assert.deepEqual(abortCalls,['inspect','fetch','recover_aborted','inspect']);
      assert.equal(abortReturns.length,1);
      assert.ok(abortReturns[0].includes('return-pending'));
      const result=JSON.parse(fs.readFileSync(path.join(aborted.out,'summary.json'),'utf8'));
      assert.equal(result.abortedWithoutTerminal,true);assert.equal(result.terminalExit,null);
    }
  }
  console.log('PASS Mini2 sweep retries, project owner routing, daily deduplication, delivery retry, and admitted suite parallelism');
} finally {
  for(const [name,value] of Object.entries(saved)) {if(value===undefined) delete process.env[name]; else process.env[name]=value;}
  fs.rmSync(root,{recursive:true,force:true});
}
