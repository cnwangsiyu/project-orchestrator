import { retryQueueControl } from './queue-control.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { rulesShared } from './global-rules.mjs';
import { acquireLock, writeJson } from './shared-file.mjs';
import { processAlive, sameProcessIdentity } from './process-identity.mjs';
import { processTurnReaped } from './worker-process.mjs';
import { hubRPC } from './hub-state.mjs';
import { workerHub } from './worker-running.mjs';
import { savedLaunch, ownerInterruptAt, turnInterruptRequest, recordTurnInterruptRequest } from './worker-launch.mjs';
import { recordTerminalAttempt, recordCutoverTerminal } from './attempt-reconciliation.mjs';
import { shellQuote } from './pipeline/presentation.mjs';
import { maskLogText } from './nightly-audit.mjs';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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

const exec = promisify(execFile);
const read = target => readQueueCutoverTurn(target);
const safeTarget = target => validWorkerIdentifier(target?.account) && validWorkerIdentifier(target?.thread)
  && (target.account==='claude' || validWorkerIdentifier(target?.turn));
const live = turn => turn?.status==='inProgress';
const idle = turn => live(turn) && Array.isArray(turn.items) && turn.items.every(item=>item?.type==='userMessage');
const working = turn => live(turn) && Array.isArray(turn.items) && !idle(turn);
const ended = turn => ['interrupted','cancelled','failed','completed'].includes(turn?.status);
export const QUEUE_LATE_INTERRUPT_WINDOW_MS=120000;
const messageItems=new Set(['userMessage','agentMessage','reasoning']);
export const completedQueueItems = turn => (turn?.items??[]).flatMap((item,index)=>
  typeof item?.type==='string'&&!messageItems.has(item.type)&&(item.status==='completed'||item.type==='fileChange'&&item.status!=='inProgress')
    ? [item.id??`${index}:${item.type}`] : []);
export function armQueueSourceInterrupt(record,now=Date.now()) {
  record.sourceInterrupt={id:randomUUID(),cutoverId:record.id,kind:'queue-cutover',at:now};
  record.sourceInterruptOutstanding=true;
  if(record.owner)recordTurnInterruptRequest(record.source.account,record.source.thread,record.source.turn,record.sourceInterrupt);
  return record.sourceInterrupt;
}
export function queueLateInterruptRefusal(record,turn,now=Date.now()) {
  if(!record.sourceInterruptOutstanding)return 'cutover interrupt is no longer outstanding';
  if(Number.isFinite(ownerInterruptAt(record.source.account,record.source.thread,record.source.turn)))return 'owner requested the source interruption';
  const request=turnInterruptRequest(record.source.account,record.source.thread,record.source.turn);
  if(!record.sourceInterrupt?.id||request?.id!==record.sourceInterrupt.id||request.cutoverId!==record.id)
    return 'the latest interrupt request does not belong to this cutover';
  if(!Number.isFinite(record.rollbackAt)||now<record.rollbackAt||now-record.rollbackAt>QUEUE_LATE_INTERRUPT_WINDOW_MS)return 'the 120-second rollback recovery window expired';
  if(!Array.isArray(record.rollbackCompletedItems))return 'rollback work evidence is unavailable';
  if(completedQueueItems(turn).some(id=>!record.rollbackCompletedItems.includes(id)))return 'source completed non-message work after rollback';
  return null;
}
export const readQueueCutoverTurns = async target => {
  const hub=workerHub(target);
  if(!hub) return null;
  const result=await retryQueueControl('thread/read',({timeoutMs})=>hubRPC(hub,'thread/read',{threadId:target.thread,includeTurns:true},timeoutMs));
  return result?.thread?.id===target.thread && Array.isArray(result.thread.turns) ? result.thread.turns : null;
};
export const readQueueCutoverTurn = async target => {
  if(!target)return null;
  if(target.account==='cursor') {
    const worker=target.worker;
    if(!worker?.pid)return null;
    const wrapperAlive=worker.pidIdentity?sameProcessIdentity(worker.pidIdentity):processAlive(worker.pid);
    if(wrapperAlive)return {status:'inProgress',items:[{type:'agentMessage'}]};
    const reaped=processTurnReaped('cursor','oneshot',worker.runId??target.turn);
    if(reaped!==null)return reaped?{status:'cancelled',items:[]}:null;
    let groupAlive=false;if(Number.isSafeInteger(worker.childPgid)&&worker.childPgid>0)
      try{process.kill(-worker.childPgid,0);groupAlive=true;}catch(error){groupAlive=error.code==='EPERM';}
    return {status:groupAlive?'inProgress':'cancelled',items:groupAlive?[{type:'agentMessage'}]:[]};
  }
  if (target.account==='claude') {
    const {activeClaudeWorkers}=await import('./worker-rules-push.mjs');
    return (await activeClaudeWorkers()).has(target.thread) ? {status:'inProgress',items:[{type:'agentMessage'}]} : null;
  }
  return (await readQueueCutoverTurns(target))?.find(turn=>turn.id===target.turn) ?? null;
};
const stopNoWork = async target => {
  // Recheck immediately before interrupt; never target a replacement turn on the same thread.
  if (!idle(await read(target))) return false;
  recordTurnInterruptRequest(target.account,target.thread,target.turn,{kind:'reconcile-stop',at:Date.now()});
  await retryQueueControl('turn/interrupt',({timeoutMs})=>hubRPC(workerHub(target),'turn/interrupt',{threadId:target.thread,turnId:target.turn},timeoutMs),
    {beforeRetry:async()=>idle(await read(target))}).catch(()=>{});
  for (let i=0;i<3;i++) {
    const stopped=await read(target);
    if (['interrupted','cancelled'].includes(stopped?.status)) {
      recordTerminalAttempt(target,stopped.status);return true;
    }
    await delay(250);
  }
  return false;
};
const label = target => target ? `${target.account}/${target.thread}${target.turn ? `/${target.turn}` : ''}` : 'not yet identified';
export const alertQueueCutover = (record, reason) => appendWorkerAlert({
  owner:record.owner, name:record.name, project:record.project, ...record.source, event:'message',
  runId:record.sourceWorker?.runId??record.id,
  kind:'queue-cutover-blocked', severity:'risk', wake:true,
  text:`Queue cutover BLOCKED: ${reason}; source ${label(record.source)}, successor ${label(record.successor)}. Do not dispatch again until reconciled.`,
},`queue-cutover-blocked:${record.id}`);

