import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acquireDispatchRoute } from '../lib/route-data.mjs';
import { parseTaskSpec, routePure } from '../lib/pipeline/index.mjs';
import { probeLowPriorityModel, readLowPriorityProbe } from '../lib/trae-low-priority-probe.mjs';
import { readHubDrain, tryHubDrain } from '../lib/hub-admission.mjs';
import { hubDirectory } from '../lib/hub-revision.mjs';
import { checkExclusionEvidence, exclusionCounterfactuals, assertExclusionsJustified } from '../lib/route-exclusions.mjs';
import { nextRouteArgs } from '../lib/worker-reroute.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'trae-probe-admission-'));
const root = fileURLToPath(new URL('../../',import.meta.url));
const now = Date.now(), minute = 60_000, resetsAt = now + 60*minute;
const SOL = 'gpt-6.2-sol', FLASH = 'deepseek-v4.1-flash', TERRA = 'gpt-5.6-terra';
const write = (file,data) => fs.writeFileSync(file,JSON.stringify(data));

async function route({ readyAt, staleProbe = false, queued = false, freshWaiter = false, model = SOL,
  flags = [], overrides = {}, only = [SOL,FLASH,TERRA], ttReady = false, reroute = false, remaining = 0, guard = false,
  planQuota = null, category = 'implement' } = {}) {
  const home = fs.mkdtempSync(path.join(tmp,'trae-')), hub = 'ws://127.0.0.1:1';
  const env = { KIT_WORKER_PROVIDERS:'null', RULES_SHARED:home, CODEX_ACCOUNTS:path.join(home,'accounts.json'), QUOTA_CACHE:path.join(home,'quota.json'),
    PERSONAL_FALLBACK_FILE:path.join(home,'fallback.json'), ...overrides };
  const daily = { [SOL]:{used:80-remaining,limit:80,remaining,depleted:remaining===0,resetsAt} };
  const profiles = {trae:{kind:'trae',home,hub,modelIds:{[SOL]:SOL}}};
  write(env.CODEX_ACCOUNTS,profiles);
  write(env.PERSONAL_FALLBACK_FILE,{enabled:false});
  write(env.QUOTA_CACHE,{checkedAt:now,claude:[],codexAccounts:[
    {name:'trae',kind:'trae',home,hub,models:only,healthy:true,live:true,windows:[],quota:{daily,sampledAt:now}},
    {name:'ttadk',kind:'ttadk',hub:'ws://127.0.0.1:2',models:[SOL,TERRA],healthy:ttReady,live:true,allowed:ttReady,windows:[],
      ...(!ttReady ? {quotaOut:{kind:'daily',resetsAt}} : {}),usage:{used:ttReady ? 0 : 100,limit:100,resetsAt}},
  ]});
  if (readyAt) write(path.join(home,'lane-state.json'),{[model]:{t:readyAt,state:'ready',position:null,lastProgressAt:readyAt,itemsPerMin:5.4}});
  if (freshWaiter) write(path.join(home,'queue-status.json'),{thread:{model:SOL,t:now,state:'waiting',position:120}});
  if (planQuota) write(path.join(home,'worker-health.json'),{planQuota});
  if (staleProbe) {
    const dir = path.join(home,'low-priority-probes'), t = now-10*minute-1;
    fs.mkdirSync(dir);
    write(path.join(dir,`${SOL}.json`),{tiny:{attemptedAt:t,sample:{t,state:'started',startMs:1000,sawQueue:false,resetsAt}}});
  }
  const requests = [], durations = [];
  let probed = 0, status = 'inProgress';
  const args = [category,'--impact','service','--dry','--task-dir',home,...flags];
  const from = {account:'ttadk',model:TERRA,effort:'medium',workStarted:false,waitedMin:15};
  const task = parseTaskSpec(reroute ? nextRouteArgs(args,from,0) : args,{taskId:'fixture',requestId:'fixture'});
  if (reroute) write(path.join(home,'reroute.json'),{project:task.project,category:task.category,name:task.taskId,
    depth:1,cancellationEvidenceId:'cancelled-no-work:fixture',reason:'queue-too-slow',from});
  const evidence = guard ? checkExclusionEvidence(task,{now,shared:home}) : [];
  const context = await acquireDispatchRoute(task,{
    env,root,...(guard && {probeTasks:current=>exclusionCounterfactuals(current,evidence)}),readClaude:() => { throw Error('unexpected live Claude refresh'); },
    readAccount:() => { throw Error('unexpected live account refresh'); },
    runProbe: options => {
      probed++;
      assert.equal(options.model,SOL);
      assert.ok(options.routeBudgetMs > 0 && options.routeBudgetMs <= 20_000);
      return probeLowPriorityModel({...options,timeoutMs:25,connect:async (endpoint, observe) => {
        assert.equal(endpoint,hub);
        const emit = (method,params) => observe({method,params:{threadId:'thread',turnId:'turn',...params}});
        return { close() {}, async call(method,params,timeout) {
          requests.push(method);
          durations.push(timeout);
          if (method === 'thread/start') {
            assert.equal(params.ephemeral,true);
            assert.equal(params.sandbox,'read-only');
            assert.equal(params.approvalPolicy,'never');
            return {thread:{id:'thread'}};
          }
          if (method === 'turn/start') {
            assert.equal(params.effort,'low');
            assert.deepEqual(params.sandboxPolicy,{type:'readOnly',networkAccess:false});
            if (queued) {
              emit('queue/status',{state:'queued',position:120,modelQuotaLowPriority:true});
            } else {
              status = 'completed';
              emit('turn/completed',{turn:{id:'turn',status}});
            }
            return {turn:{id:'turn'}};
          }
          if (method === 'turn/interrupt') status = 'interrupted';
          if (method === 'thread/read') return {thread:{turns:[{id:'turn',status}]}};
        }};
      }});
    },
  });
  const plan = routePure(context.task,context.snapshot);
  return {plan,context,evidence,pick:plan.primary?.candidate,estimate:plan.trace?.candidates.find(r => r.candidate.accountId === 'trae'
    && r.candidate.modelId === SOL)?.estimate,probed,requests,durations,sample:readLowPriorityProbe(home,SOL,resetsAt,Date.now())};
}
const expectSol = r => {
  assert.deepEqual([r.pick?.accountId,r.pick?.modelId,r.pick?.effort],['trae',SOL,'high']);
  assert.equal(r.estimate.startDelayMin,0);
  assert.equal(r.estimate.basis,'observed-start');
};

