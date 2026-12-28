import { readProjectAliases } from './project-aliases.mjs';
import { reviewInstructions } from './worker-outcome.mjs';
import { reportInstruction } from './worker-report.mjs';
import { claudeWorkerFlags } from './claude-launch.mjs';
import { configuredPersonalAccounts, registeredProviderRefusal } from './personal-accounts.mjs';
import { claudeWorkspacePreamble, savedLaunch } from './worker-launch.mjs';
import { recordCutoverTerminal } from './attempt-reconciliation.mjs';
import { alertQueueCutover, writeQueueCutover, readQueueCutover, readQueueCutoverTurn, readQueueCutoverTurns, stopQueueCutoverTurn, resolveQueueOverlap, reportQueueOverlap, reportQueueLateInterrupt, armQueueSourceInterrupt, completedQueueItems, queueLateInterruptRefusal, publishRecoveredTurn } from './queue-cutover.mjs';
import { acquireQueueDispatch, queueDispatchTaskDir, verifyQueueDispatch } from './queue-dispatch.mjs';
import { processIdentity } from './process-identity.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { rulesLog, rulesShared } from './global-rules.mjs';
import { shellQuote } from './pipeline/presentation.mjs';
import { readLeases } from './resource-data.mjs';
import { traeStrongDecision, QUEUE_NO_WORK_DEADLINE_MIN, strongQueueSource } from './pipeline/policy.mjs';
import { companyUnavailableQueueGrant } from './pipeline/personal-fallback.mjs';
import { freshThreadRoute, infraRouteArgs } from './worker-thread-size.mjs';
import { readRegularFile, replaceRegularFile } from './shared-file.mjs';
import { checkedMaskPath } from './masking-scope.mjs';
import { resLaunchOutputDir } from './launch-paths.mjs';
import { MODEL_NOT_FOUND } from './model-availability.mjs';
import { validWorkerIdentifier, workerContext } from './worker-events.mjs';
import { linkTask, readBoard, resolveProject } from './task-board.mjs';
import { addExclusionRefs, exclusionRefs, queueExclusionRefPlaceholder } from './route-args.mjs';
import { recordExclusionEvidence } from './route-exclusions.mjs';

export const REROUTE_EXIT = { stopped: 7, needsUser: 8, deferred: 9, limit: 10 };
export const routeFlag = (args, key) => {
  const i = args.indexOf(`--${key}`);
  return i < 0 ? null : args[i + 1]?.startsWith('--') || args[i + 1] === undefined ? true : args[i + 1];
};
export const setRouteFlag = (args, key, value) => {
  const next = [...args];
  for (let i; (i = next.indexOf(`--${key}`)) >= 0;) {
    next.splice(i, next[i + 1] !== undefined && !next[i + 1].startsWith('--') ? 2 : 1);
  }
  if (value != null) next.push(`--${key}`, ...(value === true ? [] : [String(value)]));
  return next;
};
export const parseRouteArgs = (raw) => {
  if (raw === undefined) return null;
  const args = JSON.parse(raw);
  if (!Array.isArray(args) || !args.length || args.some((v) => typeof v !== 'string' || !v || v.includes('\0'))
    || args[0].startsWith('--')) throw Error('--route-args needs a JSON argv array beginning with the category');
  return args;
};
export const nextRouteArgs = (args, from, depth, policy = false, alternative = null) => {
  let next = [...args];
  for (const key of ['json', 'dry', 'table', 'fresh', 'auto-reroute-depth']) next = setRouteFlag(next, key, null);
  for (const key of ['exclude-model', 'exclude-account', 'exclude-lane']) {
    const excluded = [next, alternative?.routeArgs ?? []]
      .flatMap((a) => String(routeFlag(a, key) ?? '').split(',').map((v) => v.trim()).filter(Boolean));
    if (key === 'exclude-lane') excluded.push(`${from.account}:${from.model.toLowerCase()}`);
    next = setRouteFlag(next, key, excluded.length ? [...new Set(excluded)].join(',') : null);
  }
  next = addExclusionRefs(next, ...exclusionRefs(routeFlag(alternative?.routeArgs ?? [], 'exclude-reason')).filter(ref => ref !== queueExclusionRefPlaceholder));
  next = setRouteFlag(next, 'auto-reroute-depth', depth + 1);
  if (!from.queueSourceFromReceipt && from.model && from.effort && from.account)
    next = setRouteFlag(next, 'actual', `codex:${from.model}:${from.effort}@${from.account}`);
  next = setRouteFlag(next, 'worker', true);
  if (policy) { next = setRouteFlag(next, 'defensive', null); next = setRouteFlag(next, 'adversarial', true); }
  return next;
};
export const turnHasWork = (turn) => (turn?.items ?? []).some((item) => item.type && item.type !== 'userMessage');
// Queue/status and item metadata do not prove model execution. Deltas can
// carry work without an item payload; server tool requests also start work.
export const notificationHasWork = m => m.method?.startsWith('item/') && (
  m.params?.item?.type && m.params.item.type !== 'userMessage'
  || m.id != null && m.method === 'item/tool/call'
  || /^item\/(?:agentMessage|reasoning|commandExecution|fileChange|mcpToolCall)\/.*delta$/.test(m.method)
    && typeof m.params?.delta === 'string' && m.params.delta.length > 0);
const toolTypes = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall', 'webSearch', 'imageGeneration', 'toolCall']);
export const isToolItem = item => toolTypes.has(item?.type);
export const turnHasRunningTools = turn => (turn?.items ?? []).some(item => isToolItem(item)
  && !['completed', 'failed', 'interrupted', 'cancelled', 'declined'].includes(item.status));
export const heldTaskResources = (args, name) => {
  const shared = process.env.RULES_SHARED ?? path.dirname(rulesLog());
  const bound = routeFlag(args, 'shared-lock') || routeFlag(args, 'device-lease');
  if (!fs.existsSync(path.join(shared, 'resources.tsv'))) return bound ? 'resource metadata unavailable' : null;
  const leases = readLeases(shared);
  if (!leases.complete) return 'resource metadata incomplete';
  const project = routeFlag(args, 'project');
  const aliases = readProjectAliases(shared);
  const hold = leases.held.find((r) => r.pid === process.pid || r.pid === process.ppid || r.holder === name
    || (project && aliases.same(r.project, project) && r.task && (
      [r.task, `${project}-${r.task}`].includes(name)
      || aliases.hasAlias(project) && aliases.bareTask(project, name) === aliases.bareTask(project, r.task))));
  return hold ? `resource ${hold.id} is still held; exit the owning wrapper so it returns the hold before redispatch` : null;
};
const runNode = (script, args, { capture = false, timeout = 0,cwd,onSpawn,onMessage,env } = {}) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [...process.execArgv, script, ...args],
    { cwd,env,stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit', ...(onMessage ? ['ipc'] : [])] });
  let stdout = '', signal = null;
  child.stdout?.on('data', (chunk) => { stdout += chunk; if (stdout.length > 4 * 2 ** 20) child.kill('SIGTERM'); });
  const forward = (s) => { signal = s; child.kill(s); };
  const onInt = () => forward('SIGINT'), onTerm = () => forward('SIGTERM'), onHup = () => forward('SIGHUP');
  process.once('SIGINT', onInt); process.once('SIGTERM', onTerm);
  process.once('SIGHUP', onHup);
  const timer = timeout ? setTimeout(() => forward('SIGTERM'), timeout) : null;
  const cleanup = () => { clearTimeout(timer); process.removeListener('SIGINT', onInt); process.removeListener('SIGTERM', onTerm); process.removeListener('SIGHUP', onHup); };
  if (onSpawn) child.once('spawn', () => onSpawn(child));
  if (onMessage) child.on('message', onMessage);
  child.on('error', (e) => { cleanup(); reject(e); });
  child.on('close', (code, s) => { cleanup(); resolve({ code: code ?? ((s ?? signal) === 'SIGINT' ? 130 : (s ?? signal) === 'SIGHUP' ? 129 : 143), stdout }); });
});