// Stops during an already-armed overlap may target working turns, but only
// the two recorded identities, with terminal readback before declaring success.
export async function stopQueueCutoverTurn(target,{readTurn=read,interrupt,interruptRequest}={}) {
  if (!safeTarget(target)) return null;
  const before=await readTurn(target).catch(()=>null);
  if (ended(before)) {recordTerminalAttempt(target,before.status);return before;}
  if (!live(before)) return null;
  recordTurnInterruptRequest(target.account,target.thread,target.turn,interruptRequest??{kind:'cutover-stop',at:Date.now()});
  if (target.account==='claude') {
    try {
      await exec(process.execPath,[fileURLToPath(new URL('../launch-claude-worker.mjs',import.meta.url)),'--stop',target.thread],{timeout:25000});
      return {status:'interrupted'};
    } catch { return null; }
  }
  if (target.account==='cursor') {
    if (!target.worker?.pidIdentity || !sameProcessIdentity(target.worker.pidIdentity)) return null;
    try { process.kill(target.worker.pid,'SIGTERM'); } catch {}
  } else {
    await (interrupt ? interrupt(target) : retryQueueControl('turn/interrupt',
      ({timeoutMs})=>hubRPC(workerHub(target),'turn/interrupt',{threadId:target.thread,turnId:target.turn},timeoutMs),
      {beforeRetry:async()=>live(await readTurn(target))})).catch(()=>{});
  }
  const deadline=performance.now()+4000;
  do {
    const turn=await readTurn(target).catch(()=>null);
    if (ended(turn)) {recordTerminalAttempt(target,turn.status);return turn;}
    await delay(200);
  } while(performance.now()<deadline);
  return null;
}

const successorHasCommittedWork = (target, turn) => ['claude','cursor'].includes(target.account)
  || turn.items?.some(item=>item.type==='fileChange' || item.status==='completed'
    && !['userMessage','reasoning','agentMessage'].includes(item.type));