try {
  const short = await route({ remaining: 1, only: [SOL], ttReady: true });
  assert.deepEqual([short.pick?.accountId,short.pick?.modelId,short.pick?.effort],['trae',SOL,'high']);
  assert.equal(short.probed, 0, 'available priority does not require a low-priority probe');
  assert.equal(short.estimate.headroom.allowed, false);
  assert.equal(short.estimate.quotaMode, 'priority');
  for (const fallback of [FLASH,TERRA]) {
    const only = [SOL,fallback];
    const ready = await route({readyAt:now,only});
    expectSol(ready);
    assert.equal(ready.probed,0);
    const unknown = await route({only,overrides:{TRAE_LOW_PRIORITY_PROBE:'0'}});
    assert.equal(unknown.pick?.modelId,fallback);
    assert.equal(unknown.probed,0);
  }
  for (const knobs of [{},{readyAt:now-10*minute-1,staleProbe:true},{readyAt:now,model:TERRA}]) {
    const r = await route(knobs);
    expectSol(r);
    assert.equal(r.probed,1);
    assert.deepEqual(r.requests,['thread/start','turn/start']);
    assert.ok(r.durations.every(t => t > 0 && t <= 20_000));
    assert.equal(r.sample.kind,'tiny');
  }
  const queued = await route({queued:true});
  assert.ok([FLASH,TERRA].includes(queued.pick?.modelId));
  assert.equal(queued.probed,1);
  assert.equal(queued.estimate.stalled,true);
  assert.equal(queued.sample.state,'queued');
  assert.equal(queued.sample.drainPerMin,null);
  assert.deepEqual(queued.requests,['thread/start','turn/start','turn/interrupt','thread/read']);
  for (const knobs of [{freshWaiter:true,readyAt:now},{flags:['--exclude-lane',`trae:${SOL}`]},
    {overrides:{ROUTE_NOW:String(now)}}]) {
    const r = await route(knobs);
    assert.ok([FLASH,TERRA].includes(r.pick?.modelId));
    assert.equal(r.probed,0);
  }
  const guarded = await route({flags:['--exclude-lane',`trae:${SOL}`],guard:true});
  assert.equal(guarded.probed,1,'an excluded would-be winner must be eligible for the real bounded probe');
  const [restored] = exclusionCounterfactuals(guarded.context.task,guarded.evidence);
  assert.throws(()=>assertExclusionsJustified(routePure(restored,guarded.context.snapshot),guarded.context.snapshot,
    guarded.evidence,argv=>argv.join(' ')), {code:'EXCLUSION_UNJUSTIFIED'});
  console.log('PASS depleted TRAE Sol uses exact-model ready evidence or a bounded tiny probe before a company downgrade');

  const planIncident = (exempt, denied = [SOL, FLASH]) => ({ kind:'plan-quota', incident:'fixture-incident', since:now-5*minute,
    pausedUntil:now+30*minute, lastProbeAt:now, model:denied[0], denied, exempt, reason:'enterprise plan quota exhausted' });
  const traeRows = (r, model) => r.plan.trace.candidates.filter(c => c.candidate.accountId === 'trae' && c.candidate.modelId === model);
  {
    const exempt = await route({ planQuota: planIncident([TERRA]), only: [SOL,FLASH,TERRA] });
    assert.deepEqual([exempt.pick?.accountId, exempt.pick?.modelId], ['trae', TERRA]);
    assert.ok(traeRows(exempt, TERRA).length > 0);
    assert.ok(traeRows(exempt, TERRA).every(c => c.predicates.every(p => p.ok || p.reason?.code !== 'ACTIVE_RESTRICTION')));
    for (const blocked of [SOL, FLASH]) {
      assert.ok(traeRows(exempt, blocked).length > 0);
      assert.ok(traeRows(exempt, blocked).every(c => c.predicates.some(p => !p.ok && p.reason?.code === 'ACTIVE_RESTRICTION')));
    }
    const noVision = await route({ planQuota: planIncident([FLASH], [SOL, TERRA]), only: [SOL,FLASH,TERRA], ttReady: true, category: 'image-read' });
    assert.equal(noVision.pick?.accountId, 'ttadk');
    assert.ok(traeRows(noVision, FLASH).some(c => c.predicates.some(p => !p.ok && p.reason?.code === 'CAPABILITY_VISION')),
      'an exempt model still passes through the normal capability filters');
    const offCatalog = await route({ planQuota: planIncident([TERRA]), only: [SOL,FLASH], ttReady: true });
    assert.equal(offCatalog.pick?.accountId, 'ttadk');
    assert.ok(traeRows(offCatalog, SOL).some(c => c.predicates.some(p => !p.ok && p.reason?.code === 'ACTIVE_RESTRICTION')));
  }
  console.log('PASS exempt TRAE plan models stay launchable under normal capability rules while denied models stay blocked');

  const previousHome = process.env.HOME;
  process.env.HOME = tmp;
  try {
    const hub = 'ws://localhost:1', clear = tryHubDrain(tmp,hub,2*minute);
    const { expiresAt } = readHubDrain(tmp,hub);
    try {
      for (const reroute of [false,true]) {
        const result = await route({readyAt:now,ttReady:true,reroute});
        assert.equal(result.pick?.accountId,'ttadk',JSON.stringify(result.plan.reasons));
        const rejected = result.plan.rejected.filter(p=>p.reason.code==='hub-draining');
        assert.deepEqual(new Set(rejected.map(p=>p.reconsiderAt)),new Set([expiresAt]));
        assert.ok(result.plan.trace.candidates.filter(r=>r.candidate.accountId==='trae')
          .every(r=>r.predicates.some(p=>p.reason?.code==='hub-draining')));
        assert.equal(result.probed,0);
      }
      const deferred = await route({readyAt:now,flags:['--exclude-account','ttadk']});
      assert.equal(deferred.plan.kind,'defer');
      assert.equal(deferred.plan.deferUntil,expiresAt);

      const offline = await route({readyAt:now,ttReady:true,overrides:{ROUTE_NOW:String(now)}});
      expectSol(offline);
    } finally { clear(); }
    expectSol(await route({readyAt:now,ttReady:true}));
    expectSol(await route({readyAt:now,ttReady:true,reroute:true}));

    const file = path.join(hubDirectory(tmp),'admission-1','drain.json');
    write(file,{pid:process.pid,expiresAt:now-1});
    const overrun = await route({readyAt:now,ttReady:true});
    assert.equal(overrun.pick?.accountId,'ttadk','a live drain owner keeps the fence after the deadline');

    // Use a reaped fixture process for both sides of the abandoned-fence deadline.
    const dead = spawnSync(process.execPath,['-e','']);
    assert.equal(dead.status,0);
    write(file,{pid:dead.pid,expiresAt:now+2*minute});
    assert.equal((await route({readyAt:now,ttReady:true})).pick?.accountId,'ttadk');
    write(file,{pid:dead.pid,expiresAt:now-1});
    expectSol(await route({readyAt:now,ttReady:true}));
    fs.writeFileSync(file,'invalid fixture');
    const unreadable = await route({readyAt:now,ttReady:true});
    assert.equal(unreadable.pick?.accountId,'ttadk');
    assert.ok(unreadable.plan.rejected.some(p=>p.reason.code==='hub-draining' && p.reconsiderAt===null));
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
  console.log('PASS route and reroute skip an active hub drain, report its expiry, and recover after it clears');
} finally {
  fs.rmSync(tmp,{recursive:true,force:true});
}
