import fs from 'node:fs';
import path from 'node:path';
import { canonicalPath } from './launch-paths.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { rulesShared } from './global-rules.mjs';
import { acquireLock, withLock, writeJson } from './shared-file.mjs';
import { processIdentity, processIdentityActive, sameProcessIdentity } from './process-identity.mjs';

const read = file => { try { return JSON.parse(fs.readFileSync(file,'utf8')); } catch { return null; } };
export const queueDispatchTaskDir = ({taskDir,cwd,name}) => {
  if(typeof taskDir==='string' && taskDir!=='<task dir>')return canonicalPath(taskDir);
  const safe=String(name??'worker').replace(/[^a-zA-Z0-9._-]/g,'_');
  return canonicalPath(path.join(path.resolve(cwd??'.'),'.reroute',safe && safe!=='.' && safe!=='..'?safe:'worker'));
};
export const queueDispatchFile = ({owner,project,role,category,...scope}) => {
  role??=/^(review|second-opinion)/.test(category??'')?'review:'+scope.name:'primary';
  const digest=createHash('sha256').update(JSON.stringify([owner,project,queueDispatchTaskDir(scope),role])).digest('hex');
  return path.join(rulesShared(),'queue-dispatches',digest+'.json');
};
const participants = record => [record?.controller,...(record?.followers??[])].filter(Boolean);
const alive = record => processIdentityActive(record);
const removeClaim = (file,record) => {
  if(read(file)?.id!==record.id)return;
  fs.rmSync(file,{force:true});
  const lock=file+'.dispatch.lock';
  fs.rmSync(path.join(lock,'pid'),{force:true});
  try {fs.rmdirSync(lock);}catch{}
};
export function verifyQueueDispatch(receipt) {
  const record=receipt&&read(receipt.file);
  return !!record&&record.id===receipt.id&&participants(record).some(identity=>identity.pid===process.pid&&sameProcessIdentity(identity));
}
const queued = file => (read(file+'.queue.json')?.waiters ?? []).filter(row=>alive(row.identity));
export function acquireQueueDispatch(scope,{inherited,waiterId}={}) {
  const file=queueDispatchFile(scope), self=processIdentity(process.pid);
  if(!self)throw Error('task dispatch process identity is unavailable');
  const releaseUpdate=acquireLock(file,{timeoutMs:1000,ownerPid:true});
  if(!releaseUpdate)return null;
  try {
    const current=read(file);
    const joins=current&&(current.controller?.pid===process.pid&&sameProcessIdentity(current.controller)
      || inherited?.file===file&&inherited.id===current.id&&participants(current).some(alive));
    if(joins) {
      writeJson(file,{...current,followers:[...(current.followers??[]).filter(p=>p.pid!==process.pid&&alive(p)),self]});
      const receipt={file,id:current.id};
      return {receipt,release:()=>withLock(file,()=>{
        const record=read(file);if(record?.id!==receipt.id)return;
        const updated={...record,followers:(record.followers??[]).filter(p=>p.pid!==process.pid&&alive(p))};
        if(!updated.followers.length && (updated.retired||!alive(updated.controller)))removeClaim(file,updated);
        else writeJson(file,updated);
      },{ownerPid:true})};
    }
    if(participants(current).some(alive))return null;
    const first=queued(file)[0];
    if(first && first.id!==waiterId)return null;
    if(current)removeClaim(file,current);
    const unlock=acquireLock(file+'.dispatch',{timeoutMs:0,ownerPid:true});
    if(!unlock)return null;
    const receipt={file,id:randomUUID()};
    try {writeJson(file,{...receipt,controller:self,followers:[],scope,at:Date.now()});}catch(error){unlock();throw error;}
    return {receipt,release:()=>withLock(file,()=>{
      const record=read(file);
      if(record?.id!==receipt.id)return;
      // A surviving delegated follower keeps the claim after controller loss.
      if(!record.followers?.some(alive)){fs.rmSync(file,{force:true});unlock();}
      else writeJson(file,{...record,retired:true});
    },{ownerPid:true})};
  } finally { releaseUpdate(); }
}

// The waiting process owns no task claim or compute/device resources. Its public
// process identity lets the next requester discard waiters that have exited.
export async function waitQueueDispatch(scope,{inherited,print=console.log,pollMs=1000,signal}={}) {
  if(signal?.aborted)throw Object.assign(Error('task dispatch wait cancelled'),{exitCode:130});
  if(!Number.isFinite(pollMs)||pollMs<=0)throw Error('task dispatch poll interval must be positive');
  const immediate=acquireQueueDispatch(scope,{inherited});
  if(immediate)return immediate;
  // A delegated cutover must not wait for the controller it is joining.
  if(inherited)throw Error('task dispatch is already claimed; inherited dispatch no longer matches');
  const file=queueDispatchFile(scope), queueFile=file+'.queue.json';
  const waiter={id:randomUUID(),identity:processIdentity(process.pid),at:Date.now(),scope};
  if(!waiter.identity)throw Error('task dispatch process identity is unavailable');
  const update=fn=>withLock(file,()=>{
    const waiters=fn(queued(file));
    if(waiters.length)writeJson(queueFile,{waiters});
    else fs.rmSync(queueFile,{force:true});
    return waiters;
  },{ownerPid:true});
  let cancelled, wake;
  const stop=code=>()=>{cancelled=Object.assign(Error('task dispatch wait cancelled'),{exitCode:code});wake?.();};
  const handlers={SIGINT:stop(130),SIGTERM:stop(143),SIGHUP:stop(129)};
  const abort=stop(130);
  for(const [name,fn] of Object.entries(handlers))process.on(name,fn);
  signal?.addEventListener('abort',abort,{once:true});
  try {
    if(signal?.aborted)abort();
    const waiters=update(rows=>[...rows,waiter]);
    print(`task dispatch is already claimed; queued position=${waiters.length}; ETA: starts within ${pollMs/1000}s of predecessor exit (completion time unknown)`);
    for(;;) {
      if(cancelled)throw cancelled;
      const dispatch=acquireQueueDispatch(scope,{waiterId:waiter.id});
      if(dispatch) {
        try {update(rows=>rows.filter(row=>row.id!==waiter.id));}
        catch(error){dispatch.release();throw error;}
        try {print('task-dispatch: predecessor exited; queued dispatch acquired');}
        catch(error){dispatch.release();throw error;}
        return dispatch;
      }
      await new Promise(resolve=>{
        const timer=setTimeout(()=>{wake=null;resolve();},pollMs);
        wake=()=>{clearTimeout(timer);wake=null;resolve();};
      });
    }
  } finally {
    for(const [name,fn] of Object.entries(handlers))process.off(name,fn);
    signal?.removeEventListener('abort',abort);
    update(rows=>rows.filter(row=>row.id!==waiter.id));
  }
}
