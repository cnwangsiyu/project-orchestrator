import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { projectCommandUnits } from '../lib/project-command-units.mjs';
import { parseArgs, assignUnits } from '../devbox-run.mjs';
import { runState } from '../lib/devbox-run-state.mjs';
import { boardReadiness, recordReadyTransitions, readyCapacity } from '../lib/task-readiness.mjs';
import { readBoard, setTask, refreshBoard } from '../lib/task-board.mjs';
import { continuationIssues, nudgeContinuation, readContinuation, continuationCounts } from '../lib/continuation.mjs';

const list = projectCommandUnits(JSON.stringify([
  { id: 'quoted', command: `printf '%s' 'spaces and "quotes" $literal'` },
  { id: 'failed', command: 'exit 7' }, 'printf third',
]));
const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
const execute = unit => spawnSync('bash', ['-c', list.command.replaceAll('{units}', quote(unit))], { encoding: 'utf8' });
assert.equal(execute('quoted').stdout, 'spaces and "quotes" $literal');
assert.equal(execute('failed').status, 7);
assert.equal(execute('command-3').stdout, 'third');
assert.equal(execute('missing').status, 2);
assert.deepEqual(assignUnits(list.units, 3, {}).groups.flat().sort(), [...list.units].sort());
assert.ok(list.receipts.every(row => /^[a-f0-9]{64}$/.test(row.commandHash)));
assert.throws(() => projectCommandUnits('{'), /valid JSON/);
for (const value of [[], {}, [''], [{id:'../bad', command:'true'}], [{id:'a',command:'true'}, {id:'a',command:'false'}], ['echo {units}']])
  assert.throws(() => projectCommandUnits(JSON.stringify(value)));

let now = Date.parse('2026-12-09T20:00:00Z'), last;
const live = runState(row => { last = row; }, () => now);
live.phase('slotWaitAdmission'); assert.equal(last.status, 'acquiring');
live.admitted('devbox-cn-fixture-1'); live.phase('sourceTransferIn');
now += 61_000; live.heartbeat();
assert.equal(last.status, 'preparing'); assert.equal(last.preparationOverMinute, true);
assert.equal(last.commandStartedAt, null);
live.phase('inputPreparation'); live.update({status:'launching'});
live.started(); live.phase('remoteCommand');
assert.equal(last.status, 'running'); assert.ok(last.commandStartedAt);
assert.equal(last.preparationOverMinute, false);
live.phase('cleanup'); live.update({status:'complete', exit:0}); live.heartbeat();
assert.equal(last.status, 'complete'); assert.equal(last.transitions.length, 5);

const task = (id, extra = {}) => ({id, state:'queued', next:'test', blocker:'', deps:[], auto:{workers:[]}, ...extra});
const board = {schemaVersion:1, project:'fixture', tasks:[task('ready'), task('dep', {deps:['ready']}), task('waiting', {state:'waiting-user',blocker:'user'})]};
const initial = structuredClone(board);
recordReadyTransitions(board, {tasks:[]}, now);
assert.equal(board.tasks[0].readySince, new Date(now).toISOString());
assert.equal(board.tasks[1].readySince, null);
recordReadyTransitions(board, structuredClone(board), now + 1);
assert.equal(board.tasks[0].readySince, new Date(now).toISOString());
let before = structuredClone(board); board.tasks[0].state='done';
recordReadyTransitions(board, before, now + 2);
assert.equal(board.tasks[1].readySince, new Date(now + 2).toISOString());
assert.equal(board.tasks[0].readySince, null);
before=structuredClone(board);board.tasks[1].auto.workers=[{state:'running'}];
recordReadyTransitions(board,before,now+3);assert.equal(board.tasks[1].readySince,null);
before=structuredClone(board);board.tasks[1].auto.workers=[];
recordReadyTransitions(board,before,now+4);assert.equal(board.tasks[1].readyTransitions.length,4);
assert.equal(boardReadiness(initial,[],now).get('waiting').ready,false);
const capacity = at => ({version:1,blocks:{'pool:devbox-cn':{stale:false,updatedAt:new Date(at).toISOString(),data:[{claims:2,gate:'headroom'}]}}});
assert.equal(readyCapacity(capacity(now),'devbox-cn',now),true);
assert.equal(readyCapacity(capacity(now-300001),'devbox-cn',now),false);
assert.equal(readyCapacity(capacity(now+1),'devbox-cn',now),false);
assert.equal(readyCapacity(capacity(now),'mini2',now),false);
const aged = task('aged',{readyPool:'devbox-cn',readySince:new Date(now-600001).toISOString()});
const issue = continuationIssues({project:'fixture',tasks:[aged]},{now,capacity:capacity(now)})[0];
assert.equal(issue.readyIdleWithCapacity,true);
assert.equal(continuationIssues({project:'fixture',tasks:[{...aged,readySince:new Date(now-600000).toISOString()}]},{now,capacity:capacity(now)})[0].readyIdleWithCapacity,false);

