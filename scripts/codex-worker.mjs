#!/usr/bin/env node
import { retryQueueControl } from './lib/queue-control.mjs';
import { claimResetRedemption, resetApprovalRef, resetCardHelp } from './lib/reset-redemption.mjs';
import { taskWorkerSandbox, validateTaskContract, assertBriefTuple, assertArtifactContract, contractError } from './lib/launch-contract.mjs';
import { accountRegistryPath, configuredPersonalAccounts, readAccountRegistry, registeredProviderRefusal } from './lib/personal-accounts.mjs';
import { modelId, newestRelease, policyModel } from './lib/pipeline/common.mjs';
import { claimCursor, cursorProfile, cursorScope, cursorModelAllowed, needsGitWrite, CURSOR_GIT_WRITE_UNAVAILABLE, CURSOR_EFFORTS } from './lib/cursor-lane.mjs';
import { runCursor } from './lib/cursor-worker.mjs';
import { loginToolProblemText, probeCompanyLogin } from './lib/company-login.mjs';
import { nodeCliCommand, nodeCliEnv } from './lib/node-cli-env.mjs';
import { normalizeTraeDaily } from './lib/trae-quota-aliases.mjs';
import {modelPreference, traeStrongDecision, QUEUE_NO_WORK_DEADLINE_MIN, strongQueueSource} from './lib/pipeline/policy.mjs';
import {mcpStartupMonitor} from './lib/mcp-startup.mjs';
// codex-worker: run and steer Codex workers through a shared Codex app-server ("hub") over WebSocket.
//
//   codex-worker [--account NAME] <command> …                             (any command, on that account's home and hub)
//   codex-worker accounts | account-add NAME [--home DIR] [--port N]      (list / add an account profile)
//   codex-worker hub                                                       (start the hub if it isn't up)
//   codex-worker start  --cwd DIR --effort E --sandbox S [--network on|off] [--model M] [--name N] --log FILE [--out FILE]  "<prompt>"
//   codex-worker turn   --thread ID --effort E --log FILE [--out FILE] [--model M] [--sandbox S [--network on|off]]      "<prompt>"
//                       start/turn also take --browser-origins <origins/host globs>, --chrome-profile-dir <name>
//                       and --computer-use-apps <bundle ids>, --task <board task id> (defaults to --name)
//                       turn takes --no-auto-handoff and --force-large for oversized threads.
//   codex-worker browser-setup [--account NAME]                           (Chrome + Computer Use config for that home)
//   codex-worker modelhub-setup [--home DIR] [--modelhub-env-path FILE] [--port N] [--search-port N] [--max-turns N]
//   codex-worker ttadk-setup [--name ttadk] [--home DIR] [--port N] [--search-port N]   (the TTADK gateway as an account)
//   codex-worker [--account ttadk] proxy                                   (start/check TTADK's local proxy: web search)
//   codex-worker trae-setup [--name trae] [--port N] [--headless-playwright | --no-headless-playwright]
//   codex-worker --account A note-failure --model M "<error>"            (record modelNotFound; TRAE also accepts other failures)
//   codex-worker --account trae probe --model M                          (recovery probe of a paused model family; lib/state.mjs starts it)
//   codex-worker wait   --thread ID [--log FILE] [--out FILE]            (start/turn/wait take --stall-min M, default 30)
//   codex-worker steer  --thread ID                                                                     "<message>"
//   codex-worker note [--kind progress|risk|scope|info] [--wake] "<text>"         (worker: notify without ending the turn)
//   codex-worker ask [--timeout-min N] [--default TEXT] "<question>"    (worker: wait for an orchestrator answer)
//   codex-worker ack --note ID [--owner SESSION_ID]                    (dismiss one handled note)
//   codex-worker reply --thread ID [--question ID] "<text>"            (orchestrator: answer, or fall back to steer)
//   codex-worker interrupt --thread ID [--turn ID]
//   codex-worker status --thread ID
//   codex-worker mine | watch [--owner SESSION_ID] [--debounce-sec N] [--once]                      (continuous owner-scoped inbox; tracked background task)
//   codex-worker retire --thread ID | retire --run RUN_ID [--owner SESSION_ID] [--reason TEXT]                  (retire an ended or unreachable tracked worker)
//   codex-worker rules-push [--owner SESSION_ID | --all]                                  (check running workers' digest versions)
//   codex-worker list   [--cwd DIR] [--search TEXT] [--limit N]
//   codex-worker quota                                                     (the account's rate-limit windows, JSON)
//   codex-worker usage                                                     (account id, windows and reset cards, JSON; TRAE: daily buckets + weekly pool)
//   codex-worker reset-credits                                             (reset cards: count and expiries, JSON)
//   codex-worker reset-credit-use --key UUID --credit ID --user-ok REF                 (redeem one reset card; irreversible)
//
// `start` and `turn` follow the turn until it ends: every notification is appended to --log as JSONL, the first stdout
// line is `thread=<id> turn=<id>`, and the process exits 0 on completed, 1 on failed/interrupted, 4 when the turn has
// been silent for --stall-min minutes (default 30; the turn keeps running — re-attach with `wait`). Routed queue
// waits notify the owner with options when fallback is enabled. Disabled-policy
// patience/unavailable/first-request restriction misses retain company hops (at most 2).
// Exit 7 means cancellation/handoff could not be confirmed, 8 needs approval, 9 persists a deferral in reroute.json,
// and 10 is the automatic hop limit. Without --route-args, queue patience retains its legacy exit 7 handoff.
// On exit it prints
// `turn <status>`, the token usage and `final: <first line of the final message>`, and writes the whole final message
// to --out. Run them as a harness background task so their exit notifies the orchestrator. `wait` re-attaches to a
// thread's running turn (e.g. after the orchestrator restarted) and exits the same way, at once if the turn already
// ended. `steer` injects a message into the running turn, `interrupt` stops it. `list` shows recent worker threads.
// Sandbox S is read-only | workspace-write | danger-full-access. In workspace-write the network follows Codex's config
// (`[sandbox_workspace_write] network_access`) unless --network on|off, and Codex keeps every git metadata dir
// read-only (so the worker can edit files but not add, commit or fetch).
// Requires the account's hub (localhost only; `hub` starts one detached so it outlives any one session): `main` is
// ws://127.0.0.1:47321 on ~/.codex, other accounts come from ~/.claude/orchestrator/_shared/codex-accounts.json via
// --account; CODEX_HOME / CODEX_HUB override both.
import fs from 'node:fs';
import { publicKitPath } from './lib/is-main.mjs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { shellQuote } from './lib/pipeline/presentation.mjs';
import { queueExclusionRefPlaceholder } from './lib/route-args.mjs';
import { recordBrowserBlock, recordExclusionEvidence } from './lib/route-exclusions.mjs';
import { probeBrowserRuntime, chromeExtensionHostConnected, bundledCodexCliPath } from './lib/browser-runtime.mjs';
import { runWorkerTalkback, createTalkbackRelay } from './lib/worker-talkback.mjs';
import { noteFailure, noteSuccess, notePolicyRestriction, rememberThreadModel, threadModel, probeResult, failureKind,
  isModelAccessFailure, noteModelAccessFailure, readModelPauses, startModelProbe, modelProbeResult,
  readPause, startPlanProbe, planProbeResult, planAllowsModel } from './lib/trae-health.mjs';
import { createQueueRecorder } from './lib/company-load.mjs';
import { queueAuditRecord } from './lib/route-audit.mjs';
import { saveQueue, readQueue, readQueueDecision, queueWaiting, queueBusy, sameQueueEpisode, lastQueueNoteAt } from './lib/worker-queue.mjs';
import { loadDigest, workerInstructions, auditLaunch, rulesLog, rulesShared } from './lib/global-rules.mjs';
import { assertExclusiveNewThread } from './lib/personal-launch-admission.mjs';
import { activeClaudeWorkers, pushWorkerRules, rememberWorkerRules, workerRulesLabel } from './lib/worker-rules-push.mjs';
import { freshLoadWatch, readLoadWatch, workerLoadNudge } from './lib/unclaimed-load.mjs';
import { isPolicyBlock, policyBlockRecord, appendPolicyBlock, policyBlockAction } from './lib/policy-block.mjs';
import { isModelNotFound, MODEL_NOT_FOUND, recordModelNotFound } from './lib/model-availability.mjs';
import { runHubForeground, hubListReachable } from './lib/hub-foreground.mjs';
import { runHubReload } from './lib/hub-reload.mjs';
import { MODELHUB_MODEL, MODELHUB_TURNS, proxyArgs, proxyUrl } from './lib/responses-proxy-account.mjs';
import { setupModelhub } from './lib/modelhub-setup.mjs';
import { readHubRuntime } from './lib/hub-revision.mjs';
import { admitHubTurn, hubDrainActive, terminalHubTurn } from './lib/hub-admission.mjs';
import { hubCodeStatus } from './lib/hub-revision.mjs';
import { enterCurrentWorker, reconcileHubDispatch } from './lib/hub-dispatch.mjs';
import { settleKitTurn } from './lib/kit-turn-pins.mjs';
import { processScope, processTurnReaped, processWorkerEnv, recordProcessTurn, reapProcessTurn } from './lib/worker-process.mjs';
import { cleanupTerminalLeases } from './lib/worker-terminal-cleanup.mjs';
import { readTurnState, reconcileTurnEvents } from './lib/worker-turn.mjs';
import { parseRouteArgs, routeFlag, rerouteWorker, REROUTE_EXIT, queueParkRelaunch, exclusionEvidence, turnHasWork, notificationHasWork, heldTaskResources, isToolItem, turnHasRunningTools } from './lib/worker-reroute.mjs';
import { notifyQueueOwner, queueNoticeDue, pendingQueueChoice, claimQueueChoice, deferQueueChoice, settleQueueChoice, queueChoiceResult, linkQueueChoiceCutover, recoverQueueChoice, flushQueueChoiceEvents,
  queueSourceArgs, queueRouteContext, initialQueueSwitchDue, automaticQueueOption, queueOptionPlan, assertQueueOptionDispatchable, queueChoiceSafety, choiceRecoveryText, queueChoiceRecovery, QUEUE_CHOICE_REJECTION, QUEUE_NO_MOVEMENT_MIN } from './lib/queue-decision.mjs';
import { readQueueCutover, readQueueCutoverTurn, stopQueueCutoverTurn, reconcileQueueCutovers } from './lib/queue-cutover.mjs';
import { recordTerminalAttempt, recordCutoverTerminal } from './lib/attempt-reconciliation.mjs';
import { queueHandoffDue,queueHasNotMoved,queueRemainingWait,queueRetryDelayMs } from './lib/queue-patience.mjs';
import { traeTurnQueueHistory } from './lib/trae-queue-evidence.mjs';
import { queuePolicy, depletedLaunchWarning } from './lib/queue-stall-watch.mjs';
import { sharedCliEnv, workerShellConfig, kitSuitePreamble, containsPath, validateResTaskDir, resQueryPython, resWorkerSandbox, resWorkerSandboxVerified, inheritedLaunch, savedLaunch, saveLaunch, recordLaunchModel, readRequestBufferExceededAt, markRequestBufferExceeded, clearRequestBufferExceeded, recordRequestBufferSettlement, markOwnerInterrupt, ownerInterruptAt, recordTurnInterruptRequest, retirementHint, recordRetirementEvidence, claimWorkerHandoff, releaseWorkerHandoff, recordQueueHandoffRetry } from './lib/worker-launch.mjs';
import { recordWorkerOutcome, reviewSeat, reviewInstructions } from './lib/worker-outcome.mjs';
import { parseReviewVerdict } from './lib/review-contract.mjs';
import { workerResultInstructions } from './lib/worker-result.mjs';
import { quotaLimitMatch, quotaLimitRecord } from './lib/ttadk-quota-limit.mjs';
import { availableTtadkModels, recordTtadkModelDenial, ttadkModelDenial } from './lib/ttadk-model-access.mjs';
import { writeJson, replaceRegularFile, withLock } from './lib/shared-file.mjs';
import { waitQueueDispatch, queueDispatchTaskDir } from './lib/queue-dispatch.mjs';
import { settleLargeThread } from './lib/large-thread-settle.mjs';
import { completedQueueItems } from './lib/queue-cutover.mjs';
import { isIncoherentFinal } from './lib/worker-final-quality.mjs';
import { completionKind } from './lib/worker-completion.mjs';
import { claimTransportContinuation, markTransportContinuationStarting, saveTransportContinuation } from './lib/worker-launch.mjs';
import { TRANSPORT_BACKOFF_MS, TRANSPORT_CONTINUE_MESSAGE, transportHealthBlock, transportQuotaBlock, transportSourceBlock, boundedTransportRead } from './lib/worker-transport-retry.mjs';
import { sizeLimits, threadSize, freshThreadRoute, automaticHandoffBrief } from './lib/worker-thread-size.mjs';
import { modelFamily, modelObservation, rolloutTurnModel } from './lib/worker-model.mjs';
import { redactWorkerTurn, checkThreadIdle } from './lib/worker-redaction.mjs';
import { captureMaskAudit, finishMaskAudit } from './lib/worker-mask-audit.mjs';
import { serveIdentity } from './browser-identity.mjs';
import { assertMaskTarget, checkedMaskPath, safeTempRoot } from './lib/masking-scope.mjs';
import { maskPasswordStyleValues } from './lib/nightly-audit.mjs';
import { canonicalPath, canonicalPathOptions, canonicalBriefPrompt } from './lib/launch-paths.mjs';
import { startResDeviceStatusBroker } from './lib/res-device-status-broker.mjs';
import { deviceRouteCommand } from './lib/brief-lint.mjs';
import { CONTEXT_MODES, supportsLegacyLargeContext } from './lib/trae-context.mjs';
import { workerContextPolicy } from './lib/worker-context-policy.mjs';
import { acquireWorkerStart } from './lib/worker-start-guard.mjs';
import { compactWorkerThread } from './lib/worker-compaction.mjs';
import { requestBoardRefresh } from './lib/board-refresh.mjs';
import { processAlive, sameProcessIdentity } from './lib/process-identity.mjs';
import { lifecycle, resolveOwner, validOwner, inbox, readEvents, eventFile, readAck, acknowledgeNote, acknowledgeDisposedResult, eventLine, watch, signalExit, appendEvent, appendNote, setEventObserver,
  saveWorkerContext, workerContext, answerQuestion, followerAlive, retiredWorkers, workerKey, retireWorker, validWorkerIdentifier, workerRunStates, processWorker } from './lib/worker-events.mjs';
import { runningWorker, trackedWorkers } from './lib/worker-running.mjs';
import { pollWorkerQuota } from './lib/worker-quota-refresh.mjs';
import { activePersonalProviderDenial, isUsageLimitExceeded, recordPersonalProviderDenial } from './lib/main-provider-denial.mjs';
import { readQuotaCache } from './lib/routing-observations.mjs';
import { completionEvidence, classifyCompletion, completionLeases, continuationCommand, TRUNCATED_EXIT, isCompletedFinalItem } from './lib/worker-completion.mjs';
import { appendWorkerAlert, readEventHistory } from './lib/worker-events.mjs';
import { closeWorkerQuestion, disposeWorkerItem, disposeWorkerTask, readWorkerItems, workerItemLine } from './lib/worker-disposition.mjs';
import { reportInstruction } from './lib/worker-report.mjs';
setEventObserver(requestBoardRefresh);
// What a TRAE pause covers: one model family (route.mjs moves to the next family) or the whole account.
const pausedWhat = (p) => (p.pool ? `TRAE's ${p.pool} models are paused` : 'TRAE is paused');
// A model TRAE no longer resolves (2026-11-13: it dropped Gemini): that model alone is out of routing for 6 h.
const modelAccessHint = p => `model-access: ${p.model} demoted; recovery probe due ${new Date(p.pausedUntil).toISOString()}`;
const unavailableHint = (p) => `model-unavailable: ${p.model} isn't available on this company account; re-route (route.mjs skips it now)`;

// --account NAME (anywhere on the line) picks a profile from the accounts file: its own CODEX_HOME, so its own login,
// and its own hub. Without it: CODEX_HOME / CODEX_HUB from the environment, else ~/.codex and the default hub.
const workerScript = fs.realpathSync(fileURLToPath(import.meta.url));
const ACCOUNTS = accountRegistryPath();
const readAccounts = () => { try { return readAccountRegistry(ACCOUNTS); } catch { return {}; } };
const writeAccounts = (reg) => {
  fs.mkdirSync(path.dirname(ACCOUNTS), { recursive: true });
  const t = `${ACCOUNTS}.${process.pid}`; fs.writeFileSync(t, JSON.stringify(reg, null, 1)); fs.renameSync(t, ACCOUNTS);
};
const argv = process.argv.slice(2);
const commands = new Set(['hub', 'hub-reload', 'hub-reconcile', 'start', 'turn', 'wait', 'steer', 'note', 'ask', 'reply', 'interrupt', 'status',
  'mine', 'watch', 'ack', 'dispose', 'close-question', 'retire', 'rules-push', 'list', 'quota', 'usage', 'reset-credits', 'reset-credit-use', 'accounts',
  'account-add', 'browser-setup', 'computer-use-setup', 'ttadk-setup', 'modelhub-setup', 'trae-setup', 'probe', 'note-failure',
  'proxy', 'search-proxy', 'browser-health','queue-choice']);
const usage = `usage: codex-worker [--account NAME] <command> ...\ncommands: ${[...commands].join(' | ')}\nretire --thread ID | retire --run RUN_ID [--owner SESSION_ID] [--reason TEXT]; mine [--all]\ndispose <item-id> | --task NAME --project SLUG; use --owner <session-id> --as landed --sha <sha> | --as sent-back|cancelled|parked|handed-off [--reason TEXT (required for parked)]\nclose-question --question ID --reason TEXT [--owner SESSION_ID]\nBrowser start/turn: --browser-origins <comma list>; desktop: --computer-use-apps <bundle IDs>.\nClaude-in-Chrome: run node scripts/browser-identity.mjs serve --once on the target machine, give its URL/expected token in the brief, and prove the browser's machine in a new tab before task actions.\n`;
// Help/usage errors must exit before tracker registration, account lookup, or hub access.
if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
  process.stdout.write(usage + 'Oversized turns: --no-auto-handoff keeps the manual handoff; --force-large bypasses the size guard.\n');
  process.exit(0);
}
const dispatchArgs = [...argv];
const dispatchAccount = dispatchArgs.indexOf('--account');
if (dispatchAccount >= 0) dispatchArgs.splice(dispatchAccount, 2);
// The provider switch stops every new model turn here, before any tracker, hub
// or probe claim. Status, wait, steer and interrupt of a running turn pass.
const providerOff = action => {
  const accountAt = process.argv.indexOf('--account');
  try { return registeredProviderRefusal(action, accountAt >= 0 ? process.argv[accountAt + 1] : 'main'); }
  catch (error) { return error.message; } // A damaged setting refuses the start.
};
if (['start', 'turn', 'probe'].includes(dispatchArgs[0])) {
  const refusal = providerOff(dispatchArgs[0]);
  if (refusal) { console.error(`codex-worker: ${refusal}`); process.exit(2); }
}
if (['start', 'turn'].includes(dispatchArgs[0])) {
  // Re-enter before tracking, connecting, or admitting a provider turn.
  // execve preserves the PID and the launcher's process ownership.
  await enterCurrentWorker(workerScript, argv);
}
if (dispatchArgs[0] === 'hub-reconcile') {
  try {
    if (dispatchArgs.length !== 2 || dispatchArgs[1] !== '--all') throw Error('hub-reconcile needs --all');
    const receipt = reconcileHubDispatch(os.homedir(), path.dirname(path.dirname(publicKitPath(workerScript))));
    console.log(`hub dispatch reconciled: revision=${receipt.revision}; running turns retained`);
    process.exit(0);
  } catch (error) { console.error(`codex-worker: ${error.message}`); process.exit(2); }
}
if (argv[0] === 'hub-reload' || argv[0] === '--account' && argv[2] === 'hub-reload') {
  try { process.exit(await runHubReload(argv.filter((_, i) => i !== (argv[0] === 'hub-reload' ? 0 : 2)),
    { script: workerScript, entry: publicKitPath(workerScript), profiles: readAccounts })); }
  catch (error) { console.error(`codex-worker: ${error.message}`); process.exit(2); }
}
const commandArgs = [...argv];
const commandAccountIndex = commandArgs.indexOf('--account');
if (commandAccountIndex >= 0) commandArgs.splice(commandAccountIndex, 2);
if (!commands.has(commandArgs[0])) {
  process.stderr.write(`codex-worker: ${commandArgs[0] ? `unknown command ${commandArgs[0]}\n` : ''}${usage}`); process.exit(2);
}
const followerStartedAt = Date.now();
const ai = argv.indexOf('--account');
const account = ai >= 0 ? argv.splice(ai, 2)[1] : ['note', 'ask'].includes(argv[0]) ? process.env.CODEX_WORKER_ACCOUNT || null : null;
// Parse and validate public launch identifiers before any tracker or hub access.
const earlyOpts = {};
for (let i = 1; i < argv.length; i++) if (argv[i].startsWith('--')) {
  if (['--no-auto-continue', '--no-auto-handoff', '--once', '--replace'].includes(argv[i])) { earlyOpts[argv[i].slice(2)] = true; continue; }
  const key = argv[i].slice(2);
  earlyOpts[key] = key === 'force-large' || key === 'needs-res' || key === 'background' || key === 'no-browser-preflight' || key === 'headless-playwright' || key === 'no-headless-playwright' || (key === 'require-model' && !['on', 'off'].includes(argv[i + 1]))
    || argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[++i];
}
if (argv[0] === 'reset-credit-use') {
  if (!resetApprovalRef(earlyOpts['user-ok'], { account: account ?? 'main', cardId: earlyOpts.credit })) {
    process.stderr.write(`reset-credit-use: ${resetCardHelp}\n`);
    process.exit(2);
  }
  if (typeof earlyOpts.key !== 'string' || typeof earlyOpts.credit !== 'string') {
    process.stderr.write('usage: codex-worker --account <name> reset-credit-use --user-ok <card-id> --credit <id> --key <uuid>\n');
    process.exit(2);
  }
}
if (argv[0] === 'queue-choice') {
  const {requestQueueChoice,noticeRow}=await import('./lib/queue-decision.mjs');
  const requested=earlyOpts.option??'best';
  let row;
  const respond = result => {
    const { exitCode, option, applied = false, pending = false, reason } = result;
    const recovery=!applied&&!pending&&row ? {...queueChoiceRecovery(row,earlyOpts.notice,requested),...result} : result;
    const {retryCommand,interruptCommand,relaunchCommand,relaunchInstructions}=recovery;
    const details=exitCode===QUEUE_CHOICE_REJECTION.noEligible ? [...new Set(result.optionDiagnostics?.flatMap(d=>d.reasons??[])??[])] : [];
    if (reason) process.stderr.write(`queue-choice: ${reason}${details.length?` (${details.join('; ')})`:''}${!applied?choiceRecoveryText(recovery):''}\n`);
    process.stdout.write(JSON.stringify({ exitCode, applied, pending, reason, requested,
      retryCommand,interruptCommand,relaunchCommand,relaunchInstructions,
      option, choiceId:result.choiceId, successorThread:result.successorThread, resultFile:pending?result.resultFile:undefined,
      resultCommand:pending?result.resultCommand:undefined,resultInstructions:pending?result.resultInstructions:undefined,
      reasonCode:result.reasonCode, optionDiagnostics:result.optionDiagnostics,currentOptions:result.currentOptions,availableActions:result.availableActions,needsUserOK:result.route?.needsUserOK })+'\n');
    process.exitCode = exitCode;
  };
  try {
    if (!!earlyOpts.best === !!earlyOpts.option) throw Error('specify exactly one of --best and --option');
    const owner=resolveOwner(earlyOpts.owner);
    const source=account && earlyOpts.thread && earlyOpts.turn ? {account,thread:earlyOpts.thread,turn:earlyOpts.turn,owner}
      : noticeRow(earlyOpts.notice,owner);
    if ((account && source.account!==account) || (earlyOpts.thread && source.thread!==earlyOpts.thread) || (earlyOpts.turn && source.turn!==earlyOpts.turn))
      throw Error('notice does not match the requested source turn');
    row=source;
    const result=requestQueueChoice(row,earlyOpts.notice,requested,
      earlyOpts['user-ok'],Date.now(),{deferSwitchValidation:true});
    if (!result.pending) respond(result);
    else {
      const state=pendingQueueChoice(row);
      let child, followerExit;
      if(state?.choice.id===result.choiceId&&!followerAlive(state.row)) {
        const defaults=state.launch?.defaults??{},args=['--account',row.account,'wait','--thread',row.thread,'--model',state.row.model,'--effort',state.row.effort];
        for(const k of ['name','cwd','owner','project','log','out','route-args','auto-reroute-depth','sandbox','network','browser-origins','computer-use-apps'])
          if(typeof defaults[k]==='string'||typeof defaults[k]==='number')args.push(`--${k}`,String(defaults[k]));
        // The reattached follower has its own lifecycle/log/output; don't give
        // it the caller's pipes or wait for the successor's entire turn.
        child=spawn(process.execPath,[...process.execArgv,workerScript,...args],
          {stdio:'ignore',detached:result.option?.type==='switch'});
        child.on('error',e=>{followerExit=e.message;});
        child.on('exit',(code,signal)=>{followerExit=`reattached follower exited ${code??signal}`;});
      }
      if (result.option?.type==='switch') {
        child?.unref();
        respond(result);
      } else {
        let receipt;
        const deadline = Date.now() + 8000;
        while (!(receipt=queueChoiceResult(row,result.choiceId,earlyOpts.option??'best')) && !followerExit && Date.now()<deadline) {
          await new Promise(resolve=>setTimeout(resolve,50));
        }
        child?.unref();
        respond({ ...result, ...receipt, ...(followerExit && !receipt ? {
          reason:`${followerExit}; choice recorded but not confirmed, reconcile the source turn` } : {}) });
      }
    }
  } catch(e) { respond({exitCode:e.exitCode??2,reason:e.message,reasonCode:e.reasonCode,
    optionDiagnostics:e.optionDiagnostics,currentOptions:e.currentOptions,availableActions:e.availableActions}); }
  await Promise.all([process.stdout,process.stderr].map(stream=>new Promise(resolve=>stream.write('',resolve))));
  process.exit(process.exitCode);
}
const usageError = message => { process.stderr.write(`codex-worker: ${message}\n${usage}`); process.exit(2); };
// Preserve owner-identity errors when a malformed request has multiple missing
// fields, while still rejecting every launch before lifecycle registration.
if (earlyOpts.owner !== undefined) {
  try { earlyOpts.owner = resolveOwner(earlyOpts.owner); }
  catch (error) { process.stderr.write(`codex-worker: ${error.message}\n`); process.exit(error.exitCode ?? 2); }
}
if (['turn', 'wait'].includes(argv[0]) && !validWorkerIdentifier(earlyOpts.thread)) usageError(`${argv[0]} needs --thread <public thread-id>`);
if (argv[0] === 'interrupt') {
  if (!validWorkerIdentifier(earlyOpts.thread)) usageError('interrupt needs --thread <public thread-id>');
  if (earlyOpts.turn !== undefined && !validWorkerIdentifier(earlyOpts.turn)) usageError('interrupt --turn needs a nonempty public turn-id');
}
if (['start', 'turn', 'wait'].includes(argv[0])) {
  if (earlyOpts.thread !== undefined && !validWorkerIdentifier(earlyOpts.thread)) usageError('--thread needs a nonempty public identifier; boolean-like values are invalid');
  if (earlyOpts.name !== undefined && (typeof earlyOpts.name !== 'string' || !earlyOpts.name.trim() || /^(?:true|false|undefined|null)$/i.test(earlyOpts.name.trim()))) usageError('--name needs nonempty text; boolean-like values are invalid');
}
if (earlyOpts.context !== undefined && argv[0] !== 'start')
  usageError('--context is set at start and inherited; start a new thread to change it');
