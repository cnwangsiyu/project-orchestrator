import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hubRPC } from './hub-state.mjs';
import { stopQueueCutoverTurn } from './queue-cutover.mjs';
import { processAlive, processIdentityActive, sameProcessIdentity } from './process-identity.mjs';
import { readRegularFile } from './shared-file.mjs';
import { readEvents, workerRunStates, validWorkerIdentifier } from './worker-events.mjs';
import { savedLaunch } from './worker-launch.mjs';

const terminal = turn => ['completed','failed','interrupted','cancelled'].includes(turn?.status);

// The size guard runs before the worker opens a connection. Use the existing
// hub and exact public turn metadata; never resume the thread just to stop it.
export async function settleLargeThread({account,thread,hub,owner,self,terminalTurn,priorSettlement}) {
  if (!thread) return {ok:true,turn:null};
  const launch=savedLaunch(account,thread);
  const rows=[...workerRunStates(readEvents()).values()].map(({row})=>row).filter(row=>
    row.account===account && row.thread===thread && row.runId!==self?.runId && processAlive(row.pid));
  const turns=[...new Set(rows.filter(row=>!row.settled && (row.mayRun || row.event==='running')).map(row=>row.turn).filter(Boolean))];
  if (turns.length>1 || rows.some(row=>row.owner!==owner) || launch?.defaults?.owner && launch.defaults.owner!==owner)
    return {ok:false,reason:'old turn identity or ownership is ambiguous'};
  let turnId=terminalTurn?.id??turns[0]??launch?.turn??null;
  if (turns.length && turns[0]!==turnId) return {ok:false,reason:'a different turn is still tracked on the thread'};
  const call=(method,params)=>hubRPC(hub,method,params,1200);
  const readExact=async()=>{
    const {thread:result}=await call('thread/read',{threadId:thread,includeTurns:true});
    if (result?.id!==thread || !Array.isArray(result.turns)) return null;
    const active=result.turns.filter(turn=>turn.status==='inProgress');
    if (active.some(turn=>turn.id!==turnId)) return null;
    return result.turns.find(turn=>turn.id===turnId)??null;
  };
  if (!terminal(terminalTurn) && !(priorSettlement?.launchAt===launch?.t && priorSettlement?.turn===turnId && !turns.length)) {
    if (validWorkerIdentifier(turnId)) {
      const before=await readExact().catch(()=>null);
      if (!terminal(before)) {
        if (before?.status!=='inProgress' || !owner || !(launch?.defaults?.owner===owner || rows.some(row=>row.owner===owner&&row.turn===turnId)))
          return {ok:false,reason:'the old exact turn could not be verified and stopped'};
        const stopped=await stopQueueCutoverTurn({account,thread,turn:turnId},{readTurn:readExact,
          interrupt:()=>call('turn/interrupt',{threadId:thread,turnId}),interruptRequest:{kind:'large-thread-guard',at:Date.now()}});
        if (!terminal(stopped)) return {ok:false,reason:'the old turn did not reach a confirmed terminal state'};
      }
    } else {
      // No turn was acknowledged (e.g. a resume RPC failed). Check lightweight
      // thread status rather than fetching the possibly oversized history.
      let cursor, idle=false;
      try {
        for(let page=0;page<10;page++) {
          const result=await call('thread/list',{limit:100,cursor});
          if(!Array.isArray(result?.data))break;
          const found=result.data.find(row=>row.id===thread);
          if(found){idle=['idle','notLoaded','completed','failed','interrupted'].includes(found.status?.type);break;}
          if(!result.nextCursor){idle=true;break;}
          cursor=result.nextCursor;
        }
      } catch {}
      if (!idle) return {ok:false,reason:'the hub could not confirm that no old turn is active'};
    }
  }

  // Only kit receipts for this exact turn qualify. The invoking process and its
  // own parents finish normally; they are not detached predecessors to signal.
  const excluded=new Set([process.pid,process.ppid,...(self?.ancestorPids??[])]);
  const owned=rows.filter(row=>row.turn===turnId && !excluded.has(row.pid));
  const stop=async(identity)=>{
    if (!identity) return true;
    if (!sameProcessIdentity(identity)) return !processIdentityActive(identity);
    try {process.kill(identity.pid,'SIGTERM');} catch(error) {if(error.code!=='ESRCH')return false;}
    const until=performance.now()+4000;
    while(processIdentityActive(identity)) {
      if(performance.now()>=until)return false;
      await delay(50);
    }
    return true;
  };
  for(const row of owned) {
    if (!row.pidIdentity || row.pidIdentity.pid!==row.pid)
      return {ok:false,reason:`old wrapper PID ${row.pid} has no verified start identity`};
    if (!await stop(row.pidIdentity)) return {ok:false,reason:`old wrapper PID ${row.pid} did not exit`};
    const id=row.launcher?.env?.ORCHESTRATOR_LAUNCH_ID;
    const taskDir=launch?.defaults?.['task-dir']??row.taskDir;
    if(!taskDir || !/^[a-f0-9-]{36}$/.test(id??''))continue;
    let receipt;
    try {receipt=JSON.parse(readRegularFile(path.join(taskDir,'.launches',id+'.json')));} catch(error) {
      if(error.code!=='ENOENT')return {ok:false,reason:'could not verify the old detached launch receipt'};
    }
    if(receipt?.id===id && receipt.owner===owner && !excluded.has(receipt.process?.pid)
      && !await stop(receipt.process)) return {ok:false,reason:`old launch PID ${receipt.process.pid} did not exit`};
  }
  return {ok:true,turn:turnId,launchAt:launch?.t};
}
