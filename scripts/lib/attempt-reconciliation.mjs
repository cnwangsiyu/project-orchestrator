import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { rulesLog, readRecords } from './global-rules.mjs';
import { savedLaunch } from './worker-launch.mjs';

export const terminalAttemptStates = new Set(['completed','succeeded','failed','interrupted','cancelled','cancelled-no-work','superseded','transport-failed']);
export const attemptAccount = a => a.account ?? a.accountId ?? a.actual?.accountId;
export const sameAttemptTurn = (a,b) => !!a?.thread && !!a?.turn && !!attemptAccount(a)
  && a.thread === b?.thread && a.turn === b?.turn && attemptAccount(a) === attemptAccount(b);
const flag = (args,name) => { const at=args.indexOf('--'+name); return at<0 ? undefined : args[at+1]; };

// A terminal readback settles one accepted turn, never a newer continuation.
export function recordTerminalAttempt(target,state,{scope={},supersededBy}={}) {
  if (!terminalAttemptStates.has(state) || !target?.account || !target.thread || !target.turn) return false;
  const rows=readRecords(rulesLog());
  const accepted=rows.findLast(r=>['launch','launch-model','attempt'].includes(r.kind) && r.accepted!==false && sameAttemptTurn(r,target));
  const launch=savedLaunch(target.account,target.thread);
  const defaults=launch?.turn===target.turn ? launch.defaults??{} : {};
  let args=[];try{args=JSON.parse(defaults['route-args']??'[]');}catch{}
  const row={kind:'attempt-terminal',t:Date.now(),account:target.account,thread:target.thread,turn:target.turn,state,
    name:scope.name??accepted?.name??defaults.name??flag(args,'name'),
    project:scope.project??accepted?.project??defaults.project??flag(args,'project'),
    category:scope.category??accepted?.category??args[0],role:scope.role??accepted?.role??defaults.role??'primary',
    ...(supersededBy ? {supersededBy} : {})};
  if(!row.name || !row.project || !row.category)return false;
  const previous=rows.findLast(r=>r.kind==='attempt-terminal' && sameAttemptTurn(r,row));
  if(previous?.state===state && JSON.stringify(previous.supersededBy)===JSON.stringify(supersededBy))return true;
  fs.mkdirSync(path.dirname(rulesLog()),{recursive:true});
  const fd=fs.openSync(rulesLog(),'a+',0o600);
  try {
    const size=fs.fstatSync(fd).size,last=Buffer.alloc(1);
    if(size)fs.readSync(fd,last,0,1,size-1);
    fs.writeFileSync(fd,`${size&&last[0]!==10?'\n':''}${JSON.stringify(row)}\n`);fs.fsyncSync(fd);
  }finally{fs.closeSync(fd);}
  return true;
}

// Only a committed cutover establishes that this source was superseded.
export function cutoverTerminalReceipt(record,target,state,t=Date.now()) {
  if(record?.status!=='committed' || !terminalAttemptStates.has(state) || !sameAttemptTurn(record.successor,target))return null;
  if(!record.source?.turn || sameAttemptTurn(record.source,target))return null;
  return {kind:'attempt-terminal',t,name:record.name,project:record.project,category:record.category,role:record.role??'primary',
    ...record.source,state:'superseded',supersededBy:{account:target.account,thread:target.thread,turn:target.turn}};
}
export function recordCutoverTerminal(record,target,state) {
  const receipt=cutoverTerminalReceipt(record,target,state);
  return receipt ? recordTerminalAttempt(record.source,'superseded',{scope:receipt,supersededBy:receipt.supersededBy}) : false;
}

// Historical cutovers can lack terminal attempt writes. Reconcile them from
// their committed transaction and exact successor terminal evidence on read.
export function committedCutovers(shared,owner) {
  if(typeof owner!=='string'||!owner)return [];
  const dir=path.join(shared,'queue-cutovers',createHash('sha256').update(owner).digest('hex'));
  let files;try{files=fs.readdirSync(dir);}catch{return [];}
  return files.filter(f=>/^[a-f0-9-]{36}\.json$/.test(f)).flatMap(file=>{
    try{const full=path.join(dir,file);if(fs.lstatSync(full).isSymbolicLink())return [];
      const r=JSON.parse(fs.readFileSync(full,'utf8'));return r.owner===owner&&r.status==='committed'?[r]:[];
    }catch{return [];}
  });
}
