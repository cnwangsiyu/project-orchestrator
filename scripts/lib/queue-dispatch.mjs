import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { rulesShared } from './global-rules.mjs';
import { acquireLock, withLock, writeJson } from './shared-file.mjs';
import { processIdentity, sameProcessIdentity } from './process-identity.mjs';

const read = file => { try { return JSON.parse(fs.readFileSync(file,'utf8')); } catch { return null; } };
export const queueDispatchFile = ({owner,project,taskDir,cwd,name,role,category}) => {
  role??=/^(review|second-opinion)/.test(category??'')?'review:'+name:'primary';
  const scope=taskDir?path.resolve(taskDir):`${path.resolve(cwd??'.')}#${name??'worker'}`;
  const digest=createHash('sha256').update(JSON.stringify([owner,project,scope,role])).digest('hex');
  return path.join(rulesShared(),'queue-dispatches',digest+'.json');
};
const participants = record => [record?.controller,...(record?.followers??[])].filter(Boolean);
const alive = record => sameProcessIdentity(record);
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
  const file=queueDispatchFile(scope), current=read(file), self=processIdentity(process.pid);
  if(!self)throw Error('task dispatch process identity is unavailable');
  const joins=current&&(current.controller?.pid===process.pid&&sameProcessIdentity(current.controller)
    || inherited?.file===file&&inherited.id===current.id&&participants(current).some(alive));
  if(joins) {
    withLock(file,()=>{const record=read(file);if(record?.id!==current.id)throw Error('task dispatch claim changed');
      writeJson(file,{...record,followers:[...(record.followers??[]).filter(p=>p.pid!==process.pid&&sameProcessIdentity(p)),self]});});
    const receipt={file,id:current.id};
    return {receipt,release:()=>withLock(file,()=>{const record=read(file);if(record?.id===receipt.id) {
      const updated={...record,followers:(record.followers??[]).filter(p=>p.pid!==process.pid)};
      if(updated.retired&&updated.controller.pid===process.pid&&!updated.followers.some(alive))removeClaim(file,updated);
      else writeJson(file,updated);
    }})};
  }
  if(participants(current).some(alive))return null;
  const unlock=acquireLock(file+'.dispatch',{timeoutMs:0,ownerPid:true});
  if(!unlock)return null;
  const receipt={file,id:randomUUID()};
  try {writeJson(file,{...receipt,controller:self,followers:[],scope,at:Date.now()});}catch(error){unlock();throw error;}
  return {receipt,release:()=>{
    const record=read(file);
    // A surviving delegated follower keeps the claim after controller loss.
    if(record?.id===receipt.id&&!record.followers?.some(alive)) {
      fs.rmSync(file,{force:true});unlock();
    } else if(record?.id===receipt.id)writeJson(file,{...record,retired:true});
  }};
}
