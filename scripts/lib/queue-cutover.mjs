import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { rulesShared } from './global-rules.mjs';
import { acquireLock, writeJson } from './shared-file.mjs';
import { processAlive, sameProcessIdentity } from './process-identity.mjs';
import { hubRPC } from './hub-state.mjs';
import { workerHub } from './worker-running.mjs';
import { savedLaunch } from './worker-launch.mjs';
import { shellQuote } from './pipeline/presentation.mjs';
import { maskLogText } from './nightly-audit.mjs';
import { fileURLToPath } from 'node:url';
import { appendWorkerAlert, appendEvent, readEvents, workerContext, followerAlive, validWorkerIdentifier } from './worker-events.mjs';

const ownerDir = owner => path.join(rulesShared(),'queue-cutovers',createHash('sha256').update(owner).digest('hex'));
export function queueCutoverFile(owner,id) {
  if (!validWorkerIdentifier(owner) || !/^[a-f0-9-]{36}$/.test(id)) throw Error('invalid queue cutover identity');
  return path.join(ownerDir(owner),`${id}.json`);
}
export function readQueueCutover(owner,id) {
  try { return JSON.parse(fs.readFileSync(queueCutoverFile(owner,id),'utf8')); } catch { return null; }
}
export const writeQueueCutover = record => {
  const file=queueCutoverFile(record.owner,record.id);
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  writeJson(file,record);
};

const read = target => readQueueCutoverTurn(target);
const safeTarget = target => validWorkerIdentifier(target?.account) && validWorkerIdentifier(target?.thread)
  && (target.account==='claude' || validWorkerIdentifier(target?.turn));
const live = turn => turn?.status==='inProgress';
const idle = turn => live(turn) && Array.isArray(turn.items) && turn.items.every(item=>item?.type==='userMessage');
const working = turn => live(turn) && Array.isArray(turn.items) && !idle(turn);
const ended = turn => ['interrupted','cancelled','failed','completed'].includes(turn?.status);
export const readQueueCutoverTurn = async target => {
  if(!target)return null;
  if(target.account==='cursor') {
    const worker=target.worker;
    if(!worker?.pid)return null;
    const wrapperAlive=worker.pidIdentity?sameProcessIdentity(worker.pidIdentity):processAlive(worker.pid);
    let groupAlive=false;if(Number.isSafeInteger(worker.childPgid)&&worker.childPgid>0)
      try{process.kill(-worker.childPgid,0);groupAlive=true;}catch(error){groupAlive=error.code==='EPERM';}
    return {status:wrapperAlive||groupAlive?'inProgress':'cancelled',items:wrapperAlive||groupAlive?[{type:'agentMessage'}]:[]};
  }
  if (target.account==='claude') {
    const {activeClaudeWorkers}=await import('./worker-rules-push.mjs');
    return (await activeClaudeWorkers()).has(target.thread) ? {status:'inProgress',items:[{type:'agentMessage'}]} : null;
  }
  const hub = workerHub(target);
  if (!hub) return null;
  const result = await hubRPC(hub,'thread/read',{threadId:target.thread,includeTurns:true},3000);
  return result?.thread?.turns?.find(turn=>turn.id===target.turn) ?? null;
};
const stopNoWork = async target => {
  // Recheck immediately before interrupt; never target a replacement turn on the same thread.
  if (!idle(await read(target))) return false;
  await hubRPC(workerHub(target),'turn/interrupt',{threadId:target.thread,turnId:target.turn},3000).catch(()=>{});
  for (let i=0;i<3;i++) {
    if (['interrupted','cancelled'].includes((await read(target))?.status)) return true;
    await delay(250);
  }
  return false;
};
const label = target => `${target.account}/${target.thread}${target.turn ? `/${target.turn}` : ''}`;
export const alertQueueCutover = (record, reason) => appendWorkerAlert({
  owner:record.owner, name:record.name, project:record.project, ...record.source, event:'message',
  runId:record.sourceWorker?.runId??record.id,
  kind:'queue-cutover-blocked', severity:'risk', wake:true,
  text:`Queue cutover BLOCKED: ${reason}; source ${label(record.source)}, successor ${label(record.successor)}. Do not dispatch again until reconciled.`,
},`queue-cutover-blocked:${record.id}`);

export async function reconcileQueueCutover(record,{readTurn=read,stopTurn=stopNoWork}={}) {
  if (!safeTarget(record.source) || !safeTarget(record.successor)) return null;
  const [source,next] = await Promise.all([readTurn(record.source),readTurn(record.successor)]);
  if (ended(source) && source.status!=='completed') return 'committed';
  if (ended(next) && next.status!=='completed' && live(source)) return 'rolled-back';
  if ((working(source) || source?.status==='completed') && idle(next))
    return await stopTurn(record.successor) ? 'rolled-back' : null;
  if (idle(source) && (live(next) || next?.status==='completed'))
    return await stopTurn(record.source) ? 'committed' : null;
  return null;
}

