import { seedFixtureWorkerRoute } from './worker-route.mjs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import { appendNote } from '../../lib/worker-events.mjs';
import { queueDecisionFile, notifyQueueOwner } from '../../lib/queue-decision.mjs';
import { readQueueCutover } from '../../lib/queue-cutover.mjs';
import { saveQueue, readQueue, queueHome } from '../../lib/worker-queue.mjs';
import { savedLaunch, markOwnerInterrupt, recordTurnInterruptRequest } from '../../lib/worker-launch.mjs';
import { withLock, writeJson } from '../../lib/shared-file.mjs';
const config = JSON.parse(process.env.REROUTE_FIXTURE);
const fixtureQueueSuccessor=!!process.env.WORKER_QUEUE_SUCCESSOR;
let cutoverAcknowledged=false,emitAfterCutover;
if(config.failOnlyAfterCutover||config.overlap||config.lateInterruptRecovery)process.on('message',message=>{
  if(message?.kind==='queue-source-committed') {
    cutoverAcknowledged=true;
    if(emitAfterCutover)setImmediate(emitAfterCutover);
  }
});
const setupBudget = config.functionalSetupBudget === true ? [60, 1000] : config.functionalSetupBudget;
if (setupBudget || config.startTimeoutOnce) {
  // Give the synthetic hub time to connect without changing the follow stall interval.
  const [setupMs, allowedMs] = setupBudget??[];
  const timeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if(config.startTimeoutOnce && ms===315000 && !fs.existsSync(config.rpc+'.rejected')) {
      // Accelerate the acceptance timeout only after the synthetic hub has
      // stored the unacknowledged turn; host startup latency is not the test.
      const timer=timeout(()=>{
        if(fs.existsSync(config.rpc+'.rejected'))fn(...args);
        else timer.refresh();
      },50);
      return timer;
    }
    return timeout(fn, ms === setupMs ? allowedMs : ms, ...args);
  };
}
if (config.authGuard) {
  fs.appendFileSync(config.authGuard, JSON.stringify({ kind: 'guard-active', pid: process.pid }) + '\n');
  const guarded = (fn) => function (file, ...args) {
    if (/(?:^|[/\\])auth\.json(?:$|[?#])/.test(String(file))) {
      fs.appendFileSync(config.authGuard, JSON.stringify({ kind: 'auth-read', pid: process.pid }) + '\n');
      throw Error('fixture blocked a credential-file read');
    }
    return fn.call(this, file, ...args);
  };
  for (const key of ['readFileSync', 'readFile', 'openSync', 'open']) fs[key] = guarded(fs[key]);
  for (const key of ['readFile', 'open']) fs.promises[key] = guarded(fs.promises[key]);
  syncBuiltinESMExports();
}
// Live fixture handoffs issue receipts after the episode snapshot was captured.
// Keep its provider facts but evaluate evidence at the subprocess's current time.
if (process.argv[1]?.endsWith('/route.mjs') && process.env.ROUTE_SNAPSHOT_FILE && process.argv.includes('--exclude-reason'))
  process.env.ROUTE_NOW = String(Date.now());
if (process.argv[1]?.endsWith('/route.mjs') && config.routeFailure) {
  if (config.routeFailure === 'json') { process.stdout.write('{invalid'); process.exit(0); }
  process.exit(Number(config.routeFailure));
}
const flag = (name) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : null; };
const model = flag('model')?.toLowerCase(), account = flag('account');
const fixtureCompletion = text => {
  const reportFile = flag('report-file');
  if (!reportFile) return text;
  const report = 'DONE\n\n## Summary\n\n' + text + '\n';
  if (reportFile === flag('out')) return report;
  fs.writeFileSync(reportFile, report);
  return text;
};
const terminalHandoff = ['size', 'quota', 'model-denial', 'model-not-found'].includes(config.mode);
const source = model === config.source && account === (config.sourceAccount ?? 'trae')
  && !(terminalHandoff && flag('reroute-hop-at'));
let threadId = !source && (terminalHandoff || config.distinctLaneThread || process.env.WORKER_QUEUE_SUCCESSOR) ? process.env.WORKER_QUEUE_SUCCESSOR&&!terminalHandoff?'fresh-successor-'+account:'fresh-successor' : 'fixture';
if(!source&&config.lateInterruptRecovery) {
  let starts=[];try{starts=fs.readFileSync(config.rpc,'utf8').trim().split('\n').map(JSON.parse).filter(row=>row.method==='thread/start'&&row.account===account);}catch{}
  if(starts.length)threadId+='-recovery-'+(starts.length+1);
}
const fail = source || config.everyHop || config.queueAccounts?.includes(account);
const fixtureTurnFile=config.rpc+'.turns.json';
const readFixtureTurn=thread=>{try{return JSON.parse(fs.readFileSync(fixtureTurnFile))[thread];}catch{return null;}};
// Source, successor, and readback clients share this synthetic hub store.
// Publish whole snapshots and serialize updates so a late source interrupt
// cannot erase a successor's completed turn or expose a truncated JSON file.
const saveFixtureTurn=(thread,turn,restart=false)=>withLock(fixtureTurnFile,()=>{
  let turns;try{turns=JSON.parse(fs.readFileSync(fixtureTurnFile));}catch{turns={};}
  if(!restart&&['completed','failed','interrupted','cancelled'].includes(turns[thread]?.status))return;
  turns[thread]=turn;writeJson(fixtureTurnFile,turns);
});

globalThis.WebSocket = class {
  constructor() { this.choiceReads=0;setImmediate(() => this.onopen()); }
  addEventListener(name, listener) { this[`on${name}`]=listener; }
  close() {}
  send(raw) {
    const m = JSON.parse(raw);
    if (m.id == null) return;
    fs.appendFileSync(config.rpc, JSON.stringify({ pid: process.pid, model, account, ...m }) + '\n');
    if (m.method === 'thread/compact/start') {
      setImmediate(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, error: { code: -32601, message: 'method unavailable' } }) }));
      return;
    }
    const sourceInterrupt=m.method==='turn/interrupt'&&source&&m.params.threadId===threadId;
    if(sourceInterrupt) this.sourceInterrupts=(this.sourceInterrupts??0)+1;
    if (sourceInterrupt && config.cancel === 'silent' && this.sourceInterrupts===1) return;
    if (m.method === 'turn/interrupt') {
      if(sourceInterrupt&&['work-then-interrupt','overlap'].includes(config.cancel)) {
        const work=()=>{this.working=true;this.onmessage?.({data:JSON.stringify({method:'item/started',params:{threadId,turnId:'turn',item:{id:'race-tool',type:'commandExecution',status:'inProgress'}}})});};
        if(this.sourceInterrupts===1) {
          if(config.manualRelaunchAtMs)setTimeout(()=>{
            // This episode checks immediate contention; launcher FIFO behavior has separate coverage.
            const dispatch=JSON.parse(process.env.WORKER_TASK_DISPATCH);
            const scope=JSON.parse(fs.readFileSync(dispatch.file,'utf8')).scope;
            const module=new URL('../../lib/queue-dispatch.mjs',import.meta.url).href;
            const script=`import {acquireQueueDispatch} from ${JSON.stringify(module)};
const claim=acquireQueueDispatch(JSON.parse(process.env.QUEUE_DISPATCH_PROBE_SCOPE));
if(claim){claim.release();process.exitCode=0;}else{console.error('task dispatch is already claimed');process.exitCode=2;}`;
            const probe=spawn(process.execPath,['--input-type=module','-e',script],{stdio:['ignore','pipe','pipe'],env:{...process.env,
              WORKER_TASK_DISPATCH:'',WORKER_QUEUE_SUCCESSOR:'',QUEUE_DISPATCH_PROBE_SCOPE:JSON.stringify(scope)}});
            let stderr='';probe.stderr.on('data',chunk=>{stderr+=chunk;});probe.stdout.resume();
            probe.on('close',status=>fs.appendFileSync(config.rpc,JSON.stringify({method:'fixture/manual-relaunch',pid:probe.pid,status,stderr})+'\n'));
            process.once('exit',()=>{if(probe.exitCode===null)probe.kill('SIGTERM');});
          },config.manualRelaunchAtMs);
          if(config.cancel==='work-then-interrupt') {work();setTimeout(()=>{
            this.interrupted=true;this.sourceTerminalStatus=config.sourceTerminalStatus;
            if(config.virtualLateMs) {const realNow=Date.now;Date.now=()=>realNow()+config.virtualLateMs-config.sourceWorkInterruptDelayMs;}
            if(config.lateGuard==='owner')markOwnerInterrupt(account,threadId,'turn');
            if(config.lateGuard==='foreign')recordTurnInterruptRequest(account,threadId,'turn',{kind:'foreign-fixture',at:Date.now()});
            if(config.rejectRecoveryLane) {
              const snapshot=JSON.parse(fs.readFileSync(process.env.ROUTE_SNAPSHOT_FILE));
              // Refuse every fresh replacement, including low-priority models on the source account.
              snapshot.lanes.forEach(lane=>{lane.selectable=false;});
              fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(snapshot));
            }
            if(config.lateInterruptRecovery)saveFixtureTurn(threadId,{...readFixtureTurn(threadId),id:'turn',status:this.sourceTerminalStatus??'interrupted'});
            if(config.lateGuard)this.onmessage?.({data:JSON.stringify({method:'turn/completed',params:{threadId,turnId:'turn',
              turn:{...readFixtureTurn(threadId),id:'turn',status:'interrupted'}}})});

          },config.sourceWorkInterruptDelayMs);}
        } else if(config.overlap) {
          // Start work only after the follower retries the unconfirmed interrupt.
          // A wall-clock delay raced the settlement poll on busy test hosts.
          if(this.sourceInterrupts===2)work();
          if(config.overlap==='productive-source-stops'&&this.working)this.interrupted=true;
        }
        if(config.lateGuard==='completed-work'&&this.sourceInterrupts===1)setTimeout(()=>{
          this.completedWork={id:'post-rollback-tool',type:'commandExecution',status:'completed'};
          const turn=readFixtureTurn(threadId);saveFixtureTurn(threadId,{...turn,items:[...(turn?.items??[]),this.completedWork]});
          this.onmessage?.({data:JSON.stringify({method:'item/completed',params:{threadId,turnId:'turn',item:this.completedWork}})});
        },6000);
      } else if (sourceInterrupt && config.cancel==='unconfirmed' && this.sourceInterrupts===1) { /* ack without readback */ }
      else if (sourceInterrupt && config.cancel==='delayed') setTimeout(()=>{this.interrupted=true;},450);
      else this.interrupted=true;
    }
    const replacementStarted=source && config.acceptedReplacementFailure && m.method==='thread/read'
      && fs.readFileSync(config.rpc,'utf8').split('\n').some(line=>{try{const row=JSON.parse(line);return row.method==='turn/start'&&row.account!==account;}catch{return false;}});
    const schedule=!source && config.waitForPendingReceipt && m.method==='turn/start' ? callback=>{
      const timer=setInterval(()=>{
        if (!fs.existsSync(config.rpc+'.choice-returned')) return;
        clearInterval(timer);
        fs.appendFileSync(config.rpc,JSON.stringify({method:'fixture/released-replacement'})+'\n');
        callback();
      },25);
    } : replacementStarted ? callback=>setTimeout(callback,150)
      : m.method==='turn/interrupt' && source && config.sourceInterruptDelayMs
      ? callback=>setTimeout(callback,config.sourceInterruptDelayMs) : setImmediate;
    schedule(() => {
      if (config.cutoverStore && ['thread/read','turn/interrupt'].includes(m.method)) {
        const turns=JSON.parse(fs.readFileSync(config.cutoverStore));
        if (m.method==='turn/interrupt') {
          if(m.params.threadId!==config.cutoverRefuseThread)turns[m.params.threadId].status='interrupted';
          fs.writeFileSync(config.cutoverStore,JSON.stringify(turns));
        }
        const result=m.method==='thread/read' ? {thread:{id:m.params.threadId,turns:[turns[m.params.threadId]]}} : {};
        this.onmessage({data:JSON.stringify({id:m.id,result})});return;
      }
      if (source && config.rejectSelectedOptionBeforeInterrupt && m.method==='thread/read') {
        let decision;try {decision=JSON.parse(fs.readFileSync(queueDecisionFile({account,thread:'fixture',turn:'turn'})));}catch{}
        if (decision?.status==='choosing' && ++this.choiceReads===2) {
          const snapshot=JSON.parse(fs.readFileSync(process.env.ROUTE_SNAPSHOT_FILE));
          const chosen=decision.choice.option;
          snapshot.lanes.find(lane=>lane.accountId===chosen.account&&lane.modelId===chosen.model).selectable=false;
          fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(snapshot));
        }
      }
      if (!source && config.rejectReplacementThread && m.method==='thread/start') {
        this.onmessage({data:JSON.stringify({id:m.id,error:{code:-32600,message:'fixture rejects replacement thread dispatch'}})});return;
      }
      if (!source && config.startTimeoutOnce && m.method==='turn/start' && !fs.existsSync(config.rpc+'.rejected')) {
        saveFixtureTurn(m.params.threadId,{id:'turn',status:'inProgress',items:[]});
        fs.writeFileSync(config.rpc+'.rejected','unacknowledged start');return;
      }
      if (!source && config.rejectReplacementOnce && m.method==='turn/start' && !fs.existsSync(config.rpc+'.rejected')) {
        fs.writeFileSync(config.rpc+'.rejected','once');
        this.onmessage({data:JSON.stringify({id:m.id,error:{code:-32600,message:'fixture rejects the first replacement only'}})});return;
      }
      if (!source && config.rejectReplacementStart && m.method==='turn/start') {
        this.onmessage({data:JSON.stringify({id:m.id,error:{code:-32600,message:'fixture rejects replacement dispatch'}})});return;
      }
      if (fail && config.mode === 'model-not-found-rpc' && m.method === 'thread/start') {
        this.onmessage({ data: JSON.stringify({ id: m.id, error: { code: -32602, message: 'Unsupported request',
          data: { codexErrorInfo: 'modelNotFound' } } }) });
        return;
      }
      if (fail && ((config.mode === 'unavailable' && m.method === 'thread/start')
        || (config.mode === 'unavailable-turn' && m.method === 'turn/start'))) {
        this.failed = true;
        this.onmessage({ data: JSON.stringify({ id: m.id, error: { code: -32600, message: `model ${model} is unavailable because its metadata could not be resolved` } }) }); return;
      }
      if (fail && ['restriction-start', 'policy-start'].includes(config.mode) && m.method === 'turn/start') {
        this.failed = true;
        this.onmessage({ data: JSON.stringify({ id: m.id, error: { code: -1,
          message: config.mode === 'policy-start' ? 'cyberPolicy: flagged for possible cybersecurity risk' : 'Model access temporarily restricted. (983)' } }) }); return;
      }
      if(source&&config.workDuringSuccessorRead&&m.method==='thread/read'&&!this.ownedThread&&m.params.threadId.startsWith('fresh-successor'))fs.writeFileSync(config.rpc+'.source-work','working');
      const turn = { id: 'turn', status: config.readStatus ?? this.sourceTerminalStatus ?? (this.failed ? 'failed' : this.interrupted ? 'interrupted' : 'inProgress'),
        items: config.midTurn && fail && this.midWorked ? [{id:'mid-tool',type:config.midToolType??'commandExecution',status:this.toolLive||config.midReadRunning?'inProgress':'completed'}]
          : config.readWork && fail ? [{ type: 'commandExecution' }] : [] };
      if(config.midTurn&&fail&&this.midWorked)turn.items.push({type:'agentMessage',text:'completed predecessor stage'});
      if(this.working)turn.items.push({id:'race-tool',type:'commandExecution',status:'inProgress'});
      if(this.completedWork)turn.items.push(this.completedWork);
      if(source&&config.idleLookingSource&&!this.completedWork)turn.items=[];
      const completedFixture=!source&&readFixtureTurn(m.params.threadId??threadId);
      if(completedFixture?.status==='completed'){turn.status='completed';turn.items=completedFixture.items;}
      if(source&&config.workDuringSuccessorRead&&this.ownedThread&&fs.existsSync(config.rpc+'.source-work'))turn.items.push({type:'commandExecution',status:'completed'});
      if (this.interrupted && this.ownedThread===threadId && source && config.cancel==='work-race') {
        turn.status='inProgress';turn.items.push({type:'commandExecution',status:'completed'});
        fs.appendFileSync(config.rpc,JSON.stringify({method:'fixture/source-work-race',pid:process.pid,model,account})+'\n');
      }
      if(this.interrupted&&source&&config.cancel==='failed'){turn.status='failed';turn.items=[];}
      if(this.interrupted&&config.cancel==='completed') {
        turn.status='completed';turn.items.push({type:'agentMessage',text:fixtureCompletion('DONE original completed during queue choice')});
      }
      if (config.sameTurnRequeue && this.midWorked && m.method === 'thread/read') delete turn.items;
      if(m.method==='turn/start'){this.ownedThread=m.params.threadId??threadId;saveFixtureTurn(this.ownedThread,turn,true);}
      if(m.method==='turn/interrupt'){
        const stored=readFixtureTurn(m.params.threadId);
        // A readback client must not turn an already completed successor into
        // an interrupted turn merely because it received a rollback request.
        if(stored&&!['completed','failed','interrupted','cancelled'].includes(stored.status))
          saveFixtureTurn(m.params.threadId,{...stored,status:config.rollbackUnconfirmed&&(!source||m.params.threadId!==threadId)?'inProgress':turn.status});
      }
      const externalTurn=m.method==='thread/read' && !this.ownedThread ? readFixtureTurn(m.params.threadId) : null;
      const result = m.method === 'account/rateLimits/read' ? config.usage ?? {}
        : m.method === 'thread/list' && config.mode==='size' ? {data:[{id:'fixture',status:{type:'idle'}}]}
        : m.method === 'thread/start' ? { thread: { id: threadId } }
        : m.method === 'turn/start' ? { turn } : m.method === 'thread/read' ? { thread: { id:m.params.threadId,turns: [externalTurn??turn] } } : {};
      const profile = m.params?.config?.default_permissions;
      const permission = m.params?.config?.permissions?.[profile];
      if (permission && ['thread/start', 'thread/resume'].includes(m.method)) {
        result.activePermissionProfile = { id: profile, extends: permission.extends };
        result.sandbox = { type: permission.extends === ':read-only' ? 'readOnly' : 'workspaceWrite',
          writableRoots: Object.keys(permission.filesystem), networkAccess: permission.network?.enabled ?? false };
      }
      if (m.method==='thread/read' && this.readyDuringRead) { const notify=this.readyDuringRead;this.readyDuringRead=null;notify(); }
      this.onmessage?.({ data: JSON.stringify({ id: m.id, result }) });
      if (m.method !== 'turn/start') return;
      if (!fail && config.acceptedReplacementFailure) {
        this.failed=true;saveFixtureTurn(threadId,{id:'turn',status:'failed',items:[]});
        this.onmessage?.({data:JSON.stringify({method:'turn/completed',params:{threadId,turnId:'turn',
          turn:{id:'turn',status:'failed',items:[],error:{message:'fixture rejects the accepted replacement before cutover'}}}})});
        return;
      }
      setTimeout(() => {
        const notify = (method, params) => this.onmessage?.({ data: JSON.stringify({ method, params: { threadId, turnId: 'turn', ...params } }) });
        if (!fail) {
          const emit=()=>{
          const completionText = fixtureCompletion('DONE automatic replacement completed');
          notify('thread/tokenUsage/updated', { context: { model } });
          notify('item/started', { item: { type: 'agentMessage' } });
          saveFixtureTurn(threadId,{id:'turn',status:config.childFails?'failed':'completed',items:[{type:'agentMessage',text:completionText}]});
          notify('turn/completed', { turn: { id: 'turn', status: config.childFails ? 'failed' : 'completed',
            items: [{ type: 'agentMessage', text: completionText }] } });
          };
          if(config.overlap&&fixtureQueueSuccessor) {
            const useful=config.overlap!=='newer-no-committed-work';
            const item=useful?{type:'fileChange',status:'completed'}:{type:'reasoning',status:'inProgress'};
            saveFixtureTurn(threadId,{id:'turn',status:'inProgress',items:[item]});
            notify('item/started',{item});
          }
          if((config.failOnlyAfterCutover||config.overlap||config.lateInterruptRecovery)&&fixtureQueueSuccessor&&!config.completedFirstSuccessor) {
            emitAfterCutover=emit;if(cutoverAcknowledged)setImmediate(emit);
          } else emit();
          return;
        }
        if (terminalHandoff) {
          this.failed = true;
          notify('turn/completed', { turn: { id: 'turn', status: 'failed', items: turn.items,
            error: typeof config.error === 'object' ? config.error : { message: config.error ?? 'exceeded request buffer limit' } } }); return;
        }
        if (config.mode === 'restriction' || config.mode === 'policy') {
          this.failed = true;
          notify('turn/completed', { turn: { id: 'turn', status: 'failed', items: [],
            error: config.mode === 'policy' ? { codexErrorInfo: 'cyberPolicy' } : { message: 'Model access temporarily restricted. (983)' } } }); return;
        }
        if (config.watcherOnlyQueue) {
          // Another observer records the queue and emits its notice; this follower
          // receives no queue/status event, so its own idle alarm still expires.
          const profiles = JSON.parse(fs.readFileSync(process.env.CODEX_ACCOUNTS));
          const queue = { state: 'queued', turnId: 'turn', since: Date.now() - 6 * 60000, position: 270, drainPerMin: 0 };
          saveQueue(profiles[account].home, 'fixture', queue);
          const defaults = Object.fromEntries(['owner', 'name', 'cwd', 'project', 'log', 'out', 'route-args', 'sandbox']
            .map(name => [name, flag(name)]));
          notifyQueueOwner({ account, thread: 'fixture', turn: 'turn', owner: defaults.owner,
            name: defaults.name, project: defaults.project, model, effort: flag('effort'), pid: process.pid }, queue, { defaults });
          if (config.disconnect) setTimeout(() => this.onclose?.(), 30);
          setTimeout(() => {}, 10000);
          return;
        }
        if (config.sameTurnRequeue) {
          const realNow = Date.now, base = realNow(), minute = 60000;
          const decisionFile = queueDecisionFile({account,thread:threadId,turn:'turn'});
          const step = async (name, offset, update) => {
            Date.now = () => base + offset;
            update();
            await new Promise(setImmediate);
            let state;
            try { state = JSON.parse(fs.readFileSync(decisionFile)); } catch {}
            fs.appendFileSync(config.rpc, JSON.stringify({method:'fixture/episode-check',name,
              status:state?.status,noticeCount:state?.noticeCount,noticeId:state?.noticeId,since:state?.since})+'\n');
          };
          const replay = async () => {
            const ready = () => notify('queue/status',{state:'ready'});
            const waiting = position => notify('queue/status',{state:'waiting',position});
            await step('initial',0,()=>waiting(1));
            await step('cleared',4*minute,ready);
            await step('work',4*minute,()=>{
              const item={id:'mid-tool',type:'commandExecution'};
              notify('item/started',{item:{...item,status:'inProgress'}});
              notify('item/completed',{item:{...item,status:'completed'}});
              this.midWorked=true;
            });
            await step('requeue',28*minute,()=>waiting(143));
            await step('just-before',33*minute-1,()=>waiting(139));
            await step('first',33*minute,()=>waiting(125));
            await step('before-reminder',43*minute-1,()=>waiting(115));
            await step('reminder',43*minute,()=>waiting(112));
            await step('repeat',53*minute,()=>waiting(106));
            notify('turn/completed',{turn:{id:'turn',status:'completed',items:[{type:'agentMessage',text:fixtureCompletion('DONE original completed')}]}});
          };
          void replay().finally(()=>{Date.now=realNow;});
          return;
        }
        const completeOriginal = () => {
          notify('turn/completed', {turn:{id:'turn',status:'completed',items:[{type:'agentMessage',text:fixtureCompletion('DONE original completed')}]}});
          if(config.queueWhileReporting) {
            const realNow=Date.now;
            notify('queue/status',{state:'queued',position:501});
            const later=realNow()+6*60000;Date.now=()=>later;
            notify('queue/status',{state:'queued',position:501});Date.now=realNow;
          }
        };
        if(config.queueOwnerSelect) {
          const chooseAfter=performance.now()+(config.queueOwnerDelayMs??0);
          const timer=setInterval(()=>{
            if(performance.now()<chooseAfter)return;
            let state;try{state=JSON.parse(fs.readFileSync(queueDecisionFile({account,thread:'fixture',turn:'turn'})));}catch{return;}
            if(state.status!=='waiting'||!state.options||config.chooseDuringTool&&!this.toolLive)return;
            const option=state.options.find(o=>Object.entries(config.queueOwnerSelect).every(([k,v])=>o[k]===v));
            if(!option)return;
            clearInterval(timer);
            if(config.readyAfterNotice) {
              const before=state.noticeId;
              notify('queue/status',{state:'ready',position:0});
              notify('queue/status',{state:'queued',position:490});
              const after=JSON.parse(fs.readFileSync(queueDecisionFile({account,thread:'fixture',turn:'turn'})));
              fs.appendFileSync(config.rpc,JSON.stringify({method:'fixture/retained-notice',before,after:after.noticeId})+'\n');
            }
            let choice=option.command;
            if(option.needsUserApproval&&config.queueOwnerApprove) {
              const grant=option.approvalCommand.replace('<actual user decision reference>','fixture-explicit-user-decision')
                .replace('<approval expiry ISO>',new Date(Date.now()+3600000).toISOString());
              const granted=spawnSync('/bin/sh',['-c',grant],{env:process.env,encoding:'utf8',timeout:5000});
              if(granted.status!==0){console.error('fixture scoped approval failed: '+granted.status+' '+granted.stderr);return;}
              const snapshot=JSON.parse(fs.readFileSync(process.env.ROUTE_SNAPSHOT_FILE));
              snapshot.approvals=JSON.parse(fs.readFileSync(`${process.env.RULES_SHARED}/route-approvals.json`));
              fs.writeFileSync(process.env.ROUTE_SNAPSHOT_FILE,JSON.stringify(snapshot));
              choice+=` --user-ok ${granted.stdout.trim()}`;
            }
            const choiceStarted=performance.now();
            const chooser=config.queueChooseBest
              ? spawn(process.execPath,[process.argv[1],'queue-choice','--notice',state.noticeId,'--best','--owner',state.row.owner],
                {env:process.env,stdio:['ignore','pipe','pipe']})
              : spawn('/bin/sh',['-c',choice],{env:process.env,stdio:['ignore','pipe','pipe']});
            let stdout='',stderr='';
            chooser.stdout.on('data',chunk=>{stdout+=chunk;});chooser.stderr.on('data',chunk=>{stderr+=chunk;});
            chooser.on('close',status=>{
              fs.appendFileSync(config.rpc,JSON.stringify({method:'fixture/choice-result',status,stdout,stderr,elapsedMs:performance.now()-choiceStarted})+'\n');
              if(config.waitForPendingReceipt)fs.writeFileSync(config.rpc+'.choice-returned','returned');
              if(config.chooseDuringTool && !config.endWithPending) {
                // A new waiting notification, not the cached sample during the
                // tool, is the authority to attempt the recorded choice.
                this.toolLive=false;
                const realNow=Date.now;
                Date.now=()=>realNow()-61000;
                notify('item/completed',{item:{id:'mid-tool',type:config.midToolType??'commandExecution',status:'completed'}});
                Date.now=realNow;
                if(!config.noFreshQueue)notify('queue/status',{state:'queued',position:490});
              }
              if(config.completeAfterOwnerChoice) {
                let receipt;
                try {receipt=JSON.parse(stdout);} catch {}
                if (!receipt?.pending || receipt.option?.type!=='switch') return completeOriginal();
                const settled=setInterval(()=>{
                  const state=JSON.parse(fs.readFileSync(queueDecisionFile({account,thread:'fixture',turn:'turn'})));
                  if (!state.choiceResults?.[receipt.choiceId]) return;
                  clearInterval(settled);completeOriginal();
                },25);
              }
            });
          },50);timer.unref();
        }
        if (config.midTurn) {
          const realNow=Date.now, at=realNow(), queuedAt=at-(config.queueAgeMin??6)*60000;
          Date.now=()=>queuedAt-(config.midWorkMinutes??24)*60000;
          if(!config.midWithoutReady)notify('queue/status',{state:'ready',position:0});
          const item={id:'mid-tool',type:config.midToolType??'commandExecution',status:'inProgress'};
          if(config.midServerRequest) this.onmessage({data:JSON.stringify({id:990,method:'item/tool/call',params:{threadId:'fixture',turnId:'turn'}})});
          else {
            notify('item/started',{item});
            if(!config.midToolRunning)notify('item/completed',{item:{...item,status:'completed'}});
          }
          this.midWorked=true;
          this.toolLive=!!config.midToolRunning;
          Date.now=()=>at;
          if (config.midNote) appendNote({ account,thread:'fixture',turn:'turn',owner:flag('owner'),runId:'fixture-stage-note' },'progress','Tool stage completed');
          Date.now=()=>queuedAt;
          notify('queue/status',{state:'queued',position:501});
          for(const age of config.midSamples??[]) {
            Date.now=()=>queuedAt+age*60000;
            notify('queue/status',{state:'queued',position:501});
          }
          Date.now=realNow;
          if (config.chooseDuringTool) setTimeout(()=>{
            this.toolLive=true;
            notify('item/started',{item:{...item,status:'inProgress'}});
            notify('queue/status',{state:'queued',position:500});
          },125);
          if (config.readyDuringRead) this.readyDuringRead=()=>notify('queue/status',{state:'ready',position:0});
        } else {
        if (config.progress) notify('item/started', { item: { type: 'commandExecution' } });
        if (config.ready || config.readyOnHop && !source) notify('queue/status', { state: 'ready', position: 0 });
        if (config.metadataOnHop && !source) notify('item/status/updated', { status: 'queued' });
        const realNow = Date.now, base = realNow() - (config.queueAgeMin!=null?config.queueAgeMin*60000:config.quiet?0:300000);
        for (const [offset, position] of config.samples ?? (config.quiet ? [[0, 100]] : [[0, 100], [300000, 90]])) {
          Date.now = () => base + offset;
          notify('queue/status', { state: 'queued', position });
        }
        Date.now = realNow;
        }
        if(source&&config.retryAfterRejection) {
          const realNow=Date.now;
          const tick=at=>{
            const offset=at-realNow();
            Date.now=()=>realNow()+offset;
            notify('queue/status',{state:'queued',position:100});
          };
          const retry=setInterval(()=>{
            if(!fs.existsSync(config.rpc+'.rejected'))return;
            // Anchor the samples to the persisted backoff, not to how long the
            // rejected child took to exit and the controller took to roll back.
            const retryAt=savedLaunch(account,threadId)?.queueHandoffRetry?.retryAt;
            if(!Number.isFinite(retryAt))return;
            clearInterval(retry);
            setTimeout(()=>{
              tick(retryAt-60000);
              const count=fs.readFileSync(config.rpc,'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(row=>row.method==='turn/start'&&row.account!==account).length;
              fs.appendFileSync(config.rpc,JSON.stringify({method:'fixture/retry-before-backoff',count})+'\n');},500);
            setTimeout(()=>tick(retryAt+5000),900);
          },25);retry.unref();
        }
        if (config.quiet) setTimeout(() => {}, config.quietKeepAliveMs ?? 3000);
        if(config.complete && (config.rollbackUnconfirmed || config.overlap || config.acceptedReplacementFailure || config.rejectReplacementStart || config.rejectReplacementThread)) {
          // Keep the source alive through the intended rollback. Natural
          // completion is not supposed to win the cutover race in these cases.
          const decision=queueDecisionFile({account,thread:threadId,turn:'turn'});
          const timer=setInterval(()=>{
            let state;try{state=JSON.parse(fs.readFileSync(decision));}catch{}
            if(config.rollbackUnconfirmed) {
              // Unconfirmed rollback must be recorded before the original
              // completes. A fixed delay let host load change the scenario.
              if(state?.status!=='blocked')return;
              // Settling the choice clears its active cutover link; the task
              // diagnostic retains the exact cutover identity for readback.
              let diagnostic;try{diagnostic=JSON.parse(fs.readFileSync(path.join(flag('task-dir'),'reroute.json')));}catch{return;}
              const cutover=readQueueCutover(flag('owner'),diagnostic.queueCutoverId);
              if(cutover?.status!=='blocked')return;
            } else if(config.overlap) {
              const cutover=readQueueCutover(flag('owner'),state?.choiceCutoverId);
              if(cutover?.status!=='rolled-back-following')return;
            } else if(!Object.values(state?.choiceResults??{}).some(receipt=>!receipt.applied&&!receipt.pending))return;
            clearInterval(timer);completeOriginal();
          },50);
          timer.unref();
        } else if (config.complete) setTimeout(completeOriginal,config.completeDelayMs??30);
      }, 15);
    });
  }
};

seedFixtureWorkerRoute();