export async function resolveQueueOverlap(record,{readTurn=read,stopTurn=stopQueueCutoverTurn,onStopSuccessor=()=>{},onInterruptSource=()=>{}}={}) {
  if (!safeTarget(record.source) || !safeTarget(record.successor)) return null;
  const [source,next]=await Promise.all([record.source,record.successor].map(target=>readTurn(target).catch(()=>null)));
  if(record.sourceInterruptOutstanding && ['interrupted','cancelled'].includes(source?.status)
    && ended(next) && next.status!=='completed')return 'late-interrupt';
  if (ended(source) && source.status!=='completed') return 'committed';
  if (ended(next) && next.status!=='completed' && live(source)) return 'rolled-back';
  if (source?.status==='completed' && ended(next)) return 'rolled-back';
  const stopSuccessor = async () => {
    // Don't resume interrupting the source after asking the successor to stop.
    // One of those requests may still take effect after a timed-out readback.
    const current=await readTurn(record.source).catch(()=>null);
    if (ended(current)&&current.status!=='completed') return 'committed';
    if (!current) return null;
    if (!record.stoppingSuccessor) {
      record.stoppingSuccessor=true;
      if(record.sourceInterruptOutstanding){record.rollbackAt=Date.now();record.rollbackCompletedItems=completedQueueItems(current);}
      onStopSuccessor();
    }
    if(!ended(await stopTurn(record.successor)))return null;
    const after=await readTurn(record.source).catch(()=>null);
    return record.sourceInterruptOutstanding && ['interrupted','cancelled'].includes(after?.status) ? 'late-interrupt' : 'rolled-back';
  };
  if (source?.status==='completed' && live(next)) return stopSuccessor();
  if (!live(source) || (!live(next) && next?.status!=='completed')) return null;
  if (record.stoppingSuccessor || working(source) && live(next) && !successorHasCommittedWork(record.successor,next)) return stopSuccessor();
  armQueueSourceInterrupt(record);
  onInterruptSource();
  const stopped=await stopTurn(record.source,{interruptRequest:record.sourceInterrupt});
  if (ended(stopped)) return stopped.status==='completed' ? stopSuccessor() : 'committed';
  // A queued source gets repeated interrupts with backoff. If it is now
  // working and refused the interrupt, stop the newer live turn instead.
  if (working(source) && live(next)) return stopSuccessor();
  return null;
}

export function reportQueueOverlap(record,status) {
  const role=status==='committed'?'source':'successor';
  const stopped=record[role], retained=record[role==='source'?'successor':'source'];
  const metadata=stopped.worker??record[role+'Worker']??{};
  appendWorkerAlert({ ...record.source, owner:record.owner,name:record.name,project:record.project,
    event:'message',kind:'queue-cutover-resolved',severity:'risk',wake:true,runId:record.sourceWorker?.runId??record.id,
    text:`Queue overlap resolved: ${role} ${label(stopped)} ended; retained ${label(retained)}. Inspect its work in ${stopped.cwd??metadata.cwd??record.cwd??'the task worktree'}${metadata.logFile?` and log ${metadata.logFile}`:''}.` },`queue-cutover-resolved:${record.id}`);
}

export async function reconcileQueueCutover(record, controls={}) {
  if (['source-unconfirmed','interrupting'].includes(record.status)) return resolveQueueOverlap(record,controls);
  const {readTurn=read,stopTurn=stopNoWork}=controls;
  if (!safeTarget(record.source) || !safeTarget(record.successor)) return null;
  const [source,next] = await Promise.all([readTurn(record.source),readTurn(record.successor)]);
  if (ended(source) && source.status!=='completed') return 'committed';
  if (ended(next) && next.status!=='completed' && live(source)) return 'rolled-back';
  if (record.status==='accepted' && working(source) && working(next)) {
    record.overlapResolved=true;
    return resolveQueueOverlap(record,controls);
  }
  if ((working(source) || source?.status==='completed') && idle(next))
    return await stopTurn(record.successor) ? 'rolled-back' : null;
  if (idle(source) && (live(next) || next?.status==='completed'))
    return await stopTurn(record.source) ? 'committed' : null;
  return null;
}

