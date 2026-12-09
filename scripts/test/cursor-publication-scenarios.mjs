#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const tmp=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'cursor-publication-')));
process.env.HOME=tmp;process.env.RULES_SHARED=tmp;
const {runCursor}=await import('../lib/cursor-worker.mjs');
const bin=path.join(tmp,'fixture-cursor');
fs.writeFileSync(bin,`#!${process.execPath}
const send=row=>console.log(JSON.stringify({session_id:'fixture-cursor',...row}));
send({type:'system',subtype:'init',model:'gpt-6.2-sol-high'});
send({type:'result',subtype:'success',is_error:false,result:'DONE fixture replacement'});
`,{mode:0o700});
try {
  const opts={cwd:tmp,model:'gpt-6.2-sol',effort:'high',sandbox:'read-only',out:path.join(tmp,'original.txt'),log:path.join(tmp,'fixture.log')};
  fs.writeFileSync(opts.out,'ORIGINAL RESULT\n');
  let accepted, release;
  const receipt=new Promise(resolve=>{accepted=resolve;}), gate=new Promise(resolve=>{release=resolve;});
  const running=runCursor({bin,opts,tracker:{set(){},update(){}},claim:{thread(){},child(){}},prompt:'Fixture only.',onThread(){},
    onAccepted:accepted,beforePublish:async()=>{await gate;return true;}});
  await receipt;
  assert.equal(fs.readFileSync(opts.out,'utf8'),'ORIGINAL RESULT\n','accepted Cursor output waits for cutover');
  release();assert.equal((await running).exit,0);
  assert.equal(fs.readFileSync(opts.out,'utf8'),'DONE fixture replacement\n');
  fs.writeFileSync(opts.out,'ORIGINAL RESULT\n');
  const cancelled=await runCursor({bin,opts:{...opts,log:path.join(tmp,'rollback.log')},tracker:{set(){},update(){}},claim:{thread(){},child(){}},
    prompt:'Fixture only.',onThread(){},onAccepted(){},beforePublish:async()=>false});
  assert.equal(cancelled.exit,0);
  assert.equal(fs.readFileSync(opts.out,'utf8'),'ORIGINAL RESULT\n','rolled-back Cursor output cannot replace the original');
  console.log('PASS staged Cursor results publish only after cutover and preserve original output on rollback');
} finally {fs.rmSync(tmp,{recursive:true,force:true});}