if (['turn','wait'].includes(argv[0]) && typeof earlyOpts.thread === 'string') {
  try {
    const inherited = inheritedLaunch(account ?? 'main', earlyOpts);
    if (inherited === null) console.log(`inherited: no saved launch for ${account ?? 'main'}/${earlyOpts.thread}; provide --route-args once to seed it`);
    else { Object.assign(earlyOpts, inherited); console.log(`inherited: ${JSON.stringify(inherited)}`); }
  } catch (e) { process.stderr.write(`codex-worker: launch inheritance failed: ${e.message}\n`); process.exit(2); }
}
if (earlyOpts.context !== undefined) {
  if (!['start', 'turn', 'wait'].includes(argv[0]) || !CONTEXT_MODES.includes(earlyOpts.context))
    usageError('--context takes default or large on start, turn or wait');
  if (earlyOpts.context === 'large' && !supportsLegacyLargeContext(readAccounts()[account]?.kind, earlyOpts.model))
    usageError('--context large requires company TRAE GPT-6.2-Sol; start a default-context thread to switch models');
}
// Validate before lifecycle can append an event, including inherited turn owners.
const resTaskName = ({ name, role }) => {
  const suffix = role && role !== 'primary' ? `-${role}` : '';
  return suffix && name?.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
};
let queueCutoverIdentity;
if (process.connected) try { queueCutoverIdentity=JSON.parse(process.env.WORKER_QUEUE_SUCCESSOR); } catch {}
const stagedQueueSuccessor = !!queueCutoverIdentity;
delete process.env.WORKER_QUEUE_SUCCESSOR;
let tracker = null;
try {
  canonicalPathOptions(earlyOpts);
  if (earlyOpts['needs-res'] && earlyOpts.sandbox !== 'danger-full-access') {
    const args = parseRouteArgs(earlyOpts['route-args']);
    earlyOpts['task-dir'] ??= args ? routeFlag(args, 'task-dir') ?? undefined : undefined;
    if (earlyOpts['task-dir'] !== undefined) validateResTaskDir(earlyOpts['task-dir'], resTaskName(earlyOpts));
    for (const field of ['out', 'log']) {
      if (typeof earlyOpts[field] === 'string') earlyOpts[field] = checkedMaskPath(earlyOpts[field]);
    }
  }
  if (earlyOpts.owner !== undefined) earlyOpts.owner = resolveOwner(earlyOpts.owner);
  // An oversized source with a durable handoff claim is not a new turn.
  // Refuse before registering a worker or trying to settle the source again.
  if (argv[0] === 'turn' && !earlyOpts['force-large']
    && Object.hasOwn(savedLaunch(account ?? 'main', earlyOpts.thread)?.handoffClaims ?? {}, 'thread-too-large')) {
    console.log('reroute-skipped: oversized thread handoff already claimed; reconcile the prior attempt before replacement');
    process.exit(REROUTE_EXIT.stopped);
  }
  let routeArgs = []; try { routeArgs = JSON.parse(earlyOpts['route-args'] ?? '[]'); } catch {}
  let seat = {}; try { seat = JSON.parse(earlyOpts['routed-seat'] ?? '{}'); } catch {}
  if (earlyOpts['report-file'] !== undefined && typeof earlyOpts['report-file'] !== 'string') throw Error('--report-file needs a report path');
  earlyOpts.project ??= routeFlag(routeArgs, 'project') ?? seat.project ?? process.env.ORCHESTRATOR_PROJECT;
  if (argv[0] === 'start') {
    const start = await acquireWorkerStart({ project: earlyOpts.project, name: earlyOpts.name ?? earlyOpts.task,
      replace: !!earlyOpts.replace });
    process.once('exit', start.release);
    if (start.prior) console.error(start.prior.suggestion);
  }
  tracker = ['start', 'turn', 'wait'].includes(argv[0]) ? lifecycle({ owner: earlyOpts.owner, followerCommand: account === 'cursor' ? 'cursor' : argv[0],
    project: earlyOpts.project ?? null, task: earlyOpts.task ?? earlyOpts.name ?? null,
    name: earlyOpts.name ?? earlyOpts.thread ?? 'unnamed', thread: argv[0]==='turn' ? null : earlyOpts.thread ?? null,
    pendingThread:argv[0]==='turn' ? earlyOpts.thread ?? null : null,
    account: account ?? 'main', model: earlyOpts.model ?? null, effort: earlyOpts.effort ?? null,
    mayRun: argv[0] === 'wait' && typeof earlyOpts.thread === 'string',
    cwd: typeof earlyOpts.cwd === 'string' ? path.resolve(earlyOpts.cwd) : null,
    taskDir: typeof earlyOpts['task-dir'] === 'string' ? path.resolve(earlyOpts['task-dir']) : null,
    outFile: typeof earlyOpts.out === 'string' ? path.resolve(earlyOpts.out) : null,
    reportFile: earlyOpts['report-file'] ?? null,
    reportSince: argv[0] === 'wait' ? undefined : followerStartedAt,
    logFile: typeof earlyOpts.log === 'string' ? path.resolve(earlyOpts.log) : null }, {staged:stagedQueueSuccessor}) : null;
}
catch (e) { process.stderr.write(`codex-worker: ${e.message}\n`); process.exit(e.exitCode ?? 2); }
if (tracker) {
  const ancestors = [process.ppid];
  try {
    const parents = new Map(execFileSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 300 })
      .trim().split('\n').map(line => line.trim().split(/\s+/).map(Number)));
    for (let pid = process.ppid; ancestors.length < 32 && parents.get(pid) > 1;) {
      pid = parents.get(pid); if (ancestors.includes(pid)) break; ancestors.push(pid);
    }
  } catch {}
  tracker.set({ ancestorPids: ancestors });
}
// Exit also covers validation/RPC failures before report(). Never read a stale --out file.
let outcomeTurn = null, outcomeFinal = '', outcomeSkip = stagedQueueSuccessor, outcomeInput;
let awaitingQueueCutover = stagedQueueSuccessor, releaseQueueCutover, resumeQueueAfterCutover, queueCutoverAborted = false;
const queueCutover = stagedQueueSuccessor ? new Promise(resolve => {
  let timer, disconnected=false;
  releaseQueueCutover=()=>{clearInterval(timer);resolve();};
  const committed = message => {
    if (message?.kind!=='queue-source-committed' || queueCutoverAborted) return;
    awaitingQueueCutover=false;outcomeSkip=false;tracker?.activate();
    process.off('message',committed);process.off('disconnect',orphaned);releaseQueueCutover();
    resumeQueueAfterCutover?.();
  };
  const committedFromDisk = () => {
    const receipt=readQueueCutover(queueCutoverIdentity.owner,queueCutoverIdentity.id);
    if (receipt?.status==='committed') committed({kind:'queue-source-committed'});
    else if (receipt?.status==='rolled-back' || disconnected && (!receipt || receipt.status==='starting')) {
      clearInterval(timer);process.kill(process.pid,'SIGTERM');
    }
  };
  const orphaned = () => {disconnected=true;committedFromDisk();};
  process.on('message',committed);process.once('disconnect',orphaned);
  // The durable commit can precede a slow source cleanup or a lost IPC message.
  // Result publication must not depend on that acknowledgement arriving later.
  timer=setInterval(committedFromDisk,200);
}) : null;
if (stagedQueueSuccessor) for (const signal of ['SIGINT','SIGTERM','SIGHUP']) process.on(signal,()=>{
  queueCutoverAborted=true;releaseQueueCutover?.();
});
const recordOutcome = exit => {
  try {
    const state = tracker.metadata();
    const saved = state.thread ? inheritedLaunch(account ?? 'main', { thread: state.thread }) ?? {} : {};
    const options = { ...saved, ...earlyOpts };
    const args = parseRouteArgs(options['route-args']);
    const seat = options['routed-seat'] ? JSON.parse(options['routed-seat']) : {};
    const outcome = recordWorkerOutcome({ project: options.project ?? routeFlag(args ?? [], 'project') ?? seat.project,
      name: options.name ?? seat.name, category: args?.[0] ?? seat.category, role: options.role ?? seat.role,
      account: account ?? 'main', model: state.model, effort: state.effort, actualModel: state.actualModel,
      startedAt: followerStartedAt, command: argv[0], thread: state.thread, turn: outcomeTurn?.id ?? state.turn,
      exit, final: outcomeFinal, terminal: !!outcomeTurn, status: outcomeTurn?.status, error: outcomeTurn?.error,
      cumulativeInput: outcomeInput, reportStatus: tracker.terminal()?.reportStatus, reportReview: tracker.terminal()?.reportReview, skip: outcomeSkip || state.signal });
    if (outcome?.result === 'blocked-environment') {
      const receiptScope = { project: outcome.project, name: outcome.name, category: outcome.category, owner: tracker.owner,
        account: account ?? 'main', model: state.actualModel ?? state.model, thread: outcome.thread, turn: outcome.turn, reason: outcome.result };
      const ref = recordBrowserBlock(receiptScope);
      if (ref) process.stderr.write(`Browser capability exclusion: --exclude-lane ${receiptScope.account}:${modelId(receiptScope.model)} --exclude-reason ${ref}\n`);
    }
  } catch (e) { process.stderr.write(`auto-outcome: NOT RECORDED: ${e.message}\n`); }
};
if (tracker) process.on('exit', recordOutcome);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) if (tracker) process.once(signal, () => {
  tracker.signal(signal);
  if (!process.listenerCount(signal)) process.exit(signalExit(signal));
});
let foregroundAccountMissing = false;
if (account && account !== 'cursor' && !['note', 'ask', 'close-question'].includes(argv[0])) {
  const prof = readAccounts()[account] ?? (account === 'main' ? { home: path.join(os.homedir(), '.codex'), hub: 'ws://127.0.0.1:47321' } : null);
  if (!prof) {
    if (argv.includes('hub') && argv.includes('--foreground')) foregroundAccountMissing = true;
    else { process.stderr.write(`codex-worker: unknown account ${account} (codex-worker accounts; add one with account-add)\n`); process.exit(2); }
  } else { process.env.CODEX_HOME = prof.home; process.env.CODEX_HUB = prof.hub; }
}
const PROF = account ? readAccounts()[account] ?? null : null;
// TTADK web search: the account's provider points at a local proxy that adds Codex's hosted web_search tool to the
// requests (ttadk-search-proxy.mjs says why), so every TTADK worker can search, as on ChatGPT accounts (user,
// 2026-11-07). The proxy runs detached, like the hub; hub/start/turn/wait bring it up when it isn't running.
const searchUrl = proxyUrl;
const searchUp = (prof) => fetch(`${searchUrl(prof)}/__health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
const modelhubStatus = (prof) => fetch(`${proxyUrl(prof)}/__modelhub/status`, { signal: AbortSignal.timeout(2000) })
  .then(response => response.ok ? response.json() : null).catch(() => null);
const ensureSearchProxy = async (prof) => {
  if (!prof?.searchPort) return false;
  if (await searchUp(prof)) return true;
  if (prof.kind === 'modelhub') return false; // The supervised hub owns the proxy.
  spawn(process.execPath, proxyArgs(workerScript, prof),
    { detached: true, stdio: 'ignore', cwd: os.homedir() }).unref();
  for (let i = 0; i < 20; i++) { await new Promise((r) => setTimeout(r, 250)); if (await searchUp(prof)) return true; }
  return false;
};
const [cmd, ...rest] = argv;
const opts = { ...earlyOpts }; const pos = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === '--no-browser-preflight') opts['no-browser-preflight'] = true;
  else if (rest[i] === '--headless-playwright' || rest[i] === '--no-headless-playwright') opts[rest[i].slice(2)] = true;
  else if (rest[i] === '--wake') opts.wake = true;
  else if (rest[i] === '--force-large') opts['force-large'] = true;
  else if (rest[i] === '--needs-res') opts['needs-res'] = true;
  else if (rest[i] === '--background') opts.background = true;
  else if (['--no-auto-continue', '--no-auto-handoff', '--once', '--replace'].includes(rest[i])) opts[rest[i].slice(2)] = true;
  else if (rest[i] === '--require-model' && !['on', 'off'].includes(rest[i + 1])) opts['require-model'] = true;
  else if (rest[i].startsWith('--')) opts[rest[i].slice(2)] = rest[i + 1]?.startsWith('--') || rest[i + 1] === undefined ? true : rest[++i];
  else pos.push(rest[i]);
}
const REQUESTED_MODEL = typeof opts.model === 'string' ? opts.model : null;
// TRAE names its models in its own case (GPT-6.1-Sol); accept the router's lower-case ids too.
if (PROF?.kind === 'trae' && typeof opts.model === 'string') opts.model = PROF.modelIds?.[opts.model.toLowerCase()] ?? opts.model;
tracker?.set({ model: opts.model ?? null, requestedModel: REQUESTED_MODEL, effectiveModel: opts.model ?? null,
  actualModel: null, actualModelSource: null, delegatedModels: [] });
if (opts['needs-res'] && opts.sandbox === 'danger-full-access') {
  delete opts['needs-res'];
  console.log('The full-access worker uses res directly.');
}
if (opts['needs-res']) for (const field of ['task-dir', 'out', 'log']) opts[field] = earlyOpts[field];
try { canonicalPathOptions(opts); } catch (e) { process.stderr.write(`codex-worker: ${e.message}\n`); process.exit(2); }
if (['start', 'turn', 'wait'].includes(cmd)) {
  try { for (const file of [opts.log, opts.out].filter(value => typeof value === 'string')) assertMaskTarget(file); }
  catch (error) { console.error(`codex-worker: ${error.message}`); process.exit(2); }
}
const text = ['start', 'turn'].includes(cmd) ? canonicalBriefPrompt(pos.join(' '), opts.cwd) : pos.join(' ');
const freshReroute = cmd === 'start' && opts['reroute-hop-at'];
const preamble = freshReroute && typeof opts['reroute-preamble'] === 'string' ? opts['reroute-preamble'] : null;
const reportHowTo = opts['report-file'] && reportInstruction(opts['report-file'], opts['report-file'] === opts.out);
const turnPrompt = text;
const initialPrompt = [preamble, text].filter(Boolean).join('\n\n');
const announceSuccessor = thread => {
  if (freshReroute && process.connected) process.send({ kind: 'reroute-successor', thread }, () => {});
};
if (cmd === 'start') opts.brief ??= /^Read ([^\n]+?brief\.md) and follow it\./.exec(text)?.[1];
// Ordinary read-only workers deliver through --out; res workers have bounded writable roots.
if (cmd === 'start' && opts.sandbox === 'read-only' && !opts['needs-res'] && !opts['task-dir']) {
  const named = [...new Set((text.match(/\b(?:write|save|create|put|output)\b[^.\n]{0,60}?\b([\w./-]+\.(?:md|txt|json|csv|html))\b/gi) ?? [])
    .map(m => m.match(/([\w./-]+\.(?:md|txt|json|csv|html))\b$/i)?.[1]).filter(Boolean))].filter(f => !opts.out || path.basename(f) !== path.basename(String(opts.out)));
  if (named.length) process.stderr.write(`read-only-output: the prompt asks for ${named.join(', ')} but a read-only worker cannot write files; its final message goes to --out. Reword the brief or start with a writable sandbox.\n`);
}
const die = (msg, code = 2) => {
  if (tracker && !tracker.metadata().reason) tracker.set({ reason: msg });
  process.stderr.write(`codex-worker: ${msg}\n`); process.exit(code);
};
const largeThreadMessage = (thread, reason, settlement) => {
  const args = parseRouteArgs(opts['route-args']);
  const command = freshThreadRoute(args, path.dirname(workerScript));
  const line = `large-thread: ${thread ?? '<not created>'}: ${reason}; ` + (settlement.ok
    ? `start a fresh thread with a handoff brief. Route with the same arguments and --failure-kind infra:\n${command}${args ? '' : '\nNo saved --route-args: add the original route arguments to this command.'}\nUse --force-large only to bypass this guard.`
    : `old turn or wrapper is not settled (${settlement.reason}). Do not relaunch until it is reconciled.`);
  tracker?.result('needs-user', { thread: thread ?? null, settled: settlement.ok, mayRun: !settlement.ok, phase: 'thread-size', reason: 'thread-too-large', finalLine: line });
  return line;
};
const originalBrief = args => {
  const brief = opts.brief ?? routeFlag(args, 'brief');
  if (typeof brief === 'string') return brief;
  const dir = routeFlag(args, 'task-dir');
  if (typeof dir === 'string' && dir !== '<task dir>') return path.resolve(dir, 'brief.md');
  if (typeof opts['task-dir'] === 'string') return path.join(opts['task-dir'], 'brief.md');
  const output = [opts.log, opts.out].find(file => typeof file === 'string');
  return output ? path.resolve(path.dirname(output), 'brief.md') : null;
};
const largeThreadHandoff = async (thread, { turn, workStarted, allow = true, beforeRoute } = {}) => {
  const args = parseRouteArgs(opts['route-args']);
  if (!allow || !['start','turn','wait'].includes(cmd) || !args || opts['no-auto-handoff'] || opts['no-auto-continue'] || opts.background || routeFlag(args, 'background')
    || (opts.role ?? 'primary') !== 'primary' || routeFlag(args, 'signing')) return 9;
  const depth = Number(opts['auto-reroute-depth'] ?? routeFlag(args, 'auto-reroute-depth') ?? 0);
  if (!Number.isInteger(depth) || depth < 0) die('--auto-reroute-depth takes a whole number >= 0');
  const source = account ?? 'main';
  let brief = originalBrief(args);
  await beforeRoute?.();
  const from = { vendor: 'codex', account: source, model: (opts.model ?? '').toLowerCase(), effort: opts.effort ?? null,
    threadId: thread, turnId: turn ?? null, workStarted: workStarted ?? true };
  const prompt=text || (brief ? 'Read '+brief+' and follow it.' : 'Continue the original task.');
  brief=await automaticHandoffBrief({taskDir:queueDispatchTaskDir({taskDir:opts['task-dir']??routeFlag(args,'task-dir'),cwd:opts.cwd,name:opts.name}),
    cwd:opts.cwd,brief,out:opts.out,reportFile:opts['report-file'],name:opts.name,from,reason:'thread-too-large',prompt});
  return rerouteWorker({ args, depth, from, reason: 'thread-too-large', prompt,
    opts: { ...opts, brief, name: opts.name ?? routeFlag(args, 'name'), owner: tracker?.sessionId ?? opts.owner },
    claim: () => claimWorkerHandoff(source, thread, null, opts),
    onHandoff: successor => {
      outcomeSkip = true;
      tracker?.result('re-routed', { thread, ...successor, handoffBrief:brief, reason:'thread-too-large', phase:'thread-size', finalLine: 'thread-too-large, successor thread=' + successor.successorThread });
      tracker?.end(0);
    } });
};
const settleOversized = async (thread, terminalTurn) => {
  const source=account??'main';
  try {
    const settlement=await settleLargeThread({account:source,thread,hub:process.env.CODEX_HUB||'ws://127.0.0.1:47321',
      owner:tracker?.owner??opts.owner,self:tracker?.metadata(),terminalTurn,
      priorSettlement:thread?savedLaunch(source,thread)?.requestBufferSettlement:null});
    if(!settlement.ok)return settlement;
    const args=parseRouteArgs(opts['route-args'])??[];
    const held=heldTaskResources(args,opts.name);
    if(held)return {ok:false,reason:held};
    if(thread)recordRequestBufferSettlement(source,thread,settlement);
    return settlement;
  } catch { return {ok:false,reason:'terminal state or wrapper cleanup could not be verified'}; }
};
const guardedLargeThread = async reason => {
  const settlement=await settleOversized(opts.thread);
  let code = 9;
  if(settlement.ok) try { code = await largeThreadHandoff(opts.thread,{turn:settlement.turn}); }
  catch (e) { console.error('reroute-failed: ' + e.message);code=7; }
  if (!outcomeSkip) console.error('codex-worker: ' + largeThreadMessage(opts.thread,reason,settlement));
  process.exit(code);
};
if (cmd === 'turn' && opts.thread) {
  const hint = retirementHint(savedLaunch(account ?? 'main', opts.thread), Date.now(), null);
  if (hint) console.log(hint);
}
const contextPolicy = workerContextPolicy(PROF?.kind ?? 'chatgpt', opts.model ?? (PROF?.kind === 'modelhub' ? MODELHUB_MODEL : null));
const threadHome = PROF?.home ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
let compactBeforeTurn;
if (cmd === 'turn' && opts.thread && !opts['force-large']) {
  const exceededAt = readRequestBufferExceededAt(account ?? 'main', opts.thread);
  if (exceededAt != null) await guardedLargeThread(`provider request buffer exceeded on ${new Date(exceededAt).toISOString()}`);
  const size = await threadSize(threadHome, opts.thread);
  let limits;
  try { limits = sizeLimits(opts, process.env, size.contextWindow, contextPolicy); }
  catch (e) { die(e.message, 2); }
  if (size.bytes > limits.bytes) await guardedLargeThread(`${(size.bytes / 1024 / 1024).toFixed(2)} MiB rollout (limit ${limits.bytes / 1024 / 1024} MiB)`);
  if (size.inputTokens > limits.tokens)
    compactBeforeTurn = `${size.inputTokens} latest-request input tokens (limit ${limits.tokens})`;
}
try { if (opts.owner !== undefined) opts.owner = resolveOwner(opts.owner); }
catch (e) { die(e.message, e.exitCode ?? 2); }
if (!cmd) die('usage: codex-worker [--account NAME] hub|start|turn|wait|steer|interrupt|status|list|quota|usage|reset-credits|reset-credit-use|accounts|account-add ...');
if (cmd === 'note' || cmd === 'ask') {
  try {
    process.exit(await runWorkerTalkback({ cmd, opts, text, account, cwd: process.cwd(),
      output: (line) => new Promise((resolve, reject) => process.stdout.write(line + '\n', (e) => e ? reject(e) : resolve())),
      report: (line) => process.stderr.write(line + '\n'),
      awaitCommand: (metadata, id) => `RULES_SHARED=${shellQuote(path.resolve(rulesShared()))} ${shellQuote(process.execPath)} ${shellQuote(workerScript)} --account ${metadata.account} ask --thread ${metadata.thread} --await ${id}` }));
  } catch (e) { die(e.message, e.exitCode ?? 1); }
}
if (cmd === 'ack') {
  if (!validWorkerIdentifier(opts.note) || text.trim()) die('ack needs --note <note-id> and --owner <session-id> (or ORCHESTRATOR_OWNER)');
  try { acknowledgeNote(resolveOwner(opts.owner),opts.note); console.log(`acknowledged note ${opts.note}`); process.exit(0); }
  catch (error) { die(error.message,error.exitCode??2); }
}
if (cmd === 'close-question') {
  try {
    const owner = resolveOwner(opts.owner);
    if (!validOwner(owner) || pos.length || !validWorkerIdentifier(opts.question)
      || typeof opts.reason !== 'string' || !opts.reason.trim())
      die('close-question needs --question <id> --reason <text> and --owner <session-id> (or ORCHESTRATOR_OWNER)');
    const matches = readEventHistory().filter(row => row.event === 'question' && row.owner === owner
      && row.questionId === opts.question && (!account || row.account === account));
    if (!matches.length) die('no such question for this launching owner');
    if (matches.length !== 1) die('question ID is ambiguous for this owner; specify --account or check the ID');
    const item = closeWorkerQuestion(matches[0], opts.reason);
    console.log(`closed question ${opts.question} (item ${item})`);
    process.exit(0);
  } catch (e) { die(e.message, e.exitCode ?? 2); }
}
if (cmd === 'reply') {
  if (!opts.thread || !text.trim()) die('reply needs --thread and text');
  try {
    if (opts.question !== undefined && !validOwner(opts.question)) die('--question needs a public question ID');
    const metadata = workerContext(account ?? 'main', opts.thread, true);
    const owner = resolveOwner(opts.owner) ?? metadata?.owner;
    if (metadata && owner !== metadata.owner) die('reply belongs to a different launching owner');
    const answer = answerQuestion({ owner, account: account ?? 'main', thread: opts.thread, questionId: opts.question, text });
    if (answer) { console.log(`answered question ${answer.questionId}`); process.exit(0); }
    if (account && !readAccounts()[account] && account !== 'main') die(`unknown account ${account}`);
    console.log('no open question; falling back to steer');
  } catch (e) { die(e.message, 1); }
}
if (cmd === 'rules-push') {
  if (opts.all && opts.owner !== undefined) die('rules-push takes --owner or --all');
  try {
    const owner = opts.all ? null : resolveOwner(opts.owner);
    if (!opts.all && !validOwner(owner)) die('rules-push needs --owner <session-id> (or ORCHESTRATOR_OWNER) or --all');
    const lines = await pushWorkerRules({ owner });
    if (lines.length) await new Promise((resolve, reject) =>
      process.stdout.write(lines.join('\n') + '\n', error => error ? reject(error) : resolve()));
    process.exit(lines.some(line => line.startsWith('NOT DELIVERED')) ? 1 : 0);
  } catch (e) { die(e.message, 1); }
} else if (cmd === 'retire') {
  try {
    if (opts.thread !== undefined && opts.run !== undefined) die('retire takes --thread or --run, not both');
    if (opts.run !== undefined ? !validWorkerIdentifier(opts.run) : !validWorkerIdentifier(opts.thread)) die('retire needs --thread <public thread-id> or --run <run-id>');
    if (opts.reason !== undefined && (typeof opts.reason !== 'string' || !opts.reason.trim())) die('--reason needs text');
    const owner = resolveOwner(opts.owner);
    if (!validOwner(owner)) die('retire needs the launching session (--owner <session-id> or ORCHESTRATOR_OWNER)');
    const events = reconcileTurnEvents(readEvents());
    const candidates = opts.run !== undefined ? [...workerRunStates(events.filter(row => row.owner === owner)).values()].map(state => state.row) : trackedWorkers(events, owner);
    const row = candidates.find(row => row.account === (account ?? 'main') && (opts.run !== undefined ? row.runId === opts.run : row.thread === opts.thread));
    if (!row) die('no tracked worker for this launching owner/account/thread');
    if (opts.run !== undefined && !processWorker(row)) die('retire --run is only for tracked exec followers; use --thread');
    const context = validWorkerIdentifier(row.thread) ? workerContext(row.account, row.thread, true) : null;
    if (context?.owner && context.owner !== owner) die('retire belongs to a different launching owner');
    if (opts.run !== undefined && row.pidIdentity) {
      const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
      const waitGone = async (identity, timeout) => {
        const until = Date.now() + timeout;
        while (sameProcessIdentity(identity)) {
          if (Date.now() >= until) return false;
          await pause(50);
        }
        return true;
      };
      const target = row.pidIdentity;
      if (processAlive(row.pid) && !sameProcessIdentity(target)) die('retire refused: tracked PID identity no longer belongs to this run');
      const child = row.childPgid === row.childPid ? row.childIdentity : null;
      if (child && processAlive(child.pid) && !sameProcessIdentity(child)) die('retire refused: tracked child identity no longer belongs to this run');
      const actions = [];
      const signal = (identity, group, kind) => {
        if (!identity || !sameProcessIdentity(identity)) return;
        try { process.kill(group ? -identity.pid : identity.pid, kind); actions.push(`${kind.slice(3)} pid=${identity.pid} name=${identity.name}`); } catch {}
      };
      signal(child, true, 'SIGTERM'); signal(target, false, 'SIGTERM');
      await Promise.all([waitGone(target, 750), waitGone(child, 750)]);
      signal(child, true, 'SIGKILL');
      // The child's exit wakes the follower to write its terminal event. Give
      // it time to finish that transaction before escalating against it too.
      const [followerGone, childGone] = await Promise.all([waitGone(target, 1000), waitGone(child, 1000)]);
      if (!childGone) die('retire refused: tracked child did not exit after bounded cleanup');
      if (!followerGone) {
        signal(target, false, 'SIGKILL');
        if (!await waitGone(target, 1000)) die('retire refused: tracked follower did not exit after bounded cleanup');
      }
      const latest = [...workerRunStates(readEvents()).values()].map(state => state.row)
        .find(current => current.owner === owner && current.account === row.account && current.runId === row.runId);
      if ((latest ?? row).event !== 'retired') retireWorker(latest ?? row, opts.reason ?? 'finished exec follower terminated');
      console.log(`retired account=${row.account} run=${row.runId}; ${actions.length ? actions.join('; ') : 'tracked process already exited'}; tracking cleared`);
      process.exit(0);
    }
    const state = validWorkerIdentifier(row.thread) ? await runningWorker(row, { claudeWorkers: activeClaudeWorkers })
      : { running: followerAlive(row) ? null : false, reason: 'invalid thread; follower exited' };
    if (state.running === true) die(`retire refused: a turn is running (${state.turn ?? 'follower'})`);
    if (state.running === null && followerAlive(row)) die('retire refused: live follower; hub status unconfirmed');
    retireWorker(row, opts.reason ?? state.reason);
    console.log(`retired account=${row.account} ${opts.run !== undefined ? 'run=' + row.runId : 'thread=' + row.thread} (${opts.reason ?? state.reason})`);
    process.exit(0);
  } catch (e) { die(e.message, e.exitCode ?? 1); }
} else if (['watch', 'mine', 'dispose'].includes(cmd)) {
  let owner;
  try { owner = resolveOwner(opts.owner); } catch (e) { die(e.message, e.exitCode ?? 2); }
  if (!validOwner(owner)) die(`${cmd} needs --owner <session-id> (or ORCHESTRATOR_OWNER)`);
  if (cmd === 'dispose') {
    const bulk = opts.task !== undefined;
    if (bulk ? pos.length || !opts.project : pos.length !== 1 || opts.project)
      usageError('dispose needs one item id or --task NAME --project SLUG; find IDs with codex-worker mine');
    try {
      const result = bulk ? disposeWorkerTask(opts.project, opts.task, opts, { owner }) : disposeWorkerItem(owner, pos[0], opts);
      if (!bulk) acknowledgeDisposedResult(result);
      console.log(JSON.stringify(result));
    }
    catch (error) { die(error.message); }
    process.exit(0);
  }
  if (cmd === 'watch') {
    const debounceSec = opts['debounce-sec'] === undefined ? 45 : typeof opts['debounce-sec'] === 'string' ? Number(opts['debounce-sec']) : NaN;
    let lastVersion, lastLoadSample;
    const rulesPoll = async () => {
      try {
        const digest = loadDigest();
        let loadSample;
        try {
          const sample = readLoadWatch(rulesShared());
          if (freshLoadWatch(sample, Date.now()) && sample.offenders.some(row => row.owner === owner && row.turn && row.reason !== 'orphan')) loadSample = sample.at;
        } catch { /* An unavailable watchdog must not block the normal digest. */ }
        if (digest.version === lastVersion && loadSample === lastLoadSample) return;
        const lines = await pushWorkerRules({ owner, digest });
        lastVersion = digest.version;
        lastLoadSample = loadSample;
        for (const line of lines) console.log(line);
      } catch { console.error('NOT DELIVERED worker rules (digest or tracking state unavailable)'); }
    };
    try { process.exit(await watch(owner, undefined, { debounceSec, once:opts.once===true, rulesPoll, cutoverPoll:async()=>{
      await reconcileQueueCutovers(owner);
      flushQueueChoiceEvents(owner);
    } })); } catch (e) { die(e.message, 1); }
  }
  await reconcileQueueCutovers(owner);
  flushQueueChoiceEvents(owner);
  const events = reconcileTurnEvents(readEvents()), current = inbox(events, owner, readAck(owner));
  const retired = retiredWorkers(events.filter(row => row.owner === owner));
  const visible = row => opts.all || !retired.has(workerKey(row));
  const items = await readWorkerItems({ owner });
  const open = new Map(current.questions.map(row => [row.dispositionId, row]));
  for (const row of items) {
    const question = open.get(row.id);
    console.log(`${workerItemLine(row)}${question ? `\n  ${eventLine(question)}` : ''}`);
  }
  if (items.length) console.log(`Disposition: codex-worker dispose <item-id> --owner ${owner} --as landed --sha <sha> | --as sent-back|cancelled|handed-off [--reason TEXT]\n  Park: --as parked --reason TEXT --next "Concrete follow-up" (omit --next only if the linked board task is done/parked with a note)`);
  for (const row of current.unresolved) console.log(`unresolved owner ${row.ownerOriginal}: ${row.ownerResolution} (${row.ownerMatches?.join(', ')||'no full owner in events'}) event=${row.id}`);
  for (const row of current.pending.filter(row => visible(row) && !row.dispositionId)) console.log(eventLine(row));
  const pendingIds = new Set(current.pending.map((row) => row.id));
  for (const row of current.questions.filter(visible)) if (!row.dispositionId && !pendingIds.has(row.id)) console.log(eventLine(row));
  if (opts.all) for (const row of retired.values()) console.log(`${row.name}\tretired\tthread=${row.thread} account=${row.account} owner=${row.owner} reason=${row.reason ?? '-'}`);
  // Only query already-known threads; never start a hub or a replacement from mine.
  let rulesVersion, claude;
  try { rulesVersion = loadDigest().version; } catch {}
  for (const row of current.running) {
    let status = 'unknown', observed = null;
    if (row.followerCommand === 'claude') {
      try { claude ??= activeClaudeWorkers(); if (!(await claude).has(row.thread)) continue; status = 'running (Claude)'; }
      catch { status = 'unknown (Claude status unavailable)'; }
    } else if (['exec', 'cursor'].includes(row.followerCommand) || !row.thread) {
      status = followerAlive(row) ? 'running' : row.followerCommand === 'cursor' ? 'failed (Cursor follower exited)' : 'failed (exec follower exited)';
    } else if (row.thread) {
      try {
        const output = execFileSync(process.execPath, [...process.execArgv, workerScript, '--account', row.account,
          'status', '--thread', row.thread], { encoding: 'utf8', timeout: Number(process.env.MINE_STATUS_TIMEOUT_MS ?? 15000), stdio: ['ignore', 'pipe', 'ignore'] });
        observed = JSON.parse(output.trim()); status = observed.last?.status ?? 'unknown';
        if (observed.last && ['completed', 'failed', 'interrupted'].includes(status) && (!row.turn || observed.last.id === row.turn)) appendEvent({ ...row, event: 'observed', mayRun: false,
          turn: observed.last.id, status, stale: false, finalLine: `hub confirms ${status}; read the result or reattach with wait` });
        else if (row.turn && observed.last?.id !== row.turn && followerAlive(row)) status = 'running (follower alive; persisted turn differs)';
      } catch {
        // A slow hub read (long threads on a large history) is not "unknown" while this worker's follower is alive.
        try { if (Number.isSafeInteger(row.pid) && row.pid > 0) { process.kill(row.pid, 0); status = 'running (follower alive; hub read slow)'; } } catch {}
      }
    }
    const startedAt = events.find(event => event.runId === row.runId && event.event === 'running')?.t ?? row.t;
    console.log(`${row.name}\t${status === 'inProgress' ? 'running (hub)' : status}${row.stale && status === 'unknown' ? ' (stale follower; hub status unconfirmed)' : ''}\t${row.outFile ?? '-'}\tthread=${row.followerCommand === 'exec' ? 'exec' : row.thread ?? '-'} account=${row.account} model=${row.model ?? '?'} effort=${row.effort ?? '?'} project=${row.project ?? '?'} task=${row.task ?? row.name ?? '?'} owner=${row.owner} started=${new Date(startedAt).toISOString()} ${workerRulesLabel(row, rulesVersion)}`);
  }
  if (current.running.some(row => row.stale)) console.log(`hint: retire finished stale followers with codex-worker retire --thread <id> --account <account> --owner ${owner}`);
  process.exit(0);
}
if ((cmd === 'start' || cmd === 'turn') && typeof opts.effort !== 'string') die(`${cmd} needs --effort (the catalog default may be low)`);
const STALL_MIN = opts['stall-min'] === undefined ? 30 : Number(opts['stall-min']);
// Connect/initialize/thread and turn start normally take seconds; five minutes covers a loaded host (T89 hung here for 7 h).
const SETUP_MAX_SEC = Number(process.env.CODEX_WORKER_SETUP_MAX_SEC ?? 300);
if (!Number.isFinite(STALL_MIN) || STALL_MIN < 0) die('--stall-min takes a number >= 0');
const CONTROL_SEC = Number(opts['interrupt-timeout-sec'] ?? 30);
if (!Number.isFinite(CONTROL_SEC) || CONTROL_SEC <= 0) die('--interrupt-timeout-sec takes a positive number');
if (cmd === 'start' && typeof opts.sandbox !== 'string') die('start needs --sandbox (read-only | workspace-write | danger-full-access; never wider than the orchestrator)');
const SANDBOX_POLICY = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' };
if (opts.sandbox !== undefined && !SANDBOX_POLICY[opts.sandbox]) die(`unknown --sandbox ${opts.sandbox}`);
if (opts.network === true) opts.network = 'on';
if (opts.network !== undefined && !['on', 'off'].includes(opts.network)) die('--network takes on or off');
if (opts.network !== undefined && !['workspace-write','read-only','danger-full-access'].includes(opts.sandbox)) die('--network needs an explicit sandbox');
if(opts.network==='off'&&opts.sandbox==='danger-full-access') die('Network off requires a read-only or workspace-write sandbox');
// Optimistic-launch patience (addendum, 2026-11-13 night): route.mjs passes the deadline it computed from the faster
// account's reset and the alternative to take. Positive drain can trigger an early handoff; elapsed patience also
// expires for flat/unknown queues, independently of notifications, after confirming no-progress cancellation.
const PATIENCE_MIN = opts['queue-patience-min'] === undefined ? null : Number(opts['queue-patience-min']);
if (PATIENCE_MIN != null && (!Number.isFinite(PATIENCE_MIN) || PATIENCE_MIN <= 0)) die('--queue-patience-min takes a positive number of minutes');
const QUEUE_ALT = typeof opts.alt === 'string' ? opts.alt : null;
if (opts['queue-alternative'] !== undefined) {
  try {
    const alternative = JSON.parse(opts['queue-alternative']);
    if (!alternative || typeof alternative !== 'object' || Array.isArray(alternative)) throw Error('not an object');
    parseRouteArgs(JSON.stringify(alternative.routeArgs));
    opts.queueAlternative = alternative;
  } catch { die('--queue-alternative needs an object with routing argv in routeArgs'); }
}
const QUEUE_ALT_START_MIN = opts['queue-alt-start-min'] === undefined ? null : Number(opts['queue-alt-start-min']);
if (QUEUE_ALT_START_MIN != null && (!Number.isFinite(QUEUE_ALT_START_MIN) || QUEUE_ALT_START_MIN < 0)) die('--queue-alt-start-min takes a number >= 0');
let ROUTE_ARGS;
try { ROUTE_ARGS = parseRouteArgs(opts['route-args']); } catch (e) { die(e.message); }
if (PATIENCE_MIN != null && !ROUTE_ARGS) die('--queue-patience-min requires --route-args for a dispatchable replacement');
let routedMetadata;try {routedMetadata=opts['routed-seat']?JSON.parse(opts['routed-seat']):undefined;} catch {die('--routed-seat needs JSON');}
const projectWorkerInstructions = (digest) => [workerInstructions(digest, {
  project: opts.project ?? (ROUTE_ARGS && routeFlag(ROUTE_ARGS, 'project')) ?? routedMetadata?.project,
}), workerResultInstructions, kitSuitePreamble, reportHowTo].filter(Boolean).join('\n');
const auditStart = (model=opts.model,sandbox=opts.sandbox,continued) => {
  try {return auditLaunch({ name: opts.name??continued?.name, continuation:continued?.thread, reviewTransportRetry: continued?.transportRetry, project:opts.project??(ROUTE_ARGS&&routeFlag(ROUTE_ARGS,'project'))??undefined,
    account:account??'main',model,effort:opts.effort,sandbox,userOK:opts['user-ok'],role:opts.role,seat:routedMetadata,
    cwd:opts.cwd,taskDir:opts['task-dir'],routeArgs:ROUTE_ARGS,owner:opts.owner});}
  catch(e) {die(e.message,e.exitCode??1);}
};
const recordMissingModel = (model, thread, turn) => {
  const name = account ?? 'main';
  const row = recordModelNotFound({ account: name, model, source: {
    name: opts.name, project: opts.project, thread, turn,
    routeId: cmd !== 'note-failure' ? routedMetadata?.routeId ?? launchDecision?.routeId : undefined,
    role: opts.role ?? routedMetadata?.role ?? 'primary',
  } });
  console.log(`model-not-found: ${name}/${row.modelId}; routing skips this pair until ${new Date(row.until).toISOString()}`);
};
const recordModelAccess = (model) => {
  const at = Date.now();
  let reset = null;
  try {
    const cache = JSON.parse(fs.readFileSync(process.env.QUOTA_CACHE || path.join(rulesShared(), 'quota.json'), 'utf8'));
    const quota = cache.codexAccounts?.find(a => a.name === account)?.quota;
    if (quota?.sampledAt <= at && at - quota.sampledAt <= 1800000)
      reset = normalizeTraeDaily(quota.daily)[modelId(model)]?.resetsAt;
  } catch {} // Public quota metadata is optional; otherwise use the provider UTC reset.
  const paused = noteModelAccessFailure(PROF.home, model, at, reset);
  if (paused) console.log(modelAccessHint(paused));
};
const checkModelAccessAdmission = (model) => {
  if (PROF?.kind !== 'trae' || !model) return;
  const paused = readModelPauses(PROF.home)[modelId(model)];
  if (paused?.kind === 'model-access') die(`${modelAccessHint(paused)}; re-route to a healthy lane`, 1);
};
const checkNewThreadAdmission = () => {
  try { assertExclusiveNewThread({ account: account ?? 'main', profiles: { [account ?? 'main']: PROF },
    shared: rulesShared(), name: opts.name }); }
  catch (error) { die(error.message, error.exitCode ?? 1); }
};
const talkbackContext = (thread) => {
  const state = tracker.metadata();
  const prior = workerContext(account ?? 'main', thread, true);
  const metadata = { account: account ?? 'main', thread, owner: tracker.owner, name: opts.name ?? prior?.name ?? state.name,
    project: opts.project ?? prior?.project ?? state.project, task: opts.task ?? prior?.task ?? state.task,
    runId: state.runId, pid: state.pid, model: state.model, effort: state.effort, turn: state.turn ?? null,
    reportFile: state.reportFile, reportSince: state.reportSince,
    cwd: path.resolve(opts.cwd ?? prior?.cwd ?? process.cwd()), startedAt: followerStartedAt,
    taskDir: opts['task-dir'] ?? prior?.taskDir ?? state.taskDir ?? (opts.log || opts.out ? path.dirname(opts.log || opts.out) : null),
    maskAuditStartedAt: maskAudit?.startedAt ?? followerStartedAt };
  tracker.set({ cwd: metadata.cwd, taskDir: metadata.taskDir });
  const file = saveWorkerContext(metadata);
  const env = { ...sharedCliEnv, CODEX_WORKER_THREAD: thread, CODEX_WORKER_ACCOUNT: metadata.account,
    CODEX_WORKER_OWNER: metadata.owner ?? '', CODEX_WORKER_NAME: String(metadata.name), CODEX_WORKER_TASK_DIR: metadata.taskDir ?? '', RULES_SHARED: path.dirname(path.dirname(path.dirname(file))) };
  return { metadata, config: { shell_environment_policy: { set: env } }, instructions:
    `Worker talkback identity: thread=${thread} account=${metadata.account} owner=${metadata.owner ?? 'unknown'}. Public context: ${file}.\n`
    // Runtime thread IDs disambiguate bare commands when launcher env is ignored;
    // explicit commands also work on runtimes that expose no thread discriminator.
    + 'Bare note/ask use CODEX_THREAD_ID or TRAECLI_THREAD_ID if launcher environment is missing; otherwise cwd discovery requires exactly one running match. Use the current account below even if a previous attempt used a different account. If identity is ambiguous or missing, use the explicit commands below, never another worker\'s identity.\n'
    + `To send the orchestrator a note without stopping (kinds: risk, scope, progress, info):\nRULES_SHARED=${shellQuote(env.RULES_SHARED)} ${shellQuote(process.execPath)} ${shellQuote(workerScript)} --account ${metadata.account} note --thread ${thread} --kind info "<text>"\n`
    + `To ask the orchestrator and wait for the answer (exit 3 = timeout, proceed with default; exit 4 = timeout without default):\nRULES_SHARED=${shellQuote(env.RULES_SHARED)} ${shellQuote(process.execPath)} ${shellQuote(workerScript)} --account ${metadata.account} ask --thread ${thread} --timeout-min 20 --default "<what you will do if nobody answers>" "<question>"\n`
    + 'In read-only/workspace-write, denied shared writes are relayed through your command output without widening the sandbox. If ask exits 6, run the exact ask --await <id> command printed on stderr; it only reads, preserves the original question/default/deadline and does not ask again.\n'
    + 'Use ask only for a decision the brief does not settle that changes your next action; state --default. Use note only for a risk, a scope change, a decision you made, a landed commit, or a finding that changes someone else\'s work, never routine progress, tool hiccups (probe timeouts, missing metadata) or status. Info/progress notes are delivered on the next natural wake; risk/scope notes and asks wake. Use note --wake only when it changes someone else\'s work now. A blocker needing the user still ends the turn BLOCKED.' };
};
// Check metadata only: --out is a final-message destination, sometimes also mistakenly
// named as a worker deliverable. Never inspect the contents to decide whether it changed.
let outBaseline;
const outputStat = () => { try { const s = fs.lstatSync(path.resolve(opts.out)); return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':'); } catch { return null; } };
const markOutputStart = () => { if (opts.out) outBaseline = outputStat(); };
const launchDecision = cmd === 'start' && account !== 'cursor' ? auditStart() : null;
const claimTaskDispatch = async (args,category=args?.[0]) => {
  let inherited;try { inherited=queueCutoverIdentity?.dispatchReceipt
    ??JSON.parse(process.env.WORKER_TASK_DISPATCH??'null'); } catch {}
  const dispatch=await waitQueueDispatch({owner:opts.owner??tracker?.metadata().owner,project:opts.project??routeFlag(args??[],'project'),
    taskDir:opts['task-dir']??routeFlag(args??[],'task-dir'),cwd:opts.cwd,name:opts.name,
    role:opts.role,category:category??args?.[0]},{inherited,print:line=>{
      // A queued resume is a waiting process, not another follower of the live
      // source turn. Keep interrupt/mine attached to the predecessor until exit.
      if(line.startsWith('task dispatch is already claimed;'))tracker?.update({thread:null,
        pendingThread:opts.thread??null,phase:'task-dispatch-wait'});
      console.log(line);
    }});
  tracker?.update({thread:opts.thread??null,pendingThread:null,phase:'setup'});
  opts.queueDispatchReceipt=dispatch.receipt;
  process.env.WORKER_TASK_DISPATCH=JSON.stringify(dispatch.receipt);
  return dispatch;
};
if (account === 'cursor' && cmd !== 'note-failure') {
  if (cmd === 'interrupt') {
    const owner = resolveOwner(opts.owner);
    if (!validOwner(owner)) die('Cursor interrupt needs the launching owner');
    const row = trackedWorkers(readEvents(), owner).find(row => row.account === account && row.thread === opts.thread);
    if (!row || row.followerCommand !== 'cursor' || row.settled || !sameProcessIdentity(row.pidIdentity))
      die('No live Cursor follower belongs to this owner and chat', 1);
    process.kill(row.pid, 'SIGTERM');
    const until = Date.now() + CONTROL_SEC * 1000;
    while (sameProcessIdentity(row.pidIdentity) && Date.now() < until)
      await new Promise(resolve => setTimeout(resolve, 50));
    const reaped = processTurnReaped('cursor', 'oneshot', row.runId);
    if (sameProcessIdentity(row.pidIdentity) || (reaped ?? !(row.childPgid && processAlive(-row.childPgid))) === false)
      die('Cursor turn cleanup is unverified', 1);
    console.log(`Cancelled Cursor chat ${opts.thread}`);
    process.exit(0);
  }
  if (!['start', 'turn'].includes(cmd)) die('Cursor supports start, turn (resume), and interrupt. Use mine for status.');
  const flags = Object.fromEntries(['needs-steering', 'needs-res', 'needs-device', 'needs-cli', 'security', 'adversarial', 'signing',
    'device-lease', 'browser-origins', 'computer-use-apps', 'shared-lock', 'network', 'impact', 'needs-git-write']
    .map(flag => [flag, opts[flag] ?? (ROUTE_ARGS ? routeFlag(ROUTE_ARGS, flag) ?? undefined : undefined)]));
  const category = ROUTE_ARGS?.[0] ?? routedMetadata?.category;
  const tier = routedMetadata?.tier;
  if (routedMetadata?.needsGitWrite === true || needsGitWrite(category, flags)) die(CURSOR_GIT_WRITE_UNAVAILABLE);
  if (!cursorScope(category, flags, opts.sandbox) || opts.sandbox === 'danger-full-access' || !CURSOR_EFFORTS.includes(opts.effort)
    || !cursorModelAllowed(tier, opts.model) || !opts.cwd || !opts.log || !opts.out || opts.log === opts.out || opts.out === opts.brief || !initialPrompt)
    die('Cursor launch needs a supported routed one-shot tuple, cwd, separate log and output files, and a prompt');
  const previous = cmd === 'turn' ? savedLaunch(account, opts.thread) : null;
  const owner = tracker.owner;
  if (!validOwner(owner)) die('Cursor launch needs the launching owner');
  if (cmd === 'turn' && (!previous || previous.defaults.owner !== owner
    || ['cwd', 'sandbox', 'model', 'effort'].some(key => previous.defaults[key] !== opts[key])))
    die('Cursor resume requires the original owner, workspace, model, effort and sandbox');
  const depth = Number(opts['auto-reroute-depth'] ?? 0);
  if (!Number.isInteger(depth) || depth < 0) die('--auto-reroute-depth takes a whole number >= 0');
  const digest = loadDigest();
  tracker.set({ rulesVersion: digest.version, routeArgs: ROUTE_ARGS, rerouteDepth: depth });
  tracker.warning();
  let profile;
  try { profile = cursorProfile(rulesShared()); }
  catch { /* An invalid installation cannot prove admission. */ }
  if (!profile) die('BLOCKED: Cursor company CLI installation is unavailable.\nWORKER-RESULT: blocked-environment', 1);
  auditStart(opts.model, opts.sandbox, previous ? { thread: opts.thread, name: previous.defaults.name } : undefined);
  const runId = tracker.metadata().runId;
  let claim, result;
  try { process.once('exit',(await claimTaskDispatch(ROUTE_ARGS,category)).release); }
  catch(error) { die(error.message,error.exitCode??7); }
  try {
    claim = claimCursor(profile, runId, opts.thread, [opts.log, opts.out]);
  } catch (error) {
    tracker.set({ settled: true });
    die(`Cursor admission unavailable: ${error.message}\nWORKER-RESULT: blocked-environment`, 1);
  }
  const paths = [opts.log, opts.out];
  const maskAudit = captureMaskAudit({ cwd: opts.cwd, paths, taskDirectory: path.dirname(opts.log) });
  try {
    result = await runCursor({ bin: profile.bin, opts, tracker, claim, runId, stallMin: STALL_MIN,
      prompt: [projectWorkerInstructions(digest),
        'This is an unattended one-shot turn. Work only in the named workspace. Use the final response for the result.',
        opts.sandbox === 'read-only' ? 'Read-only task. Make no edits.' : null, initialPrompt,
        reviewSeat({ category, role: opts.role, name: opts.name }) ? reviewInstructions : null].filter(Boolean).join('\n\n'),
      onAccepted: stagedQueueSuccessor ? thread => {
        process.send({kind:'reroute-successor',thread,turn:runId,worker:tracker.metadata()},()=>{});
      } : undefined,
      beforePublish: stagedQueueSuccessor ? async ({success}) => {
        if (!success) return false;
        await queueCutover;return !queueCutoverAborted;
      } : undefined,
      onThread: (thread, actualModel) => {
        saveLaunch(account, thread, opts, owner, { rulesVersion: digest.version });
        tracker.update({ thread, turn: runId, actualModel });
        announceSuccessor(thread);
        console.log(`thread=${thread} account=${account} model=${actualModel ?? opts.model} effort=${opts.effort}`);
      } });
  } catch (error) {
    console.error(`Cursor follower failed: ${error.code ?? 'runtime error'}`);
    process.exitCode = 1;
  } finally {
    claim.finish(result?.failure === 'quota');
    finishMaskAudit(maskAudit, { paths, warn: console.error,
      note: message => appendNote(tracker.metadata(), 'risk', message) });
  }
  if (!result) process.exit(1);
  if (queueCutoverAborted) { outcomeSkip=true;tracker.end(143);process.exit(143); }
  if (result.exit===0 && awaitingQueueCutover) await queueCutover;
  const missingModel = result.status === 'failed' && result.cleanupConfirmed && !result.observedWork
    && result.failure === MODEL_NOT_FOUND;
  if (missingModel) {
    try { recordMissingModel(opts.model, result.thread, runId); }
    catch { console.error('model-not-found: could not persist the cooldown or history'); }
    outcomeSkip = true;
    if (awaitingQueueCutover) { tracker.end(result.exit);process.exit(result.exit); }
    const code = await rerouteWorker({ args: ROUTE_ARGS, depth, from: { account, model: opts.model, effort: opts.effort,
      threadId: result.thread, turnId: runId, workStarted: false }, sourceKind: 'cursor', reason: MODEL_NOT_FOUND,
      prompt: text, opts, onHandoff: () => {
        tracker.result('re-routed', { settled: true, mayRun: false, reason: MODEL_NOT_FOUND });
        tracker.end(0);
      } });
    tracker.result('needs-user', { settled: true, mayRun: false, reason: MODEL_NOT_FOUND });
    process.exit(code);
  }
  if (awaitingQueueCutover && result.exit!==0) { outcomeSkip=true;tracker.end(result.exit);process.exit(result.exit); }
  outcomeFinal = result.final;
  outcomeTurn = { id: runId, status: result.status, error: result.exit ? result.failure : null };
  tracker.result(result.status === 'completed' ? 'finished' : result.status, {
    settled: result.cleanupConfirmed, mayRun: !result.cleanupConfirmed, finalLine: result.final.split('\n')[0],
    ...(result.status === 'completed' && reviewSeat({ category, role: opts.role, name: opts.name }) ? { reportReview: parseReviewVerdict(result.final) } : {}),
  });
  tracker.end(result.exit);
  recordOutcome(result.exit);
  outcomeSkip = true;
  if (result.failure === 'policy') appendPolicyBlock(rulesLog(), policyBlockRecord({ account, model: opts.model, error: 'cyberPolicy' }));
  if (result.exit) console.error(result.final);
  const cursorSize = cmd === 'turn' && result.failure === 'thread-too-large';
  if (result.status === 'failed' && result.cleanupConfirmed
    && (result.failure === 'quota' || result.failure === 'infra' && !result.observedWork
      || cursorSize && !opts['no-auto-handoff'] && !opts.background && !routeFlag(ROUTE_ARGS ?? [], 'background')
        && !routeFlag(ROUTE_ARGS ?? [], 'signing') && (opts.role ?? 'primary') === 'primary')) {
    const reason = cursorSize ? 'thread-too-large'
      : result.failure === 'quota' && result.thread ? 'cursor-quota-exhausted'
      : result.failure === 'quota' ? 'cursor-quota-before-work' : 'cursor-unavailable';
    process.exit(await rerouteWorker({ args: ROUTE_ARGS, depth, from: { account, model: opts.model, effort: opts.effort,
      threadId: result.thread, turnId: runId, workStarted: result.observedWork }, sourceKind: 'cursor', reason, prompt: text, opts }));
  }
  process.exit(result.exit);
}
if (!ROUTE_ARGS && launchDecision?.routeArgs && (opts.role ?? 'primary') === 'primary'
  && launchDecision.routeId === routedMetadata?.routeId && launchDecision.name === opts.name) {
  opts['route-args'] = JSON.stringify(launchDecision.routeArgs);
  ROUTE_ARGS = parseRouteArgs(opts['route-args']);
}
const REROUTE_DEPTH = Number(opts['auto-reroute-depth'] ?? (ROUTE_ARGS && routeFlag(ROUTE_ARGS, 'auto-reroute-depth')) ?? 0);
if (!Number.isInteger(REROUTE_DEPTH) || REROUTE_DEPTH < 0) die('--auto-reroute-depth takes a whole number >= 0');
if (PROF?.kind === 'trae' && ['start','turn'].includes(cmd)) {
  const warning = depletedLaunchWarning(account, modelId(opts.model),
    readQuotaCache(process.env.QUOTA_CACHE || path.join(rulesShared(), 'quota.json')));
  if (warning) console.error(warning);
}
tracker?.set({ routeArgs: ROUTE_ARGS, rerouteDepth: REROUTE_DEPTH });
const BACKGROUND = !!opts.background || !!(ROUTE_ARGS && routeFlag(ROUTE_ARGS, 'background'));
const STRONG_QUEUE = opts.queueAlternative?.decision === traeStrongDecision
  && strongQueueSource(PROF?.kind, modelId(opts.model), REROUTE_DEPTH)
  && PATIENCE_MIN != null && !BACKGROUND;
const reviewHowTo = reviewSeat({ category: ROUTE_ARGS?.[0] ?? routedMetadata?.category ?? launchDecision?.category,
  role: opts.role ?? routedMetadata?.role, name: opts.name }) ? reviewInstructions : null;
if (cmd === 'start') tracker?.warning();
// Codex's own default for workspace-write network, so an explicit turn-level policy doesn't silently change it.
const configNetwork = () => {
  try {
    const toml = fs.readFileSync(PROF?.kind === 'trae' ? path.join(PROF.home, 'traecli.toml') : path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml'), 'utf8');
    const section = toml.split(/^\[/m).find((s) => s.startsWith('sandbox_workspace_write]')) ?? '';
    return /^\s*network_access\s*=\s*true\b/m.test(section);
  } catch { return false; }
};
// The turn-level sandbox policy. Don't add git dirs as writable roots: Codex overrides them read-only on purpose, since
// a sandboxed write to .git/hooks or .git/config would run outside the sandbox at the next git command.
const sandboxPolicy = (mode) => mode === 'workspace-write'
  ? { type: 'workspaceWrite', networkAccess: opts.network === undefined ? configNetwork() : opts.network === 'on' }
  : { type: SANDBOX_POLICY[mode], ...(mode==='read-only'&&opts.network!==undefined?{networkAccess:opts.network==='on'}:{}) };

let resSandboxConfig;
if (cmd === 'start') {
  try {
    opts['task-dir'] ??= ROUTE_ARGS && routeFlag(ROUTE_ARGS, 'task-dir') || undefined;
    const context = { category: ROUTE_ARGS?.[0] ?? routedMetadata?.category, flags: { 'needs-git-write': routedMetadata?.needsGitWrite },
      sandbox: opts.sandbox, cwd: opts.cwd, taskDir: opts['task-dir'], account: account ?? 'main',
      role: opts.role, routeArgs: ROUTE_ARGS, owner: opts.owner, name: opts.name, project: opts.project };
    const { brief } = validateTaskContract(context);
    if (!opts.role || opts.role === 'primary')
      assertBriefTuple(brief, { model: opts.model, effort: opts.effort, sandbox: opts.sandbox, account: account ?? 'main' }, context);
    assertArtifactContract({ taskDir: opts['task-dir'], out: opts.out, log: opts.log, reportFile: opts['report-file'], brief });
  } catch (error) { die(error.message); }
}
if (opts['needs-res']) {
  try {
    const taskDir = opts['task-dir'] ?? (ROUTE_ARGS && routeFlag(ROUTE_ARGS, 'task-dir')) ?? undefined;
    resSandboxConfig = resWorkerSandbox(opts.sandbox, {
      directory: opts['res-state-directory'], task: opts.task ?? opts.name ?? opts.thread, cwd: opts.cwd ?? process.cwd(),
      taskDir, name: resTaskName(opts), queryPython: resQueryPython(),
      network: opts.network === undefined ? (opts.sandbox === 'workspace-write' ? configNetwork() : undefined) : opts.network === 'on',
    });
    const scratch = resSandboxConfig.shell_environment_policy.set.RES_QUERY_SCRATCH;
    const roots = [scratch, taskDir].filter(Boolean);
    if (opts.sandbox === 'workspace-write') {
      roots.push(opts.cwd ?? process.cwd(), fs.realpathSync.native('/tmp'), fs.realpathSync.native(os.tmpdir()));
    }
    for (const file of [opts.out, opts.log].filter(Boolean)) {
      if (roots.some(root => containsPath(root, file)))
        throw Error('--needs-res requires --out and --log outside worker-writable roots');
      const parent = path.dirname(file);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      if (fs.realpathSync.native(parent) !== parent) throw Error('--needs-res launcher output directory changed during setup');
    }
    fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
    if (fs.realpathSync.native(scratch) !== scratch) throw Error('--needs-res scratch directory changed during setup');
    if (taskDir !== undefined) opts['task-dir'] = taskDir;
    const env = resSandboxConfig.shell_environment_policy.set;
    env.RES_DEVICE_STATUS_BROKER = '';
    env.RES_DEVICE_ROUTE_COMMAND = deviceRouteCommand({ cwd: opts.cwd, taskDir, name: resTaskName(opts),
      project: opts.project ?? routedMetadata?.project, owner: resolveOwner(opts.owner) });
    if (['start', 'turn', 'wait'].includes(cmd)) {
      const broker = startResDeviceStatusBroker(env.RES_DIR, {
        queryPython: env.RES_QUERY_PYTHON,
        writableRoots: roots.map(root => canonicalPath(root)),
      });
      if (broker) {
        process.once('exit', broker.close);
        env.RES_DEVICE_STATUS_BROKER = broker.directory;
      }
    }
  } catch (error) { die(error.message); }
}
if (!opts['needs-res'] && account !== 'cursor' && opts['task-dir']) {
  try { resSandboxConfig = taskWorkerSandbox(opts.sandbox, opts['task-dir'], opts.network === undefined
    ? (opts.sandbox === 'workspace-write' ? configNetwork() : undefined) : opts.network === 'on'); }
  catch (error) { die(error.message); }
}
const turnSandbox = () => !resSandboxConfig && opts.sandbox ? sandboxPolicy(opts.sandbox) : undefined;
let toolProcessScope;
const workerConfig = (config, env, thread = opts.thread) => {
  const base = { ...env, ...resSandboxConfig?.shell_environment_policy?.set };
  if (!toolProcessScope && ['start', 'turn'].includes(cmd)) {
    const prior = thread ? workerContext(account ?? 'main', thread, true) : null;
    const taskDir = opts['task-dir'] ?? prior?.taskDir;
    toolProcessScope = processScope({ cwd: opts.cwd ?? prior?.cwd, taskDir,
      project: opts.project ?? prior?.project, task: opts.task ?? prior?.task ?? opts.name,
      env: processWorkerEnv({ ...base, ...sharedCliEnv }), temp: base.RES_QUERY_SCRATCH ?? taskDir,
      session: PROF?.kind === 'trae' ? { account: account ?? 'main', thread } : undefined });
  }
  return { ...config, ...workerShellConfig(), ...contextPolicy, ...resSandboxConfig,
    ...(toolProcessScope && { allow_login_shell: false }),
    shell_environment_policy: { set: { ...base, ...toolProcessScope?.env },
      ...(PROF?.kind === 'modelhub' ? { exclude: ['MODELHUB_AK'] } : {}) } };
};
const reapTurnTools = (thread, turn) => reapProcessTurn(account ?? 'main', thread, turn.id, undefined,
  { completedAt: turn.completedAt });

const callWithWorkerSandbox = async (method, params, { allowMissingRollout = false } = {}) => {
  if(method==='turn/start'&&['start','turn'].includes(cmd))ensureTaskDispatch();
  if (!resSandboxConfig) return call(method, params);
  let response;
  try { response = await call(method, params); }
  catch (error) {
    // A fresh thread can lack a rollout until its first turn. Its start
    // response has already been checked before this optional resume.
    if (allowMissingRollout && /no rollout found/i.test(error.message)) return null;
    throw error;
  }
  const cwd = params.cwd ?? opts.cwd ?? (ROUTE_ARGS && routeFlag(ROUTE_ARGS, 'cwd'));
  const verify = reply => resWorkerSandboxVerified(reply, resSandboxConfig, cwd);
  let verified = verify(response);
  if (verified === null) {
    response = await call(method, { ...params, sandbox: opts.sandbox });
    verified = verify(response);
  }
  if (verified !== true) {
    const lane = account ?? 'main';
    throw contractError('TASK_DIRECTORY_SANDBOX_UNSUPPORTED',
      `hub did not confirm the bounded ${opts['needs-res'] ? 'res' : 'task'} permission profile (${lane} ${method}: ${verified === null ? 'missing evidence' : 'mismatched evidence'}). `
      + 'No turn was submitted. Have the hub owner check profile support before retrying; keep the requested sandbox.');
  }
  return response;
};

if (cmd === 'accounts') {
  const reg = readAccounts();
  if (!Object.keys(reg).length) console.log('main\t~/.codex\tws://127.0.0.1:47321\t(default; no accounts file yet)');
  for (const [name, a] of Object.entries(reg)) console.log([name, a.home, a.hub, a.email ?? '-', a.plan ?? '-'].join('\t'));
  process.exit(0);
}
// Browser use and Computer Use on a Codex worker (verified 2026-11-07 with the TTADK gateway's gpt-6.1-sol). Both drive the
// local pieces the ChatGPT app uses: its bundled `chrome` and `computer-use` plugins (instructions + browser-client) and
// ChatGPT.app's node_repl MCP server, which loads @oai/browser-desktop (Chrome, via the ChatGPT Chrome extension and its
// native host) and @oai/sky (desktop apps, via the "Codex Computer Use" helper).
// `browser-setup` gives the account the main home's plugins (user, 2026-11-07: align the accounts) and writes what a CLI
// run needs into its config.toml (backed up first):
// - installs (`codex plugin add`, which a config entry alone does not do) the bundled chrome, computer-use and visualize
//   plugins, and documents / pdf / spreadsheets / presentations / template-creator from the primary runtime the app
//   unpacks under ~/.cache/codex-runtimes (their dependencies live there, shared by every home). The name
//   `openai-bundled` is reserved and resolves only on the app's own home, so another home lists the same plugin dirs
//   through a small local marketplace `chatgpt-bundled` (<home>/marketplaces/chatgpt-bundled, plugins symlinked to the
//   app's unpacked copy). App-only plugins stay off: in-app `browser`, `codex-app-tools`, and `unified-computer-use`,
//   whose cua_repl needs the app's browser access host ("The browser access host is unavailable" on a CLI run, tested
//   2026-11-07); so do ChatGPT connectors;
// - node_repl as an MCP server, as the ChatGPT app writes it into the main home's config.toml (the chrome and
//   computer-use plugins are instructions + hooks on that server, not servers themselves);
// - node_repl with tool calls auto-approved (under approvalPolicy never they would be refused outright);
// - NODE_REPL_TRUSTED_SERVICES for sky + browser (the ChatGPT app sets it itself; a CLI launch has to).
// Per-site and per-app access stays per task: `start/turn --browser-origins` / `--computer-use-apps` answer those approvals.
// The official [browser_use.origins] / [computer_use.macos.bundle_ids] config is not consulted on CLI runs (tested).
if (cmd === 'browser-setup' || cmd === 'computer-use-setup') {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const cfg = path.join(home, 'config.toml');
  const repl = '/Applications/ChatGPT.app/Contents/Resources/cua_node';
  const market = path.join(os.homedir(), '.codex', '.tmp', 'bundled-marketplaces', 'openai-bundled');
  const chromePlugin = path.join(market, 'plugins', 'chrome');
  if (!fs.existsSync(path.join(repl, 'bin', 'node_repl'))) die(`ChatGPT.app's node_repl not found under ${repl}: install the ChatGPT desktop app`, 1);
  if (!fs.existsSync(chromePlugin)) die(`bundled chrome plugin not found under ${market}: open the ChatGPT desktop app once (it unpacks the bundled plugins)`, 1);
  try { if (fs.lstatSync(cfg).isSymbolicLink()) die(`${cfg} is a symlink to another home's config; browser-setup only writes an account's own config (TTADK homes have one)`, 1); } catch {}
  // Check only the native messaging manifest and running executable. Chrome's
  // Local State/profile is outside the worker's readable scope.
  try {
    const manifest = JSON.parse(execFileSync(process.execPath, [path.join(chromePlugin, 'scripts', 'check-native-host-manifest.js'), '--browser', 'chrome', '--json'], { encoding: 'utf8', timeout: 20000 }));
    if (manifest.correct !== true) die('ChatGPT Chrome native host manifest is not configured: install the browser extension through ChatGPT Settings > Computer use > Google Chrome', 1);
  } catch (e) {
    if (/EPERM|EACCES/.test(String(e.code) + String(e.stdout) + String(e.stderr) + String(e.message)))
      console.error('note: cannot verify the Chrome native host manifest from this session (EPERM/EACCES); checking the running host');
    else die('ChatGPT Chrome native host manifest check failed: install the browser extension through ChatGPT Settings > Computer use > Google Chrome', 1);
  }
  if (!chromeExtensionHostConnected()) die('ChatGPT Chrome extension host is not connected: keep Chrome running with the ChatGPT extension enabled', 1);
  const codexCli = bundledCodexCliPath();
  const MARK = '# --- Browser/Computer Use (codex-worker browser-setup) ---', END = '# --- end browser-setup ---';
  const runtime = path.join(os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'plugins', 'openai-primary-runtime');
  const docPlugins = ['documents', 'pdf', 'spreadsheets', 'presentations', 'template-creator'];
  const hasRuntime = fs.existsSync(path.join(runtime, 'plugins', 'documents'));
  if (!hasRuntime) console.error(`note: the ChatGPT app's primary runtime is not under ${runtime} (open the ChatGPT app once to unpack it); document plugins skipped`);
  // The bundled plugins through a local marketplace of our own name (see above); rebuilt on every run, so a rerun after
  // a ChatGPT app update picks up the new plugin versions.
  const bundled = ['chrome', 'computer-use', 'visualize'];
  const ownMarket = path.join(home, 'marketplaces', 'chatgpt-bundled');
  fs.mkdirSync(path.join(ownMarket, '.agents', 'plugins'), { recursive: true });
  try { fs.rmSync(path.join(ownMarket, 'plugins'), { force: true }); } catch {}
  fs.symlinkSync(path.join(market, 'plugins'), path.join(ownMarket, 'plugins'));
  const manifest = JSON.parse(fs.readFileSync(path.join(market, '.agents', 'plugins', 'marketplace.json'), 'utf8'));
  fs.writeFileSync(path.join(ownMarket, '.agents', 'plugins', 'marketplace.json'), JSON.stringify({ ...manifest, name: 'chatgpt-bundled', plugins: manifest.plugins.filter((x) => bundled.includes(x.name)) }, null, 2));
  const runtimeBlock = hasRuntime ? `
[marketplaces.openai-primary-runtime]
source_type = "local"
source = "${runtime}"
${docPlugins.map((p) => `\n[plugins."${p}@openai-primary-runtime"]\nenabled = true\n`).join('')}` : '';
  // The same node_repl environment the ChatGPT app writes for itself, with the app's own version (the Chrome backend
  // checks it: without these, the browser runtime reports "Browser is not available: chrome").
  let appVersion = '';
  try { appVersion = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', '/Applications/ChatGPT.app/Contents/Info.plist'], { encoding: 'utf8' }).trim(); } catch {}
  const block = `${MARK}
[marketplaces.chatgpt-bundled]
source_type = "local"
source = "${ownMarket}"
${bundled.map((p) => `\n[plugins."${p}@chatgpt-bundled"]\nenabled = true\n`).join('')}${runtimeBlock}
[mcp_servers.node_repl]
args = []
command = "${repl}/bin/node_repl"
env_vars = ["BROWSER_USE_ACCESS_EXECUTOR_ID", "BROWSER_USE_ACCESS_PIPE_PATH", "BROWSER_USE_ACCESS_VERIFYING_IDENTITY"]
startup_timeout_sec = 120
default_tools_approval_mode = "approve"

[mcp_servers.node_repl.env]
${codexCli ? `CODEX_CLI_PATH = ${JSON.stringify(codexCli)}\n` : ''}NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS = "1000"
NODE_REPL_NODE_MODULE_DIRS = "${repl}/lib/node_modules"
NODE_REPL_NODE_PATH = "${repl}/bin/node"
NODE_REPL_TRUSTED_CODE_PATHS = "${home}:${os.homedir()}/.codex:${repl}/lib/node_modules"
NODE_REPL_TRUSTED_SERVICES = '{"sky":"@oai/sky/service","browser":"@oai/browser-desktop/service"}'
BROWSER_USE_AVAILABLE_BACKENDS = "chrome,iab,mcpapps"
BROWSER_USE_TINYSKY_ENABLED = "1"
BROWSER_USE_CODEX_APP_BUILD_FLAVOR = "prod"
BROWSER_USE_CODEX_APP_VERSION = "${appVersion}"
CODEX_HOME = "${home}"
${END}
`;
  let toml = fs.existsSync(cfg) ? fs.readFileSync(cfg, 'utf8') : '';
  if (toml.includes(MARK)) {
    // Rewrite our own block in place (rerun after a ChatGPT app update); an older block without END ran to the end.
    const i = toml.indexOf(MARK), j = toml.indexOf(END, i);
    toml = toml.slice(0, i) + block + (j >= 0 ? toml.slice(j + END.length).replace(/^\n/, '') : '');
  } else {
    if (/^\[mcp_servers\.node_repl\]/m.test(toml) || /^\[plugins\."[^"]+@(openai-bundled|openai-primary-runtime|chatgpt-bundled)"\]/m.test(toml) || /^\[marketplaces\.(openai-bundled|openai-primary-runtime|chatgpt-bundled)\]/m.test(toml))
      die(`${cfg} already has node_repl / plugin / openai-bundled sections that differ from what this writes; edit them by hand (references/codex-workers.md, "Browser use on a Codex worker")`, 1);
    toml += `\n${block}`;
  }
  if (fs.existsSync(cfg)) fs.copyFileSync(cfg, `${cfg}.bak-browser-${Date.now()}`);
  fs.writeFileSync(cfg, toml);
  // Install them; `plugin add` keeps the entries above as they are.
  const installed = [], failed = [];
  for (const id of [...bundled.map((p) => `${p}@chatgpt-bundled`), ...(hasRuntime ? docPlugins.map((p) => `${p}@openai-primary-runtime`) : [])]) {
    try { execFileSync(nodeCliCommand('codex'), ['plugin', 'add', id], { env: nodeCliEnv({ ...process.env, CODEX_HOME: home }), stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 60000 }); installed.push(id); }
    catch (e) { failed.push(`${id} (${String(e.stderr || e.message).trim().split('\n')[0]})`); }
  }
  // Remember on the account profile that this home can take browser work (route.mjs reads it).
  const reg = readAccounts();
  const name = account ?? Object.keys(reg).find((k) => path.resolve(reg[k].home) === path.resolve(home));
  if (name && reg[name]) { reg[name].browser = true; reg[name].chromePlugin = chromePlugin; writeAccounts(reg); }
  console.log(`plugins installed: ${installed.join(', ') || 'none'}${failed.length ? `; FAILED: ${failed.join('; ')}` : ''}`);
  console.log(`browser use configured in ${cfg}${name ? ` (account ${name} marked browser-ready)` : ''}. Launch workers through the hub with --browser-origins <patterns> (and --computer-use-apps <bundle ids> for desktop apps); keep Chrome running.`);
  process.exit(failed.length ? 1 : 0);
}
if (cmd === 'modelhub-setup') {
  try {
    const registry = fs.existsSync(ACCOUNTS) ? readAccountRegistry(ACCOUNTS) : {};
    registry.main ??= { home: path.join(os.homedir(), '.codex'), hub: 'ws://127.0.0.1:47321' };
    registry.modelhub = await setupModelhub(opts, registry, os.homedir());
    writeAccounts(registry);
    console.log(`ModelHub account: ${registry.modelhub.home}, hub ${registry.modelhub.hub}, ${MODELHUB_MODEL}`);
    console.log('Run with the ModelHub launchd template from render-hub-launchd.mjs or use --account modelhub hub --foreground.');
    process.exit(0);
  } catch (error) { die(`modelhub-setup: ${error.message}`, 1); }
}
// The TTADK company gateway as a Codex account (user, 2026-11-07: prefer it whenever it works). Its own CODEX_HOME whose
// config points the model provider at the gateway, authenticated by `ttadk get_params --sso sso` (SSO, no key).
if (cmd === 'ttadk-setup') {
  const name = typeof opts.name === 'string' ? opts.name : 'ttadk';
  let ttadkBin = '';
  try { ttadkBin = execFileSync('/bin/sh', ['-c', 'command -v ttadk'], { encoding: 'utf8', env: nodeCliEnv() }).trim(); } catch {}
  if (!ttadkBin) try { ttadkBin = execFileSync('/bin/zsh', ['-lc', 'command -v ttadk'], { encoding: 'utf8' }).trim(); } catch {}
  if (!ttadkBin) die('ttadk not found: npm install -g @byted/ttadk@latest --registry=https://bnpm.byted.org', 1);
  const sso = probeCompanyLogin('ttadk', ttadkBin, { timeout: 30000 });
  if (sso.problem) die(`TTADK: ${loginToolProblemText(sso.problem)}; report the tool problem to the rules owner`, 1);
  if (sso.login.state !== 'active') die('TTADK SSO is not logged in: ask the user to run `! ttadk auth login sso`', 1);
  let models = [];
  try { models = ((j) => (Array.isArray(j) ? j : j.models ?? []))(JSON.parse(execFileSync(ttadkBin, ['models', '-f', 'json'], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'], env: nodeCliEnv() }))).filter((m) => (m.availableAgents ?? []).includes('codex')).map((m) => m.id); } catch {}
  const reg = readAccounts();
  reg.main ??= { home: path.join(os.homedir(), '.codex'), hub: 'ws://127.0.0.1:47321' };
  const home = path.resolve(typeof opts.home === 'string' ? opts.home : reg[name]?.home ?? path.join(os.homedir(), `.codex-${name}`));
  models = availableTtadkModels(home, models);
  const qualified=new Set(['light','normal','hard'].flatMap(tier=>modelPreference({category:'analysis',tier,contentLabels:[]},{kind:'ttadk'})).concat(modelPreference({category:'image-read',tier:'normal',contentLabels:[]},{kind:'ttadk'}),['kimi-k3']));
  const usable=models.filter(m=>qualified.has(policyModel(m)));if(!usable.length)die('the TTADK gateway lists no usable qualified Codex model',1);
  const gatewayDefault=newestRelease(usable, 'sol') ?? usable[0];
  const ports = Object.entries(reg).filter(([k]) => k !== name).map(([, a]) => Number(new URL(a.hub).port));
  const port = Number(opts.port ?? (reg[name] ? new URL(reg[name].hub).port : Math.max(...ports) + 1));
  fs.mkdirSync(home, { recursive: true });
  for (const f of ['AGENTS.md', 'skills', 'rules']) {
    const src = path.join(os.homedir(), '.codex', f), dst = path.join(home, f);
    if (fs.existsSync(src) && !fs.existsSync(dst)) fs.symlinkSync(src, dst);
  }
  const cfg = path.join(home, 'config.toml');
  if (!fs.existsSync(cfg) || !fs.readFileSync(cfg, 'utf8').includes('model_provider = "ttadk_app"')) {
    if (fs.existsSync(cfg)) fs.copyFileSync(cfg, `${cfg}.bak-ttadk-${Date.now()}`);
    const keep = fs.existsSync(cfg) ? fs.readFileSync(cfg, 'utf8') : '';
    fs.writeFileSync(cfg, `# TTADK company gateway (codex-worker ttadk-setup). Models: ${models.join(', ')}
model = "${gatewayDefault}"
model_provider = "ttadk_app"

[model_providers.ttadk_app]
name = "ttadk_app"
base_url = "https://llmbox-global.byteintl.net/"
wire_api = "responses"

[model_providers.ttadk_app.http_headers]
X-Source = "ttadk"

[model_providers.ttadk_app.auth]
command = "${ttadkBin}"
args = ["get_params", "--sso", "sso"]
timeout_ms = 5000
refresh_interval_ms = 2000000

[sandbox_workspace_write]
network_access = true
${keep ? `\n# --- previous config ---\n${keep}` : ''}`);
  }
  // Web search: the provider's base_url is the local proxy (ttadk-search-proxy.mjs), which forwards to the gateway.
  const searchPort = Number(opts['search-port'] ?? reg[name]?.searchPort ?? port + 100);
  let ctoml = fs.readFileSync(cfg, 'utf8');
  const sec = ctoml.match(/^\[model_providers\.ttadk_app\]\n(?:(?!^\[)[^\n]*\n?)*/m);
  if (!sec) die(`${cfg} has no [model_providers.ttadk_app] section; move it aside and rerun ttadk-setup`, 1);
  ctoml = ctoml.replace(sec[0], sec[0].replace(/^base_url\s*=.*$/m, `base_url = "http://127.0.0.1:${searchPort}/" # local proxy → https://llmbox-global.byteintl.net/ (web search)`));
  // Drop the earlier second provider (research-only search, 2026-11-07), if this home has it.
  const SM = '# --- TTADK web search provider (codex-worker ttadk-setup) ---', SE = '# --- end TTADK web search provider ---';
  if (ctoml.includes(SM)) { const i = ctoml.indexOf(SM), j = ctoml.indexOf(SE, i); ctoml = ctoml.slice(0, i) + (j >= 0 ? ctoml.slice(j + SE.length).replace(/^\n/, '') : ''); }
  fs.writeFileSync(cfg, ctoml);
  const { searchHub: _drop, ...prev } = reg[name] ?? {};
  reg[name] = { ...prev, home, hub: `ws://127.0.0.1:${port}`, kind: 'ttadk', models, ttadkBin, searchPort, upstream: 'https://llmbox-global.byteintl.net' };
  writeAccounts(reg);
  console.log(`TTADK account ${name}: ${home}, hub ws://127.0.0.1:${port}; codex models: ${models.join(', ')}`);
  console.log(`start its hub:   node ${process.argv[1]} --account ${name} hub`);
  console.log(`browser use:     node ${process.argv[1]} --account ${name} browser-setup   (also enables the main home's document plugins)`);
  console.log(`web search:      through the local proxy on 127.0.0.1:${searchPort} (started with the hub, and by start/turn/wait)`);
  process.exit(0);
}
// TRAE CLI as a Codex account (user, 2026-11-08: TTADK first, then TRAE, then personal quota). TRAE CLI is the company's
// official agent CLI, a fork of Codex: `traex app-server` speaks the hub protocol, `traecli exec` mirrors `codex exec`,
// and its GPT-6.1-Sol gets the official Codex prompt and tools (compared 2026-11-08). Its model pool is separate from
// TTADK's. It has no ChatGPT browser/computer-use (the Chrome extension accepts only the OpenAI-signed client) and no
// image generation; the launcher configures Playwright per thread. Setup writes into ~/.trae/traecli.toml: commits
// without TRAE's co-author line, live web search, optional global Playwright, and network in workspace-write (as TTADK);
// then registers the account.
// A traecli exec run bypasses this script: the orchestrator records its failure here (route.mjs says so).
// Recovery probe (lib/trae-health.mjs): one tiny read-only turn on the paused family's model via traecli exec.
if (cmd === 'probe') {
  if (PROF?.kind !== 'trae' || typeof opts.model !== 'string') die('probe is for the TRAE account: --account trae probe --model M');
  const modelProbe = opts['probe-scope'] === 'model';
  const planProbe = opts['probe-scope'] === 'plan';
  if (!planProbe && readPause(PROF.home)?.kind === 'plan-quota') die('TRAE plan recovery supersedes the lane probe', 1);
  if (planProbe && !startPlanProbe(PROF.home, opts.model, opts['probe-claim'])) die('Plan recovery probe claim is unavailable or already started', 1);
  if (modelProbe && !startModelProbe(PROF.home, opts.model, opts['probe-claim'])) die('Model recovery probe claim is unavailable or already started', 1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-probe-'));
  let out = '', ok = false;
  try {
    out = execFileSync(nodeCliCommand(PROF.bin ?? 'traecli'), ['exec', '--skip-git-repo-check', '-C', dir, '-s', 'read-only', '-m', opts.model, '-c', 'model_reasoning_effort="low"', '--json', 'Reply with the single word OK.'],
      { encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'], env: nodeCliEnv() });
    ok = /"type"\s*:\s*"turn\.completed"/.test(out) && !/"type"\s*:\s*"(turn\.failed|error)"/.test(out);
  } catch (e) { out = String(e.stdout ?? '') + String(e.stderr ?? e.message); }
  fs.rmSync(dir, { recursive: true, force: true });
  const why = ok ? '' : (/"message":"([^"]{1,200})/.exec(out)?.[1] ?? out.trim().split('\n').at(-1) ?? 'failed').slice(0, 200);
  const applied = planProbe ? planProbeResult(PROF.home, opts.model, opts['probe-claim'], ok, Date.now(), out)
    : modelProbe ? modelProbeResult(PROF.home, opts.model, opts['probe-claim'], ok,
    isPolicyBlock({status:'failed', error:out}) ? '983 (provider policy block)' : out)
    : probeResult(PROF.home, opts.model, ok, failureKind(out) === 'plan-quota' ? 'usage quota for this period' : why, Date.now(), opts['probe-claim']);
  const planExemptOnly = planProbe && ok && readPause(PROF.home)?.kind === 'plan-quota';
  console.log(!applied ? `probe ignored: ${opts.model}; claim is missing or superseded` : ok
    ? `probe ok: ${opts.model} answers again; ${planProbe ? planExemptOnly ? 'it is exempt for the active plan incident' : 'the plan is available' : modelProbe ? 'its lane is back in routing' : 'its family is back in routing'}`
    : `probe failed: ${opts.model}${modelProbe || planProbe ? '' : ` — ${why}`}`);
  process.exit(ok ? 0 : 1);
}
if (cmd === 'note-failure') {
  const why = pos.join(' '), model = typeof opts.model === 'string' ? opts.model : null;
  if (isModelNotFound(why) && !isPolicyBlock({ status: 'failed', error: why })) {
    if (!model) die('note-failure requires --model for modelNotFound');
    if (!account || !PROF && account !== 'cursor' && account !== 'main') die('note-failure requires an account');
    try { recordMissingModel(model, opts.thread, opts.turn); }
    catch { die('note-failure could not persist the model cooldown or history', 1); }
    process.exit(0);
  }
  if (PROF?.kind !== 'trae') die('note-failure on this account only accepts modelNotFound');
  if (model && isModelAccessFailure(why)) { recordModelAccess(model); process.exit(0); }
  const p = noteFailure(PROF.home, why || 'traecli exec failed', Date.now(), model);
  if (p?.kind === 'plan-quota') console.log('trae-paused: enterprise plan quota exhausted; routing resumes after a successful recovery probe');
  else if (p?.modelPause) console.log(unavailableHint(p));
  else console.log(p ? `trae-paused: ${pausedWhat(p)} until ${new Date(p.pausedUntil).toLocaleTimeString()} (${p.reason}); route.mjs sends its work elsewhere meanwhile` : 'recorded');
  process.exit(0);
}
if (cmd === 'trae-setup') {
  if (opts['headless-playwright'] && opts['no-headless-playwright']) die('choose --headless-playwright or --no-headless-playwright');
  const name = typeof opts.name === 'string' ? opts.name : 'trae';
  let bin = '';
  try { bin = execFileSync('/bin/sh', ['-c', 'command -v traex'], { encoding: 'utf8', env: nodeCliEnv() }).trim(); } catch {}
  if (!bin) try { bin = execFileSync('/bin/zsh', ['-lc', 'command -v traex || ls ~/.local/bin/traex'], { encoding: 'utf8' }).trim().split('\n')[0]; } catch {}
  if (!bin) die('TRAE CLI not found: sh -c "$(curl -fsSL https://code.byted.org/api/tos-proxy/download/traex_install.sh)"', 1);
  const status = probeCompanyLogin('trae', bin, { timeout: 30000 });
  if (status.problem) die(`TRAE: ${loginToolProblemText(status.problem)}; report the tool problem to the rules owner`, 1);
  if (status.login.state !== 'active') die('TRAE CLI is not logged in: ask the user to run `! traecli login --sso`', 1);
  let ids = [];
  try { ids = execFileSync(bin, ['models'], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'], env: nodeCliEnv() }).split('\n').map((l) => l.trim()).filter((l) => /^[A-Za-z0-9][\w.-]*$/.test(l)); } catch {}
  if (!newestRelease(ids, 'sol')) die(`TRAE CLI lists no current Sol (models: ${ids.join(', ') || 'none'})`, 1);
  const home = path.join(os.homedir(), '.trae'), cfg = path.join(home, 'traecli.toml');
  let toml = fs.existsSync(cfg) ? fs.readFileSync(cfg, 'utf8') : '';
  const strip = (t, a, b) => { const i = t.indexOf(a); if (i < 0) return t; const j = t.indexOf(b, i); return t.slice(0, i) + (j >= 0 ? t.slice(j + b.length).replace(/^\n/, '') : ''); };
  const TA = '# --- worker settings (codex-worker trae-setup) ---', TB = '# --- end worker settings ---';
  const MA = '# --- playwright MCP (codex-worker trae-setup) ---', MB = '# --- end playwright MCP ---';
  const WA = '# --- worker tools (codex-worker trae-setup) ---', WB = '# --- end worker tools ---';
  toml = strip(strip(strip(toml, TA, TB), MA, MB), WA, WB);
  // Top-level keys must come before every [table].
  toml = `${TA}\ncommit_attribution = ""\nweb_search = "live"\n${TB}\n${toml}`;
  // hatch-pet (a Codex pet toy in the shared skills dir) is off on the main home too.
  const pet = path.join(os.homedir(), '.agents', 'skills', 'hatch-pet', 'SKILL.md');
  const petOff = fs.existsSync(pet) ? `\n[[skills.config]]\npath = "${pet}"\nenabled = false\n` : '';
  toml = `${toml.replace(/\n*$/, '\n')}\n${WA}${petOff}\n[sandbox_workspace_write]\nnetwork_access = true\n${WB}\n`;
  if (opts['headless-playwright']) toml += `\n${MA}\n[mcp_servers.playwright]\ncommand = "npx"\nargs = ["-y", "@playwright/mcp@latest", "--browser", "chrome", "--headless", "--isolated"]\nstartup_timeout_sec = 120\ndefault_tools_approval_mode = "approve"\n${MB}\n`;
  if (fs.existsSync(cfg)) fs.copyFileSync(cfg, `${cfg}.bak-worker-${Date.now()}`);
  fs.writeFileSync(cfg, toml);
  // The document plugins the other Codex accounts have (browser-setup): skills plus the primary runtime's shared
  // dependencies, so they work on TRAE too. Installed from the directories the ChatGPT app unpacks.
  const runtime = path.join(os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'plugins', 'openai-primary-runtime', 'plugins');
  const bundled = path.join(os.homedir(), '.codex', '.tmp', 'bundled-marketplaces', 'openai-bundled', 'plugins');
  const want = [...['documents', 'pdf', 'spreadsheets', 'presentations', 'template-creator'].map((p) => path.join(runtime, p)), path.join(bundled, 'visualize')];
  let have = '';
  try { have = execFileSync(bin, ['plugin', 'list'], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'], env: nodeCliEnv() }); } catch {}
  const plugins = [], missing = [];
  for (const dir of want) {
    const pn = path.basename(dir);
    if (!fs.existsSync(dir)) { missing.push(`${pn} (not unpacked: open the ChatGPT app once)`); continue; }
    if (new RegExp(`^\\s*id: ${pn}@`, 'm').test(have)) { plugins.push(pn); continue; }
    try { execFileSync(bin, ['plugin', 'install', '--type', 'local', '--yes', dir], { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'], env: nodeCliEnv() }); plugins.push(pn); }
    catch (e) { missing.push(`${pn} (${String(e.stderr || e.message).trim().split('\n')[0]})`); }
  }
  const reg = readAccounts();
  reg.main ??= { home: path.join(os.homedir(), '.codex'), hub: 'ws://127.0.0.1:47321' };
  const ports = Object.entries(reg).filter(([k]) => k !== name).map(([, a]) => Number(new URL(a.hub).port));
  const port = Number(opts.port ?? (reg[name] ? new URL(reg[name].hub).port : Math.max(...ports) + 1));
  const modelIds = Object.fromEntries(ids.map((i) => [i.toLowerCase(), i]));
  reg[name] = { ...(reg[name] ?? {}), home, hub: `ws://127.0.0.1:${port}`, kind: 'trae', bin, models: Object.keys(modelIds), modelIds, search: true };
  writeAccounts(reg);
  console.log(`TRAE account ${name}: hub ws://127.0.0.1:${port} (traex app-server); models: ${ids.join(', ')}`);
  console.log(`config: ${cfg} (no co-author line, live web search, ${opts['headless-playwright'] ? 'global headless Playwright opted in' : 'Playwright configured per thread'}, network in workspace-write, hatch-pet off)`);
  console.log(`plugins: ${plugins.join(', ') || 'none'}${missing.length ? `; NOT installed: ${missing.join('; ')}` : ''}`);
  console.log(`start its hub:   node ${process.argv[1]} --account ${name} hub`);
  process.exit(0);
}
// The console session is locked: Computer Use sees no windows (cgWindowNotFound). The ChatGPT app's "Locked use" unlock is
// reserved to its own turns by design, so a CLI worker can't use it; fail early instead.
const screenLocked = () => {
  try {
    const out = execFileSync('python3', ['-c', "import ctypes,ctypes.util,re\ncf=ctypes.cdll.LoadLibrary(ctypes.util.find_library('CoreFoundation'))\nq=ctypes.cdll.LoadLibrary('/System/Library/Frameworks/Quartz.framework/Quartz')\nq.CGSessionCopyCurrentDictionary.restype=ctypes.c_void_p\ncf.CFCopyDescription.restype=ctypes.c_void_p;cf.CFCopyDescription.argtypes=[ctypes.c_void_p]\ncf.CFStringGetCString.argtypes=[ctypes.c_void_p,ctypes.c_char_p,ctypes.c_long,ctypes.c_uint32]\nb=ctypes.create_string_buffer(8192);cf.CFStringGetCString(cf.CFCopyDescription(q.CGSessionCopyCurrentDictionary()),b,8192,0x08000100)\nprint('locked' if re.search(r'CGSSessionScreenIsLocked\\W+=\\W*1',b.value.decode()) else 'unlocked')"], { encoding: 'utf8', timeout: 10000 });
    return out.trim() === 'locked';
  } catch { return false; }
};
if (cmd === 'account-add') {
  // A second (third, …) account: its own CODEX_HOME sharing the main home's config, instructions, skills and rules (not
  // its sessions, logins or databases), and its own hub port. The user logs it in once; it then runs side by side.
  const name = pos[0];
  if (!name || !/^[a-z0-9_-]+$/i.test(name)) die('usage: codex-worker account-add <name> [--home DIR] [--port N]');
  const reg = readAccounts();
  const main = path.join(os.homedir(), '.codex');
  reg.main ??= { home: main, hub: 'ws://127.0.0.1:47321' };
  if (reg[name]) die(`account ${name} exists: ${reg[name].home} ${reg[name].hub}`);
  const ports = Object.values(reg).map((a) => Number(new URL(a.hub).port));
  const port = Number(opts.port ?? Math.max(...ports) + 1);
  const home = path.resolve(typeof opts.home === 'string' ? opts.home : path.join(os.homedir(), `.codex-${name}`));
  fs.mkdirSync(home, { recursive: true });
  for (const f of ['config.toml', 'AGENTS.md', 'skills', 'rules']) {
    const src = path.join(main, f), dst = path.join(home, f);
    if (fs.existsSync(src) && !fs.existsSync(dst)) fs.symlinkSync(src, dst);
  }
  reg[name] = { kind: 'chatgpt', home, hub: `ws://127.0.0.1:${port}` };
  writeAccounts(reg);
  console.log(`account ${name}: ${home}, hub ws://127.0.0.1:${port}`);
  console.log(`log it in once:  CODEX_HOME=${home} codex login`);
  console.log(`then:            node ${process.argv[1]} --account ${name} hub`);
  process.exit(0);
}
const CU_APPS = typeof opts['computer-use-apps'] === 'string' ? opts['computer-use-apps'].split(',').map((x) => x.trim()).filter(Boolean) : [];
// --browser-origins: exact origins (https://x.y) or host globs (*.bytedance.net matches the host and its subdomains).
const BU_ORIGINS = typeof opts['browser-origins'] === 'string' ? opts['browser-origins'].split(',').map((x) => x.trim()).filter(Boolean) : [];
const PLAYWRIGHT_EXTENSION_TOKEN_FILE = process.env.PLAYWRIGHT_EXTENSION_TOKEN_FILE
  || path.join(os.homedir(), '.trae', 'playwright-extension-token');
const ROUTE_CATEGORY = ROUTE_ARGS?.[0] ?? routedMetadata?.category;
const TRAE_HEADLESS_BROWSER = PROF?.kind === 'trae' && ROUTE_CATEGORY === 'ui-browser' && ['start', 'turn'].includes(cmd);
const TRAE_BROWSER_REQUEST = PROF?.kind === 'trae' && !TRAE_HEADLESS_BROWSER && (cmd === 'browser-health' || (BU_ORIGINS.length > 0 || ROUTE_CATEGORY === 'browser') && ['start', 'turn'].includes(cmd));
if (TRAE_BROWSER_REQUEST && cmd !== 'browser-health' && !BU_ORIGINS.length) die('TRAE browser threads need --browser-origins to scope signed-in Chrome access', 1);
const TRAE_EXTENSION_BROWSER = TRAE_BROWSER_REQUEST && fs.existsSync(PLAYWRIGHT_EXTENSION_TOKEN_FILE);
const CHROME_PROFILE_DIR = typeof opts['chrome-profile-dir'] === 'string' ? opts['chrome-profile-dir'].trim() : 'Profile 1';
if (opts['chrome-profile-dir'] !== undefined && !CHROME_PROFILE_DIR) die('--chrome-profile-dir needs a non-empty Chrome profile directory name');
// Playwright accepts URL-pattern-like origins separated by semicolons. Preserve explicit origins; for host globs add
// both the wildcard and bare host because `*.example.com` does not cover example.com itself. Plain hosts use both
// schemes and any port, which preserves localhost/dev-server routing without widening the host.
const playwrightAllowedOrigins = (origins) => [...new Set(origins.flatMap((entry) => {
  if (entry === '*') return ['*'];
  try { const u = new URL(entry); return [`${u.protocol}//${u.host}`]; } catch {}
  const host = entry.replace(/^\*\./, '');
  if (!/^[a-zA-Z0-9.-]+(?::\d+)?$/.test(host)) return [entry, host].filter(Boolean);
  const port = host.includes(':') ? '' : ':*';
  return entry.startsWith('*.')
    ? [`http://*.${host}${port}`, `https://*.${host}${port}`, `http://${host}${port}`, `https://${host}${port}`]
    : [`http://${host}${port}`, `https://${host}${port}`];
}))];
// The hub starts our small launcher, which reads the token file and passes the token to @playwright/mcp through that
// child's environment only. (An `env_vars` pass-through would need the token in the hub's own environment, which a hub
// started earlier does not have and which every worker shell would inherit — live test 2026-11-14.)
const TRAE_PLAYWRIGHT_ARGS = TRAE_EXTENSION_BROWSER ? [path.join(path.dirname(workerScript), 'playwright-extension-mcp.mjs'),
  '--profile-dir-name', CHROME_PROFILE_DIR] : null;
// No --allowed-origins (live test 2026-11-14): @playwright/mcp 0.0.85 accepts only full origins or wildcard ports, not
// host globs like *.larkoffice.com, and the filter applies to every request a page makes, so a signed-in Lark page failed
// with net::ERR_BLOCKED_BY_CLIENT. Scope is stated in the worker's instructions and the brief instead.
// A transport is required even with enabled=false (TRAE CLI 0.214.1), including on fresh homes without a global server.
const TRAE_PLAYWRIGHT_SERVER = PROF?.kind === 'trae' ? { enabled: TRAE_EXTENSION_BROWSER || TRAE_HEADLESS_BROWSER,
  command: TRAE_EXTENSION_BROWSER ? process.execPath : 'npx',
  args: TRAE_EXTENSION_BROWSER ? TRAE_PLAYWRIGHT_ARGS : ['-y', '@playwright/mcp@latest', '--browser', 'chrome', '--headless', '--isolated'],
  startup_timeout_sec: 120, default_tools_approval_mode: 'approve' } : null;
const TRAE_MCP_CONFIG = TRAE_PLAYWRIGHT_SERVER ? { mcp_servers: { playwright: TRAE_PLAYWRIGHT_SERVER } } : null;
if (TRAE_BROWSER_REQUEST && !TRAE_EXTENSION_BROWSER)
  die('BLOCKED browser preflight: Playwright Extension pairing file is missing. Pair the extension in Chrome and configure PLAYWRIGHT_EXTENSION_TOKEN_FILE.', 1);
let browserProof;
const browserProofInstruction = async () => {
  if (PROF?.kind === 'trae' || !BU_ORIGINS.length || opts.sandbox !== 'danger-full-access') return null;
  // Own the listener in this follower: do not grant other loopback ports or
  // persist an approval for a port that might later belong to another service.
  browserProof = await serveIdentity({ minutes: 30, once: true });
  return `Before accessing task sites, use a task-created tab to open the launcher-provided browser identity page ${browserProof.url} and check it shows exactly ${browserProof.token}. If it does not, report BLOCKED. This page is pre-approved; do not start another identity server.`;
};
const originAllowed = (origin) => {
  let host = ''; try { host = new URL(origin).hostname; } catch { return false; }
  return BU_ORIGINS.some((p) => p === '*' || p === origin || (p.startsWith('*.') ? host === p.slice(2) || host.endsWith(p.slice(1)) : host === p));
};
// The per-app / per-site approvals only reach this client when the thread asks on request; under never, Codex declines
// them itself. Other requests still get the refusals in REPLIES, so the sandbox stays the only bound.
const APPROVAL_POLICY = CU_APPS.length || BU_ORIGINS.length ? 'on-request' : 'never';
// The ChatGPT app (node_repl, browser service, chrome plugin) must not be older than its Chrome extension, which updates
// itself: app 26.1007 with extension 1.26.1102 (MacBook, 2026-11-10) opened tabs, then failed every page call with
// "Cannot read properties of undefined (reading 'timeoutMs')". Returns a message when the app is older, else null.
const appOlderThanExtension = () => {
  try {
    const app = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', '/Applications/ChatGPT.app/Contents/Info.plist'], { encoding: 'utf8' }).trim();
    const root = path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
    const exts = [];
    for (const prof of fs.readdirSync(root)) {
      const d = path.join(root, prof, 'Extensions', 'hehggadaopoacecdllhhajmbjkdcmajg');
      try { for (const v of fs.readdirSync(d)) exts.push(v.replace(/_\d+$/, '')); } catch {}
    }
    const key = (v) => v.split('.').map(Number).filter((n) => Number.isFinite(n));
    const a = key(app).slice(0, 2), newest = exts.map((v) => key(v).slice(1, 3)).sort((x, y) => x[0] - y[0] || x[1] - y[1]).pop();
    if (!newest || a.length < 2) return null;
    return newest[0] > a[0] || (newest[0] === a[0] && newest[1] > a[1])
      ? `the ChatGPT app (${app}) is older than its Chrome extension (${exts.sort().pop()}): page calls would fail with "reading 'timeoutMs'". Ask the user to update the ChatGPT app, then restart Chrome`
      : null;
  } catch { return null; }
};
const findChromePlugin = () => {
      const bundledFirst = path.join(os.homedir(), '.codex', '.tmp', 'bundled-marketplaces', 'openai-bundled', 'plugins', 'chrome');
      if (fs.existsSync(path.join(bundledFirst, 'scripts', 'browser-client.mjs'))) return bundledFirst;
      if (PROF?.chromePlugin && fs.existsSync(path.join(PROF.chromePlugin, 'scripts', 'browser-client.mjs'))) return PROF.chromePlugin;
      const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
      for (const d of [path.join(home, 'plugins', 'cache'), path.join(os.homedir(), '.codex', 'plugins', 'cache')]) {
        try { for (const m of fs.readdirSync(d)) for (const v of ['latest', ...fs.readdirSync(path.join(d, m, 'chrome')).sort().reverse()])
          if (fs.existsSync(path.join(d, m, 'chrome', v, 'scripts', 'browser-client.mjs'))) return path.join(d, m, 'chrome', v); } catch {}
      }
      const bundled = path.join(os.homedir(), '.codex', '.tmp', 'bundled-marketplaces', 'openai-bundled', 'plugins', 'chrome');
      return fs.existsSync(path.join(bundled, 'scripts', 'browser-client.mjs')) ? bundled : null;
};
// Preflight uses only the installed runtime's public protocol, never pairing/auth contents.
const extensionConnect = () => new Promise(resolve => {
  const child = spawn(process.execPath, TRAE_PLAYWRIGHT_ARGS, {stdio:['pipe','pipe','ignore'],detached:process.platform!=='win32'});
  let done=false, buffered='';
  const kill = signal => {try {if(process.platform==='win32') child.kill(signal);else process.kill(-child.pid,signal);} catch {}};
  const finish = ok => {
    if(done) return; done=true; clearTimeout(timer); child.stdin.end(); kill('SIGTERM');
    const force=setTimeout(()=>kill('SIGKILL'),300);
    child.once('close',()=>{clearTimeout(force);resolve(ok);});
    if(child.exitCode!==null) {clearTimeout(force);resolve(ok);}
  };
  const timer=setTimeout(()=>finish(false),3500);
  const send = value => {if(!done) child.stdin.write(JSON.stringify(value)+'\n');};
  child.stdin.on('error',()=>finish(false)); child.on('error',()=>finish(false));
  child.on('exit',()=>{if(!done) finish(false);});
  child.stdout.on('data',chunk=>{
    if(done) return; buffered+=chunk;
    if(buffered.length>1024*1024) return finish(false);
    let end;
    while((end=buffered.indexOf('\n'))>=0) {
      const line=buffered.slice(0,end);buffered=buffered.slice(end+1);
      let message;try {message=JSON.parse(line);} catch {continue;}
      if(message.id===1) {
        if(message.error) return finish(false);
        send({jsonrpc:'2.0',method:'notifications/initialized'});
        // Listing tabs proves the extension is connected without reading page contents or opening a tab.
        send({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'browser_tabs',arguments:{action:'list'}}});
      } else if(message.id===2) finish(!message.error&&message.result?.isError!==true);
    }
  });
  send({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'browser-preflight',version:'1'}}});
});
const browserPreflight = async () => {
  if(opts['no-browser-preflight'] || TRAE_HEADLESS_BROWSER || (!BU_ORIGINS.length && cmd !== 'browser-health') || !['start','turn','browser-health'].includes(cmd)) return;
  // Only checks this client can make truthfully. The launcher runs in the orchestrator's process context, which on this
  // Mac cannot read Chrome's profile (macOS privacy), while the hub that spawns the browser tools can — a client-side
  // extension probe reported a working TRAE Playwright lane as unreachable (live test 2026-11-15). So: is Chrome
  // running at all, and (TRAE) is the pairing file there. MCP startup is checked
  // through the hub below; page connectivity is reported by the first browser call.
  let chrome = false;
  try { execFileSync('pgrep', ['-x', 'Google Chrome'], { timeout: 1500, stdio: 'ignore' }); chrome = true; } catch {}
  if (!chrome) die('BLOCKED browser preflight: Google Chrome is not running on this machine. Start Chrome (signed-in profile), then retry; for a tool failure re-route with --failure-kind tool --failures 1.', 1);
};
await browserPreflight();
if (!opts['no-browser-preflight'] && PROF?.kind !== 'trae' && BU_ORIGINS.length && (cmd === 'start' || cmd === 'turn')) { const old = appOlderThanExtension(); if (old) die(`BLOCKED browser preflight: browser-version-mismatch: ${old}`, 7); }
if (CU_APPS.length && (cmd === 'start' || cmd === 'turn') && screenLocked()) die("the screen is locked: Computer Use sees no windows while the Mac is locked (the ChatGPT app's Locked use is reserved to its own turns). Unlock it, or keep it unlocked while computer-use workers run.", 5);
const hub = process.env.CODEX_HUB || 'ws://127.0.0.1:47321';
const ready = () => fetch(hub.replace(/^ws/, 'http') + '/readyz', { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
const proxied = !!proxyUrl(PROF);
if (cmd === 'hub' && opts.foreground) {
  try {
    process.exit(await runHubForeground({ account, profile: PROF, hub, home: os.homedir(), entry: path.resolve(process.argv[1]),
      script: workerScript, interval: Number(opts['check-ms'] ?? 10000), configError: foregroundAccountMissing }));
  } catch (error) { die(`foreground hub: ${error.message}`, 1); }
}
const draining = () => hubDrainActive(os.homedir(), hub);
if (['hub', 'start', 'turn', 'proxy', 'search-proxy'].includes(cmd) && draining())
  die('hub is draining for a code reload; retry once the hub is healthy', 1);
if (cmd === 'proxy' || cmd === 'search-proxy') {
  if (!proxied) die(`account ${account} has no Responses proxy`, 1);
  if (await ensureSearchProxy(PROF)) { console.log(`Responses proxy up at ${searchUrl(PROF)}`); process.exit(0); }
  const status = PROF.kind === 'modelhub' ? await modelhubStatus(PROF) : null;
  die(status?.unavailable ?? `${account} proxy unavailable; see its hub supervisor status`, 1);
}
// Every model call of this account goes through the proxy: bring it up before work starts; exit 6 when that fails, so
// the orchestrator re-routes without TTADK.
const failureExclusion = (flag, value, reason, thread, turn) => {
  if (!account || !value) return `--${flag} <failed> --exclude-reason <failure-receipt-id>`;
  let ref;
  try { ref = recordExclusionEvidence('turn',{selectors:[`${flag}:${value}`],account,model:opts.model,
    project:opts.project,owner:opts.owner,name:opts.name,thread,turn,reason}); }
  catch { /* Keep the original failure visible even if its receipt cannot be saved. */ }
  return `--${flag} ${value} --exclude-reason ${ref ?? '<failure-receipt-id>'}`;
};
if (proxied && ['hub', 'start', 'turn', 'wait'].includes(cmd) && !draining()) {
  const modelhub = PROF.kind === 'modelhub';
  const status = modelhub ? await modelhubStatus(PROF) : null;
  const issue = modelhub ? (cmd === 'wait' ? null : status?.unavailable
    ?? (!status ? 'supervised ModelHub proxy unavailable' : status.pausedUntil > Date.now() ? 'ModelHub provider cooldown' : null))
    : !await ensureSearchProxy(PROF) ? 'local Responses proxy unavailable' : null;
  if (issue) {
    console.log(`proxy-unavailable: ${issue} for ${account}; re-route with route.mjs ... ${failureExclusion('exclude-account', account, 'proxy-unavailable')}`);
    process.exit(6);
  }
}
const searchNote = async () => (proxied ? `; proxy up at ${searchUrl(PROF)} (web search)` : '');
if (cmd === 'hub') {
  if (PROF?.kind === 'modelhub' && !hubListReachable({ script: workerScript, account }))
    die('ModelHub requires its supervised hub. Start hub --foreground or use launchd.', 1);
  if (hubListReachable({ script: workerScript, account })) {
    console.log(`hub up at ${hub}${await searchNote()}`); process.exit(0);
  }
  if (draining()) die('hub is draining for a code reload; retry once the hub is healthy', 1);
  const logPath = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'hub.log');
  const out = fs.openSync(logPath, 'a');
  // From $HOME, never the caller's cwd: a hub outlives the session that started it, and once that directory is gone
  // (a removed worktree) the TTADK provider's auth command can't run and every new thread panics ("provider auth cwd
  // must resolve", 2026-11-08).
  // A TRAE account's hub is TRAE CLI's own app-server (`traex`, a Codex fork speaking the same protocol); it keeps its
  // home in ~/.trae, so CODEX_HOME is not passed on.
  const trae = PROF?.kind === 'trae';
  const env = { ...process.env, ...sharedCliEnv }; if (trae) delete env.CODEX_HOME;
  spawn(nodeCliCommand(trae ? PROF.bin : 'codex', env, os.homedir()), ['app-server', '--listen', hub],
    { detached: true, stdio: ['ignore', out, out], cwd: os.homedir(), env: nodeCliEnv(env) }).unref();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await ready()) { console.log(`hub started at ${hub} (log: ${logPath})${await searchNote()}`); process.exit(0); }
  }
  die(`hub did not become ready; see ${logPath}`, 1);
}

// Queue before opening the hub or starting the setup deadline. A predecessor
// may still own this task; waiting must not submit a second turn or time out setup.
let taskDispatch;
if(['start','turn'].includes(cmd)) {
  try {taskDispatch=await claimTaskDispatch(ROUTE_ARGS,routedMetadata?.category);}
  catch(error){die(error.message,error.exitCode??2);}
  process.once('exit',taskDispatch.release);
}
const ws = new WebSocket(hub);
// Under heavy host load a healthy hub can take well over 5 s to answer a list (VAK W1201, load5 ~30): wait longer and say
// whether the socket connected, so "slow" is not reported as "down".
let listConnected = false;
if (cmd === 'list') setTimeout(() => die(listConnected
  ? `hub list probe: connected to ${hub} but no reply within 25 s (hub busy or host overloaded; not down — do not restart it)`
  : `hub list probe timed out connecting to ${hub}; tell the global-rules owner`, 1), 25000).unref();
let done = false, nextId = 0;
const pending = new Map();
const handlers = [];
const browserStartup = mcpStartupMonitor();
const cleanups = new Set();
const ensureTaskDispatch = () => {
  if(taskDispatch)return;
  throw Error('task dispatch was not acquired before hub setup');
};
if(taskDispatch)cleanups.add(taskDispatch.release);
let exitCode = null;
let activeTurn = null, attemptThreadId = null, workStarted = false, hopProgressRecorded = false, preserveQueueNotice = false;
let streamCompletion = null;
let workStartedAt = null;
let firstWorkObservedAt = null;
let firstWorkSubmittedAt = null;
const recordQueueAudit = (kind, details) => {
  try { fs.appendFileSync(rulesLog(), JSON.stringify(queueAuditRecord(kind, {
    now:Date.now(), name:opts.name, project:opts.project, account:account ?? 'main', model:opts.model,
    effort:opts.effort, depth:Number(opts['auto-reroute-depth'] ?? 0), ...details })) + '\n'); } catch {}
};
let sessionPath = null, actualModel = null, actualModelSource = null, actualModelProvider = null, modelMismatch = false;
const delegatedModels = [], earlyNotifications = [];
const strictReviewModel = opts['require-model'] === true || opts['require-model'] === 'on'
  || ['review', 'review-high', 'second-opinion'].includes(ROUTE_ARGS?.[0] ?? launchDecision?.category)
  || /(?:^|[-_.])(?:review|second-opinion)(?:$|[-_.])/i.test(String(opts.name ?? ''));
const modelEvidence = () => ({ requestedModel: REQUESTED_MODEL, effectiveModel: opts.model ?? null,
  actualModel, actualModelSource, actualModelProvider, delegatedModels: [...delegatedModels], modelMismatch });
const recordModelEvidence = (threadId, turnId, state = 'running') => {
  const evidence = modelEvidence();
  tracker?.set(evidence);
  recordLaunchModel(account ?? 'main', threadId, turnId, evidence);
  try {
    fs.mkdirSync(path.dirname(rulesLog()), { recursive: true });
    fs.appendFileSync(rulesLog(), JSON.stringify({ kind: 'launch-model', t: Date.now(),
      name: opts.name, project:opts.project ?? (ROUTE_ARGS ? routeFlag(ROUTE_ARGS,'project') ?? 'general' : launchDecision?.project),
      category:ROUTE_ARGS?.[0] ?? routedMetadata?.category ?? launchDecision?.category, role:opts.role ?? routedMetadata?.role ?? 'primary',
      account: account ?? 'main', thread: threadId, turn: turnId, accepted:!!threadId&&!!turnId,state,
      actualStatus:actualModel ? 'KNOWN' : 'UNKNOWN',
      actual:actualModel ? {accountId:account ?? 'main',modelId:actualModel,effort:opts.effort ?? 'medium'} : null,
      ...evidence }) + '\n');
  } catch { console.error('launch-model: evidence not recorded'); }
};
const observeModel = (observation, threadId, turnId) => {
  if (!observation) return;
  if (observation.scope === 'delegation') {
    if (delegatedModels.some((row) => JSON.stringify(row) === JSON.stringify(observation))) return;
    delegatedModels.push(observation);
  } else {
    if (actualModel === observation.model && actualModelSource === observation.source) return;
    actualModel = observation.model; actualModelSource = observation.source;
    actualModelProvider = observation.provider ?? null;
  }
  modelMismatch ||= !!REQUESTED_MODEL && modelFamily(observation.model) !== modelFamily(REQUESTED_MODEL);
  const prefix = observation.scope === 'delegation' ? 'delegated-model' : 'actual-model';
  console.log(`${prefix}: ${observation.model} (requested ${REQUESTED_MODEL ?? 'default'}; source ${observation.source})`);
  recordModelEvidence(threadId, turnId);
};
const markWorkStarted = () => {
  workStartedAt ??= Date.now();
  if(!workStarted&&activeTurn) {
    firstWorkObservedAt = workStartedAt;
    recordQueueAudit('worker-first-work', { thread:activeTurn.threadId, turn:activeTurn.turnId,
      firstWorkAt:firstWorkObservedAt, submittedAt:firstWorkSubmittedAt });
    settleQueueChoice({account:account??'main',thread:activeTurn.threadId,turn:activeTurn.turnId},'ended');
    if(PROF?.home)saveQueue(PROF.home,activeTurn.threadId,{state:'ready',position:0,turnId:activeTurn.turnId,workStarted:true,firstWorkAt:firstWorkObservedAt,at:Date.now()});
  }
  workStarted = true;
  if (!hopProgressRecorded && opts['reroute-hop-at']) {
    hopProgressRecorded = true;
    try { fs.appendFileSync(rulesLog(), JSON.stringify({ kind: 'reroute-progress', t: Date.now(), name: opts.name,
      hopAt: Number(opts['reroute-hop-at']), account: account ?? 'main', model: opts.model }) + '\n'); } catch {}
  }
};
const logFile = opts.log ? path.resolve(opts.log) : null;
let logWriteFailed = false;
const appendWorkerLog = line => {
  if (!logFile || logWriteFailed) return;
  try { withLock(logFile, () => replaceRegularFile(logFile, line, { append: true })); }
  catch {
    logWriteFailed = true;
    console.error('log-write-refused: --log is unavailable or unsafe');
  }
};
let setupPhase = 'websocket/open';
const setupStarted = Date.now();
const controlCommand = ['interrupt', 'steer', 'status', 'browser-health'].includes(cmd);
// One total setup deadline, including the wait before follow() can install its idle guard.
// Expiry detaches observation; an accepted request may still be running at the hub.
const setupMs = controlCommand ? CONTROL_SEC * 1000
  : ['start', 'turn', 'wait'].includes(cmd) && STALL_MIN > 0 ? Math.min(STALL_MIN * 60000, SETUP_MAX_SEC * 1000) : 0;
const setupAlarm = setupMs ? setTimeout(() => {
  const thread = attemptThreadId ?? opts.thread ?? null;
  const line = `${controlCommand ? `${cmd}-timeout` : 'stalled'}: setup deadline after ${Math.round((Date.now() - setupStarted) / 1000)}s; waiting for ${setupPhase}; thread=${thread ?? '?'}; hub state/cancellation unconfirmed`;
  fs.writeSync(controlCommand ? 2 : 1, line + '\n');
  tracker?.result('stalled', { phase: setupPhase, thread, mayRun: !!thread, finalLine: line });
  if (logFile) try { appendWorkerLog(JSON.stringify({ stalled: true, phase: setupPhase,
    threadId: thread, at: Date.now(), mayRun: !!thread }) + '\n'); } catch {}
  if (tracker && ['start', 'turn'].includes(cmd) && thread) {
    settleSetup(thread).finally(() => finish(controlCommand ? 7 : 4));
  } else finish(controlCommand ? 7 : 4);
}, setupMs) : null;
cleanups.add(() => clearTimeout(setupAlarm));
if (setupMs) {
  // No `thread=` token here: callers grep the first `thread=<id>` line of the output for the new thread id.
  const line = `connecting: ${cmd} (${opts.thread ? 'existing thread' : 'new thread'}); setup deadline ${setupMs / 1000}s`;
  if (controlCommand) console.error(line); else console.log(line);
}
const write = (obj) => ws.send(JSON.stringify(obj));
const admittedTurns = new Map();
const turnReceiptId = (threadId, turnId) => JSON.stringify([threadId, turnId]);
const call = (method, params, options) => method === 'turn/start'
  ? admitHubTurn(os.homedir(), hub, params.threadId, () => {
    const pause = PROF?.kind === 'trae' ? readPause(PROF.home) : null;
    const turnModel = params.model ?? opts.model ?? (PROF ? threadModel(PROF.home, params.threadId) : null);
    if (pause?.kind === 'plan-quota' && !planAllowsModel(pause, turnModel))
      throw Error('TRAE plan quota exhausted for this model; reroute until a recovery probe succeeds');
    return sendRPC(method, params, options);
  },
    (turnId, clear) => {
      admittedTurns.set(turnReceiptId(params.threadId, turnId), clear);
      try { recordProcessTurn(toolProcessScope, account ?? 'main', params.threadId, turnId); }
      catch { console.error('worker-process: exact turn receipt could not be written'); }
    }, workerScript, PROF?.kind === 'modelhub' ? {
    maxTurns: PROF.maxTurns ?? MODELHUB_TURNS,
    runtime: () => readHubRuntime(os.homedir(), account),
  } : null)
  : sendRPC(method, params, options);
const sendRPC = (method, params, { audit = true, timeoutMs = 0 } = {}) => new Promise((resolve, reject) => {
  const id = ++nextId; setupPhase = method;
  const timer = timeoutMs ? setTimeout(() => { pending.delete(id); reject(Error(`${method} timed out`)); }, timeoutMs) : null;
  if (logFile && audit) try { appendWorkerLog(JSON.stringify({ rpc: 'sent', id, method,
    threadId: params?.threadId ?? null, at: Date.now() }) + '\n'); } catch {}
  pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); }, method, audit }); write({ jsonrpc: '2.0', id, method, params });
});
const settleSetup = async (thread) => {
  const phase = setupPhase;
  let timer;
  try {
    const listed = await Promise.race([ (async () => {
      let cursor;
      for (let page = 0; page < 100; page++) {
        const result = await call('thread/list', { limit: 100, cursor });
        if (!Array.isArray(result.data)) return null;
        const found = result.data.find(row => row.id === thread);
        if (found) return typeof found.status?.type === 'string' ? found.status.type : null;
        if (!result.nextCursor) return 'absent';
        cursor = result.nextCursor;
      }
      return null;
    })(), new Promise(resolve => { timer = setTimeout(() => resolve(null), 500); }) ]);
    if (listed && ['absent', 'idle', 'notLoaded', 'completed', 'failed', 'interrupted'].includes(listed)) {
      tracker?.set({ settled: true, mayRun: false, phase, setupSettlement: listed });
    }
  } catch { /* No hub confirmation means the original run may still be active. */ }
  finally { clearTimeout(timer); setupPhase = phase; }
};
const stopFollowing = () => {
  handlers.length = 0;
  for (const cleanup of cleanups) cleanup();
  cleanups.clear();
};
let redactionPromise, finishing = false, redactionStatusOnly = false;
const auditContext = opts.thread ? workerContext(account ?? 'main', opts.thread, true) : null;
const originalAuditStart = auditContext?.maskAuditStartedAt ?? auditContext?.startedAt;
let maskAudit = ['start', 'turn', 'wait'].includes(cmd) ? captureMaskAudit({
  cwd: opts.cwd ?? auditContext?.cwd ?? process.cwd(),
  startedAt: cmd === 'wait' && Number.isFinite(originalAuditStart) ? originalAuditStart : Date.now(), resumed: cmd === 'wait',
  paths: [logFile, typeof opts.out === 'string' ? opts.out : null],
  taskDirectory: opts['task-dir'] ?? auditContext?.taskDir ?? (logFile || typeof opts.out === 'string' ? path.dirname(logFile || opts.out) : null) }) : null;
const redactEndedTurn = (thread = activeTurn?.threadId ?? attemptThreadId ?? opts.thread, out = opts.out) => {
  if (!tracker) return Promise.resolve();
  done = true; stopFollowing();
  redactionPromise ??= redactWorkerTurn({ home: PROF?.home ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'),
    thread, log: logFile, out: typeof out === 'string' ? path.resolve(out) : null, tracker, maskAudit,
    checkIdle: () => checkThreadIdle((method, params) => call(method, params, { audit: false }), thread,
      { statusOnly: redactionStatusOnly }) });
  return redactionPromise;
};
const finish = async (code) => {
  if (finishing) return;
  finishing = true;
  if (code===0 && awaitingQueueCutover) await queueCutover;
  if(activeTurn&&!preserveQueueNotice) {
    // Detaching observation (stall, setup failure, disconnect) does not end a
    // queue episode. Another observer may have published the queue and notice
    // without this follower receiving its queue/status notification.
    const queue = PROF?.home ? readQueue(PROF.home,activeTurn.threadId) : null;
    if(queue?.turnId!==activeTurn.turnId||!['waiting','queued'].includes(queue.state)||queue.reporting||queue.completing)
      settleQueueChoice({account:account??'main',thread:activeTurn.threadId,turn:activeTurn.turnId},'ended');
  }
  done = true; stopFollowing(); browserProof?.close();
  try { await redactEndedTurn(); } catch { console.error('redaction warning: turn-end redaction could not complete'); }
  ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
  pending.clear();
  try { ws.close(); } catch {}
  process.exit(exitCode ?? code);
};
const compactInPlace = async thread => {
  const subscribe = handler => {
    handlers.push(handler);
    return () => { const i = handlers.indexOf(handler); if (i !== -1) handlers.splice(i, 1); };
  };
  const result = await compactWorkerThread(thread, { call, subscribe });
  earlyNotifications.length = 0; // Do not replay the maintenance turn into the user's turn.
  return result;
};
const compactIdle = async thread => {
  const status = await call('thread/read', { threadId: thread, includeTurns: false }, { timeoutMs: 5000 }).catch(() => null);
  return status?.thread?.id === thread && ['idle', 'notLoaded'].includes(status.thread.status?.type);
};
const compactPolicyBlocked = async thread => {
  const message = 'security-policy-block: compaction was rejected; do not retry or resend to GPT';
  console.error(message);
  tracker?.result('needs-user', { thread, settled: true, mayRun: false, reason: 'policy-block', finalLine: message });
  return finish(5);
};
const compactUnconfirmed = (thread, reason) => {
  console.error('codex-worker: ' + largeThreadMessage(thread, reason, { ok: false, reason: 'compaction or thread idle state could not be confirmed' }));
  return finish(9);
};
const rejectRequestBuffer = async (thread, evidence = {}) => {
  // Buffer rejection must not issue a recovery read of the oversized thread.
  redactionStatusOnly = true;
  const at = thread ? markRequestBufferExceeded(account ?? 'main', thread, opts) : Date.now();
  if (thread && evidence.allow && evidence.canCompact && !providerOff('compaction')) {
    const size = await threadSize(threadHome, thread);
    let limit;
    try { limit = sizeLimits(opts, process.env, size.contextWindow, contextPolicy).bytes; } catch {}
    if (size.bytes <= limit) {
      const compacted = await compactInPlace(thread);
      if (compacted === 'unconfirmed') return compactUnconfirmed(thread, 'provider request buffer exceeded');
      if (compacted === 'policy-block') return compactPolicyBlocked(thread);
      if (compacted === 'completed') {
        clearRequestBufferExceeded(account ?? 'main', thread, at);
        printFinal(evidence.final);
        const message = `compacted: ${thread}; the rejected request was not replayed. Verify prior work before continuing on this thread.`;
        console.error(message);
        tracker?.result('needs-user', { thread, settled: true, mayRun: false, reason: 'request-buffer-compacted', finalLine: message });
        return finish(9);
      }
    }
  }
  const settlement=await settleOversized(thread,evidence.terminalTurn);
  let prepared = false, code = 9;
  try {
    if (thread && settlement.ok) code = await largeThreadHandoff(thread, { ...evidence, turn:settlement.turn, beforeRoute: async () => {
      prepared = true;
      printFinal(evidence.final);
      await redactEndedTurn(thread);
      detachHub();
    } });
  } catch (e) {
    console.error('reroute-failed: ' + e.message);
    code = 7;
  }
  if (!outcomeSkip) console.error('codex-worker: ' + largeThreadMessage(thread,`provider request buffer exceeded on ${new Date(at).toISOString()}`,settlement));
  if (!prepared) printFinal(evidence.final);
  return finish(code);
};
const resumeFallback = (error) => {
  if (failureKind(error?.message ?? String(error)) === 'thread-too-large' || isModelNotFound(error.rpcError ?? error.message)) throw error;
  return null;
};
const detachHub = () => {
  done = true; stopFollowing(); activeTurn = null;
  ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
  pending.clear(); try { ws.close(); } catch {}
};
const autoReroute = async (reason, queue = {}, policy = false, selection = null) => {
  outcomeSkip = true; // The successor follower owns the final task outcome.
  await redactEndedTurn();
  tracker?.result('re-routed', { reason, mayRun: false, finalLine: '' });
  const cancelledTurn = activeTurn;
  detachHub(); exitCode = null;
  const from = { vendor: 'codex', model: String(queue.model ?? opts.model ?? '').toLowerCase(), effort: opts.effort ?? null,
    account: account ?? 'main', position: queue.position ?? null, waitedMin: queue.waitedMin ?? 0,
    predictedStartMin: queue.predictedStartMin ?? null,
    workStarted:!!selection?.midTurn || queue.workStarted === true,
    firstWorkAt:firstWorkObservedAt, cancellationResult:queue.cancellationResult ?? null,
    threadId: queue.threadId ?? cancelledTurn?.threadId ?? attemptThreadId, turnId: queue.turnId ?? cancelledTurn?.turnId ?? null };
  try {
    const args = selection?.sourceArgs ?? ROUTE_ARGS;
    const companyDenial = ['ttadk-quota-exhausted', 'ttadk-model-expired'].includes(reason);
    let brief = companyDenial ? originalBrief(args) : opts.brief;
    const prompt = text || (brief ? 'Read ' + brief + ' and follow it.' : '');
    if(reason==='ttadk-quota-exhausted')brief=await automaticHandoffBrief({
      taskDir:queueDispatchTaskDir({taskDir:opts['task-dir']??routeFlag(args,'task-dir'),cwd:opts.cwd,name:opts.name}),
      cwd:opts.cwd,brief,out:opts.out,reportFile:opts['report-file'],name:opts.name,from,reason,prompt});
    if(reason==='ttadk-quota-exhausted')tracker?.set({handoffBrief:brief,
      finalLine:`Automatic continuation after TTADK quota exhaustion; handoff brief: ${brief}. Successor uses the same task directory and workspace.`});
    const code = await rerouteWorker({ args, depth: REROUTE_DEPTH, from, sourceKind: PROF?.kind, reason, prompt,
      claim: (companyDenial || reason === MODEL_NOT_FOUND) && from.threadId
        ? () => claimWorkerHandoff(from.account, from.threadId, from.turnId, opts, reason) : undefined,
      opts: { ...opts, brief, owner: tracker?.sessionId ?? opts.owner,queueSelection:selection }, policy, onHandoff: () => tracker?.end(0) });
    if (code !== 0) selection?.onFailure?.(code);
    if (code === 8 || code === 9) tracker?.result('needs-user');
    else if (code !== 0) tracker?.result(reason === MODEL_NOT_FOUND ? 'needs-user' : 'failed');
    await finish(code);
  } catch (e) { selection?.onFailure?.(7); console.error(`reroute-failed: ${e.message}`); await finish(7); }
};
if (stagedQueueSuccessor) {
  let rollbackRequested = false;
  process.on('message', async message => {
    if (message?.kind !== 'queue-successor-rollback' || !awaitingQueueCutover || rollbackRequested || done
      || activeTurn?.threadId !== message.thread || activeTurn?.turnId !== message.turn || !activeTurn) return;
    rollbackRequested = true;
    const { threadId, turnId } = activeTurn;
    try {
      recordTurnInterruptRequest(account ?? 'main', threadId, turnId, { kind: 'cutover-rollback', at: Date.now() });
      await call('turn/interrupt', { threadId, turnId }, { timeoutMs: 2500 });
    } catch { /* The controller still verifies the turn and can use the exact-turn fallback. */ }
    if (process.connected) process.send({ kind: 'queue-successor-rollback-attempted', thread: threadId, turn: turnId }, () => {});
  });
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {
  if (awaitingQueueCutover) { queueCutoverAborted=true;releaseQueueCutover?.(); }
  if (!activeTurn || done) {
    if (!done || process.listenerCount(signal) === 1) finish(signalExit(signal));
    return;
  }
  // Stopping an observer (including its launcher or a release handoff) does not
  // authorize cancelling provider work. Owners stop turns with `interrupt`.
  tracker?.set({ mayRun: true, detachedSignal: signal });
  console.error(`follower detached on ${signal}; turn ${activeTurn.turnId} remains on the hub; reattach with wait`);
  finish(signalExit(signal));
});
// Nobody is at the hub to answer a worker, so every server→client request gets a valid refusal. Approvals don't
// arrive under approvalPolicy never; a question tells the worker to report it instead of waiting.
const NO_USER = 'No user is available to answer in this session. Do not wait for one: finish what you can, then end '
  + 'the turn with a final message whose first line starts with QUESTION (after your task id, if you have one) and states the question.';
const REPLIES = {
  'item/commandExecution/requestApproval': () => ({ decision: 'decline' }),
  'item/fileChange/requestApproval': () => ({ decision: 'decline' }),
  'execCommandApproval': () => ({ decision: 'denied' }),
  'applyPatchApproval': () => ({ decision: 'denied' }),
  'item/permissions/requestApproval': () => ({ permissions: {} }),
  // Computer Use asks (an MCP elicitation from node_repl) before it uses each app, and Browser use before each site it
  // reaches. Accept only the apps / sites this worker was launched with (--computer-use-apps / --browser-origins), for
  // this session; decline everything else, as before. Each decision is logged to --log for audit.
  // Both browser runtimes ask: node_repl (browser-setup's config) and cua_repl (the ChatGPT app's unified-computer-use
  // plugin, enabled on the app's own home — 2026-11-10: the MacBook's main account used it, every site was declined
  // because only node_repl was recognised, and Codex reported "The user declined approval").
  'mcpServer/elicitation/request': (p) => {
    const blob = JSON.stringify(p ?? {});
    const fromRepl = ['node_repl', 'cua_repl'].includes(p?.serverName);
    const pick = (k) => (blob.match(new RegExp(`"tool_params":\\{[^}]*?"${k}":"([^"]+)"`)) || blob.match(new RegExp(`"${k}":"([^"]+)"`)) || [])[1] ?? null;
    const app = pick('app') ?? pick('bundle_id') ?? pick('bundleId');
    let origin = pick('origin');
    if (!origin) { const u = pick('url'); try { origin = u ? new URL(u).origin : null; } catch {} }
    const isCU = fromRepl && /"connector_id":"(unified-)?computer-use"|computer.?use/i.test(blob) && !!app;
    const isBU = fromRepl && /"connector_id":"browser-use"|browser.?use|origin/i.test(blob) && !!origin;
    const proof = isBU && browserProof?.server.listening && Date.now() < browserProof.expiresAt
      && origin === new URL(browserProof.url).origin;
    const ok = (isCU && CU_APPS.includes(app)) || (isBU && (proof || originAllowed(origin)));
    if (opts.log) try {
      appendWorkerLog(JSON.stringify({ accessApproval: { server: p?.serverName ?? null, kind: isBU ? 'origin' : isCU ? 'app' : 'unknown', target: (isBU ? origin : app) ?? null,
        decision: ok ? 'accept' : 'decline', at: Date.now(), ...(isCU || isBU ? {} : { raw: blob.slice(0, 2000) }) } }) + '\n');
    } catch {}
    if (!ok && isBU) console.error(`browser-origin declined: ${origin} is not in --browser-origins (${BU_ORIGINS.join(',') || 'none'}). A redirect to a login/SSO host usually means the site is not signed in on that domain in the user's Chrome, or the brief opened the wrong domain; not a wrong browser or machine.`);
    return ok ? { action: 'accept', content: {}, ...(proof ? {} : { _meta: { persist: 'session' } }) } : { action: 'decline' };
  },
  'item/tool/call': () => ({ contentItems: [{ type: 'inputText', text: 'Not available in this session.' }], success: false }),
  'item/tool/requestUserInput': (p) => ({ answers: Object.fromEntries((p.questions ?? []).map((q) => [q.id, { answers: [NO_USER] }])) }),
};
const connectionLost = (message) => {
  if (exitCode != null) {
    const source=`${account??'main'}/${activeTurn?.threadId??opts.thread??'unknown'}/${activeTurn?.turnId??'unknown'}`;
    const text=`Queue cutover BLOCKED: hub connection lost before interruption was confirmed. Source ${source} may still be running without its follower. Recover the exact original turn and reconcile any accepted successor in reroute.json before dispatching again.`;
    console.error(`queue-cancel-unconfirmed: ${text}`);
    try { appendWorkerAlert({...tracker?.metadata(),event:'message',kind:'queue-cutover-blocked',severity:'risk',wake:true,mayRun:true,text},`queue-disconnected:${source}`); } catch {}
    finish(exitCode);
  } else if (!done && streamCompletion && !streamCompletion.reporting) {
    const observed = streamCompletion;
    observed.reporting = true;
    redactionStatusOnly = true;
    report(activeTurn.threadId, { id: activeTurn.turnId, status: 'completed', items: [] }, observed.final, observed.usage,
      { evidence: observed.evidence.snapshot(), live: true, completedEvent: false, unconfirmed: true })
      .catch(error => { console.error(`codex-worker: disconnected report failed: ${error.message}`); finish(TRUNCATED_EXIT); });
  } else if (!done && !streamCompletion?.reporting) die(message);
};
ws.onclose = () => connectionLost(`hub connection closed (${hub}); is it running? (codex-worker hub)`);
ws.onerror = () => connectionLost(`cannot reach the hub at ${hub}; probe with codex-worker list --limit 1, start with codex-worker hub only if unreachable, and tell the global-rules owner`);
ws.onmessage = (ev) => {
  const line = String(ev.data);
  let m; try { m = JSON.parse(line); } catch { return; }
  if(m.id!==undefined&&!m.method&&!pending.has(m.id)) {
    if(logFile)try {appendWorkerLog(JSON.stringify({rpc:'late-reply',id:m.id,at:Date.now()})+'\n');}catch{}
    return; // An expired reply cannot affect observation or dump its payload.
  }
  browserStartup.observe(m);
  if (m.id !== undefined && pending.has(m.id) && !m.method) {
    const p = pending.get(m.id); pending.delete(m.id);
    if (logFile && p.audit) try { appendWorkerLog(JSON.stringify({ rpc: 'reply', id: m.id,
      method: p.method, ok: !m.error, at: Date.now() }) + '\n'); } catch {}
    m.error ? p.reject(Object.assign(new Error(`${m.error.code}: ${m.error.message}`), { rpcError: m.error, rpcMethod: p.method }))
      : p.resolve(m.result); return;
  }
  if (done) return; // During cancellation only the interrupt RPC reply is still relevant.
  appendWorkerLog(line + '\n');
  if (m.id !== undefined && m.method) {
    if (activeTurn && notificationHasWork(m) && (m.params?.threadId === activeTurn.threadId || m.params?.turnId === activeTurn.turnId)) {
      markWorkStarted();
      for (const h of handlers) h(m);
    }
    const reply = REPLIES[m.method];
    write(reply ? { jsonrpc: '2.0', id: m.id, result: reply(m.params || {}) }
      : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `${m.method} is not supported by codex-worker` } });
    return;
  }
  if (!activeTurn && attemptThreadId && m.params?.threadId === attemptThreadId && notificationHasWork(m)) markWorkStarted();
  if (!activeTurn && ['start', 'turn', 'wait'].includes(cmd)
    && m.params?.threadId === (attemptThreadId ?? opts.thread) && earlyNotifications.length < 1000) earlyNotifications.push(m);
  for (const h of handlers) h(m);
};
await new Promise((resolve) => { ws.onopen = () => { listConnected = true; resolve(); }; });

const init = async () => { await call('initialize', { clientInfo: { name: 'codex-worker', version: '1.1.0' } }); write({ jsonrpc: '2.0', method: 'initialized', params: {} }); };
const waitBrowserTools = async threadId => {
  if (!TRAE_EXTENSION_BROWSER && !TRAE_HEADLESS_BROWSER) return;
  setupPhase = 'MCP playwright readiness';
  const requested = Number(process.env.CODEX_WORKER_MCP_READY_TIMEOUT_MS ?? (cmd === 'browser-health' ? 10000 : 130000));
  const remaining = setupMs ? setupMs - (Date.now() - setupStarted) - 1000 : requested;
  const timeoutMs = Math.max(1, Math.min(Number.isFinite(requested) && requested > 0 ? requested : 130000, remaining));
  try {
    await browserStartup.wait(threadId, { timeoutMs, readStatus: () => call('mcpServerStatus/list', { threadId }) });
  } catch (error) {
    tracker?.result('failed', { phase: 'browser-preflight', thread: threadId, settled: true,
      mayRun: false, finalLine: error.message });
    throw error;
  }
};
const textInput = (t) => [{ type: 'text', text: t }];
const readTurns = async (threadId) => (await call('thread/read', { threadId, includeTurns: true })).thread?.turns ?? [];
const turnState = (thread, liveThread) => readTurnState({ account: account ?? 'main', thread, liveThread,
  readThread: threadId => call('thread/read', { threadId, includeTurns: true }) });
const currentTurn = async (thread, liveThread) => (await turnState(thread, liveThread)).turn;
const lastMessage = (items) => (items ?? []).filter((i) => i.type === 'agentMessage' && i.text).at(-1)?.text;
const printFinal = (final) => {
  if (!final) return;
  if (opts.out) {
    if (outBaseline !== undefined && outputStat() !== outBaseline) {
      console.error('output-conflict: --out changed during the turn; it may be a worker-written file. Use a separate final-message destination.');
    } else {
      try { replaceRegularFile(path.resolve(opts.out), final + '\n'); }
      catch { console.error('output-conflict: --out is unavailable or unsafe'); }
    }
  }
  console.log(`final: ${maskPasswordStyleValues(final.split('\n').find((l) => l.trim()) ?? '').text}`);
};
const accountHome = () => PROF?.home ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
const quarantineFinal = (final, base) => {
  if (!final) return null;
  const save = file => {
    const target = assertMaskTarget(file);
    replaceRegularFile(target, final + '\n', { exclusive: true });
    return target;
  };
  if (base) {
    const ext = path.extname(base);
    try { return save(base.slice(0, base.length - ext.length) + '.incoherent' + (ext || '.md')); }
    catch { console.error('incoherent-final: preferred quarantine path unavailable'); }
  }
  for (const root of [accountHome, safeTempRoot]) {
    let directory;
    try {
      const prefix = assertMaskTarget(path.join(root(), 'incoherent-final-'));
      directory = fs.mkdtempSync(prefix);
      return save(path.join(directory, 'final.md'));
    } catch {
      if (directory) try { fs.rmSync(directory, { recursive: true, force: true }); } catch {}
    }
  }
  return null;
};
const replaceFinalWithNotice = notice => {
  if (!opts.out) return true;
  try {
    const target = assertMaskTarget(opts.out);
    if (outBaseline !== undefined && outputStat() !== outBaseline) throw Error('--out changed during the turn');
    replaceRegularFile(target, notice + '\n');
    return true;
  } catch {
    console.error('incoherent-final: could not replace --out; treat its contents as stale');
    return false;
  }
};
// A cyberPolicy block is recorded for the nightly review as kind:'policy-block' on every account. TTADK stops there
// (telemetry only, no pause); TRAE also writes its 983-style family restriction below (until the next 00:00 UTC).
const recordPolicyBlock = (model, error) => {
  try { appendPolicyBlock(rulesLog(), policyBlockRecord({ account, vendor: PROF?.kind === 'trae' ? 'trae' : 'codex', model, error })); } catch {}
};
// Prints the outcome and exits: status, usage, the final message's first line (whole message to --out).
const report = async (threadId, turn, final, usage, observation = {}) => {
  if (!observation.unconfirmed && terminalHubTurn(turn.status)) await reapTurnTools(threadId, turn);
  if (awaitingQueueCutover && turn.status==='failed') {
    process.send?.({kind:'reroute-successor-failed',thread:threadId,turn:turn.id},()=>{});
    queueCutoverAborted=true;outcomeSkip=true;releaseQueueCutover?.();
    await finish(1);return;
  }
  if (awaitingQueueCutover) {
    await queueCutover;
    if (queueCutoverAborted) { outcomeSkip=true;await finish(143);return; }
  }
  if (!observation.unconfirmed && terminalHubTurn(turn.status)) {
    const receipt = turnReceiptId(threadId, turn.id);
    try { admittedTurns.get(receipt)?.(); } catch { /* The reload census can reconcile it. */ }
    admittedTurns.delete(receipt);
    settleKitTurn(workerScript, threadId, turn.id);
  }
  // Historical wait followers may never set activeTurn. Retire the notice from
  // confirmed turn evidence, before asynchronous readback/reporting can yield.
  if(!observation.unconfirmed&&['completed','failed','interrupted'].includes(turn.status))
    settleQueueChoice({account:account??'main',thread:threadId,turn:turn.id},'ended');
  const interruptedAt = !observation.unconfirmed && turn.status === 'interrupted'
    ? ownerInterruptAt(account ?? 'main', threadId, turn.id) : undefined;
  const ownerInterrupted = Number.isFinite(interruptedAt);
  if (ownerInterrupted) outcomeSkip = true;
  // Publish before historical readback or redaction yields to a quota poll.
  tracker?.update({ reporting: true, thread: threadId, turn: turn.id, status: turn.status });
  if (observation.live && observation.evidence?.pendingFinal) {
    const item = turn.items?.findLast(item => isCompletedFinalItem(item)
      && (!observation.evidence.pendingItemId || item.id === observation.evidence.pendingItemId));
    final = item?.text ?? streamCompletion?.final ?? final;
  }
  final ??= lastMessage(turn.items);
  if (!final && turn.status === 'completed' && !observation.unconfirmed && !observation.live) {
    const loaded = (await readTurns(threadId).catch(() => [])).find(t => t.id === turn.id);
    if (loaded?.items?.length) turn = { ...turn, items: loaded.items };
    final = lastMessage(turn.items);
  }
  let ageHint;
  if (!observation.unconfirmed && ['completed', 'failed', 'interrupted'].includes(turn.status)) {
    try { ageHint = recordRetirementEvidence(account ?? 'main', threadId, turn.id, 'ended'); }
    catch { console.error('retirement hint: launch metadata unavailable'); }
    if (ageHint) console.log(ageHint);
  }
  const resourceMetadata = { ...tracker?.metadata(), by: opts.by, account: account ?? 'main', thread: threadId,
    project: opts.project ?? tracker?.metadata().project, task: opts.task ?? tracker?.metadata().task, name: opts.name };
  if (!observation.unconfirmed && ['interrupted', 'cancelled', 'failed'].includes(turn.status)) {
    const cleanup = await cleanupTerminalLeases(resourceMetadata, { confirmed: true, toolsRunning: turnHasRunningTools(turn) });
    tracker?.set({ terminalLeaseCleanup: cleanup });
    if (cleanup.returned.length || cleanup.retained.length) console.log(`terminal leases: returned=${cleanup.returned.map(row => row.id).join(',') || 'none'} retained=${cleanup.retained.map(row => row.id).join(',') || 'none'}`);
    if (cleanup.retained.length) appendWorkerAlert({ ...tracker?.metadata(), event: 'message', kind: 'terminal-lease-cleanup', severity: 'risk', wake: true,
      text: `Terminal turn ${turn.id} retained leases: ${cleanup.retained.map(row => `${row.id}: ${row.reason}`).join('; ')}. Verify holder/tool cleanup before returning them.` }, `terminal-leases:${threadId}:${turn.id}`);
  }
  const resourceState = completionLeases(resourceMetadata);
  const rawPolicyBlock = isPolicyBlock(turn);
  const missingModel = opts.model ?? actualModel;
  if (missingModel && ['start', 'turn'].includes(cmd) && !rawPolicyBlock && !observation.unconfirmed
    && turn.status === 'failed' && !workStarted && !turnHasWork(turn) && !final && isModelNotFound(turn.error)) {
    // Replay requires a fresh readback of the latest turn, not just the notification.
    const readback = ROUTE_ARGS ? await boundedTransportRead(() => readTurns(threadId)).catch(() => null) : null;
    const turns = Array.isArray(readback) ? readback : [];
    if (!workStarted && !turnHasWork(turns.find(source => source.id === turn.id))) {
      outcomeSkip = true;
      try { recordMissingModel(missingModel, threadId, turn.id); }
      catch { console.error('model-not-found: could not persist the cooldown or history'); }
      const source = turns.at(-1);
      if (source?.id === turn.id && source.status === 'failed' && Array.isArray(source.items))
        return autoReroute(MODEL_NOT_FOUND, { model: missingModel, threadId, turnId: turn.id });
      if (ROUTE_ARGS) console.log('reroute-skipped: model rejection left unconfirmed work');
      tracker?.result('needs-user', { reason: MODEL_NOT_FOUND, thread: threadId, turn: turn.id, mayRun: false });
      await redactEndedTurn(threadId);
      return finish(1);
    }
  }
  const providerError = JSON.stringify(turn.error ?? '');
  const traePlanDenied = PROF?.kind === 'trae' && !observation.unconfirmed && turn.status === 'failed'
    && failureKind(providerError) === 'plan-quota';
  const ttadkDenial = PROF?.kind === 'ttadk' && !rawPolicyBlock && !observation.unconfirmed && turn.status === 'failed'
    ? ttadkModelDenial(turn.error) : null;
  const quota = turn.status === 'failed' && !ttadkDenial ? quotaLimitMatch(providerError) : null;
  const ttadkLimit = PROF?.kind === 'ttadk' && !rawPolicyBlock && !observation.unconfirmed ? quotaLimitRecord(quota) : null;
  if (ttadkLimit) {
    try { writeJson(path.join(PROF.home, 'quota-limit.json'), ttadkLimit); }
    catch (error) { console.error('quota-limit: could not record TTADK quota: ' + error.message); }
  }
  let personalDenied = configuredPersonalAccounts(ACCOUNTS).includes(account ?? 'main') && !observation.unconfirmed && turn.status === 'failed'
    && isUsageLimitExceeded(turn.error);
  const traeFailureModel = PROF?.kind === 'trae' ? (opts.model ?? actualModel ?? threadModel(PROF.home, threadId)) : null;
  if (traePlanDenied) noteFailure(PROF.home, providerError, Date.now(), traeFailureModel);
  const accessFailure = !!traeFailureModel && !rawPolicyBlock && turn.status === 'failed' && isModelAccessFailure(providerError);
  const familyRestricted = !!traeFailureModel && !rawPolicyBlock && turn.status === 'failed' && /\b983\b/.test(providerError);
  const completion = classifyCompletion({ turn: (personalDenied || ttadkLimit || ttadkDenial || traePlanDenied) ? { ...turn, error: null } : accessFailure ? { ...turn, status: 'transport-failed' } : turn,
    final, leases: resourceState.held, ...observation });
  const truncated = completion?.status === 'TRUNCATED' ? completion : null;
  const uncertain = completion?.status === 'uncertain' ? completion : null;
  if (completion) turn = { ...turn, status: completion.status };

  if (PROF?.kind === 'ttadk' && turn.status === 'completed') outcomeInput = usage?.inputTokens;
  if (PROF?.kind === 'trae' && !observation.unconfirmed) saveQueue(PROF.home, threadId, { state: 'ready', turnId: turn.id, at: Date.now() });
  if (!actualModel || PROF?.kind === 'ttadk') observeModel(rolloutTurnModel(PROF?.home ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'),
    sessionPath, threadId, turn.id), threadId, turn.id);
  const deniedModel = ttadkDenial
    ? modelId(opts.model ?? actualModel ?? savedLaunch(account, threadId)?.defaults?.model) : null;
  if (deniedModel) {
    console.log(`ttadk-model-expired: ${account}/${deniedModel} model permission ${ttadkDenial.reason}`);
    try { recordTtadkModelDenial(PROF.home, deniedModel, ttadkDenial); }
    catch (error) { console.error('model-unavailable: could not record TTADK model: ' + error.message); }
  }
  // A family mismatch (or a cross-family sub-agent) fails a review; missing evidence only warns, so a hub that exposes no
  // model for its turns cannot turn every finished review into a failure. An explicit --require-model stays strict.
  const explicitStrict = opts['require-model'] === true || opts['require-model'] === 'on';
  const rejectedModel = strictReviewModel && (modelMismatch || (explicitStrict && (!actualModel || !REQUESTED_MODEL)));
  if (strictReviewModel && !rejectedModel && !actualModel) console.log(`actual-model: unknown (requested ${REQUESTED_MODEL ?? 'default'}; no execution evidence from this hub)`);
  const leaseOnly = truncated?.reasons.length === 1 && resourceState.held.length > 0
    && truncated.reasons[0] === 'worker still holds res leases';
  const incoherent = turn.reason === 'incoherent-final' || (!observation.unconfirmed
    && (turn.status === 'completed' || leaseOnly) && isIncoherentFinal(final));
  if (incoherent) {
    const reason = 'incoherent-final';
    const taskDir = opts['task-dir'] ?? tracker?.metadata().taskDir ?? (logFile ? path.dirname(logFile) : null);
    const base = opts.out ?? (taskDir ? path.join(taskDir, 'codex-last.md') : null);
    let saved = null;
    if (turn.reason === reason && turn.quarantinePath) {
      try {
        const existing = assertMaskTarget(turn.quarantinePath);
        if (fs.statSync(existing).isFile()) saved = existing;
      } catch {}
    }
    if (!saved) {
      if (!final) final = lastMessage((await readTurns(threadId).catch(() => [])).find(t => t.id === turn.id)?.items);
      saved = quarantineFinal(final, base);
    }
    const recovery = saved ? `Quarantined final: ${saved}` : `Final recoverable only from thread ${threadId}, turn ${turn.id}`;
    const currentOut = replaceFinalWithNotice(`${reason}. ${recovery}`);
    const leases = resourceState.held.map(({ id, holder, pid }) => ({ id, holder, pid }));
    const leaseLine = `Held leases: ${leases.map(lease => lease.id).join(', ') || 'none'}${resourceState.complete ? '' : ' (metadata incomplete)'}`;
    const finalLine = [reason, recovery, currentOut ? null : '--out may be stale', leaseLine,
      ageHint ? 'consider retiring this thread' : null].filter(Boolean).join(' — ');
    outcomeTurn = { ...turn, status: 'failed', error: { message: reason } };
    outcomeFinal = '';
    recordModelEvidence(threadId, turn.id, 'failed');
    console.log(`turn failed: ${finalLine}`);
    tracker?.result('failed', { thread: threadId, turn: turn.id, status: 'failed', settled: true,
      mayRun: false, reason, finalLine, leases, outFile: saved });
    await redactEndedTurn(threadId, saved);
    await finish(1);
    return;
  }
  recordModelEvidence(threadId, turn.id, completionKind(turn));
  if(queueCutoverIdentity)recordCutoverTerminal(readQueueCutover(queueCutoverIdentity.owner,queueCutoverIdentity.id),
    {account:account??'main',thread:threadId,turn:turn.id},turn.status);
  if (rejectedModel) console.error(`review-model-rejected: requested ${REQUESTED_MODEL ?? 'default'}, actual ${actualModel ?? 'unknown'}, delegated ${delegatedModels.map((row) => row.model).join(', ') || 'none'}`);
  console.log(`turn ${turn.status}${turn.error ? ' error=' + JSON.stringify(turn.error) : ''}`);
  const errorText = JSON.stringify(turn.error ?? '');
  if (personalDenied) {
    const cached = readQuotaCache(process.env.QUOTA_CACHE || path.join(rulesShared(), 'quota.json'));
    const row = cached?.codexAccounts?.find(row => row.name === (account ?? 'main'));
    const denialObservation = row && { ...row, seenAt: row.seenAt ?? cached.checkedAt };
    recordPersonalProviderDenial({ shared: rulesShared(), account: account ?? 'main', error: turn.error, thread: threadId, turn: turn.id,
      observation: denialObservation });
    personalDenied = !!activePersonalProviderDenial({ shared: rulesShared(), account: account ?? 'main', observation: denialObservation });
    const message = `${account ?? 'main'} provider usageLimitExceeded denial. Route new work to an eligible account. The owning orchestrator raises any reset card directly with the user under the standing approval of 2026-11-24.`;
    if (personalDenied) console.log(message);
    if (personalDenied && tracker?.owner) appendWorkerAlert({ ...tracker.metadata(), thread: threadId, turn: turn.id,
      event: 'message', kind: 'risk', severity: 'risk', wake: true, text: message }, `${account ?? 'main'}-provider-denial:${threadId}:${turn.id}`);
  }
  if (turn.status === 'failed' && failureKind(errorText) === 'thread-too-large') {
    // Do not wait for another hub read while retry/reroute timers are still armed.
    outcomeTurn = turn; outcomeFinal = final ?? lastMessage(turn.items) ?? '';
    return rejectRequestBuffer(threadId, { turn: turn.id, workStarted: workStarted || turnHasWork(turn),
      final: outcomeFinal, terminalTurn: observation.unconfirmed?null:turn, canCompact: !observation.unconfirmed, allow: !observation.unconfirmed && !rawPolicyBlock });
  }
  const policyBlock = rawPolicyBlock;
  if (policyBlock) {
    // Without --account there is no profile home: the block is still printed and logged with model=null.
    const model = opts.model ?? (PROF?.home ? threadModel(PROF.home, threadId) : null);
    recordPolicyBlock(model, turn.error);
    const action = policyBlockAction(PROF?.kind);
    console.log(`security-policy-block: ${account ?? 'this account'}${model ? ` / ${model}` : ''} — OpenAI cyberPolicy flagged this turn for possible cybersecurity risk. Do not retry this thread or resend the same content to another GPT account; re-route with route.mjs ... --adversarial (company non-GPT models only, never a GPT reviewer). ${action.restrictFamily ? 'Recorded as a TRAE family restriction (like a 983 restriction) for the nightly review.' : 'Recorded for the nightly review; no model or account pause.'}`);
  }
  // A rate-limited / concurrency failure (e.g. the TTADK gateway's QPM limit): retry once on the same account, then
  // re-route without it (user, 2026-11-07).
  // The TTADK token quota (daily / hourly, shared by all models) is used up: retrying or switching models can't help.
  if (quota) {
    console.log(`quota-exhausted: ${account ?? 'this account'}'s ${quota[1].toLowerCase()} token quota is used up until ${quota[2]} (all models). Don't retry: re-route with route.mjs ... ${failureExclusion('exclude-account',account,'quota-exhausted',threadId,turn.id)} (TRAE takes it next; if it needs personal quota, route.mjs asks the user first)`);
  } else if (turn.status === 'failed' && /rate.?limit|qpm|too many requests|429|concurren/i.test(JSON.stringify(turn.error ?? ''))) {
    console.log(`rate-limited: retry this task once on ${account ?? 'this account'} (codex-worker turn); if it fails again, re-route with route.mjs ... ${failureExclusion('exclude-account',account,'rate-limited',threadId,turn.id)}`);
  }
  // The Chrome extension's native host ("ChatGPT for Chrome") comes and goes; while it is down the browser runtime
  // says "Browser is not available: chrome" (seen 2026-11-07; back within a minute on its own).
  if (/Browser is not available: chrome/.test(JSON.stringify(turn.error ?? '') + (final ?? lastMessage(turn.items) ?? ''))) {
    console.log(`browser-unavailable: the Chrome extension host is not connected (ps -axo comm= | grep -E '^/.*/extension-host/macos/[^/]+/ChatGPT for Chrome$'). Make sure Chrome is running, wait a minute and retry once; if it fails again, re-route after excluding this failed account/lane (route.mjs browser ${failureExclusion('exclude-account',account,'browser-unavailable',threadId,turn.id)})`);
  }
  // TRAE: every failed turn is recorded and every completed one clears the record; repeated or hard failures pause it.
  // A cyberPolicy block is content policy, not an infrastructure failure. The kind:'policy-block' row above is logged
  // on both accounts; on TRAE it also leaves the same family restriction as a 983 signal (until the next 00:00 UTC,
  // then probed), while TTADK stays telemetry-only and never pauses.
  if (PROF?.kind === 'trae') {
    const model = opts.model ?? threadModel(PROF.home, threadId);
    if (traePlanDenied) console.log('trae-paused: enterprise plan quota exhausted; route.mjs skips non-exempt TRAE models until a recovery probe succeeds');
    else if (turn.status === 'completed') noteSuccess(PROF.home, model);
    else if (policyBlock) {
      const p = notePolicyRestriction(PROF.home,
        `cyberPolicy blocked this turn: ${JSON.stringify(turn.error ?? '').slice(0, 140)}`, Date.now(), model);
      if (p) console.log(`trae-restricted: TRAE's ${p.pool} models are restricted until ${new Date(p.pausedUntil).toLocaleTimeString()} (${p.reason}); re-route this task with route.mjs ... --adversarial (it moves to the next non-GPT family)`);
      else console.log('security-policy-block: no model is known for this thread, so no TRAE family restriction was written (the kind:policy-block row is still logged)');
    } else if (accessFailure) recordModelAccess(traeFailureModel);
    else if (familyRestricted || (turn.status === 'failed' && completion?.status !== 'transport-failed')) {
      const p = noteFailure(PROF.home, providerError, Date.now(), model ?? traeFailureModel);
      if (p?.modelPause) console.log(unavailableHint(p));
      else if (p) console.log(`trae-paused: ${pausedWhat(p)} until ${new Date(p.pausedUntil).toLocaleTimeString()} (${p.reason}); re-route this task with route.mjs ... ${p.pool ? `(it moves to the next model family; ${failureExclusion('exclude-lane',`${account}:${p.pool}`,'trae-family-paused',threadId,turn.id)} for this task)` : failureExclusion('exclude-account',account,'trae-paused',threadId,turn.id)}`);
      else if (model) console.log(`trae-failed: a ${model} turn failed on TRAE (not paused yet); for an infrastructure error re-route this task with route.mjs ... ${failureExclusion('exclude-lane',`${account}:${model.toLowerCase()}`,'trae-failed',threadId,turn.id)} (not a --failures step)`);
    }
  }
  if (PROF?.kind === 'ttadk' && turn.status === 'failed' && !policyBlock && !ttadkDenial && failureKind(errorText) === 'unavailable') {
    const p = noteFailure(PROF.home, errorText, Date.now(), opts.model ?? actualModel);
    if (p?.modelPause) console.log(unavailableHint(p));
  }
  if (usage) console.log(`usage (thread total) input=${usage.inputTokens} cached=${usage.cachedInputTokens} output=${usage.outputTokens}`);
  if (!final && turn.status === 'failed') final = lastMessage((await readTurns(threadId).catch(() => [])).find(t => t.id === turn.id)?.items);
  outcomeTurn = turn; outcomeFinal = final ?? '';
  printFinal(final);
  await redactEndedTurn(threadId);
  if ((personalDenied || ttadkLimit || deniedModel) && ROUTE_ARGS && !BACKGROUND && !opts['no-auto-continue'] && !rejectedModel && !policyBlock) {
    const current = await boundedTransportRead(() => call('thread/read', { threadId, includeTurns: true })).catch(() => null);
    if (current && !transportSourceBlock({ result: current, threadId, sourceTurn: turn.id })) {
      recordOutcome(1);
      await autoReroute(deniedModel ? 'ttadk-model-expired' : ttadkLimit ? 'ttadk-quota-exhausted' : 'provider-quota-denied', {
        model: deniedModel, threadId, turnId: turn.id, workStarted: workStarted || turnHasWork(turn) || turnHasWork(current.thread.turns.at(-1)),
      });
      return;
    }
    console.log('reroute-skipped: provider-denied turn terminal state is unconfirmed; reconcile before replacement');
  }
  if (completion?.status === 'transport-failed' && !rejectedModel && !policyBlock) {
    recordOutcome(1);
    const continueCommand = [process.execPath,workerScript,'--account',account ?? 'main','turn','--thread',threadId,
      ...(opts.model ? ['--model',opts.model] : []),...(opts.effort ? ['--effort',opts.effort] : []),TRANSPORT_CONTINUE_MESSAGE].map(shellQuote).join(' ');
    const notify = message => {
      const line = `[transport-retry] ${message}`;
      console.error(line);
      appendWorkerAlert({ ...tracker.metadata(),event:'message',kind:'transport-retry',text:message,wake:false },`transport-retry:${account}:${threadId}:${turn.id}:${message.startsWith('stopped')?'stop':'start'}`);
      return line;
    };
    const quotaBlock = async () => {
      if (configuredPersonalAccounts(ACCOUNTS).includes(account ?? 'main') && activePersonalProviderDenial({ shared: rulesShared(), account: account ?? 'main',
        observation: readQuotaCache(process.env.QUOTA_CACHE || path.join(rulesShared(), 'quota.json'))?.codexAccounts?.find(row => row.name === (account ?? 'main')) }))
        return `${account ?? 'main'} provider quota denial is active; reroute`;
      const health = transportHealthBlock({home:PROF?.home ?? process.env.CODEX_HOME ?? path.join(os.homedir(),'.codex'),model:opts.model ?? actualModel});
      if (health) return health;
      try {
        const payload = PROF?.kind === 'ttadk' ? null : await boundedTransportRead(() => call(PROF?.kind === 'trae' ? 'model/internalUsage/read' : 'account/rateLimits/read',{}));
        return transportQuotaBlock({kind:PROF?.kind,account:account ?? 'main',payload});
      } catch { return 'lane quota could not be confirmed'; }
    };
    const switchBlock = providerOff('continuation');
    let block = switchBlock ? switchBlock : accessFailure || familyRestricted ? 'provider model access unavailable; re-route to a healthy lane'
      : opts['no-auto-continue'] ? '--no-auto-continue' : resourceState.held.length ? 'worker still holds res leases' : await quotaBlock();
    if (!block) block = claimTransportContinuation(account ?? 'main',threadId,turn.id);
    if (!block) {
      tracker?.update({mayRun:false,phase:'transport-backoff'});
      notify(`one continuation on ${account ?? 'main'}/${opts.model ?? actualModel ?? 'default'} after 60s; thread=${threadId} turn=${turn.id}`);
      await new Promise(resolve => setTimeout(resolve,TRANSPORT_BACKOFF_MS));
      block = await quotaBlock();
      if (!block) {
        // A different follower/owner may have started work during the backoff.
        try {
          const fresh = await boundedTransportRead(() => call('thread/read',{threadId,includeTurns:true}));
          block = transportSourceBlock({result:fresh,threadId,sourceTurn:turn.id});
        } catch { block = 'fresh hub state could not be confirmed after backoff'; }
      }
      if (!block) {
        const model = opts.model ?? actualModel;
        auditStart(model,opts.sandbox,{thread:threadId,name:opts.name,transportRetry:true});
        activeTurn = null; workStarted = false; workStartedAt = null; runningCommands.clear(); quietNoted = false;
        actualModel = actualModelSource = actualModelProvider = null; delegatedModels.length = 0;
        outcomeTurn = null; outcomeFinal = ''; outcomeInput = undefined; redactionPromise = null; done = false;
        const continuationContext = workerContext(account ?? 'main', threadId, true);
        maskAudit = captureMaskAudit({ cwd: opts.cwd ?? continuationContext?.cwd,
          paths: [logFile], taskDirectory: opts['task-dir'] ?? continuationContext?.taskDir ?? (logFile ? path.dirname(logFile) : null) });
        tracker?.update({reporting:false,status:'inProgress',mayRun:true});
        markOutputStart();
        let nextTurn;
        try {
          markTransportContinuationStarting(account ?? 'main',threadId,turn.id);
          toolProcessScope = null;
          const continuation = talkbackContext(threadId);
          await boundedTransportRead(() => callWithWorkerSandbox('thread/resume', { threadId,
            config: workerConfig(TRAE_MCP_CONFIG, continuation.config.shell_environment_policy.set, threadId) }));
          const started = await boundedTransportRead(() => call('turn/start',{threadId,input:textInput(TRANSPORT_CONTINUE_MESSAGE),model,effort:opts.effort,
            sandboxPolicy:turnSandbox(),approvalPolicy:CU_APPS.length || BU_ORIGINS.length ? APPROVAL_POLICY : undefined}));
          nextTurn = started.turn?.id ?? started.turnId;
          if (!nextTurn) throw Error('no turn id');
        } catch {
          outcomeSkip = true;
          const line = notify(`stopped: continuation start unconfirmed; inspect thread=${threadId} before any new turn. Continue only after confirming idle: ${continueCommand}`);
          tracker?.result('failed',{thread:threadId,mayRun:true,finalLine:line});
          await finish(7); return;
        }
        saveTransportContinuation(account ?? 'main',threadId,turn.id,nextTurn);
        follow(threadId,nextTurn);
        return;
      }
    }
    const line = notify(`stopped: ${block}${accessFailure || familyRestricted ? '' : `; continue manually: ${continueCommand}`}`);
    tracker?.result('failed',{thread:threadId,turn:turn.id,status:'transport-failed',mayRun:false,finalLine:line});
    await finish(1);
    return;
  }
  if (cmd === 'wait' && tracker?.metadata().reportFile) {
    const prior = readEvents().findLast(row => row.account === (account ?? 'main') && row.thread === threadId
      && row.turn === turn.id && Number.isFinite(row.reportSince));
    if (prior) tracker.set({ reportSince: prior.reportSince });
  }
  const continuation = truncated ? continuationCommand({ script: workerScript, account: account ?? 'main',
    thread: threadId, owner: tracker?.owner, out: opts.out, log: opts.log }) : null;
  if (truncated && tracker?.owner) appendWorkerAlert({ ...tracker.metadata(), thread: threadId, turn: turn.id,
    event: 'message', kind: 'risk', severity: 'risk', wake: true,
    text: `TRUNCATED: ${truncated.reasons.join('; ')}. Reply tail: ${maskPasswordStyleValues(final ?? '').text.slice(-200) || '(none)'}. `
      + `Held leases: ${truncated.leases.map(lease => `${lease.id} by ${lease.holder} pid=${lease.pid}`).join(', ') || 'none'}${resourceState.complete ? '' : ' (lease metadata incomplete)'}. Continue: ${continuation}` },
    `truncated:${account}:${threadId}:${turn.id}`);
  if (uncertain && tracker?.owner) appendWorkerAlert({ ...tracker.metadata(), thread: threadId, turn: turn.id,
    event: 'message', kind: 'info', wake: false,
    text: `completion uncertain: ${uncertain.reasons.join('; ')}; inspect the recorded output` },
    `completion-uncertain:${account}:${threadId}:${turn.id}`);
  tracker?.result(ownerInterrupted ? 'owner-interrupted' : truncated ? 'truncated' : uncertain ? 'observed' : rejectedModel ? 'failed' : /^(?:\S+\s+)?(?:BLOCKED|QUESTION)\b/.test(final?.trim() ?? '') ? 'needs-user'
    : turn.status === 'completed' ? 'finished' : 'failed', { thread: threadId, turn: turn.id, status: turn.status, mayRun: false,
      ...(ownerInterrupted ? { interruptedAt } : {}),
      ...(turn.status === 'completed' && reviewHowTo ? { reportReview: parseReviewVerdict(final) } : {}),
      ...(truncated ? { mayRun: !!observation.unconfirmed, settled: !observation.unconfirmed, leases: truncated.leases, continuation } : {}),
      reason: completion ? completion.reasons.join('; ') : rejectedModel ? 'review model rejected' : turn.status === 'completed' ? null : JSON.stringify(turn.error ?? turn.status),
      finalLine: [maskPasswordStyleValues(final?.split('\n').find((line) => line.trim()) ?? '').text,
        ageHint ? 'consider retiring this thread' : ''].filter(Boolean).join(' — ') });
  const infrastructureMiss = (!ttadkDenial && ['trae', 'ttadk'].includes(PROF?.kind) && failureKind(errorText) === 'unavailable')
    || (PROF?.kind === 'trae' && /access (temporarily )?restricted|\b983\b/i.test(errorText));
  if (!(strictReviewModel && modelMismatch) && turn.status === 'failed' && ROUTE_ARGS && !BACKGROUND && !workStarted && !turnHasWork(turn) && !final
    && (infrastructureMiss || (policyBlock && (routeFlag(ROUTE_ARGS, 'security') || routeFlag(ROUTE_ARGS, 'adversarial'))))) {
    const observed = (await readTurns(threadId).catch(() => [])).find((t) => t.id === turn.id);
    if (observed?.status === 'failed' && Array.isArray(observed.items) && !turnHasWork(observed) && !workStarted) {
      await autoReroute(policyBlock ? 'policy-block' : failureKind(errorText) === 'unavailable' ? 'model-unavailable' : 'vendor-restriction', {}, policyBlock);
      return;
    }
    console.log('reroute-skipped: failed turn has work or its no-progress terminal state is unconfirmed');
  }
  await finish(truncated ? TRUNCATED_EXIT : rejectedModel ? 5 : turn.status === 'completed' || uncertain ? 0 : 1);
};
// Stall alarm: no event for this turn in --stall-min minutes (default 30, 0 = off) ends the follower with exit 4 so the
// orchestrator wakes up. The turn keeps running on the hub. A worker waiting on its own sub-agents can be quiet that long,
// so check before acting: `status`, child threads (parent_thread_id) under <home>/sessions/, then `wait` again, steer
// or interrupt.
// TRAE's queue signal (2026-11-13): while a turn waits in TRAE's model queue the hub sends `queue/status` notifications
// ({threadId, turnId, state, position, message}); they carry this thread's id, so they already count as progress below —
// a worker printing `queued:` lines is waiting, not stalled. Print on a state change or a ≥10% position move (at most
// one line a minute), and the wait's length once it clears. `status --thread` reads the last state from the file.
const LONG_COMMAND_MAX_MIN = Number(process.env.CODEX_WORKER_LONG_COMMAND_MAX_MIN ?? 240);
const runningCommands = new Set(); let quietNoted = false;
const follow = (threadId, turnId, items = [], submittedAt = null) => {
  firstWorkSubmittedAt = submittedAt;
  clearTimeout(setupAlarm);
  const runningTools = new Set(items.filter(item => isToolItem(item) && turnHasRunningTools({items:[item]})).map(item => item.id));
  for (const item of items) if (item.type==='commandExecution' && runningTools.has(item.id)) runningCommands.add(item.id);
  handlers.push((m) => {
    const p=m.params ?? {}, item=p.item;
    if (p.threadId && p.threadId!==threadId || p.turnId && p.turnId!==turnId
      || p.threadId!==threadId && p.turnId!==turnId || !isToolItem(item) || !item.id) return;
    if (m.method === 'item/started') {
      runningTools.add(item.id);
      if (item.type === 'commandExecution') runningCommands.add(item.id);
    } else if (m.method === 'item/completed') { runningTools.delete(item.id); runningCommands.delete(item.id); quietNoted = false; }
  });
  activeTurn = { threadId, turnId };
  tracker?.update({ thread: threadId, turn: turnId, turnStartedAt: submittedAt, model: opts.model ?? null, mayRun: true });
  announceSuccessor(threadId);
  if (stagedQueueSuccessor) process.send({kind:'reroute-successor',thread:threadId,turn:turnId,worker:tracker?.metadata()},()=>{});
  const context = talkbackContext(threadId);
  const relay = createTalkbackRelay({ ...context.metadata, turn: turnId }, (line) => console.error(line));
  handlers.push(relay);
  for (const item of items) relay({ method: 'item/completed', params: { threadId, turnId, item } });
  recordModelEvidence(threadId, turnId);
  console.log(`thread=${threadId} turn=${turnId}`);
  const recordQueue = ['trae','ttadk'].includes(PROF?.kind) ? createQueueRecorder(PROF.home, opts.model ?? threadModel(PROF.home, threadId), submittedAt) : null;
  if (recordQueue) cleanups.add(() => recordQueue.stop());
  let final, usage, last = Date.now();
  const evidence = completionEvidence(items);
  streamCompletion = { evidence, reporting: false };
  let periodicBusy = false;
  const periodic = async () => {
    if (done || handingOff || streamCompletion.reporting) return;
    void pollWorkerQuota({ owner: tracker?.owner });
    if (periodicBusy) return;
    periodicBusy = true;
    let reportingHere = false;
    try {
      const response = await call('thread/read', { threadId, includeTurns: true }, { audit: false, timeoutMs: 3000 });
      const terminal = response.thread?.turns?.find(turn => turn.id === turnId && terminalHubTurn(turn.status));
      if (terminal && !done && !streamCompletion.reporting) {
        reportingHere = true;
        streamCompletion.reporting = reporting = true;
        await report(threadId, terminal, streamCompletion.final, streamCompletion.usage,
          { evidence: evidence.snapshot(), live: true, completedEvent: false });
      }
    } catch (error) {
      if (!done) {
        console.error(`worker periodic check: ${error.message}`);
        if (reportingHere) finish(1);
      }
    }
    finally { periodicBusy = false; }
  };
  const quotaAlarm = setInterval(periodic, Math.max(20, Number(process.env.CODEX_WORKER_PERIODIC_MS) || 60000));
  quotaAlarm.unref(); cleanups.add(() => clearInterval(quotaAlarm));
  void pollWorkerQuota({ owner: tracker?.owner });
  let runningSince = Date.now(), completedItems = 0;
  const noticePolicyAtFollow = !STRONG_QUEUE && queuePolicy()?.enabled;
  let queueSince = !noticePolicyAtFollow && PATIENCE_MIN != null && !BACKGROUND
    ? (STRONG_QUEUE ? submittedAt : null) ?? Date.now() : null;
  let queuePosition = null, lastPrintedQueue = null, queuePrinted = null;
  const previousQueue = PROF?.home ? readQueue(PROF.home, threadId) : null;
  if (previousQueue?.turnId===turnId && Number.isFinite(previousQueue.firstWorkAt)) firstWorkObservedAt=previousQueue.firstWorkAt;
  if (turnHasWork({items}) || previousQueue?.turnId === turnId && previousQueue.workStarted
    && ['ready','waiting','queued'].includes(previousQueue.state)) {
    workStarted = true; workStartedAt ??= Date.now();
  }
  let observedQueueSince = previousQueue?.turnId === turnId && ['waiting', 'queued'].includes(previousQueue.state)
    ? previousQueue.since : null;
  let queueEpisodeHadWork = previousQueue?.turnId === turnId && !!previousQueue.workStarted;
  if (previousQueue?.turnId === turnId && previousQueue.state === 'tool-active') observedQueueSince=previousQueue.since;
  if ((noticePolicyAtFollow || STRONG_QUEUE)&&Number.isFinite(observedQueueSince) && observedQueueSince >= 0 && observedQueueSince <= Date.now()) queueSince = observedQueueSince;
  if (previousQueue?.turnId === turnId && queueWaiting(previousQueue)) queuePosition=previousQueue.position;
  let lastActivityAt=previousQueue?.turnId===turnId ? previousQueue.lastActivityAt ?? 0 : 0;
  let lastAdvanceAt=previousQueue?.turnId===turnId ? previousQueue.lastAdvanceAt ?? observedQueueSince : null;
  let itemRevision=0, queueCompletedWorkRevision=0, noticeCheck=false, noteFileVersion, noteAt=0;
  let patienceSamples = [];
  let handingOff = false, reporting = false;
  let deferredCompletion = null;
  const queueControl = (method, params, controls = {}) => retryQueueControl(method,
    ({timeoutMs}) => call(method, params, {timeoutMs}),
    {...controls,onRetry:({method,attempt,attempts})=>console.error(`queue-control: ${method} transport timeout; retry ${attempt+1}/${attempts}`)});
  const readSourceTurn = async () => (await queueControl('thread/read',{threadId,includeTurns:true})).thread?.turns?.find(turn=>turn.id===turnId);
  const interruptSource = async ({onSent,started,midTurn=false,hasSuccessor=true}) => {
    onSent();
    await queueControl('turn/interrupt',{threadId,turnId},{beforeRetry:async()=>{
      const turn=deferredCompletion?.turn??await readSourceTurn();
      return turn?.status==='inProgress' && Array.isArray(turn.items) && !started()
        && !runningTools.size && !turnHasRunningTools(turn) && (midTurn || !turnHasWork(turn));
    }}).catch(()=>{});
    const deadline=performance.now()+4000;
    let after;
    do {
      after=await readSourceTurn().catch(()=>null);
      const ended=deferredCompletion?.turn ?? after;
      if (terminalHubTurn(ended?.status)) await reapTurnTools(threadId, ended);
      if (ended?.status==='interrupted' || ended?.status==='cancelled') {
        recordTerminalAttempt({account:account??'main',thread:threadId,turn:turnId},ended.status);
        return {turn:ended,result:midTurn?'confirmed-interrupted':Array.isArray(ended.items)&&!turnHasWork(ended)&&!started()?'confirmed-interrupted-no-work':'interrupted-work-unconfirmed'};
      }
      if (ended?.status==='failed') return {turn:ended,result:turnHasWork(ended)?'confirmed-failed':'confirmed-failed-no-work'};
      if (ended?.status==='completed') return {turn:ended};
      if (performance.now()<deadline) await new Promise(resolve=>setTimeout(resolve,200));
    } while(performance.now()<deadline);
    if (after?.status==='inProgress' && (started() || !midTurn&&turnHasWork(after))) return {working:true};
    return {result:hasSuccessor?'interruption-unconfirmed':null};
  };
  const overlapOptions = {
    readQueueCutoverTurn:target=>target.account===(account??'main')&&target.thread===threadId&&target.turn===turnId
      ? Promise.resolve(deferredCompletion?.turn).then(turn=>turn??readSourceTurn()) : readQueueCutoverTurn(target),
    queueCompletedWorkRevision:()=>queueCompletedWorkRevision,
    stopQueueCutoverTurn:(target,controls={})=>stopQueueCutoverTurn(target,{...controls,readTurn:overlapOptions.readQueueCutoverTurn,
      ...(target.account===(account??'main')&&target.thread===threadId&&target.turn===turnId
        ? {interrupt:()=>queueControl('turn/interrupt',{threadId,turnId},{beforeRetry:async()=>(await readSourceTurn())?.status==='inProgress'})}: {})}),
  };
  let workedMs = previousQueue?.turnId === turnId ? (previousQueue.workedMinutesBefore ?? 0) * 60000 : 0;
  const previousWork = previousQueue?.turnId === turnId && previousQueue.workStarted
    && ['ready','waiting','queued'].includes(previousQueue.state);
  const workedBeforeKnown = !previousWork && !turnHasWork({items}) || previousWork
    && Number.isFinite(previousQueue.workedMinutesBefore)
    && (previousQueue.state !== 'ready' || Number.isFinite(previousQueue.workSegmentSince));
  let workSegmentSince = workStarted && queueSince == null
    ? previousWork && Number.isFinite(previousQueue.workSegmentSince) ? previousQueue.workSegmentSince : workStartedAt : null;
  const ownerRow={...context.metadata,turn:turnId,model:opts.model,effort:opts.effort,pid:process.pid,
    runId:tracker?.metadata().runId,name:opts.name??context.metadata.name};
  const saved = savedLaunch(account??'main',threadId);
  const ownerLaunch = {...saved,defaults:{...saved?.defaults,...opts}};
  ownerRow.model=modelId(opts.model??tracker?.metadata().model??ownerLaunch.model??(PROF?.home?threadModel(PROF.home,threadId):null)??'unknown');
  ownerRow.effort=opts.effort??ownerLaunch.effort??tracker?.metadata().effort??'unknown';
  const currentQueue = () => PROF?.home ? readQueue(PROF.home,threadId) : null;
  const recentNoteAt = () => {
    try {
      const st=fs.statSync(eventFile(),{bigint:true}), version=`${st.ino}:${st.size}:${st.mtimeNs}`;
      if (version!==noteFileVersion) {noteAt=lastQueueNoteAt(ownerRow,readEvents());noteFileVersion=version;}
    } catch { }
    return noteAt;
  };
  const clearQueueEpisode = (t = Date.now(), toolActivity = false, actualWork = true) => {
    const wasQueued = queueSince != null;
    if (!actualWork && !workStarted) {
      // A ready hint alone does not prove model execution or retire this notice.
      if(PROF?.home)saveQueue(PROF.home,threadId,{...currentQueue(),state:'ready',turnId,
        since:observedQueueSince,workStarted:false,at:t});
      return;
    }
    if (actualWork) markWorkStarted();
    workSegmentSince = wasQueued && currentQueue()?.state!=='tool-active' ? t : workSegmentSince ?? workStartedAt ?? t;
    if(wasQueued){runningSince=t;completedItems=0;}
    // Tool work pauses this episode. Require a new waiting notification after
    // the tool activity; a cached waiting sample is not proof the model is idle.
    const paused=toolActivity&&wasQueued&&noticePolicyAtFollow&&queueEpisodeHadWork;
    if (!paused) {
      queueSince = observedQueueSince = queuePosition = lastPrintedQueue = lastAdvanceAt = null;
      if (STRONG_QUEUE && !workStarted) queueSince = submittedAt ?? t;
      patienceSamples = [];
    }
    if (PROF?.home) saveQueue(PROF.home,threadId,{state:paused?'tool-active':'ready',turnId,since:observedQueueSince,workStarted,
      workedMinutesBefore:workedBeforeKnown?workedMs/60000:null,workSegmentSince,runningTools:runningTools.size,lastActivityAt,lastAdvanceAt,at:t});
    if (!paused) settleQueueChoice(ownerRow,'ended');
  };
  const chooseQueued = async state => {
    const startRevision=itemRevision;
    let option=state.choice.option ?? state.options.find(o=>o.id===state.choice.optionId);
    if (option?.type==='wait') {settleQueueChoice(ownerRow,'waiting');console.log(`queue-choice: ${opts.name} keeps waiting`);return;}
    handingOff=true;let cancelSent=false,cancellationConfirmed=false,terminalTurn=null,cutoverResult=null;
    try {
      const midTurn = !!state.queue.workStarted;
      const busy = turn => runningTools.size || turnHasRunningTools(turn) || queueBusy(currentQueue(),Date.now(),recentNoteAt());
      const reconcile = turn => {
        if (turn && ['completed','failed','interrupted'].includes(turn.status)) terminalTurn=turn;
        const queue = currentQueue();
        if (!sameQueueEpisode(queue,ownerRow,state.since)) return 'source turn is no longer in this queue episode';
        if (!midTurn && (queue.workStarted || workStarted || turnHasWork(turn))) return 'turn started during option validation';
        return queueChoiceSafety(turn,queue,{runningTools:runningTools.size,reporting,workStarted});
      };
      const before=await readSourceTurn();
      if (before?.status==='inProgress' && sameQueueEpisode(currentQueue(),ownerRow,state.since) && busy(before)) {
        deferQueueChoice(ownerRow,state.choice);handingOff=false;return;
      }
      const beforeError=reconcile(before);if(beforeError)throw Error(beforeError);
      const sourceArgs = queueSourceArgs(ownerRow,ownerLaunch).args;
      const source=sourceArgs??[];
      const held=heldTaskResources(source,opts.name);if(held)throw Error(held);
      if (routeFlag(source,'signing') || opts.signing) throw Error('signing work is protected; original queue retained');
      if (option?.type==='switch' && REROUTE_DEPTH>=2) throw Object.assign(Error('at most two reroute hops; original queue retained'),{exitCode:10});
      const automatic=state.choice.decidedBy==='auto';
      const requireFloor=automatic || option?.bestEligible;
      const now = Date.now();
      const sourceQueue = withQueueDrain(currentQueue(), now);
      if (automatic) {
        const policy = queuePolicy(now);
        if (midTurn || !policy?.enabled || !(policy.queueAutoChoiceAfterNotices>0) || REROUTE_DEPTH>=2)
          throw Error('automatic queue choice is disabled or outside its limits');
      }
      const context = option?.type==='switch' ? queueRouteContext(ownerRow,ownerLaunch,now) : null;
      if (automatic) {
        const best=automaticQueueOption(ownerRow,sourceQueue,ownerLaunch,context,state.noticeId,queuePolicy(now));
        if (!best || best.id!==option.id) throw Error('automatic queue choice is no longer eligible; original queue retained');
        option=best;
      }
      const route = context && queueOptionPlan(context,ownerRow,sourceQueue,option.candidateId,state.noticeId,state.choice.userOK,requireFloor);
      if(context) assertQueueOptionDispatchable(route,option,'replacement route refused');
      const interrupt = async (checkSuccessor = () => {}, markInterrupting = () => {}) => {
        await checkSuccessor();
        const current=await readSourceTurn();
        const error=reconcile(current);
        if(error || itemRevision!==startRevision || busy(current)) throw Error(error??'source became active before interruption');
        if (option.type === 'switch') {
          const at = Date.now(), liveContext = queueRouteContext(ownerRow, ownerLaunch, at);
          const liveQueue = withQueueDrain(currentQueue(), at);
          if (automatic && option.lowPriorityImprovementRequired && automaticQueueOption(ownerRow, liveQueue, ownerLaunch, liveContext, state.noticeId, queuePolicy(at))?.id !== option.id)
            throw Error('automatic replacement no longer improves on the live queue; original queue retained');
          assertQueueOptionDispatchable(queueOptionPlan(liveContext, ownerRow, liveQueue, option.candidateId, state.noticeId, state.choice.userOK, requireFloor),
            option,'replacement refused on recheck before source interruption');
        }
        checkSuccessor.assertCurrent?.();
        const after=await interruptSource({midTurn,hasSuccessor:option.type==='switch'&&!midTurn,
          onSent:()=>{markInterrupting();cancelSent=true;},started:()=>itemRevision!==startRevision||!midTurn&&workStarted});
        if (!after.result) {
          terminalTurn=after.turn??null;
          throw Error(after.turn?.status==='completed'?'source completed before interruption was confirmed'
            :after.working?'source began work during interruption':'source interruption was not confirmed');
        }
        cutoverResult=after.result;
        cancellationConfirmed = cutoverResult!=='interruption-unconfirmed';
        try {
          if(cancellationConfirmed&&PROF?.home)saveQueue(PROF.home,threadId,{state:'cancelled',position:null,turnId,firstWorkAt:firstWorkObservedAt,cancellationResult:cutoverResult,at:Date.now()});
          recordQueueAudit('queue-cancellation',{thread:threadId,turn:turnId,firstWorkAt:firstWorkObservedAt,
            waitMinutes:(Date.now()-state.since)/60000,cancellationResult:cutoverResult});
        } catch (e) {console.error(`queue cancellation audit: ${e.message}`);}
        return cutoverResult;
      };
      if(option?.type==='park') {
        const result=await interrupt();
        const stopped=deferredCompletion?.turn??await readSourceTurn();
        if(!Array.isArray(stopped?.items)||turnHasRunningTools(stopped)||!['interrupted','cancelled'].includes(stopped.status)
          || !['confirmed-interrupted','confirmed-interrupted-no-work'].includes(result))
          throw Object.assign(Error('park could not verify the interrupted source and its tool state'),{sourceTurn:stopped});
        const relaunchCommand=await queueParkRelaunch({args:sourceArgs,depth:Math.min(REROUTE_DEPTH,1),turn:stopped,
          from:{account:ownerRow.account,model:ownerRow.model,effort:ownerRow.effort,threadId,turnId,workStarted:midTurn,
            waitedMin:(now-state.since)/60000,predictedStartMin:queueRemainingWait(sourceQueue,now),cancellationResult:result},
          opts:{...opts,owner:ownerRow.owner},prompt:text|| (opts.brief ? 'Read '+opts.brief+' and follow it.' : '')});
        // Release the stopped follower's claim and finish its log work before
        // the owner can paste the relaunch command from the applied receipt.
        try {await redactEndedTurn();} catch {console.error('redaction warning: turn-end redaction could not complete');}
        settleQueueChoice(ownerRow,'parked',Date.now(),option,null,{choiceId:state.choice.id,relaunchCommand});outcomeSkip=true;tracker?.result('stalled',{reason:'owner parked queued turn',mayRun:false});
        console.log(`queue-choice: parked; no replacement launched. To relaunch:\n${relaunchCommand}`);finish(0);return;
      }
      let dispatchRefusal, applied=false;
      const code = await rerouteWorker({args:sourceArgs,depth:REROUTE_DEPTH,sourceKind:PROF?.kind,reason:'queue-too-slow',
        prompt:text || (opts.brief ? 'Read ' + opts.brief + ' and follow it.' : ''),
        from:{vendor:'codex',model:ownerRow.model,effort:ownerRow.effort,account:ownerRow.account,position:sourceQueue.position,
          waitedMin:(now-state.since)/60000,predictedStartMin:queueRemainingWait(sourceQueue,now),
          threadId,turnId,workStarted:midTurn,firstWorkAt:firstWorkObservedAt,cancellationResult:null},
        opts:{...opts,...overlapOptions,owner:ownerRow.owner,
          revalidateQueueRoute:()=>{
            const current=queueOptionPlan(queueRouteContext(ownerRow,ownerLaunch),ownerRow,sourceQueue,option.candidateId,state.noticeId,state.choice.userOK,requireFloor);
            assertQueueOptionDispatchable(current,option,'saved replacement route refused');
            return current;
          },
          onQueueCompletedSuccessor:()=>{cutoverResult='completed-successor-retained';cancellationConfirmed=true;terminalTurn=null;},
          onQueueLateInterrupt:()=>{cutoverResult='confirmed-late-interrupt';cancellationConfirmed=true;terminalTurn=null;},
          queueSelection:{option,noticeId:state.noticeId,owner:state.choice.owner,decidedBy:automatic?'auto':'owner',
          selectRoute:()=>route,midTurn,commitSource:interrupt,onCutoverCreated:id=>linkQueueChoiceCutover(ownerRow,state.choice.id,id),
          onRefusal:message=>{dispatchRefusal=message;},onApplied:successorThread=>{
            applied=true;
            settleQueueChoice(ownerRow,'selected',Date.now(),option,null,{choiceId:state.choice.id,successorThread});
            if(automatic) appendEvent({...ownerRow,event:'message',kind:'queue-stalled',wake:true,
              noticeId:state.noticeId,decidedBy:'auto',text:`Automatic queue decision for ${ownerRow.name} after ${state.noticeCount} notices; selected ${option.model}/${option.effort}@${option.account}.`});
          }}},
        onHandoff:async(result)=>{
          if(result==='confirmed-after-reconciliation')cancellationConfirmed=true;
          outcomeSkip=true;
          tracker?.result('re-routed',{reason:'queue-too-slow',mayRun:!cancellationConfirmed,finalLine:''});
          try { if(cancellationConfirmed) await redactEndedTurn(); } finally { detachHub();exitCode=null;tracker?.end(0); }
        }});
      if(!applied) {
        if(cancellationConfirmed) terminalTurn=deferredCompletion?.turn??await readSourceTurn().catch(()=>null);
        throw Object.assign(Error(dispatchRefusal??`replacement acceptance was not confirmed (dispatch exit ${code})`),{exitCode:code||7});
      }
      await finish(code);
    } catch(e) {
      if (cancelSent && !cancellationConfirmed) recordQueueAudit('queue-cancellation', {thread:threadId,turn:turnId,
        firstWorkAt:firstWorkObservedAt,waitMinutes:(Date.now()-state.since)/60000,cancellationResult:terminalTurn?.status ?? 'unconfirmed'});
      terminalTurn ??= e.sourceTurn ?? deferredCompletion?.turn;
      const failChoice = status => {
        const result=settleQueueChoice(ownerRow,e.rollbackUnconfirmed?'blocked':status,Date.now(),null,
          {exitCode:e.exitCode??7,reason:e.message,code:e.code},{choiceId:state.choice.id});
        const label=terminalTurn?.status==='completed'?'queue-choice-not-applied':'queue-choice-blocked';
        console.error(`${label}: ${e.message}${result?choiceRecoveryText(result):''}`);
      };
      if(terminalTurn&&!reporting) {
        handingOff=false;reporting=true;queueSince=observedQueueSince=null;
        failChoice('ended');
        if(PROF?.home)saveQueue(PROF.home,threadId,{state:'completing',turnId,reporting:true,workStarted,at:Date.now()});
        try{await report(threadId,terminalTurn,final,usage);}catch(error){console.error(`codex-worker: report failed: ${error.message}`);finish(1);}return;
      }
      const stillRunning = cancelSent && !cancellationConfirmed && (await readSourceTurn().catch(()=>null))?.status==='inProgress';
      const ended=cancelSent&&!stillRunning||reporting||done||queueSince==null;
      failChoice(ended?'ended':'waiting');
      if (e.rollbackUnconfirmed) tracker?.update({status:'blocked',reason:e.message,mayRun:true});
      // Work may have ended the queue episode, not the source turn. Keep the
      // retained original followed so its actual result still gets delivered.
      handingOff=false;
    }
  };
  const withQueueDrain = (queue,t) => {
    const [first]=patienceSamples,last=patienceSamples.at(-1);
    const span=first&&last?(last.t-first.t)/60000:0;
    const drainPerMin=span>=5&&t-last.t<=120000&&last.pos===queue?.position
      ? Math.max(0,(first.pos-last.pos)/span) : null;
    return {...queue,drainPerMin,drainMeasuredMinutes:span,drainMeasuredAt:last?.t??null};
  };
  // Use measured drain for an early decision, but never require drain to enforce the elapsed deadline.
  const savedQueueRetry=saved?.queueHandoffRetry?.turn===turnId?saved.queueHandoffRetry:null;
  let nextEarlyNoticeCheckAt=0,legacyRetryAt=savedQueueRetry?.retryAt??0,legacyFailures=savedQueueRetry?.failures??0;
  const checkPatience = (t, pos, sample = true) => {
    if (done || handingOff || reporting || queueSince == null || awaitingQueueCutover
      || (queueCutoverIdentity && readQueueCutover(queueCutoverIdentity.owner,queueCutoverIdentity.id)?.status==='source-unconfirmed')) return false;
    // Frequent notifications must not evict the two-minute baseline from the bounded sample window.
    if (sample && pos != null && pos > 0 && (!patienceSamples.length || t - patienceSamples.at(-1).t >= 10000)) patienceSamples.push({ t, pos });
    patienceSamples = patienceSamples.filter((s) => t - s.t <= 10 * 60000).slice(-61);
    const first = patienceSamples[0], last = patienceSamples.at(-1);
    const spanMin = first && last ? (last.t - first.t) / 60000 : 0;
    const drain = spanMin >= 5 && last.pos < first.pos ? (first.pos - last.pos) / spanMin : null;
    const predicted = drain > 0 && pos != null && pos > 0 ? pos / drain : null;
    const waitedMin = Math.max(0, (t - queueSince) / 60000);
    const policy = queuePolicy(t);
    if(t<legacyRetryAt){const choice=readQueueDecision(ownerRow)?.choice;if(!choice||choice.decidedBy==='auto')return false;}
    if(policy?.enabled) {
      const queue=currentQueue();
      if (!ownerRow.owner || noticeCheck || runningTools.size || !queueWaiting(queue) || !sameQueueEpisode(queue,ownerRow,observedQueueSince ?? queueSince)) {
        if (!STRONG_QUEUE) return false;
      } else {
        const candidate={...withQueueDrain(queue,t),workedMinutesBefore:workedBeforeKnown?workedMs/60000:null};
        if (queueBusy(candidate,t,recentNoteAt())) return false;
        const decision=recoverQueueChoice(ownerRow);
        if (decision?.since===queue.since && decision.retryAt>t) return false;
        if (decision?.since===queue.since && decision.status==='blocked') return false;
        if (decision?.since===queue.since && decision.choice) {
          const choice=claimQueueChoice(ownerRow,{policy,since:queue.since,now:t});if(choice)void chooseQueued(choice);
          return false;
        }
        if(t>=nextEarlyNoticeCheckAt && queueNoticeDue(ownerRow,candidate,t,policy)) {
          if (!decision && !queue.workStarted && t-queue.since<QUEUE_NO_MOVEMENT_MIN*60000) nextEarlyNoticeCheckAt=t+60000;
          noticeCheck=true;
          const revision=itemRevision, since=queueSince, episodeSince=queue.since;
          let noticePublished=false;
          const publish = turn => {
            const now=Date.now(), midTurn=!!candidate.workStarted;
            if (['completed','failed','interrupted'].includes(turn?.status)) return;
            const unsafe = queue => queueChoiceSafety(turn,queue,{runningTools:runningTools.size,reporting,workStarted});
            // A mid-turn reminder is advisory. Missing or stale tool history
            // must not silence it; any actual interruption still revalidates.
            const validate=(latest=currentQueue())=>!done&&!handingOff&&!reporting&&itemRevision===revision&&queueSince===since
              && sameQueueEpisode(latest,ownerRow,episodeSince)&&queueWaiting(latest)&&!runningTools.size
              && !!latest.workStarted===midTurn&&!queueBusy(latest,Date.now(),recentNoteAt())
              && (midTurn || !unsafe(latest));
            const latest=currentQueue();
            if (!validate(latest)) return;
            const event=notifyQueueOwner(ownerRow,withQueueDrain(latest,now),ownerLaunch,
              {now,policy,validate,confirmBeforeAction:midTurn && !!unsafe(latest)});
            noticePublished=true;
            if(event&&event.wake)console.log(event.summary);
            if (!midTurn && validate()) {
              const automatic=claimQueueChoice(ownerRow,{policy,since:episodeSince,now});if(automatic)void chooseQueued(automatic);
            }
          };
          void call('thread/read',{threadId,includeTurns:true},{audit:false,timeoutMs:3000}).then(
            response=>publish(response.thread?.turns?.find(turn=>turn.id===turnId)),
            error=>{if(candidate.workStarted) publish(null);else throw error;}
          ).catch(error=>{if(!done)console.error(`queue notice check: ${error.message}`);}).finally(()=>{noticeCheck=false;if(noticePublished)checkPatience(Date.now(),queuePosition,false);});
        }
      }
      // With automatic choices enabled, do not bypass the checked company-only
      // option via the legacy generic reroute.
      if (!STRONG_QUEUE || noticeCheck || ownerRow.owner && policy.queueAutoChoiceAfterNotices>0) return false;
    }
    // A scarce low-priority launch keeps its place unless the checked owner
    // protocol finds a measurably better successor. The legacy path can't prove that.
    if(opts.queueAlternative?.scarceLowPriority || workStarted||BACKGROUND||PATIENCE_MIN==null||!ROUTE_ARGS||t<legacyRetryAt)return false;
    // A saved strong launch can carry the patience hint from an older policy.
    const patienceMin = STRONG_QUEUE ? QUEUE_NO_WORK_DEADLINE_MIN : PATIENCE_MIN;
    const deadlineMin = STRONG_QUEUE ? patienceMin : Math.min(patienceMin, QUEUE_ALT_START_MIN ?? Infinity);
    const elapsed = waitedMin >= deadlineMin;
    if (STRONG_QUEUE) {
      const queued={...withQueueDrain(currentQueue(),t),since:queueSince,position:pos,lastAdvanceAt,workStarted};
      let due=queueHandoffDue(queued,t);
      if(!due&&waitedMin>=QUEUE_NO_MOVEMENT_MIN)try {
        due=initialQueueSwitchDue(ownerRow,queued,queueRouteContext(ownerRow,ownerLaunch,t));
      } catch { /* Unavailable quota evidence alone cannot cancel the source. */ }
      if(!due)return false;
    } else if (!elapsed && (predicted == null || predicted + waitedMin <= deadlineMin)) return false;
    if (STRONG_QUEUE && (!ROUTE_ARGS || REROUTE_DEPTH >= 2 || routeFlag(ROUTE_ARGS, 'signing')
      || heldTaskResources(ROUTE_ARGS, opts.name))) return false;
    // Latch before printing or sending the RPC: further queue/completion notifications must not race this handoff.
    handingOff = true; exitCode = 7;
    let queueExclusionRef;
    try {
      queueExclusionRef = exclusionEvidence(ROUTE_ARGS,opts,{account:account??'main',model:opts.model,threadId,turnId},'queue-too-slow');
    } catch { /* Live revalidation can still route without a renderable manual command. */ }
    const alt = QUEUE_ALT && queueExclusionRef ? QUEUE_ALT.replaceAll(queueExclusionRefPlaceholder,queueExclusionRef)
      : `route.mjs with --exclude-lane ${account ?? 'main'}:${opts.model ?? 'this model'} --exclude-reason ${queueExclusionRef ?? '<stall-or-queue-notice-id>'} and the same --failures`;
    const limit = deadlineMin < patienceMin ? `alternative start ${deadlineMin} (patience ${patienceMin})` : `patience ${patienceMin}`;
    const trigger=elapsed?`elapsed wait ${waitedMin.toFixed(1)} min >= ${limit}`
      :predicted!=null?`predicted start in ${Math.round(predicted)} min > ${limit}`
      :queueHasNotMoved({since:queueSince,position:pos,lastAdvanceAt},t)?`no queue movement for at least 5 min (${limit})`
      :`priority quota exhausted with unknown wait after at least 5 min (${limit})`;
    const line = `queue-too-slow: position ${pos ?? '?'}, drain ${drain == null ? 'unknown' : drain.toFixed(1)}/min, ${trigger} — re-route: ${alt}`;
    try { fs.writeSync(1, `${line}\n`); } catch { console.log(line); }
    if (opts.log) try { appendWorkerLog(JSON.stringify({ queueTooSlow: { position: pos, drainPerMin: drain,
      predictedStartMin: predicted == null ? null : Math.round(predicted), waitedMin, patienceMin, alt, at: t } }) + '\n'); } catch {}
    const cancel = async () => {
      let cancellationSent = false, cancellationConfirmed = false, cutoverResult = null, claimAt = null, replacementStarting = false, replacementRollbackVerified=false;
      const interrupt = async (checkSuccessor = () => {}, markInterrupting = () => {}) => {
        await checkSuccessor();
        const before=await readSourceTurn();
        if (!before || !Array.isArray(before.items) || before.status!=='inProgress' || turnHasWork(before) || workStarted || runningTools.size)
          throw Error('source turn started work or its status is unconfirmed');
        checkSuccessor.assertCurrent?.();
        const after=await interruptSource({onSent:()=>{markInterrupting();cancellationSent=true;},started:()=>workStarted});
        if(!after.result) {
          if(after.turn) deferredCompletion ??= {turn:after.turn};
          throw Error(after.working?'source began work during interruption':'source finished during interruption');
        }
        cutoverResult=after.result;
        cancellationConfirmed=cutoverResult!=='interruption-unconfirmed';
        try {
          if(cancellationConfirmed&&PROF?.home)saveQueue(PROF.home,threadId,{state:'cancelled',position:null,turnId,cancellationResult:cutoverResult,at:Date.now()});
          recordQueueAudit('queue-cancellation',{thread:threadId,turn:turnId,waitMinutes:waitedMin,cancellationResult:cutoverResult});
        } catch (e) {console.error(`queue cancellation audit: ${e.message}`);}
        return cutoverResult;
      };
      try {
        const before = await readSourceTurn();
        if (!before || !Array.isArray(before.items) || before.status!=='inProgress' || turnHasWork(before) || workStarted || runningTools.size)
          throw Error('source turn started work or its status is unconfirmed');
        if (STRONG_QUEUE && !claimWorkerHandoff(account,threadId,turnId,opts)) {
          console.log('reroute-skipped: automatic queue handoff already claimed or source turn changed');
          appendWorkerAlert({...ownerRow,event:'message',kind:'queue-cutover-blocked',severity:'risk',wake:true,text:`Source ${account}/${threadId}/${turnId} is still running; an earlier handoff claim needs reconciliation. The follower keeps observing it.`},`legacy-claim:${account}:${threadId}:${turnId}`);
          handingOff=false;exitCode=null;legacyRetryAt=Infinity;
          if(deferredCompletion?.turn && !reporting) {
            reporting=streamCompletion.reporting=true;
            await report(threadId,deferredCompletion.turn,final,usage,{evidence:evidence.snapshot(),live:true,completedEvent:true});
          }
          return;
        }
        if (STRONG_QUEUE) claimAt=savedLaunch(account,threadId)?.handoffClaims?.['turn:'+turnId];
        const code=await rerouteWorker({args:ROUTE_ARGS,depth:REROUTE_DEPTH,sourceKind:PROF?.kind,reason:'queue-too-slow',
          from:{vendor:'codex',account:account??'main',model:opts.model,effort:opts.effort,threadId,turnId,position:pos,
            waitedMin,predictedStartMin:predicted,workStarted:false,firstWorkAt:firstWorkObservedAt,cancellationResult:null},
          prompt:text || (opts.brief ? 'Read '+opts.brief+' and follow it.' : ''),opts:{...opts,...overlapOptions,queueExclusionRef,queueCommitSource:interrupt,
            onQueueLateInterrupt:()=>{cutoverResult='confirmed-late-interrupt';cancellationConfirmed=true;},
            onQueueCompletedSuccessor:()=>{cutoverResult='completed-successor-retained';cancellationConfirmed=true;},
            onQueueReplacementStarting:()=>{replacementStarting=true;},onQueueReplacementFailed:verified=>{replacementRollbackVerified=verified;}},
          onHandoff:async(result)=>{
            if(result==='confirmed-after-reconciliation')cancellationConfirmed=true;
            outcomeSkip=true;tracker?.result('re-routed',{reason:'queue-too-slow',mayRun:!cancellationConfirmed});
            try { if(cancellationConfirmed) await redactEndedTurn(); } finally { detachHub();exitCode=null;tracker?.end(0); }
          }});
        if(cutoverResult){await finish(code);return;}
        if ((!replacementStarting||replacementRollbackVerified) && !cancellationSent && claimAt != null) {
          const retained=await readSourceTurn().catch(()=>null);
          if (retained?.status==='inProgress' && Array.isArray(retained.items) && !turnHasWork(retained) && !workStarted)
            releaseWorkerHandoff(account,threadId,turnId,claimAt);
        }
        if(code===8||code===9||code===10) {
          appendWorkerAlert({...ownerRow,event:'message',kind:'queue-choice-failed',severity:'risk',wake:legacyFailures===0,text:`Queue handoff needs attention (exit ${code}); source ${account}/${threadId}/${turnId} is still running and its follower keeps observing it.`},`legacy-gate:${account}:${threadId}:${turnId}`);
        }
      } catch (e) {
        if(e.sourceTurn)deferredCompletion??={turn:e.sourceTurn};
        if(cancellationSent&&!cancellationConfirmed) {
          recordQueueAudit('queue-cancellation',{thread:threadId,turn:turnId,waitMinutes:waitedMin,cancellationResult:'unconfirmed'});
          console.error(`queue-cancel-unconfirmed: ${e.message}; check the original turn`);
          const after=await readSourceTurn().catch(()=>null);
          if(['completed','failed','interrupted','cancelled'].includes(after?.status)) deferredCompletion??={turn:after};
        } else console.error(`queue-replacement-failed: ${e.message}; source retained`);
        if(e.rollbackUnconfirmed){tracker?.update({status:'blocked',mayRun:true,reason:e.message});legacyRetryAt=Infinity;}
        if(replacementRollbackVerified&&!cancellationSent&&claimAt!=null){
          const retained=await readSourceTurn().catch(()=>null);
          if(retained?.status==='inProgress'&&Array.isArray(retained.items)&&!turnHasWork(retained)&&!workStarted)
            releaseWorkerHandoff(account,threadId,turnId,claimAt);
        }
      }
      handingOff=false;exitCode=null;legacyFailures++;legacyRetryAt=Math.max(legacyRetryAt,Date.now()+queueRetryDelayMs(legacyFailures));
      try{recordQueueHandoffRetry(account,threadId,turnId,legacyFailures,Number.isFinite(legacyRetryAt)?legacyRetryAt:null);}catch(error){console.error(`queue retry state: ${error.message}`);}
      if(legacyFailures===1) {
        const retained=deferredCompletion?.turn??await readSourceTurn().catch(()=>null);
        const state=retained?.status??'unconfirmed';
        appendWorkerAlert({...ownerRow,event:'message',kind:'queue-choice-failed',severity:'risk',wake:true,
          text:`Failed queue handoff; source ${account}/${threadId}/${turnId} state: ${state}. ${state==='inProgress'?'Its follower keeps observing it; retry uses 2/4/8/16/30-minute backoff.':state==='unconfirmed'?'The follower is observing it; terminal state is unconfirmed.':'The follower will deliver its terminal result.'}`},`legacy-failure:${account}:${threadId}:${turnId}`);
      }
      if(deferredCompletion?.turn && !reporting) {
        reporting=streamCompletion.reporting=true;
        await report(threadId,deferredCompletion.turn,final,usage,{evidence:evidence.snapshot(),live:true,completedEvent:true});
      }
    };
    void cancel().catch(error=>{handingOff=false;exitCode=null;legacyRetryAt=Math.max(legacyRetryAt,Date.now()+queueRetryDelayMs(++legacyFailures));console.error(`queue handoff: ${error.message}; source ${account}/${threadId}/${turnId} remains followed`);});
    return true;
  };
  resumeQueueAfterCutover=()=>checkPatience(Date.now(),queuePosition,false);
  let startObserved = false;
  const queueUpdate = (p) => {
    if (reporting || done) return;
    const t = Date.now(), state = String(p.state ?? 'queued');
    const pos = p.position != null && p.position !== '' && Number.isFinite(Number(p.position)) ? Number(p.position) : null;
    if (pos>0 && (!(queuePosition>0) || pos<queuePosition)) lastAdvanceAt=t;
    if ((pos!=null || state==='ready') && !(state==='ready'&&!workStarted)) queuePosition=pos;
    if (['waiting','queued'].includes(state)) {
      const wasToolActive=currentQueue()?.state==='tool-active';
      if (wasToolActive) lastAdvanceAt=t;
      if ((queueSince == null || wasToolActive) && workStarted && workSegmentSince != null) {
        workedMs += Math.max(0,t-(workSegmentSince ?? workStartedAt ?? t));
        workSegmentSince = null;
      }
      queueSince = Math.min(queueSince ?? t,t);
    }
    if (['waiting', 'queued'].includes(state) && observedQueueSince==null) {
      observedQueueSince=t;queueEpisodeHadWork=workStarted;
    }
    if (observedQueueSince!=null) lastAdvanceAt??=observedQueueSince;
    if (state==='ready') {
      if (queueSince) console.log(`queue cleared after ${Math.max(1, Math.round((t - queueSince) / 60000))}m`);
      clearQueueEpisode(t,false,false);
      recordQueue?.(p,t);
      return;
    }
    if (!['waiting','queued'].includes(state) && !workStarted) return;
    const queue = { state, lastActivityAt, lastAdvanceAt, modelId: ownerRow.model, position: pos, modelQuotaLowPriority: p.modelQuotaLowPriority === true, since: observedQueueSince, turnId,workStarted,
      workedMinutesBefore:workedBeforeKnown?workedMs/60000:null,firstWorkAt:firstWorkObservedAt,runningTools:runningTools.size,at: t };
    if (PROF?.kind === 'trae' && queueWaiting(queue)) Object.assign(queue,
      traeTurnQueueHistory({...queue,modelQuotaLowPriority:p.modelQuotaLowPriority},currentQueue()));
    if (PROF?.home) saveQueue(PROF.home, threadId, queue);
    recordQueue?.({...p,modelQuotaLowPriority:PROF?.kind === 'trae' && queueWaiting(queue) ? queue.modelQuotaLowPriority : p.modelQuotaLowPriority}, t);
    if (queueWaiting(queue)) { runningSince = null; completedItems = 0; if (checkPatience(t, pos)) return; }
    else {
      queueSince = observedQueueSince = queuePosition = lastPrintedQueue = lastAdvanceAt = null;
      patienceSamples = [];
      settleQueueChoice(ownerRow,'ended');
      return;
    }
    if (noticePolicyAtFollow && queueBusy(queue,t,recentNoteAt())) return;
    const prev = lastPrintedQueue;
    const moved = !prev || prev.state !== state
      || (pos != null && prev.position != null && Math.abs(pos - prev.position) >= Math.max(1, Math.ceil(prev.position * 0.1)));
    if (!moved || (queuePrinted != null && t - queuePrinted < 60000)) return;
    lastPrintedQueue = queue;
    queuePrinted = t;
    console.log(`queued: position ${pos ?? '?'} (${state})`);
  };
  if (queuePolicy()?.enabled || PATIENCE_MIN != null && !BACKGROUND) {
    const patienceAlarm = setInterval(() => checkPatience(Date.now(), queuePosition, false),
      STRONG_QUEUE || queuePolicy()?.enabled ? 1000 : Math.min(60000, Math.max(1000, PATIENCE_MIN * 6000)));
    patienceAlarm.unref(); cleanups.add(() => clearInterval(patienceAlarm));
  }
  if (STALL_MIN > 0) {
    const alarm = setInterval(() => {
    if (done || handingOff || reporting) return;
    // Queue patience owns known waiting turns, even when the stall and patience ticks coincide.
    if (queueSince != null && (queuePolicy()?.enabled || !workStarted && !BACKGROUND && PATIENCE_MIN != null)) {
      checkPatience(Date.now(), queuePosition, false); return;
    }
    const idle = (Date.now() - last) / 60000;
    if (idle < STALL_MIN) return;
    // A worker inside one long command (a build, a test run) emits no model events until it returns. That is work, not a
    // stall: keep following (2026-11-15: a 30+ min test run was reported stalled and the final message was never written).
    if (runningCommands.size && idle < LONG_COMMAND_MAX_MIN) {
      if (!quietNoted) { quietNoted = true; console.log(`quiet: no events for ${Math.round(idle)}m while a command is still running on turn ${turnId}; still following (up to ${LONG_COMMAND_MAX_MIN}m)`); }
      return;
    }
    const line = `stalled: no events for ${idle < 1 ? `${Math.round(idle * 60)}s` : `${Math.round(idle)}m`} on turn ${turnId} (thread ${threadId}); the turn is still running on the hub — check the actual turn and progress, then wait again, steer or interrupt; never delegate or request a model switch`;
    console.log(line);
    tracker?.result('stalled', { thread: threadId, turn: turnId, phase: 'follow', mayRun: true, finalLine: line });
    if (opts.log) try { appendWorkerLog(JSON.stringify({ stalled: true, idleMin: Math.round(idle), at: Date.now() }) + '\n'); } catch {}
    recordQueue?.({state:'waiting',position:queuePosition,progress:false},Date.now());
    if (PROF?.kind === 'trae') noteFailure(PROF.home, `stalled ${Math.round(idle)} min (queued for capacity?)`, Date.now(), opts.model ?? threadModel(PROF.home, threadId));
    finish(4);
    }, Math.min(60000, Math.max(20, STALL_MIN * 30000)));
    cleanups.add(() => clearInterval(alarm));
  }
  handlers.push((m) => {
    if (done) return;
    const p = m.params || {};
    if (p.threadId !== undefined && p.threadId !== threadId) return;
    if (p.turnId !== undefined && p.turnId !== turnId) return;
    evidence.observe(m);
    if(m.method==='item/completed'&&completedQueueItems({items:[{...p.item,status:'completed'}]}).length)queueCompletedWorkRevision++;
    if (m.method === 'item/started' && p.item?.type === 'agentMessage') streamCompletion.partial = { id: p.item.id, text: '' };
    if (m.method === 'item/agentMessage/delta') {
      if (streamCompletion.partial?.id !== p.itemId) streamCompletion.partial = { id: p.itemId, text: '' };
      streamCompletion.partial.text += p.delta ?? '';
      streamCompletion.final = streamCompletion.partial.text;
    }
    if (m.method === 'thread/tokenUsage/updated') streamCompletion.usage = p.tokenUsage;
    observeModel(modelObservation(m, threadId, turnId), threadId, turnId);
    if ((p.threadId === threadId || p.turnId === turnId) &&
      (notificationHasWork(m)
        || (m.method === 'thread/tokenUsage/updated' && p.tokenUsage?.total?.outputTokens > 0))) markWorkStarted();
    if (!startObserved && p.turnId === turnId && notificationHasWork(m)) {
      recordQueue?.({ state:'ready', firstWork:true });
      startObserved = true;
    }
    if (!reporting && (p.threadId === threadId || p.turnId === turnId)
      && notificationHasWork(m)) {
      lastActivityAt=Date.now();itemRevision++;
      clearQueueEpisode(lastActivityAt,isToolItem(p.item) || !!runningTools.size || !!m.id);
    }
    // Only this turn's or thread's own events count as progress; account-wide updates (rate limits…) don't.
    if (p.turnId === turnId || p.threadId === threadId || p.turn?.id === turnId) last = Date.now();
    if (m.method === 'item/completed' && runningSince != null) {
      completedItems++;
      recordQueue?.({ state: 'ready', position: null, progress: true,
        itemsPerMin: completedItems / Math.max((Date.now() - runningSince) / 60000, 1 / 60) });
    }
    if (m.method === 'item/completed' && p.item?.type === 'agentMessage' && p.item.text) final = streamCompletion.final = p.item.text;
    else if (m.method === 'thread/tokenUsage/updated') usage = p.tokenUsage?.total;
    else if (m.method === 'queue/status' && (p.turnId ? p.turnId === turnId && (!p.threadId || p.threadId === threadId) : p.threadId === threadId)) queueUpdate(p);
    else if (handingOff && m.method === 'turn/completed' && (p.turn?.id ?? p.turnId) === turnId) deferredCompletion = p;
    else if (!reporting && m.method === 'turn/completed' && (p.turn?.id ?? p.turnId) === turnId) {
      reporting = true;
      streamCompletion.reporting = true;
      queueSince = observedQueueSince = null;
      settleQueueChoice(ownerRow,'ended');
      if(PROF?.home)saveQueue(PROF.home,threadId,{state:'completing',turnId,reporting:true,workStarted,at:Date.now()});
      report(threadId, p.turn ?? { id: turnId, status: 'completed' }, final, usage,
        { evidence: evidence.snapshot(), live: true, completedEvent: true })
      // report() is async and this handler cannot await it: an unexpected throw must still end the follower normally
      // (status 1) instead of leaving it to the 30-minute stall alarm with the policy guidance unprinted.
      .catch((e) => { console.error(`codex-worker: report failed: ${e?.stack ?? e}`); finish(1); });
    }
  });
  for (const message of earlyNotifications.splice(0)) for (const handler of handlers) handler(message);
};

try {
  await init();
  if (cmd === 'browser-health') {
    if (PROF?.kind !== 'trae') die('browser-health requires a TRAE account');
    const started = await call('thread/start', { cwd: os.homedir(), ephemeral: true,
      sandbox: 'read-only', approvalPolicy: 'never', config: TRAE_MCP_CONFIG });
    const threadId = started.thread?.id ?? started.threadId;
    try {
      await waitBrowserTools(threadId);
      console.log(JSON.stringify({ traeBrowser: true, status: 'ready' }));
    } finally { await call('thread/unsubscribe', { threadId }).catch(() => {}); }
    await finish(0);
  } else if (cmd === 'start') {
    if (!opts.cwd || !initialPrompt) die('start needs --cwd and a prompt');
    // Browser / desktop threads (2026-11-10, the MacBook's main account): the ChatGPT app's unified-computer-use plugin
    // (cua_repl) needs the app's own runtime — under the CLI hub it accepted the site approval, then failed every call
    // with "Cannot read properties of undefined (reading 'timeoutMs')"; and an account set to auto-review declined the
    // approvals itself. So these threads turn that plugin off (node_repl + the chrome plugin remain, the path verified on
    // TTADK and b) and route approvals to this client, which answers them from --browser-origins / --computer-use-apps.
    // Per thread only: the app keeps using its plugin. (A dotted "plugins.…" key doesn't take effect; the nested form does.)
    const browserThread = CU_APPS.length > 0 || BU_ORIGINS.length > 0 || TRAE_HEADLESS_BROWSER;
    // How to reach Chrome and the desktop, told to the worker directly (2026-11-10: a MacBook worker followed a Claude
    // skill, looked for mcp__claude-in-chrome__* tools that a Codex session doesn't have, and stopped).
    // The chrome plugin must match the installed ChatGPT app, whose node_repl and browser service it talks to: the copy the
    // app unpacks itself (bundled-marketplaces) comes first; a cached "latest" can be newer than an old app (2026-11-10:
    // app 26.1007 on the MacBook — tabs opened, then every page call failed with "reading 'timeoutMs'").
    const chromePlugin = browserThread && !TRAE_EXTENSION_BROWSER && !TRAE_HEADLESS_BROWSER ? findChromePlugin() : null;
    const browserHowTo = !browserThread ? null : TRAE_HEADLESS_BROWSER ? [
      'Use Playwright MCP browser_* tools with headless isolated Chrome for public/local UI checks. This browser has no user sign-ins.',
      `Visit only the public/local sites in the task brief${BU_ORIGINS.length ? ` within these allowed sites: ${BU_ORIGINS.join(', ')}` : ''}. Report BLOCKED if the task requires a signed-in console.`,
    ].join('\n') : TRAE_EXTENSION_BROWSER ? [
      'Browser access in this TRAE thread goes through the Playwright MCP server connected to the user\'s Chrome by the Playwright Extension.',
      'Use the Playwright MCP tools: browser_navigate, browser_snapshot, browser_click, browser_type, browser_fill_form, browser_take_screenshot, and the other browser_* tools exposed by that server.',
      `Navigate only to sites the task brief needs, and only within these allowed sites (host patterns): ${BU_ORIGINS.join(', ')}. Nothing enforces this list technically: if the task seems to need another site, or a page redirects you outside it, stop and report BLOCKED with the URL instead of continuing. Never open the user's other tabs, mail, chats or personal pages.`,
      'Do not look for any other browser runtime, Chrome plugin, or Claude Code browser skill: they do not exist in this TRAE thread. If the extension or browser is unreachable, report BLOCKED with the exact Playwright error. "Extension connection timeout" means the extension/pairing or the TRAE hub\'s Chrome-profile access needs repair; the verified token flow does not show a manual approval dialog.',
    ].join('\n') : [
      'Browser and desktop access in this thread goes through the node_repl MCP server and its `js` tool (look for a tool from the node_repl server; in code mode call it from your exec script).',
      BU_ORIGINS.length ? `For Chrome, start with exactly this in node_repl js: const { setupBrowserRuntime } = await import(${JSON.stringify(path.join(chromePlugin ?? '<chrome plugin root>', 'scripts', 'browser-client.mjs'))}); const agent = await setupBrowserRuntime(); const chrome = await agent.browsers.get("chrome"); nodeRepl.write(await chrome.documentation()); — then follow that documentation. Work only in tabs you create, close them when done, never touch the user's other tabs. Sites you may open: ${BU_ORIGINS.join(', ')}; others are declined.` : null,
      CU_APPS.length ? `For desktop apps, in node_repl js: globalThis.sky = (await import("@oai/sky")).sky; then follow its documentation. Apps you may use: ${CU_APPS.join(', ')}; others are declined.` : null,
      'Do not look for mcp__claude-in-chrome__* tools, ToolSearch, or skills written for Claude Code (chrome-browser, claude-in-chrome): they do not exist in this session. If node_repl or the browser is not reachable, report BLOCKED with the exact error.',
    ].filter(Boolean).join('\n');
    const browserConfig = browserThread && !TRAE_EXTENSION_BROWSER && !TRAE_HEADLESS_BROWSER
      ? { ...TRAE_MCP_CONFIG, plugins: { 'unified-computer-use@openai-bundled': { enabled: false } } } : TRAE_MCP_CONFIG;
    const digest = loadDigest();
    const rulesVersion = rememberWorkerRules(digest);
    tracker?.set({ rulesVersion });
    checkNewThreadAdmission();
    checkModelAccessAdmission(opts.model);
    ensureTaskDispatch();
    const th = await callWithWorkerSandbox('thread/start', {
      cwd: path.resolve(opts.cwd), model: opts.model, sandbox: resSandboxConfig ? undefined : opts.sandbox, approvalPolicy: APPROVAL_POLICY,
      developerInstructions: [browserHowTo, projectWorkerInstructions(digest), reviewHowTo].filter(Boolean).join('\n'),
      ...(browserThread && !TRAE_EXTENSION_BROWSER && !TRAE_HEADLESS_BROWSER ? { approvalsReviewer: 'user' } : {}),
      config: workerConfig(browserConfig, sharedCliEnv),
    });
    const threadId = th.thread?.id ?? th.threadId;
    attemptThreadId = threadId;
    sessionPath = th.thread?.path ?? null;
    tracker?.set({ thread: threadId, mayRun: true, rolloutFile: sessionPath });
    saveLaunch(account ?? 'main', threadId, { ...opts, 'auto-reroute-depth': REROUTE_DEPTH }, resolveOwner(opts.owner), { ...modelEvidence(), rolloutFile: sessionPath, rulesVersion });
    if (PROF?.kind === 'trae') rememberThreadModel(PROF.home, threadId, opts.model);
    if (opts.name) await call('thread/name/set', { threadId, name: opts.name }).catch(() => {});
    const talkback = talkbackContext(threadId);
    const instructions = [browserHowTo, projectWorkerInstructions(digest), talkback.instructions, reviewHowTo].filter(Boolean).join('\n');
    const configured = await callWithWorkerSandbox('thread/resume', {
      threadId, config: workerConfig(browserConfig, talkback.config.shell_environment_policy.set), developerInstructions: instructions,
    }, { allowMissingRollout: true }).catch(error => {
      if (resSandboxConfig) throw error;
      return resumeFallback(error);
    });
    await waitBrowserTools(threadId);
    markOutputStart();
    if(stagedQueueSuccessor) await new Promise((resolve,reject)=>{
      const finish=error=>{process.off('message',allow);process.off('disconnect',lost);if(error)reject(error);else resolve();};
      const allow=message=>{if(message?.kind==='queue-successor-may-submit')finish();};
      const lost=()=>finish(Error('queue controller disconnected before dispatch'));
      process.on('message',allow);process.once('disconnect',lost);
      process.send({kind:'reroute-successor-starting',thread:threadId,worker:tracker?.metadata()},error=>{if(error)finish(error);});
    });
    const launchPrompt = [await browserProofInstruction(), ...(!configured ? [talkback.instructions, reportHowTo] : []), initialPrompt].filter(Boolean).join('\n\n');
    const submittedAt = Date.now();
    const ts = await call('turn/start', {
      threadId, input: textInput(launchPrompt), effort: opts.effort, model: opts.model,
      sandboxPolicy: opts.network !== undefined ? turnSandbox() : undefined,
    });
    if (stagedQueueSuccessor && (!(ts.turn?.id ?? ts.turnId) || ['failed','interrupted'].includes(ts.turn?.status)))
      throw Error('replacement turn/start did not return an accepted turn');
    follow(threadId, ts.turn?.id ?? ts.turnId, [], submittedAt);
  } else if (cmd === 'turn') {
    if (!opts.thread || !text) die('turn needs --thread and a prompt');
    ensureTaskDispatch();
    if (PROF?.kind === 'trae') checkModelAccessAdmission(opts.model ?? threadModel(PROF.home, opts.thread));
    if (compactBeforeTurn && !await compactIdle(opts.thread)) await compactUnconfirmed(opts.thread, compactBeforeTurn);
    const talkback = talkbackContext(opts.thread);
    const config = workerConfig(TRAE_MCP_CONFIG, talkback.config.shell_environment_policy.set);
    const resumedDigest=loadDigest();
    const loadNudge = workerLoadNudge(rulesShared(), talkback.metadata).message;
    const resumed = await callWithWorkerSandbox('thread/resume', { threadId: opts.thread, model: opts.model, config,
      developerInstructions:[projectWorkerInstructions(resumedDigest), talkback.instructions, reviewHowTo].filter(Boolean).join('\n') }).catch(error => {
      if (resSandboxConfig || opts.context === 'large') throw error;
      return resumeFallback(error);
    });
    if (compactBeforeTurn) {
      const outcome = !resumed ? 'failed' : !await compactIdle(opts.thread) ? 'unconfirmed' : await compactInPlace(opts.thread);
      if (outcome === 'unconfirmed') await compactUnconfirmed(opts.thread, compactBeforeTurn);
      if (outcome === 'policy-block') await compactPolicyBlocked(opts.thread);
      if (outcome === 'failed') {
        detachHub();
        await guardedLargeThread(`${compactBeforeTurn}; in-place compaction failed or is unavailable`);
      }
      console.log(`compacted: ${opts.thread}; continuing with the requested turn`);
    }
    const rulesVersion = resumed ? rememberWorkerRules(resumedDigest) : null;
    tracker?.set({ rulesVersion });
    sessionPath = resumed?.thread?.path ?? null;
    auditStart(opts.model??resumed?.thread?.model,opts.sandbox??resumed?.thread?.sandbox??undefined,{thread:opts.thread,name:resumed?.thread?.name??undefined});
    tracker?.set({ mayRun: true, rolloutFile: sessionPath });
    saveLaunch(account ?? 'main', opts.thread, { ...opts, 'auto-reroute-depth': REROUTE_DEPTH }, resolveOwner(opts.owner), { ...modelEvidence(), rolloutFile: sessionPath, rulesVersion });
    await waitBrowserTools(opts.thread);
    markOutputStart();
    const launchPrompt = [await browserProofInstruction(), ...(!resumed ? [talkback.instructions, reportHowTo] : []), loadNudge, turnPrompt].filter(Boolean).join('\n\n');
    const submittedAt = Date.now();
    const ts = await call('turn/start', {
      threadId: opts.thread, input: textInput(launchPrompt), effort: opts.effort, model: opts.model,
      sandboxPolicy: turnSandbox(), approvalPolicy: CU_APPS.length || BU_ORIGINS.length ? APPROVAL_POLICY : undefined,
    });
    if (PROF?.kind === 'trae' && opts.model) rememberThreadModel(PROF.home, opts.thread, opts.model);
    follow(opts.thread, ts.turn?.id ?? ts.turnId, [], submittedAt);
  } else if (cmd === 'wait') {
    if (!opts.thread) die('wait needs --thread');
    const resumed = resSandboxConfig
      ? await callWithWorkerSandbox('thread/resume', { threadId: opts.thread, config: resSandboxConfig })
      : await call('thread/resume', { threadId: opts.thread }).catch(() => null);
    sessionPath = resumed?.thread?.path ?? null;
    const t = await currentTurn(opts.thread, resumed?.thread);
    if (!t) die('thread has no turns', 3);
    if (t.status === 'unknown') die(`turn ${t.id} is unconfirmed; no live follower or matching hub status`, 3);
    if (t.status === 'inProgress') {
      const launch = savedLaunch(account ?? 'main', opts.thread);
      if (launch?.turn === t.id) tracker?.set({ rulesVersion: launch.rulesVersion });
      markOutputStart(); follow(opts.thread, t.id, t.items);
    }
    else { console.log(`thread=${opts.thread} turn=${t.id}`); await report(opts.thread, t); }
  } else if (cmd === 'steer' || cmd === 'reply') {
    if (!opts.thread || !text) die('steer needs --thread and a message');
    const resumed = await call('thread/resume', { threadId: opts.thread }).catch(() => null);
    const t = await currentTurn(opts.thread, resumed?.thread);
    if (!t || t.status !== 'inProgress') die(`no turn in progress (last: ${t?.status ?? 'none'}); use \`turn\` to start a new one`, 3);
    const r = await call('turn/steer', { threadId: opts.thread, expectedTurnId: t.id, input: textInput(text) });
    try {
      const hint = recordRetirementEvidence(account ?? 'main', opts.thread, t.id, 'steer');
      if (hint) console.log(hint);
    } catch { console.error('retirement hint: launch metadata unavailable'); }
    const queue = PROF?.home ? readQueue(PROF.home,opts.thread) : null;
    const queued = queue?.turnId === t.id && ['queued','waiting'].includes(queue.state);
    const age = Number.isFinite(queue?.since) ? Math.max(0,(Date.now()-queue.since)/60000).toFixed(1) : '?';
    console.log(`steered turn ${r.turnId ?? t.id}${queued ? `; queued ${age} min at position ${queue.position??'?'} (${queue.state}); the steer is delivered only when the turn runs, not answered yet` : ''}`); finish(0);
  } else if (cmd === 'interrupt') {
    let turnId = opts.turn;
    if (turnId === undefined) {
      const resumed = await call('thread/resume', { threadId: opts.thread }).catch(() => null);
      let t;
      try { t = await currentTurn(opts.thread, resumed?.thread); }
      catch { die('interrupt could not resolve the active turn; provide --turn <public turn-id>'); }
      if (!t || t.status !== 'inProgress') die(`no turn in progress (last: ${t?.status ?? 'none'}); specify --turn <public turn-id> for an explicitly known target`, 3);
      if (!validWorkerIdentifier(t.id)) die('interrupt received no valid active turn ID; provide --turn <public turn-id>');
      turnId = t.id;
    }
    if (!validWorkerIdentifier(turnId)) die('interrupt requires a valid public turn ID');
    markOwnerInterrupt(account ?? 'main', opts.thread, turnId);
    await call('turn/interrupt', { threadId: opts.thread, turnId });
    let stopped;
    const deadline=performance.now()+4000;
    do {
      // Persisted history can lag a resumed turn. Use the same exact-turn
      // tracker/hub reconciliation as status, steer and currentTurn.
      const observed=await turnState(opts.thread);
      stopped=observed.turn?.id===turnId ? observed.turn : observed.turns.find(t=>t.id===turnId);
      if(terminalHubTurn(stopped?.status))break;
      if(performance.now()<deadline)await new Promise(resolve=>setTimeout(resolve,200));
    }while(performance.now()<deadline);
    if(!terminalHubTurn(stopped?.status))
      die(`interrupt sent for turn ${turnId}; terminal readback unconfirmed; attempt remains live`,3);
    recordTerminalAttempt({account:account??'main',thread:opts.thread,turn:turnId},stopped.status);

    await reapTurnTools(opts.thread, stopped);
    settleKitTurn(workerScript, opts.thread, turnId);
    const context = workerContext(account ?? 'main', opts.thread, true);
    // A newer turn may already own this task's leases. Never clean it up
    // while observing an explicitly targeted historical interruption.
    if (Array.isArray(stopped.items) && (!context?.turn || context.turn === turnId)) {
      const cleanup = await cleanupTerminalLeases({ ...context, thread: opts.thread, account: account ?? 'main' },
        { confirmed: true, toolsRunning: turnHasRunningTools(stopped) });
      if (cleanup.retained.length) console.error(`terminal leases retained: ${cleanup.retained.map(row => row.id).join(',')}; holder or cleanup unverified`);
    }
    console.log(`interrupted turn ${turnId}`); finish(0);
  } else if (cmd === 'status') {
    if (!opts.thread) die('status needs --thread');
    const r = await turnState(opts.thread);
    const turns = r.turns;
    const lastTurn = r.turn;
    const q = PROF?.home ? readQueue(PROF.home, opts.thread) : null;
    // Only a turn still running, with a queue signal recorded for it, has queue info; otherwise say so plainly.
    const queue = lastTurn?.status === 'inProgress' && q && q.turnId === lastTurn.id && q.state !== 'ready'
      ? { state: q.state, position: q.position, since: q.since } : 'no queue info';
    const browserRuntime = ['ttadk','chatgpt'].includes(PROF?.kind ?? 'chatgpt')
      ? probeBrowserRuntime(account ?? 'main', { ...PROF, home: PROF?.home ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex') }) : null;
    console.log(JSON.stringify({ thread: opts.thread, name: r.thread?.name, turns: turns.length, last: lastTurn && { id: lastTurn.id, status: lastTurn.status, error: lastTurn.error }, queue, browserRuntime,
      hubCode: hubCodeStatus(os.homedir(), account ?? 'main', { hub }) }));
    finish(0);
  } else if (cmd === 'list') {
    const r = await call('thread/list', {
      sourceKinds: ['appServer', 'exec', 'cli'], limit: Number(opts.limit ?? 20),
      cwd: typeof opts.cwd === 'string' ? path.resolve(opts.cwd) : undefined, searchTerm: typeof opts.search === 'string' ? opts.search : undefined,
    });
    for (const t of r.data ?? []) {
      const when = new Date((t.updatedAt ?? t.createdAt) * 1000).toLocaleString('sv-SE').slice(0, 16);
      console.log([t.id, when, t.status?.type ?? '-', t.source ?? '-', t.name ?? '-', t.cwd].join('\t'));
    }
    finish(0);
  } else if (cmd === 'quota') {
    const r = await call('account/rateLimits/read', {});
    console.log(JSON.stringify(r.rateLimitsByLimitId ?? { [r.rateLimits?.limitId ?? 'codex']: r.rateLimits }));
    finish(0);
  } else if (cmd === 'usage') {
    if (PROF?.kind === 'trae') {
      // TRAE has no rate-limit windows: its own per-model daily (high-priority) buckets and the weekly pool
      // (`model/internalUsage/read`, read-only), plus model → quotaKey from `model/list` (null for Seed/DeepSeek).
      const [u, l] = await Promise.all([call('model/internalUsage/read', {}), call('model/list', {}).catch(() => null)]);
      const modelQuotas = {};
      for (const m of l?.models ?? l?.data ?? []) {
        const id = m?.configName ?? m?.config_name ?? m?.id ?? m?.name ?? null;
        const meta = m?.businessMetadata ?? m?.business_metadata ?? null;
        const key = meta?.internal_daily_quota_key ?? meta?.internalDailyQuotaKey ?? m?.quotaKey ?? m?._meta?.trae?.quotaKey ?? null;
        if (id && key) modelQuotas[String(id).toLowerCase()] = key;
      }
      console.log(JSON.stringify({ kind: 'trae', dailyUsage: u?.dailyUsage ?? [], usage: u?.usage ?? null, modelQuotas }));
      finish(0);
    }
    // One read of everything quota.mjs needs: the logged-in account, its windows, its reset cards.
    const r = await call('account/rateLimits/read', {});
    console.log(JSON.stringify({
      accountId: r.accountId ?? null, ordinaryUsageAllowed: r.ordinaryUsageAllowed ?? null,
      buckets: r.rateLimitsByLimitId ?? { [r.rateLimits?.limitId ?? 'codex']: r.rateLimits }, resetCredits: r.rateLimitResetCredits ?? null,
    }));
    finish(0);
  } else if (cmd === 'reset-credits') {
    // Rate-limit reset credits ("reset cards"): available count plus, when the backend lists them, each credit's
    // grant and expiry (unix seconds; expiresAt null = never). credits null = only the count is known.
    const r = await call('account/rateLimits/read', {});
    console.log(JSON.stringify(r.rateLimitResetCredits ?? null));
    finish(0);
  } else if (cmd === 'reset-credit-use') {
    // Redeems one reset credit: the eligible windows go back to 0% and their reset clock restarts now. Irreversible;
    // --key makes a retry of the same attempt safe (the backend answers alreadyRedeemed instead of spending another).
    const name = account ?? 'main';
    if (!configuredPersonalAccounts(ACCOUNTS).includes(name)) die('reset-credit-use requires a personal account');
    claimResetRedemption(process.env.ROUTE_APPROVAL_FILE || path.join(rulesShared(), 'route-approvals.json'),
      { approvalRef: opts['user-ok'], account: name, cardId: opts.credit, key: opts.key });
    const r = await call('account/rateLimitResetCredit/consume', { idempotencyKey: opts.key, creditId: opts.credit });
    console.log(JSON.stringify(r));
    finish(r.outcome === 'reset' || r.outcome === 'alreadyRedeemed' ? 0 : 1);
  } else die(`unknown command ${cmd}`);
} catch (e) {
  // A TRAE model that no longer resolves fails at thread/start (before any turn), so the turn recorder never sees it:
  // record it here so routing skips just that model (lib/trae-health.mjs, 2026-11-13).
  const msg = String(e?.message ?? e);
  const providerError = e?.rpcError ? JSON.stringify(e.rpcError) : msg;
  if (PROF?.kind === 'trae' && ['start', 'turn', 'wait'].includes(cmd) && failureKind(providerError) === 'plan-quota')
    noteFailure(PROF.home, providerError, Date.now(), opts.model ?? threadModel(PROF.home, opts.thread));
  if (['start', 'turn'].includes(cmd) && failureKind(msg) === 'thread-too-large')
    await rejectRequestBuffer(attemptThreadId ?? opts.thread, { canCompact: e.rpcMethod === 'turn/start', allow: !stagedQueueSuccessor && !isPolicyBlock({ status: 'failed', error: msg }) });
  const policy = isPolicyBlock({ status: 'failed', error: e.rpcError ?? msg });
  const missingModel = opts.model;
  if (missingModel && ['start', 'turn'].includes(cmd) && !activeTurn && !workStarted && !policy
    && ['thread/start', 'thread/resume', 'turn/start'].includes(e.rpcMethod) && isModelNotFound(e.rpcError)) {
    outcomeSkip = true;
    const threadId = attemptThreadId ?? opts.thread;
    try { recordMissingModel(missingModel, threadId); }
    catch { console.error('model-not-found: could not persist the cooldown or history'); }
    if (ROUTE_ARGS && !stagedQueueSuccessor) {
      const turns = threadId
        ? (await boundedTransportRead(() => call('thread/read', { threadId, includeTurns: true })).catch(() => null))?.thread?.turns
        : [];
      const last = Array.isArray(turns) ? turns.at(-1) : null;
      if (Array.isArray(turns) && !workStarted && (!last || ['completed', 'failed', 'interrupted'].includes(last.status)))
        await autoReroute(MODEL_NOT_FOUND, { model: missingModel, threadId });
      else console.log('reroute-skipped: hub state after model rejection is unconfirmed');
    }
    tracker?.result('needs-user', { reason: MODEL_NOT_FOUND, mayRun: false });
    await finish(1);
  }
  const exactAccessModel = PROF?.kind === 'trae' && isModelAccessFailure(msg)
    ? (opts.model ?? (opts.thread ? threadModel(PROF.home, opts.thread) : null)) : null;
  const infrastructureMiss = !!exactAccessModel || (['trae','ttadk'].includes(PROF?.kind)&&failureKind(msg)==='unavailable')
    || (PROF?.kind==='trae'&&/access (temporarily )?restricted|\b983\b/i.test(msg));
  if (infrastructureMiss && !policy) {
    if (exactAccessModel) recordModelAccess(exactAccessModel);
    else {
      const p = noteFailure(PROF.home, msg, Date.now(), opts.model ?? null);
      if (p?.modelPause) console.log(unavailableHint(p));
    }
  }
  if (policy) {
    recordPolicyBlock(opts.model, msg);
    if (PROF?.kind === 'trae') notePolicyRestriction(PROF.home, msg, Date.now(), opts.model ?? null);
    console.log('security-policy-block: do not retry or resend to GPT; re-route with --adversarial');
  }
  if (cmd === 'start' && !activeTurn && !workStarted && ROUTE_ARGS && !BACKGROUND && !stagedQueueSuccessor
    && (infrastructureMiss || (policy && (routeFlag(ROUTE_ARGS, 'security') || routeFlag(ROUTE_ARGS, 'adversarial'))))) {
    const turns = attemptThreadId ? await readTurns(attemptThreadId).catch(() => null) : [];
    const last = turns?.at(-1);
    if (turns && (!last || (last.status === 'failed' && Array.isArray(last.items) && !turnHasWork(last))) && !workStarted)
      await autoReroute(policy ? 'policy-block' : failureKind(msg) === 'unavailable' ? 'model-unavailable' : 'vendor-restriction', {}, policy);
    else console.log('reroute-skipped: start failure left an active, progressed or unconfirmed turn');
  }
  process.stderr.write(`codex-worker: ${maskPasswordStyleValues(msg).text}\n`);
  if(stagedQueueSuccessor&&!activeTurn&&e.rpcError&&process.connected)await new Promise(resolve=>process.send({
    kind:'reroute-successor-rejected',method:e.rpcMethod,code:e.rpcError.code},()=>resolve()));
  await finish(1);
}