export function reportQueueLateInterrupt(record, reason, {wake=true}={}) {
  appendWorkerAlert({...record.source,owner:record.owner,name:record.name,project:record.project,
    runId:record.sourceWorker?.runId??record.id,event:'message',kind:'queue-late-interrupt',severity:wake?'risk':'info',wake,
    text:maskLogText(`Queue rollback recovery: source ${label(record.source)}, successor ${label(record.successor)}. ${reason}\nWork: ${record.cwd??'the task worktree'}. Recheck the saved route before a manual relaunch:\n${record.relaunchCommand??'See the recorded reroute.json recovery command.'}`).text},
    `queue-late-interrupt:${record.id}:${record.recoveryStatus??'detected'}`);
}

async function settleRecoveredChoice(record,status,failure) {
  if(!record.noticeId)return;
  const {readQueueDecision}=await import('./worker-queue.mjs');
  const {settleQueueChoice}=await import('./queue-decision.mjs');
  const notice=readQueueDecision(record.source);
  if(notice?.noticeId===record.noticeId&&notice.status==='choosing'&&notice.choicePid===record.pid)
    settleQueueChoice(record.source,status,Date.now(),null,failure,
      {choiceId:notice.choice?.id,successorThread:status==='selected'?record.successor.thread:undefined});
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
export async function publishRecoveredTurn(record,role) {
  const target=record[role],turn=await read(target);
  if(!turn)return null;
  if(role==='successor'&&ended(turn))recordCutoverTerminal(record,target,turn.status);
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
    const actionable = record => record?.owner===owner && (['starting','accepted','interrupting','source-unconfirmed','rolled-back-following','source-first-interrupting','source-first-stopped'].includes(record.status)
        || record.status==='late-interrupt-recovering'&&(!record.recoveredBy||!readQueueCutover(owner,record.recoveredBy))
        || ['committed','rolled-back'].includes(record.status)&&!['completed','failed','interrupted','cancelled'].includes(record.delivery?.[record.status==='committed'?'successor':'source']))
      && !(record.controller?sameProcessIdentity(record.controller):processAlive(record.pid));
    if (!actionable(readQueueCutover(owner,id))) continue;
    const release=acquireLock(queueCutoverFile(owner,id),{timeoutMs:0,ownerPid:true});
    if (!release) continue;
    try {
      const record=readQueueCutover(owner,id);
      if (!actionable(record)) continue;
      if(record.status==='interrupting'&&Date.now()-(record.interruptingAt??0)<7000) continue;
      if(['rolled-back-following','late-interrupt-recovering'].includes(record.status)) {
        if(record.recoveredBy && readQueueCutover(owner,record.recoveredBy))continue; // The linked cutover owns dispatch and result recovery.
        const dispatchStatus=record.recoveredBy ? `Replacement attempt ${record.recoveredBy} has no verified dispatch receipt; reconcile it before relaunching.` : 'No replacement is dispatched.';
        const source=await read(record.source),next=await read(record.successor);
        const refusal=queueLateInterruptRefusal(record,source);
        if(next?.status==='completed'&&ended(source)) {
          record.status='committed';record.sourceInterruptOutstanding=false;writeQueueCutover(record);
          const delivery=await publishRecoveredTurn(record,'successor');
          if(delivery)writeQueueCutover({...record,delivery:{...record.delivery,successor:delivery}});
          await settleRecoveredChoice(record,'selected');
        } else if (!refusal && ['interrupted','cancelled'].includes(source?.status) && ended(next)) {
          record.status='late-interrupt-blocked';record.recoveryStatus='follower-lost';writeQueueCutover(record);
          record.sourceInterruptOutstanding=false;writeQueueCutover(record);
          reportQueueLateInterrupt(record,'Both turns ended while the recovery follower was absent. Interruption attribution cannot be confirmed after follower loss. ${dispatchStatus} See the exact relaunch command below.');
          await settleRecoveredChoice(record,'blocked',{exitCode:7,reason:'both turns stopped after a late source interrupt; recovery follower is absent; see the recorded relaunch command'});
        } else {
          if(refusal) {
            record.sourceInterruptOutstanding=false;record.recoveryStatus='ineligible';record.status='rolled-back';writeQueueCutover(record);
            reportQueueLateInterrupt(record,`Automatic recovery disabled: ${refusal}. The recovery follower is absent. ${dispatchStatus} Collect the source result or use the relaunch command after confirming its state.`,{wake:ended(source)});
          }
          if(next?.status==='completed') {
            const successorDelivery=await publishRecoveredTurn(record,'successor');
            if(successorDelivery)record.delivery={...record.delivery,successor:successorDelivery};
          }
          const delivery=await publishRecoveredTurn(record,'source');
          if(ended(source)){
            record.status='rolled-back';record.sourceInterruptOutstanding=false;
            await settleRecoveredChoice(record,'ended',{reason:`source ${source.status} after rollback; its result was recovered`});
          }
          if(delivery)writeQueueCutover({...record,delivery:{...record.delivery,source:delivery}});
        }
        continue;
      }
      if (record.sourceFirst && ['source-first-interrupting','source-first-stopped','starting'].includes(record.status)) {
        const source=await read(record.source);
        const turns=record.starting ? await readQueueCutoverTurns(record.starting).catch(()=>null) : [];
        if (!source || record.starting && (!turns || turns.length>1)) {
          alertQueueCutover(record,'same-worktree handoff is unconfirmed; do not relaunch');continue;
        }
        if (ended(source) && turns.length===1) {
          record.successor={...record.starting,turn:turns[0].id};
          record.status='committed';writeQueueCutover(record);
          const delivery=await publishRecoveredTurn(record,'successor');
          if(delivery)writeQueueCutover({...record,delivery:{...record.delivery,successor:delivery}});
          await settleRecoveredChoice(record,'selected');
        } else if (ended(source)) {
          record.status='rolled-back';writeQueueCutover(record);
          alertQueueCutover(record,'source stopped before the replacement launched; see reroute.json for the checked route and handoff');
          await settleRecoveredChoice(record,'blocked',{exitCode:7,reason:'source ended before replacement launch'});
        } else if (!record.starting && record.status==='source-first-interrupting') {
          await publishRecoveredTurn(record,'source'); // The interrupt may still settle; keep the record actionable.
        } else alertQueueCutover(record,'same-worktree source stop is not confirmed; do not relaunch');
        continue;
      }
      if(record.status==='starting') {
        const target=record.starting;
        const turns=await readQueueCutoverTurns(target).catch(()=>null);
        if(turns?.length===1) {
          record.successor={...target,turn:turns[0].id};
          if(ended(turns[0]) || ended(await stopQueueCutoverTurn(record.successor))) {
            // No source interrupt was sent. Re-arm its notice in the same pass.
            record.status='rolled-back';
          }
        }
        if(record.status==='starting') { alertQueueCutover({...record,successor:target},'unacknowledged successor start is not yet safe to retry'); continue; }
      }
      const overlap=record.status==='source-unconfirmed'||record.status==='interrupting';
      const status=['committed','rolled-back'].includes(record.status)?record.status
        : await reconcileQueueCutover(record,{onStopSuccessor:()=>writeQueueCutover(record),onInterruptSource:()=>writeQueueCutover(record)});
      if(status==='late-interrupt') {
        record.status='late-interrupt-blocked';record.recoveryStatus='follower-lost';record.sourceInterruptOutstanding=false;writeQueueCutover(record);
        reportQueueLateInterrupt(record,'Both recorded turns stopped during overlap settlement after follower loss. No automatic replacement is dispatched; use the exact relaunch command below.');
        await settleRecoveredChoice(record,'blocked',{exitCode:7,reason:'both turns stopped during overlap; recovery follower is absent; see the recorded relaunch command'});
        continue;
      }
      if (status) {
        const updated={...record,status:status==='rolled-back'&&record.sourceInterruptOutstanding?'rolled-back-following':status,reconciledAt:Date.now()};
        writeQueueCutover(updated);
        if(overlap||record.overlapResolved)reportQueueOverlap(updated,status);
        const role=status==='committed'?'successor':'source';
        const delivery=await publishRecoveredTurn(updated,role);
        if(delivery)writeQueueCutover({...updated,delivery:{...record.delivery,[role]:delivery}});
        if(record.noticeId && updated.status!=='rolled-back-following') {
          await settleRecoveredChoice(updated,status==='committed'?'selected':'waiting',
            status==='rolled-back'?{reason:'successor stopped; original retained after follower loss'}:null);
        }
      } else alertQueueCutover(record,'cannot prove which turn can safely be interrupted');
    } catch {
      const record=readQueueCutover(owner,id);
      if(record) alertQueueCutover(record,'exact turn readback or interruption is unavailable');
    } finally { release(); }
  }
}