// A spawned wrapper is not launch evidence. The successor must acknowledge
// the hub's turn/start before we ask the original follower to interrupt.
async function startQueueSuccessor(script, args, beforeCutover, cutoverIdentity, onStarting, beforeRollback=()=>{}) {
  let child, timer, exited, rejected, receipt, starting, dispatchRejected=false;
  let acknowledge, acknowledgeRollback;
  const accepted = new Promise(resolve => { acknowledge = resolve; });
  const running = runNode(script, args, {
    env: { ...process.env, WORKER_QUEUE_SUCCESSOR: JSON.stringify(cutoverIdentity) }, onSpawn: value => { child = value; },
    onMessage: message => {
      if (message?.kind === 'reroute-successor-starting' && validWorkerIdentifier(message.thread)) {
        starting={account:cutoverIdentity.successorAccount,thread:message.thread,worker:message.worker};
        try {
          onStarting(starting);
          if(child?.connected)child.send({kind:'queue-successor-may-submit'},()=>{});
        } catch (e) { rejected=e; if(child&&!exited)child.kill('SIGTERM'); }
      }
      if (message?.kind === 'reroute-successor' && message.thread && message.turn) acknowledge(message);
      if (message?.kind === 'queue-successor-rollback-attempted'
        && message.thread === receipt?.thread && message.turn === receipt?.turn) acknowledgeRollback?.();
      if (message?.kind === 'reroute-successor-rejected') {
        const method=['thread/start','turn/start'].includes(message.method)?message.method:'replacement submission';
        dispatchRejected=`hub rejected ${method}${Number.isInteger(message.code)?` (RPC ${message.code})`:''}`;
      }
      if (message?.kind === 'reroute-successor-failed') rejected=Error('replacement failed before source interruption');
    },
  }).then(result => { exited = result; return result; });
  try {
    receipt = await Promise.race([
      accepted,
      running.then(result => { throw rejected??Error(`replacement exited ${result.code} before hub acceptance${dispatchRejected?`: ${dispatchRejected}`:''}`); }),
      new Promise((_,reject) => {
        const setupSec = Number(process.env.CODEX_WORKER_SETUP_MAX_SEC ?? 300);
        timer=setTimeout(() => reject(Error('replacement hub acceptance timed out')), (Math.max(300,setupSec||0)+15)*1000);
      }),
    ]);
    clearTimeout(timer);
    const assertCurrent=()=>{
      if(rejected)throw rejected;
      if(exited&&exited.code!==0)throw Error(`replacement exited ${exited.code} before source interruption`);
    };
    const verify=async()=>{
      assertCurrent();
      const turn=await readQueueCutoverTurn({account:cutoverIdentity.successorAccount,thread:receipt.thread,turn:receipt.turn,worker:receipt.worker});
      if(!turn||!['inProgress','completed'].includes(turn.status))throw Error('replacement turn failed or is unconfirmed before source interruption');
      assertCurrent();
    };
    verify.assertCurrent=assertCurrent;
    await beforeCutover(receipt,verify);
    if (child?.connected) child.send({kind:'queue-source-committed'},()=>{});
    return await running;
  } catch (error) {
    try { await beforeRollback(); } catch { /* Rollback still stops and verifies its own child. */ }
    // Signals only detach followers. Explicitly ask this staged child to
    // interrupt its exact accepted turn before detaching; still verify below.
    if (child?.connected && !exited && receipt && cutoverIdentity.successorAccount !== 'cursor') {
      const attempted = new Promise(resolve => { acknowledgeRollback = resolve; });
      child.send({ kind: 'queue-successor-rollback', thread: receipt.thread, turn: receipt.turn }, error => {
        if (error) acknowledgeRollback?.();
      });
      await Promise.race([attempted, running.catch(() => {}), delay(3500, undefined, { ref: false })]);
      acknowledgeRollback = undefined;
    }
    if (child && !exited) child.kill('SIGTERM');
    await running.catch(() => {});
    const target = receipt ? {account:cutoverIdentity.successorAccount,thread:receipt.thread,turn:receipt.turn,worker:receipt.worker} : starting;
    if (dispatchRejected && !receipt) error.rollbackConfirmed=true;
    else if (target) {
      // turn/start may have succeeded at the hub without its reply reaching
      // the child. Inspect only the fresh thread it identified before dispatch.
      if (!target.turn && target.account!=='cursor') {
        const turns=await readQueueCutoverTurns(target).catch(()=>null);
        if(turns?.length===1) target.turn=turns[0].id;
      }
      let turn=target.turn||target.account==='cursor' ? await readQueueCutoverTurn(target).catch(()=>null) : null;
      if(turn?.status==='inProgress') turn=await stopQueueCutoverTurn(target);
      error.rollbackConfirmed=['interrupted','cancelled','failed','completed'].includes(turn?.status);
      if(target.turn) error.successor=target;
    } else error.rollbackConfirmed=cutoverIdentity.successorAccount!=='cursor'; // No turn/start was sent by the exited hub child.
    error.rollbackUnconfirmed=!error.rollbackConfirmed;
    throw error;
  } finally { clearTimeout(timer); }
}

export async function queueParkRelaunch({args, depth, from, opts, turn, prompt, recordName}) {
  const cwd=path.resolve(opts.cwd??routeFlag(args,'cwd')??'.');
  const taskDir=checkedMaskPath(queueDispatchTaskDir({taskDir:opts['task-dir']??routeFlag(args,'task-dir'),cwd,name:opts.name}));
  let routeArgs=addExclusionRefs(nextRouteArgs(args,{...from,queueSourceFromReceipt:true},depth),
    exclusionEvidence(args,opts,from,'queue-too-slow'));
  for(const [name,value] of Object.entries({cwd,name:opts.name,owner:opts.owner,'task-dir':taskDir}))
    if(value)routeArgs=setRouteFlag(routeArgs,name,value);
  const reason='queue-too-slow';
  const {maskSuccessorMessage,successorPreamble}=await import('./worker-handoff.mjs');
  const continuationPrompt=[successorPreamble({name:opts.name,taskDir,brief:opts.brief??routeFlag(args,'brief'),out:opts.out,
    from,reason,sameProvider:false,queueHandoff:from.workStarted?{cwd,turn}:null}),maskSuccessorMessage(prompt)].join('\n\n');
  const scripts=fileURLToPath(new URL('../',import.meta.url));
  if(recordName&&path.basename(recordName)!==recordName)throw Error('recovery record must be a task-local filename');
  const recordFile=path.join(taskDir,recordName??'reroute.json');
  const launch=`const fs=require('node:fs'),cp=require('node:child_process');
const route=JSON.parse(fs.readFileSync(0,'utf8'));
if(route.blocked||route.deferred||route.needsUserOK?.length||route.redeemFirst||!route.pick?.workerArgs)throw Error('route did not return a runnable worker: '+(route.needsUserOK?.join('; ')||route.why||route.kind||'unavailable'));
const prompt=JSON.parse(fs.readFileSync(process.argv[2],'utf8')).recovery.continuationPrompt;
const child=cp.spawnSync(process.execPath,[process.argv[1],...route.pick.workerArgs,prompt],{stdio:['ignore','inherit','inherit']});
if(child.error)throw child.error; process.exitCode=child.status??1;`;
  const shared=[`RULES_SHARED=${rulesShared()}`];
  const routeCommand=['env',...shared,process.execPath,path.join(scripts,'route.mjs'),...routeArgs,'--json'];
  const relaunchCommand=routeCommand.map(shellQuote).join(' ')+' | '
    +['env',...shared,process.execPath,'-e',launch,path.join(scripts,'codex-worker.mjs'),recordFile].map(shellQuote).join(' ');
  fs.mkdirSync(taskDir,{recursive:true});
  replaceRegularFile(recordFile,JSON.stringify({t:Date.now(),name:opts.name,project:routeFlag(args,'project')??'general',category:args[0],role:'primary',
    status:'parked',reason,from,depth:depth+1,queueSourceFromReceipt:true,routeArgs,
    cancellationEvidenceId:`${from.workStarted?'interrupted-mid-turn':'cancelled-no-work'}:${randomUUID()}`,
    recovery:{routeCommand,relaunchCommand,continuationPrompt,cwd}},null,2)+'\n');
  return relaunchCommand;
}

