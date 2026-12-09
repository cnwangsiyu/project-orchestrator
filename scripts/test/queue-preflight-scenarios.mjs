#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'queue-preflight-'));
for (const name of Object.keys(process.env)) if (name.startsWith('CODEX_WORKER_') || ['CODEX_THREAD_ID','TRAECLI_THREAD_ID','CODEX_ACCOUNTS'].includes(name)) delete process.env[name];
Object.assign(process.env,{HOME:tmp,RULES_SHARED:tmp,RES_DIR:path.join(tmp,'resources'),ORCH_ROOT:path.join(tmp,'boards'),
  PERSONAL_FALLBACK_FILE:path.join(tmp,'fallback.json'),CODEX_ACCOUNTS:path.join(tmp,'profiles.json')});
fs.writeFileSync(process.env.PERSONAL_FALLBACK_FILE,JSON.stringify({enabled:false}));
fs.writeFileSync(process.env.CODEX_ACCOUNTS,'{}');
process.env.CODEX_HUB='ws://127.0.0.1:1';
process.env.NODE_OPTIONS='--import '+new URL('./fixtures/reroute-transport.mjs',import.meta.url).pathname;
process.env.REROUTE_FIXTURE=JSON.stringify({source:'fixture-only',rpc:path.join(tmp,'unexpected-dispatch.jsonl')});
const {rerouteWorker}=await import('../lib/worker-reroute.mjs');
try {
  for (const [label,change,waitedMin] of [
    ['strong-match',r=>{r.plan.primary.candidate.accountId='different-account';},20],
    ['personal-authorization',r=>{r.pick.account='main';r.pick.company=false;r.plan.primary.candidate.accountId='main';},5],
    ['vendor',r=>{r.pick.vendor='unsupported';},20],
    ['worker-arguments',r=>{delete r.pick.workerArgs;},20],
    ['signing',r=>{r.signing=true;},20],
    ['approval',r=>{r.needsUserOK=['fixture approval'];},20],
  ]) {
    const dir=path.join(tmp,label);fs.mkdirSync(dir);
    const option={id:'selected-option',candidateId:'fixture-candidate',model:'gpt-6.1-sol',account:'ttadk',effort:'high',
      candidateTrace:{candidateId:'fixture-candidate',predicates:[{ruleId:'pTierFloor',ok:true,reasonCode:null}]}};
    const route={category:'implement',needsUserOK:[],pick:{vendor:'codex',model:option.model,effort:option.effort,
      account:option.account,company:true,workerArgs:['start'],command:'fixture'},
      plan:{kind:'launch',task:{previousAttempts:[{rerouteDecision:'C-20261201-25'}]},primary:{candidate:{accountId:'ttadk'}}},candidateAudit:[option.candidateTrace]};
    change(route);let interrupts=0;
    const code=await rerouteWorker({args:['implement','--impact','service','--project','fixture','--name',label,'--cwd',dir,'--task-dir',dir],
      depth:0,sourceKind:'trae',reason:'queue-too-slow',prompt:'Fixture only.',
      from:{account:'trae',model:'gpt-6.2-sol',effort:'high',threadId:'source',turnId:'original',waitedMin,workStarted:false},
      opts:{name:label,cwd:dir,owner:'c2987dae-1fac-5a84-a312-a29117f1b8c7',queueSelection:{option,owner:'c2987dae-1fac-5a84-a312-a29117f1b8c7',
        noticeId:'fixture-notice',decidedBy:'auto',selectRoute:()=>route,commitSource:()=>{interrupts++;return 'confirmed-interrupted-no-work';}}}})
      .catch(error=>{
        assert.equal(error.exitCode,8,label);
        assert.match(error.message,/replacement did not pass the queue dispatch scope checks/);
        return error.exitCode;
      });
    assert.equal(code,8,label);assert.equal(interrupts,0,`${label} rejects before source interruption`);
    const state=JSON.parse(fs.readFileSync(path.join(dir,'reroute.json')));
    assert.equal(state.selection.option.model,option.model);assert.ok(state.candidateTrace);
    assert.equal(state.cancellationEvidenceId,null);
    console.log(`PASS ${label} preflight retains the source and selected-option diagnostics`);
  }
} finally {fs.rmSync(tmp,{recursive:true,force:true});}