const recoveryCommand = (record,target) => {
  if(target.account==='cursor')return `monitor the existing Cursor process and its saved log for chat ${target.thread}; do not resume it as a new turn`;
  if(target.account==='claude')return `claude agents --json (background session ${target.thread})`;
  const defaults=savedLaunch(target.account,target.thread)?.defaults??{};
  const args=['env',`RULES_SHARED=${rulesShared()}`,process.execPath,fileURLToPath(new URL('../codex-worker.mjs',import.meta.url)),
    '--account',target.account,'wait','--thread',target.thread,'--turn',target.turn,'--owner',record.owner];
  for(const key of ['name','project','cwd','log','out','route-args','sandbox','effort','model'])
    if(typeof defaults[key]==='string')args.push('--'+key,defaults[key]);
  return args.map(shellQuote).join(' ');
};
async function publishRecoveredTurn(record,role) {
  const target=record[role],turn=await read(target);
  if(!turn)return null;
  let current;try{current=workerContext(target.account,target.thread,true);}catch{}
  const metadata=current?.owner===record.owner&&(!current.turn||current.turn===target.turn)?current:record[role+'Worker']??{};
  const row={...metadata,...target,owner:record.owner,name:record.name,project:record.project,
    runId:metadata.runId??record.id,mayRun:true,followerCommand:metadata.followerCommand??(target.account==='claude'?'claude':'wait'),queueCutover:record.id};
  const followed=target.account==='claude'||followerAlive(metadata);
  if(ended(turn)&&readEvents().some(event=>event.owner===record.owner&&event.account===target.account&&event.thread===target.thread
    &&event.turn===target.turn&&['finished','failed','truncated'].includes(event.event)&&event.mayRun!==true))return turn.status;
  if(role==='successor'&&record.delivery?.[role]!=='following')appendEvent({...row,event:'running',status:turn.status});
  if(followed)return 'following';
  if(live(turn)) {
    if(record.delivery?.[role]!=='live') {
      appendEvent({...row,event:'running',status:'inProgress'});
      appendWorkerAlert({...row,event:'message',kind:'queue-cutover-recovery',severity:'risk',wake:true,
        text:`Queue cutover reconciled. ${role} ${label(target)} is still running without a follower. Reattach the exact turn to collect its result:\n${recoveryCommand(record,target)}`},`queue-cutover-recovery:${record.id}:${role}:live`);
    }
    return 'live';
  }
  if(ended(turn)) {
    if(record.delivery?.[role]===turn.status)return turn.status;
    const final=maskLogText(turn.items?.findLast(item=>item.type==='agentMessage'&&typeof item.text==='string')?.text??'').text;
    appendEvent({...row,event:turn.status==='completed'?'finished':'failed',status:turn.status,mayRun:false,
      exit:turn.status==='completed'?0:1,finalLine:final.split('\n')[0]??''});
    appendWorkerAlert({...row,event:'message',kind:'queue-cutover-recovery',severity:'risk',wake:true,
      text:`Recovered ${role} ${label(target)}: ${turn.status}.\n${final||'No final text was returned; recover the exact turn with '+recoveryCommand(record,target)}`},
      `queue-cutover-recovery:${record.id}:${role}:${turn.status}`);
    return turn.status;
  }
  return null;
}

export async function reconcileQueueCutovers(owner) {
  if (!validWorkerIdentifier(owner)) return;
  const dir=ownerDir(owner);
  let names;
  try { names=fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const id=name.match(/^([a-f0-9-]{36})\.json$/)?.[1];
    if (!id) continue;
    const actionable = record => record?.owner===owner && (['accepted','interrupting','source-unconfirmed'].includes(record.status)
        || ['committed','rolled-back'].includes(record.status)&&!['completed','failed','interrupted','cancelled'].includes(record.delivery?.[record.status==='committed'?'successor':'source']))
      && (record.status==='source-unconfirmed'||!(record.controller?sameProcessIdentity(record.controller):processAlive(record.pid)));
    if (!actionable(readQueueCutover(owner,id))) continue;
    const release=acquireLock(queueCutoverFile(owner,id),{timeoutMs:0,ownerPid:true});
    if (!release) continue;
    try {
      const record=readQueueCutover(owner,id);
      if (!actionable(record)) continue;
      const status=['committed','rolled-back'].includes(record.status)?record.status:await reconcileQueueCutover(record);
      if (status) {
        const updated={...record,status,reconciledAt:Date.now()};
        writeQueueCutover(updated);
        const role=status==='committed'?'successor':'source';
        const delivery=await publishRecoveredTurn(updated,role);
        if(delivery)writeQueueCutover({...updated,delivery:{...record.delivery,[role]:delivery}});
        if(record.noticeId) {
          const {readQueueDecision}=await import('./worker-queue.mjs');
          const {settleQueueChoice}=await import('./queue-decision.mjs');
          const notice=readQueueDecision(record.source);
          if(notice?.noticeId===record.noticeId&&notice.status==='choosing'&&notice.choicePid===record.pid)
            settleQueueChoice(record.source,status==='committed'?'selected':'waiting',Date.now(),null,
              status==='rolled-back'?{reason:'successor stopped; original retained after follower loss'}:null);
        }
      } else alertQueueCutover(record,'cannot prove which turn can safely be interrupted');
    } catch {
      const record=readQueueCutover(owner,id);
      if(record) alertQueueCutover(record,'exact turn readback or interruption is unavailable');
    } finally { release(); }
  }
}
