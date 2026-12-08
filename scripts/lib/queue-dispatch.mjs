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
export function acquireQueueDispatch(scope,{inherited}={}) {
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