const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'concurrency-resource-fixture-'));
const previous={ORCH_ROOT:process.env.ORCH_ROOT,RULES_SHARED:process.env.RULES_SHARED};
process.env.ORCH_ROOT=scratch;process.env.RULES_SHARED=path.join(scratch,'_shared');
try {
  const file=path.join(scratch,'commands.json');fs.writeFileSync(file,JSON.stringify(['true','false']));
  const args=['--project','fixture','--task','commands','--repo',scratch,'--commands-file',file,'--shards','2','--cores','6','--memory','8'];
  const parsed=parseArgs(args);assert.equal(parsed.cores,'6');assert.equal(parsed.memGib,'8');assert.equal(parsed.commandUnits.length,2);
  assert.throws(()=>parseArgs([...args,'--','true']),/conflicts/);
  assert.throws(()=>parseArgs([...args,'--units-file',file]),/conflicts/);
  setTask('fixture','ready',{next:'dispatch tests',readyPool:'devbox-cn'},now);
  assert.equal(readBoard('fixture').tasks[0].readySince,new Date(now).toISOString());
  setTask('fixture','ready',{note:'same action'},now+1);
  assert.equal(readBoard('fixture').tasks[0].readySince,new Date(now).toISOString());
  await nudgeContinuation('fixture',now);
  const agedNow=now+600001, snapshot=path.join(process.env.RULES_SHARED,'board/snapshot.json');
  fs.writeFileSync(snapshot,JSON.stringify(capacity(agedNow)));
  const reminder=await nudgeContinuation('fixture',agedNow);
  assert.match(reminder,/10 minutes with fresh free capacity/);
  assert.equal(await nudgeContinuation('fixture',agedNow+1),'');
  assert.equal(continuationCounts(await readContinuation('fixture',{now:agedNow})).readyIdleWithCapacity,1);
  setTask('fixture','control',{next:'finish build'},agedNow+2);
  setTask('fixture','ready',{state:'blocked',blocker:'dep:control'},agedNow+2);
  assert.equal(readBoard('fixture').tasks[0].readySince,null);
  setTask('fixture','control',{state:'done'},agedNow+1001);
  await refreshBoard('fixture',{now:agedNow+1001,facts:{launches:[],events:[],live:{threads:[]}}});
  assert.equal(readBoard('fixture').tasks[0].readySince,new Date(agedNow+1001).toISOString());
  fs.writeFileSync(snapshot,'{invalid snapshot');
  const withoutCapacity = await readContinuation('fixture',{now:agedNow+1002});
  assert.ok(withoutCapacity.issues.some(issue=>issue.task==='ready'&&issue.ready&&!issue.capacityFree));
  console.log('PASS project commands, live preparation/running state, ready transitions, compatible fresh capacity and bounded idle reminder');
} finally {
  for(const [name,value] of Object.entries(previous)) if(value===undefined)delete process.env[name];else process.env[name]=value;
  fs.rmSync(scratch,{recursive:true,force:true});
}