export function exclusionEvidence(args, opts, from, reason, accountWide = false) {
  const selectors = [`exclude-lane:${from.account}:${from.model.toLowerCase()}`];
  if (accountWide) selectors.push(`exclude-account:${from.account}`);
  return recordExclusionEvidence(reason === 'queue-too-slow' ? 'stall' : 'turn', {selectors,
    project:routeFlag(args,'project') || undefined, owner:opts.owner || routeFlag(args,'owner') || undefined,
    name:opts.name || routeFlag(args,'name') || undefined, account:from.account, model:from.model,
    thread:from.threadId, turn:from.turnId, reason});
}

// Queue hops require cancellation evidence. Terminal handoffs can carry completed work forward.
export const rerouteWorker = async ({ args, depth, from, sourceKind, reason, prompt, opts, policy = false, claim,
  onHandoff = () => {} }) => {
  const selection=opts.queueSelection;
  const refuse=(message,code)=>{selection?.onRefusal?.(message);return code;};
  const fresh = !selection?.resume;
  const cutover=selection?.commitSource ?? opts.queueCommitSource;
  const sizeHandoff = reason === 'thread-too-large';
  const companyDenial = reason === 'ttadk-quota-exhausted';
  const cursorDenial = reason === 'cursor-quota-exhausted';
  const modelDenial = reason === 'ttadk-model-expired';
  const missingModel = reason === MODEL_NOT_FOUND;
  if (!args) return refuse('saved route arguments are unavailable',REROUTE_EXIT.stopped);
  // An automatic hop would only prolong work on a provider the user turned off.
  const providerOff = !selection && registeredProviderRefusal('automatic reroute', from.account);
  if (providerOff) {
    console.log(`reroute-skipped: ${providerOff}`);
    return refuse(providerOff,REROUTE_EXIT.needsUser);
  }
  if (!selection && !missingModel && (routeFlag(args, 'background') || opts.background)) return REROUTE_EXIT.stopped;
  if (typeof opts.cwd === 'string') args = setRouteFlag(args, 'cwd', path.resolve(opts.cwd));
  if (typeof opts.name === 'string') args = setRouteFlag(args, 'name', opts.name);
  if (typeof opts.owner === 'string') args = setRouteFlag(args, 'owner', opts.owner);
  let predecessor;
  let predecessorLaunch;
  if (from.threadId) try { predecessor = workerContext(from.account, from.threadId, true); } catch {}
  if (from.threadId) try { predecessorLaunch = savedLaunch(from.account, from.threadId); } catch {}
  if (!routeFlag(args, 'task-dir') || routeFlag(args, 'task-dir') === '<task dir>') {
    if (typeof opts['task-dir'] === 'string') args = setRouteFlag(args, 'task-dir', opts['task-dir']);
    else if (typeof predecessorLaunch?.defaults?.['task-dir'] === 'string') args = setRouteFlag(args, 'task-dir', predecessorLaunch.defaults['task-dir']);
  }
  if (depth >= 2) { console.log('reroute-depth-limit: at most 2 automatic re-routes per task'); return refuse('at most two reroute hops per task',REROUTE_EXIT.limit); }
  if (policy && !routeFlag(args, 'security') && !routeFlag(args, 'adversarial')) return refuse('policy reroute needs a security or adversarial route',REROUTE_EXIT.stopped);
  const held = heldTaskResources(args, opts.name);
  if (held) { console.log(`reroute-blocked: ${held}`); return refuse(held,REROUTE_EXIT.stopped); }
  const alternative = reason === 'queue-too-slow' ? opts.queueAlternative : null;
  const strongHandoff = !policy && (selection && !selection.midTurn || !selection && alternative?.decision === traeStrongDecision
    && from.waitedMin >= QUEUE_NO_WORK_DEADLINE_MIN)
    && strongQueueSource(sourceKind, from.model, depth)
    && from.workStarted === false && !routeFlag(args, 'signing');
  const queueSourceFromReceipt = reason === 'queue-too-slow' && typeof from.workStarted === 'boolean';
  let next = nextRouteArgs(args, { ...from, queueSourceFromReceipt }, depth, policy, alternative);
  // This is the existing checked replacement path, including managed queue cutovers.
  if (!next.includes('--replace')) next.push('--replace');
  if (sourceKind === 'cursor' && opts.sandbox) next = setRouteFlag(next, 'sandbox', opts.sandbox);
  if (sizeHandoff) next = setRouteFlag(next, 'exclude-lane', routeFlag(args, 'exclude-lane'));
  const usageLimit = companyDenial || cursorDenial || reason === 'cursor-quota-before-work' || reason === 'provider-quota-denied';
  if (usageLimit) next = setRouteFlag(next, 'exclude-account',
    [...new Set([...(routeFlag(next, 'exclude-account') || '').split(',').filter(Boolean), from.account])].join(','));
  const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const taskDir = queueDispatchTaskDir({taskDir:routeFlag(args,'task-dir'),cwd:opts.cwd??routeFlag(args,'cwd'),name:opts.name});
  const dispatch=cutover?acquireQueueDispatch({owner:opts.owner??selection?.owner,project:opts.project??routeFlag(args,'project'),taskDir,
    cwd:opts.cwd,name:opts.name,role:opts.role,category:args[0]},{inherited:opts.queueDispatchReceipt}):null;
  if(cutover&&!dispatch){
    const message='task dispatch claim is held or reserved by another controller';
    console.log(`reroute-blocked: ${message}`);return refuse(message,REROUTE_EXIT.stopped);
  }
  try {
  next=setRouteFlag(next,'task-dir',taskDir);
  if (!sizeHandoff) next=addExclusionRefs(next, selection?.noticeId ? `queue:${selection.noticeId}`
    : opts.queueExclusionRef ?? exclusionEvidence(args,opts,from,reason,usageLimit));
  const routeCommand = sizeHandoff ? freshThreadRoute(next, scripts, { argv: true })
    : [process.execPath, path.join(scripts, 'route.mjs'), ...(companyDenial || cursorDenial || reason === 'cursor-quota-before-work' || modelDenial ? infraRouteArgs(next) : next)];
  const [, routeScript, ...routeArgs] = routeCommand;
  const providerFailure = modelDenial ? 'a provider model permission denial' : 'the provider usage limit';
  const terminalDenial = usageLimit && reason !== 'cursor-quota-before-work' || modelDenial;
  const { maskSuccessorMessage, successorPreamble } = await import('./worker-handoff.mjs');
  const laneSummary = sizeHandoff ? null : `Previous attempt on ${from.model}@${from.account} ${cutover ? 'was queued when the handoff began' : missingModel ? 'was rejected before work (model-not-found)' : terminalDenial ? `ended because of ${providerFailure}; preserve its completed and uncommitted work` : `was cancelled ${reason === 'queue-too-slow' ? `while queued at position ${from.position}` : `before work (${reason})`}`}; inspect git status/diff in the workspace before starting; continue, don't redo.`;
  const message = sizeHandoff ? maskSuccessorMessage(prompt) : prompt;
  const brief = opts.brief ?? routeFlag(args, 'brief') ?? (sizeHandoff ? path.join(taskDir, 'brief.md') : null);
  const renderPreamble = (sameProvider, queueHandoff) => fresh ? successorPreamble({
    name: routeFlag(args, 'task') || opts.task || predecessor?.task || opts.name, taskDir, brief, out: opts.out,
    from, reason, laneSummary, sameProvider, queueHandoff,
    launchedAt: predecessorLaunch?.launchedAt ?? predecessorLaunch?.t ?? predecessor?.startedAt }) : null;
  const evidenceKind = sizeHandoff || terminalDenial ? reason : 'cancelled-no-work';
  const state = { t: Date.now(), name: opts.name, project:routeFlag(args,'project') ?? 'general',category:args[0],role:'primary',
    ...(queueSourceFromReceipt ? { queueSourceFromReceipt } : {}),
    reason, from, ...(strongHandoff ? { decision: traeStrongDecision } : {}), cancellationEvidenceId:`${evidenceKind}:${randomUUID()}`, depth: depth + 1, routeArgs,
    alternative, status: 'routing', ...(selection?{selectedOption:selection.option,selection:{noticeId:selection.noticeId,option:selection.option,decidedBy:selection.decidedBy,owner:selection.owner},candidateTrace:selection.option?.candidateTrace??null}:{}), recovery: {
      instructions: sizeHandoff ? 'Re-run the recorded route and launch a fresh thread with continuationPrompt. Verify work from the prior thread before redoing side effects.'
        : terminalDenial ? `The previous turn ended because of ${providerFailure}. Preserve its completed and uncommitted work, re-run the recorded route, and launch its pick.workerArgs with continuationPrompt.`
        : 'The previous attempt ended before work. Re-run the recorded route command, then launch its pick.workerArgs with continuationPrompt. Do not resume the cancelled queued turn.',
      routeCommand: [...routeCommand, '--json'],
      continuationPrompt: sizeHandoff ? null : message, cwd: opts.cwd ?? routeFlag(args, 'cwd'),
    } };
  const previewId = cutover ? state.cancellationEvidenceId : null;
  if (cutover) {state.cancellationEvidenceId=null;state.pendingCancellationId=previewId;}
  if (cutover) state.recovery.instructions = 'Source is retained until successor dispatch is acknowledged. Check both turn states before any manual recovery.';
  if (selection?.midTurn) {
    state.pendingCancellationId = `interrupted-mid-turn:${selection.noticeId}`;
    state.usefulWork = true;
    state.recovery.instructions = 'The owner interrupted a mid-turn queue after confirming no tool call was running. Uncommitted changes remain in the worktree. Revalidate the selected tuple and inspect git status/diff before continuing from the recorded continuationPrompt.';
  }
  const persist = () => {
    const directory = checkedMaskPath(taskDir);
    if (!opts['needs-res'] || !opts['task-dir']) fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'reroute.json');
    let current;
    try { current = JSON.parse(readRegularFile(file).toString('utf8')); } catch {}
    if (current?.depth > state.depth && current.t >= state.t) return; // A followed child's later hop owns the recovery/deferral record.
    replaceRegularFile(file, JSON.stringify(state, null, 2) + '\n');
  };
  if (claim && !claim()) {
    const message='handoff claim is no longer valid; reconcile the prior attempt before replacement';
    console.log(`reroute-skipped: ${message}`);
    return refuse(message,REROUTE_EXIT.stopped);
  }
  let route;
  try {
    // A recovery command can choose another account. Save the request with the
    // bounded preamble without inlining the predecessor's task or final output.
    if (sizeHandoff) {
      const preamble = renderPreamble(false);
      if (!preamble) throw Error('oversized replacement requires a fresh thread with a handoff preamble');
      state.recovery.continuationPrompt = `${preamble}\n\n${message}`;
    }
    persist();
    const routed = selection ? null : await runNode(routeScript, [...routeArgs, '--json'], { capture: true, timeout: 60000, ...(previewId?{env:{...process.env,ORCH_QUEUE_PREFLIGHT:previewId}}:{}) });
    if (routed && routed.code !== 0) throw Object.assign(Error(`route exited ${routed.code}`), { exitCode: routed.code });
    route = selection ? await selection.selectRoute() : JSON.parse(routed.stdout);
    if (!route || typeof route !== 'object' || Array.isArray(route) || typeof route.category !== 'string'
      || !Object.hasOwn(route, 'pick') || !Array.isArray(route.needsUserOK)) throw Error('route returned an invalid result');
    if(opts.queueRecoveryPick && (!route.pick || ['vendor','account','model','effort'].some(field=>route.pick[field]!==opts.queueRecoveryPick[field])))
      throw Error('the saved replacement lane is no longer dispatchable; late recovery cannot substitute another lane');
    state.route = route; state.status = 'routed';
    state.selectedOption=selection?.option ?? route.pick;
    state.candidateTrace=route.candidateAudit ?? route.plan?.trace?.candidates ?? state.candidateTrace;
    if(selection) {
      state.selection={noticeId:selection.noticeId,option:selection.option,decidedBy:selection.decidedBy,owner:selection.owner};
      fs.mkdirSync(path.dirname(rulesLog()),{recursive:true});
      fs.appendFileSync(rulesLog(),JSON.stringify({kind:'route',t:Date.now(),name:opts.name,project:routeFlag(args,'project'),
        category:route.category,pick:route.pick,second:route.secondOpinion,approvalRef:route.pick?.approvalRef??null,
        ...(route.reviewResumeOf && { reviewResumeOf: route.reviewResumeOf, reviewBriefHash: route.plan.task.briefHash,
          reviewScope: route.plan.task.reviewScope, reviewClass: route.plan.task.reviewClass, reviewReason: route.plan.task.reviewReason,
          userRequestedReview: route.plan.task.userRequestedReview, artifactRevision: route.plan.task.artifactRevision }),
        why:route.why,exclusions:route.exclusions,routeId:route.routeId,ownerDecision:selection.noticeId,decidedBy:selection.decidedBy,owner:selection.owner,
        candidates:route.candidateAudit ?? []})+'\n');
    }
    persist();
  } catch (e) {
    state.exitCode=opts.queueRecoveryPick&&e.exitCode===REROUTE_EXIT.needsUser?REROUTE_EXIT.needsUser:REROUTE_EXIT.stopped;
    state.status=state.exitCode===REROUTE_EXIT.needsUser?'needs-user':'route-failed';
    state.error = { stage: 'route', message: e.message, exitCode: e.exitCode ?? null };
    try { persist(); } catch (writeError) {
      console.error(`reroute-recovery-unwritten: ${writeError.message}; ${JSON.stringify(state.recovery)}`);
    }
    console.log(`reroute-failed: ${e.message}; recovery: ${path.join(taskDir, 'reroute.json')}`);
    return refuse(`replacement route failed: ${e.message}`,state.exitCode);
  }
  if (route.blocked || route.needsUserOK?.length || route.redeemFirst) {
    state.status = 'needs-user'; state.exitCode = REROUTE_EXIT.needsUser; persist();
    const reason=route.redeemFirst?'replacement requires a redemption first':route.needsUserOK.join('; ')
      || route.plan?.reasons?.map(r=>r.code).filter(Boolean).join('; ') || 'replacement route is blocked';
    console.log(`reroute-needs-user: ${JSON.stringify(route)}`); return refuse(reason,state.exitCode);
  }
  if (route.deferred || route.deferUntil || !route.pick) {
    state.status = 'deferred'; state.exitCode = REROUTE_EXIT.deferred; persist();
    const reason=route.deferUntil?`replacement dispatch deferred until ${route.deferUntil}`:route.deferred?'replacement dispatch is deferred':'replacement route has no worker pick';
    console.log(`reroute-needs-user: deferred; ${JSON.stringify(route)}`); return refuse(reason,state.exitCode);
  }
  // A legacy controller has no checked comparison with the live queue. Do
  // not replace it with a scarce queue just because the excluded route can launch.
  if (cutover && reason === 'queue-too-slow' && !selection && !opts.queueRecoveryPick && route.queueAlternative?.scarceLowPriority) {
    state.status = 'waiting-queue-evidence'; state.exitCode = REROUTE_EXIT.stopped; persist();
    console.log('reroute-retained: low-priority replacement has no verified start improvement; retain the existing queue');
    return REROUTE_EXIT.stopped;
  }
  const pick = route.pick;
  const picks = [pick, route.secondOpinion].filter(Boolean);
  const fallback = route.queueFallbackPolicy;
  const personalAccounts = configuredPersonalAccounts();
  const denialReplacement = reason === 'provider-quota-denied' && !policy && personalAccounts.includes(pick.account)
    && pick.account !== from.account && route.plan?.kind === 'launch'
    && route.plan.primary?.candidate.accountId === pick.account && !pick.company;
  const eligiblePersonal = missingModel && !policy && personalAccounts.includes(pick.account)
    && route.plan?.kind === 'launch' && route.plan.primary?.candidate.accountId === pick.account && !pick.company;
  const standingPersonal = (p) => p === pick && reason === 'queue-too-slow' && !policy && fallback?.enabled
    && from.waitedMin >= fallback.personalQueueWaitMinutes && p.personalFallback?.quotaApproved
    && p.approvalRef === p.personalFallback.approvalRef
    && (p.approvalRef === fallback.userDecisionRef || p.approvalRef?.startsWith('standing:personal-priority-')
      || companyUnavailableQueueGrant(p,fallback,from.waitedMin));
  const strongNext = strongHandoff && route.plan?.kind === 'launch'
    && route.plan.task.previousAttempts.some(a => a.rerouteDecision === traeStrongDecision)
    && route.plan.primary?.candidate.accountId === pick.account
    && (pick.company || personalAccounts.includes(pick.account) && !pick.company);
  const scopedOwnerSelection = selection?.decidedBy === 'owner' && !!pick.approvalRef;
  const scopeFailure = (p) => {
    const lane=`${p.account}/${p.model}`;
    if (!p.company && !standingPersonal(p) && !(p === pick && (denialReplacement || strongNext || eligiblePersonal)) && !(selection&&p.approvalRef))
      return `${lane} has no scoped personal-quota approval`;
    if (!(selection&&p.vendor==='claude')&&(p.vendor !== 'codex' || !p.workerArgs)) return `${lane} has no supported worker launcher`;
    if (policy && /^(gpt|claude)/i.test(p.model)) return `${lane} is excluded by the policy reroute`;
  };
  const scopeError = route.signing ? 'signing work is protected' : strongHandoff && !strongNext && !scopedOwnerSelection
    ? 'selected lane is missing the checked strong-queue continuation or scoped owner approval' : picks.map(scopeFailure).find(Boolean);
  if (scopeError) {
    const message = `replacement did not pass the queue dispatch scope checks: ${scopeError}; original queue retained`;
    state.status = 'needs-user'; state.exitCode = REROUTE_EXIT.needsUser;
    if (selection) state.error = { stage: 'dispatch', message };
    persist();
    if (selection) throw Object.assign(Error(message),{exitCode:state.exitCode});
    console.log(`reroute-needs-user: automatic hop has no authorized replacement worker; ${JSON.stringify(route)}`);
    return REROUTE_EXIT.needsUser;
  }
  const to = { vendor: pick.vendor, model: pick.model, effort: pick.effort, account: pick.account??selection?.option.account };
  // A mid-turn continuation owns the same files. Unlike a no-work cutover,
  // acknowledge the exact source stop before starting any provider work.
  const sourceFirst=!!selection?.midTurn;
  const sourceWorkspace=path.resolve(opts.cwd??predecessor?.cwd??route.plan?.task?.cwd??'.');
  const successorWorkspace=path.resolve(routeFlag(pick.workerArgs??[],'cwd')??route.plan?.task?.cwd??sourceWorkspace);
  if(sourceFirst && successorWorkspace!==sourceWorkspace) {
    state.status='needs-user';state.exitCode=REROUTE_EXIT.needsUser;
    state.error={stage:'dispatch',message:`mid-turn route changed workspace from ${sourceWorkspace} to ${successorWorkspace}; original queue retained`};
    persist();console.log(`reroute-needs-user: ${state.error.message}`);return refuse(state.error.message,state.exitCode);
  }
  let stoppedSource, sourceResult;
  if (!strongNext && !pick.company) console.log(selection?`why: owner selected personal ${to.account}; queue decision ${selection.noticeId}; approval ${pick.approvalRef}`
    :eligiblePersonal ? `why: ${from.model}@${from.account} rejected before work; router authorized ${pick.model}@${pick.account}`
    :denialReplacement ? `why: provider denial on ${from.account} → ${pick.account}` :`why: queued > ${fallback.personalQueueWaitMinutes} min → personal ${pick.account} by routing`);
  const record = { t: Date.now(), kind: 'reroute', automatic: !selection || selection.decidedBy==='auto',decidedBy:selection?.decidedBy,ownerDecision:selection?.noticeId??null, project: routeFlag(args, 'project'), name: opts.name,
    from, to, reason, ...(strongNext ? { decision: traeStrongDecision } : {}), category: route.category, depth: depth + 1,
    waitMinutes:from.waitedMin ?? null, firstWorkAt:from.firstWorkAt ?? null, cancellationResult:from.cancellationResult ?? null,
    toStartEstimateMin: route.eta?.find((r) => r.model === pick.model && r.account === pick.account)?.startDelayMin ?? null };
  const summary = missingModel ? MODEL_NOT_FOUND : `queued ${from.position ?? '?'}, waited ${Number(from.waitedMin ?? 0).toFixed(1)} min`;
  const onMessage = fresh ? message => {
    if (message?.kind !== 'reroute-successor' || !validWorkerIdentifier(message.thread) || state.successorThread) return;
    const successorAccount = pick.vendor === 'claude' ? 'claude' : to.account;
    if (message.thread === from.threadId && successorAccount === from.account) return;
    state.successorThread = message.thread;
    if (sizeHandoff) onHandoff({ successorThread: message.thread, successorAccount });
    try {
      const project = resolveProject(routeFlag(args, 'project') ?? opts.project ?? predecessor?.project ?? route.plan?.task?.project);
      const linkedTask = from.threadId && readBoard(project).tasks.find(task => !task.aliasOf
        && task.links?.some(link => link.thread === from.threadId && (!link.account || link.account === from.account)))?.id;
      const task = linkedTask || routeFlag(args, 'task') || opts.task || predecessor?.task || opts.name;
      linkTask(project, task, message.thread, successorAccount);
    } catch { console.error('reroute-board-link: could not link successor; use board.mjs link to reconcile'); }
  } : undefined;
  const handoff = async () => {
    fs.mkdirSync(path.dirname(rulesLog()), { recursive: true });
    try { fs.appendFileSync(rulesLog(), JSON.stringify(record) + '\n'); }
    finally { if (!sizeHandoff) await onHandoff(from.cancellationResult); }
    if (strongNext) console.log(`why: ${traeStrongDecision}: ${sourceKind.toUpperCase()} ${from.cancellationResult ?? 'interruption status unavailable'} after ${(from.waitedMin ?? 0).toFixed(1)} min → next lane ${pick.account}/${pick.model}`);
    console.log(`rerouted: ${from.model}@${from.account} (${summary}) → ${to.model}@${to.account}`);
  };
  const transaction = cutover ? {id:randomUUID(),owner:selection?.owner??opts.owner, name:opts.name,project:routeFlag(args,'project'),
    category:route.category,role:route.plan?.task?.role??'primary',t:Date.now(),
    pid:process.pid,controller:processIdentity(process.pid),sourceFirst,noticeId:selection?.noticeId??null,cwd:opts.cwd??route.plan?.task?.cwd,
    source:{account:from.account,thread:from.threadId,turn:from.turnId},sourceWorker:predecessor??null,successor:null} : null;
  if(transaction)state.queueCutoverId=transaction.id;
  const trackCutover = status => {
    if (transaction?.owner) writeQueueCutover({...transaction,status});
  };
  const commit = async (receipt, checkSuccessor = () => {}) => {
    transaction.successor={account:to.account,thread:receipt.thread,turn:receipt.turn,worker:receipt.worker,cwd:routeFlag(pick.workerArgs??[],'cwd')??route.plan?.task?.cwd};
    transaction.successorWorker=receipt.worker??null;
    trackCutover('accepted');
    onMessage?.({kind:'reroute-successor',...receipt});
    state.successorThread = receipt.thread;
    state.successorTurn = receipt.turn ?? null;
    state.status='successor-accepted';persist();
    const verifySuccessor=async()=>{
      await checkSuccessor();
      if(pick.vendor==='claude'){
        const turn=await readQueueCutoverTurn(transaction.successor);
        if(!turn||!['inProgress','completed'].includes(turn.status))throw Error('Claude successor is not active before source interruption');
      }
    };
    verifySuccessor.assertCurrent=()=>checkSuccessor.assertCurrent?.();
    let result = sourceResult ?? await cutover(verifySuccessor, () => {
      transaction.interruptingAt=Date.now();armQueueSourceInterrupt(transaction);trackCutover('interrupting');
    });
    if(result==='interruption-unconfirmed') {
      state.status='source-unconfirmed';state.sourceInterruptionUnconfirmed=true;
      trackCutover('source-unconfirmed');persist();
      if(transaction.owner)try {alertQueueCutover(transaction,'source interruption is unconfirmed; the follower is resolving both exact turns');}
      catch (e) { console.error(`queue handoff audit: ${e.message}`); }
      let status,wait=200;
      do {
        await delay(wait);
        status=await resolveQueueOverlap(transaction,{readTurn:opts.readQueueCutoverTurn,
          stopTurn:opts.stopQueueCutoverTurn,onStopSuccessor:()=>trackCutover('source-unconfirmed'),onInterruptSource:()=>trackCutover('source-unconfirmed')});
        wait=Math.min(wait*2,5000);
      } while (!status);
      if(transaction.owner && status!=='late-interrupt')try {reportQueueOverlap(transaction,status);}
      catch (e) { console.error(`queue handoff audit: ${e.message}`); }
      if(status==='rolled-back'||status==='late-interrupt')throw Error('queue overlap stopped the replacement; source interrupt remains under observation');
      result='confirmed-after-reconciliation';
    }
    record.cancellationResult = from.cancellationResult = result;
    transaction.sourceInterruptOutstanding=false;
    if(result==='confirmed-failed')from.workStarted=true;
    if (state.pendingCancellationId && ['confirmed-interrupted-no-work','confirmed-failed-no-work','confirmed-interrupted'].includes(result))
      state.cancellationEvidenceId=state.pendingCancellationId;
    delete state.pendingCancellationId;state.sourceInterruptionUnconfirmed=false;
    state.status='following';
    // The source is already terminal; an audit write error must not roll
    // back its replacement or change a successful cutover into a failed one.
    for (const recordCutover of [() => trackCutover('committed'), persist,
      () => selection?.onApplied?.(receipt.thread), handoff]) {
      try { await recordCutover(); } catch (e) { console.error(`queue handoff audit: ${e.message}`); }
    }
  };
  const failedLaunch = async e => {
    if(e.rollbackConfirmed===true&&transaction.sourceInterruptOutstanding)transaction.rollbackAt=Date.now();
    state.status='launch-failed';state.exitCode=e.exitCode??REROUTE_EXIT.stopped;
    state.error={stage:'dispatch',message:e.message,rollbackConfirmed:e.rollbackConfirmed===true,rollbackUnconfirmed:e.rollbackUnconfirmed===true};
    if(e.successor && !transaction.successor) transaction.successor=e.successor;
    if(transaction.successor || transaction.starting){
      trackCutover(e.rollbackUnconfirmed?'blocked':transaction.sourceInterruptOutstanding?'rolled-back-following':'rolled-back');
      if(e.rollbackUnconfirmed && transaction.owner)alertQueueCutover({...transaction,successor:transaction.successor??transaction.starting},'successor rollback is unconfirmed; source retained');
    }
    persist();
    opts.onQueueReplacementFailed?.(e.rollbackConfirmed===true);
    if (sourceFirst && stoppedSource) {
      if(transaction.owner) alertQueueCutover(transaction,'source stopped but replacement was not accepted; inspect reroute.json before a manual relaunch');
      e.sourceTurn=stoppedSource;
    }
    if(transaction.sourceInterruptOutstanding && e.rollbackConfirmed===true) {
      // A timed-out interrupt is still armed. Keep the exact source followed
      // until its result proves whether to retain it or recover this same hop.
      state.status='rolled-back-following';trackCutover('rolled-back-following');persist();
      let source, wait=200;
      let refusal;
      const recoveryRefusal=turn=>queueLateInterruptRefusal(transaction,turn)
        ?? (opts.queueCompletedWorkRevision&&opts.queueCompletedWorkRevision()!==transaction.rollbackWorkRevision?'source completed non-message work after rollback':null);
      do {
        source=await (opts.readQueueCutoverTurn??readQueueCutoverTurn)(transaction.source).catch(()=>null);
        refusal=recoveryRefusal(source);
        if(refusal)break;
        if(['completed','failed','interrupted','cancelled'].includes(source?.status))break;
        await delay(wait);wait=Math.min(wait*2,5000);
      } while(true);
      const stopped=await (opts.readQueueCutoverTurn??readQueueCutoverTurn)(transaction.successor).catch(()=>null);
      if(stopped?.status==='completed'&&['interrupted','cancelled'].includes(source?.status)) {
        transaction.sourceInterruptOutstanding=false;transaction.recoveryStatus='completed-successor';
        record.cancellationResult=from.cancellationResult='completed-successor-retained';
        trackCutover('committed');opts.onQueueCompletedSuccessor?.();
        selection?.onApplied?.(transaction.successor.thread);await handoff();
        const followerArgs=['--account',to.account,'wait','--thread',transaction.successor.thread,'--turn',transaction.successor.turn,
          '--owner',transaction.owner,'--name',opts.name,'--model',to.model,'--effort',to.effort];
        // The original follower is still alive while this result is collected.
        // Give the collector its own log so redaction never targets that writer.
        followerArgs.push('--log',path.join(path.dirname(opts.log??opts.out??path.join(taskDir,'codex-last.md')),
          `completed-successor-${transaction.id}.log`));
        if(opts.out)followerArgs.push('--out',opts.out);
        const result=await runNode(path.join(scripts,'codex-worker.mjs'),followerArgs,{env:{...process.env,WORKER_QUEUE_SUCCESSOR:''}});
        state.status='finished';state.exitCode=result.code;persist();
        return {...result,recovered:true,collectedCompletedSuccessor:true};
      }
      if(stopped?.status==='completed') {
        const delivery=await publishRecoveredTurn(transaction,'successor');
        if(delivery)transaction.delivery={...transaction.delivery,successor:delivery};
      }
      if(refusal) {
        transaction.sourceInterruptOutstanding=false;transaction.recoveryStatus='ineligible';transaction.recoveryError=refusal;
        state.status='source-retained';trackCutover('rolled-back');persist();
        reportQueueLateInterrupt(transaction,`Automatic recovery disabled: ${refusal}. The source remains followed and its terminal result is delivered; no replacement is dispatched.`,
          {wake:['completed','failed','interrupted','cancelled'].includes(source?.status)});
        if(['completed','failed','interrupted','cancelled'].includes(source?.status))e.sourceTurn=source;
        throw e;
      }
      if(!['interrupted','cancelled'].includes(source.status)) {
        transaction.sourceInterruptOutstanding=false;state.status='source-retained';trackCutover('rolled-back');persist();
        e.sourceTurn=source;throw e;
      }
      // Rollback is not sufficient on its own: prove both old turns terminal
      // immediately before revalidating and dispatching the replacement.
      if(!['completed','failed','interrupted','cancelled'].includes(stopped?.status)) {
        trackCutover('blocked');alertQueueCutover(transaction,'late interrupt landed but successor rollback readback is unavailable');
        throw Object.assign(e,{rollbackUnconfirmed:true,sourceTurn:source});
      }
      transaction.recoveryStatus='redispatching';trackCutover('late-interrupt-recovering');
      reportQueueLateInterrupt(transaction,'The follower is revalidating the same checked replacement plan and recovering the same hop.');
      const recoveryCutover=async verify=>{
        await verify();
        const current=await (opts.readQueueCutoverTurn??readQueueCutoverTurn)(transaction.source);
        const refusal=recoveryRefusal(current);
        if(refusal||!['interrupted','cancelled'].includes(current?.status))throw Error(refusal??'late recovery source terminal state changed');
        verify.assertCurrent?.();
        opts.onQueueLateInterrupt?.();
        return 'confirmed-late-interrupt';
      };
      const recoverySelection=selection?{...selection,selectRoute:opts.revalidateQueueRoute??selection.selectRoute,commitSource:recoveryCutover}:undefined;
      let code;
      try {
        code=await rerouteWorker({args,depth,sourceKind,reason,policy,from:{...from},prompt,opts:{...opts,
          queueRecoveryPick:pick,queueSelection:recoverySelection,queueCommitSource:recoveryCutover,
          queueDispatchReceipt:dispatch.receipt,
          queueRecoveryGuard:()=>{const reason=recoveryRefusal(source);if(reason)throw Error(reason);},
          onQueueCutoverCreated:id=>{transaction.recoveredBy=id;trackCutover('late-interrupt-recovering');opts.onQueueCutoverCreated?.(id);}},
          claim:()=>verifyQueueDispatch(dispatch.receipt)&&!recoveryRefusal(source),onHandoff});
      } catch(error) {
        code=error.exitCode??REROUTE_EXIT.stopped;
        transaction.recoveryError=error.message;
      }
      transaction.recoveryStatus=[7,8,9,10].includes(code)?'blocked':'finished';
      transaction.sourceInterruptOutstanding=false;
      trackCutover(transaction.recoveryStatus==='blocked'?'late-interrupt-blocked':'recovered');
      if(transaction.recoveryStatus==='blocked') {
        reportQueueLateInterrupt(transaction,`Automatic re-dispatch is unavailable (exit ${code}); use the exact relaunch command below after checking eligibility.`);
        throw Object.assign(Error('late source interrupt landed but the checked replacement could not be re-dispatched'),{exitCode:code,sourceTurn:source});
      }
      return {code,recovered:true};
    }
    throw e;
  };
  if (!cutover) await handoff();
  if(transaction) {
    opts.onQueueCutoverCreated?.(transaction.id);
    selection?.onCutoverCreated?.(transaction.id);
  }
  if(sourceFirst) {
    if(!verifyQueueDispatch(dispatch.receipt)) throw Error('task dispatch claim changed before source interruption');
    sourceResult=await cutover(()=>{},()=>{
      transaction.interruptingAt=Date.now();trackCutover('source-first-interrupting');
    });
    stoppedSource=await (opts.readQueueCutoverTurn??readQueueCutoverTurn)(transaction.source);
    if(sourceResult!=='confirmed-interrupted' || !['interrupted','cancelled'].includes(stoppedSource?.status)
      || !Array.isArray(stoppedSource.items) || turnHasRunningTools(stoppedSource)) {
      throw Object.assign(Error('cannot confirm an interrupted mid-turn source with no tool calls running'),{sourceTurn:stoppedSource});
    }
    from.cancellationResult=sourceResult;
    state.cancellationEvidenceId=state.pendingCancellationId;
    delete state.pendingCancellationId;
    state.status='source-stopped';trackCutover('source-first-stopped');persist();
  }
  const queueHandoff = sourceFirst ? { cwd: sourceWorkspace, turn: stoppedSource } : null;
  const preamble = renderPreamble(pick.vendor === 'codex' && to.account === from.account, queueHandoff);
  // Capture context before the successor can overwrite the predecessor's output.
  const reviewPreamble = route.secondOpinion ? renderPreamble(false, queueHandoff) : null;
  const handover = [preamble ?? laneSummary, message].filter(Boolean).join('\n\n');
  const announcePreamble = () => { if (preamble) console.log('reroute-handoff: added successor preamble'); };
  if(selection&&pick.vendor==='claude') {
    const workspace = route.plan.task.cwd ?? opts.cwd;
    const review = /^(?:review(?:-high)?|second-opinion)$/.test(route.category);
    const reportFile = review ? path.join(taskDir, 'report.md') : null;
    const metadata={name:opts.name,model:pick.model,effort:pick.effort,project:routeFlag(args,'project'),owner:selection.owner,thread:randomUUID(),replace:true,
      ...(reportFile && { reportFile }) };
    const claudeArgs=[JSON.stringify(metadata),'claude',...claudeWorkerFlags,'-n',opts.name,'--model',pick.model,'--effort',pick.effort];
    const workspacePrompt = [claudeWorkspacePreamble(workspace, review), ...(review ? [reportInstruction(reportFile), reviewInstructions] : [])].join('\n\n');
    const cwd=taskDir;
    if(transaction)transaction.relaunchCommand=[...routeCommand,'--json'].map(shellQuote).join(' ')+'\n'
      +`cd ${shellQuote(cwd)} && `+['env',`RULES_SHARED=${rulesShared()}`,process.execPath,path.join(scripts,'launch-claude-worker.mjs'),
        JSON.stringify({...metadata,thread:randomUUID()}),...claudeArgs.slice(1),`${workspacePrompt}\n\n${handover}`].map(shellQuote).join(' ');
    state.recovery.claudeArgs=[...claudeArgs, `${workspacePrompt}\n\n${message}`];state.recovery.cwd=cwd;persist();
    const audit=await runNode(path.join(scripts,'launch-audit.mjs'),['--name',opts.name,'--project',metadata.project,
      '--vendor','claude','--account',to.account,'--model',pick.model,'--effort',pick.effort,'--user-ok',pick.approvalRef, '--cwd', workspace, '--task-dir', taskDir]);
    if(audit.code!==0){
      state.status='launch-failed';state.exitCode=audit.code;persist();
      return refuse(`Claude replacement launch audit refused the selected route (exit ${audit.code})`,audit.code);
    }
    announcePreamble();
    const launched=await runNode(path.join(scripts,'launch-claude-worker.mjs'),[...claudeArgs, `${workspacePrompt}\n\n${handover}`],{cwd,onMessage});
    if (cutover && launched.code===0) {
      try { await commit({thread:metadata.thread}); }
      catch (e) {
        const stopped = await runNode(path.join(scripts,'launch-claude-worker.mjs'), ['--stop',metadata.thread],{cwd});
        if(stopped.code===0)e.rollbackConfirmed=true;
        else {
          const message=`Queue cutover BLOCKED: Claude rollback unconfirmed; source ${from.account}/${from.threadId}, successor ${to.account}/${metadata.thread}.`;
          console.error(message);alertQueueCutover(transaction,'Claude stop could not be confirmed');
          e=Object.assign(Error(message),{exitCode:8,rollbackUnconfirmed:true});
        }
        const recovered=await failedLaunch(e);return recovered.code;
      }
    }
    state.status=launched.code===0?'following-background':'launch-failed';state.exitCode=launched.code;persist();
    if(launched.code!==0) return refuse(`Claude replacement launcher exited ${launched.code} before acceptance`,launched.code);
    if(!cutover) selection.onApplied?.();
    return launched.code;
  }
  const childArgs = [...pick.workerArgs];
  if (!childArgs.includes('--replace')) childArgs.push('--replace');
  if(selection?.resume) {
    childArgs[childArgs.indexOf('start')]='turn';
    childArgs.push('--thread',from.threadId);
  }
  childArgs.push('--reroute-hop-at', String(record.t));
  for (const key of ['owner', 'brief', 'log', 'out', 'task-dir', 'report-file', 'stall-min', 'network', 'sandbox', 'browser-origins', 'computer-use-apps']) {
    const value = sizeHandoff && key === 'brief' ? brief : key === 'task-dir' ? taskDir
      : key === 'report-file' ? opts[key] ?? (opts.sandbox === 'read-only' && !opts['needs-res'] ? opts.out : path.join(taskDir, 'report.md')) : opts[key];
    if (typeof value === 'string' && (key !== 'sandbox' || (sourceKind !== 'cursor' && pick.account !== 'cursor'))) {
      const i = childArgs.indexOf(`--${key}`);
      if (i >= 0) childArgs.splice(i, 2);
      childArgs.push(`--${key}`, value);
    }
  }
  state.status = 'following'; state.recovery.workerArgs = childArgs; persist();
  announcePreamble();
  // Keep the new message separate in managed launches so a second hop rebuilds
  // the preamble from the immediate predecessor rather than nesting handoffs.
  const input = preamble ? ['--reroute-preamble', preamble, message] : [handover];
  const workerScript = path.join(scripts, 'codex-worker.mjs');
  if(transaction)transaction.relaunchCommand=[...routeCommand,'--json'].map(shellQuote).join(' ')+'\n'
    +['env',`RULES_SHARED=${rulesShared()}`,process.execPath,workerScript,...childArgs,...input].map(shellQuote).join(' ');
  if (cutover) opts.onQueueReplacementStarting?.();
  const result = cutover
    ? await startQueueSuccessor(workerScript,[...childArgs,...input],commit,{owner:transaction.owner,id:transaction.id,source:transaction.source,successorAccount:to.account,dispatchReceipt:dispatch.receipt}, starting=>{
        if(!verifyQueueDispatch(dispatch.receipt))throw Error('task dispatch claim changed before replacement submission');
        opts.queueRecoveryGuard?.();transaction.starting=starting;trackCutover('starting');
      },async()=>{if(transaction.sourceInterruptOutstanding){
        const source=await (opts.readQueueCutoverTurn??readQueueCutoverTurn)(transaction.source).catch(()=>null);
        transaction.rollbackCompletedItems=Array.isArray(source?.items)?completedQueueItems(source):null;
        transaction.rollbackWorkRevision=opts.queueCompletedWorkRevision?.();trackCutover('interrupting');
      }}).catch(failedLaunch)
    : await runNode(workerScript,[...childArgs,...input],{onSpawn:selection?.onApplied,onMessage});
  if(result.recovered&&!result.collectedCompletedSuccessor)return result.code;
  if(transaction) {
    const recorded=readQueueCutover(transaction.owner,transaction.id);
    const terminal=await (opts.readQueueCutoverTurn??readQueueCutoverTurn)(transaction.successor).catch(()=>null);
    if(terminal)recordCutoverTerminal(recorded,transaction.successor,terminal.status);
  }
  state.status = 'finished'; state.exitCode = result.code; persist();
  if (result.code === 0 && route.secondOpinion) {
    // Required company second opinions stay separate, read-only, and never restart the primary task.
    let reviewArgs = [...route.secondOpinion.workerArgs];
    for (const key of ['route-args', 'auto-reroute-depth', 'queue-patience-min', 'queue-alternative', 'queue-alt-start-min', 'alt']) reviewArgs = setRouteFlag(reviewArgs, key, null);
    if (!routeFlag(reviewArgs, 'needs-res')) reviewArgs = setRouteFlag(reviewArgs, 'name', `${opts.name}-R${depth + 1}`);
    const bounded = opts['needs-res'] && opts['task-dir'];
    const reviewDir = bounded ? resLaunchOutputDir(taskDir) : taskDir;
    if (bounded) fs.mkdirSync(checkedMaskPath(reviewDir), { recursive: true, mode: 0o700 });
    reviewArgs = setRouteFlag(reviewArgs, 'log', path.join(reviewDir, `reroute-review-${depth + 1}.jsonl`));
    reviewArgs = setRouteFlag(reviewArgs, 'out', path.join(reviewDir, `reroute-review-${depth + 1}.md`));
    const reviewPrompt = ['Independent second opinion on the completed replacement attempt; do not redo or edit its work.',
      reviewPreamble ?? laneSummary, message].filter(Boolean).join('\n\n');
    const reviewed = await runNode(path.join(scripts, 'codex-worker.mjs'), [...reviewArgs, reviewPrompt]);
    if (reviewed.code !== 0) return reviewed.code;
  }
  return result.code;
  } finally { dispatch?.release(); }
};
