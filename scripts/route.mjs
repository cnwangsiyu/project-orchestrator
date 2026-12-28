#!/usr/bin/env node
// The CLI owns acquisition and logging; the pure pipeline is the sole selector.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTaskSpec, createTaskSpec, routePure, renderPlan, createSnapshot } from './lib/pipeline/index.mjs';
import { WORKER_NOTES } from './lib/fixed-worker-notes.mjs';
import { taskWorkerState } from './lib/worker-start-guard.mjs';
import { CURSOR_CATEGORIES, needsGitWrite, CURSOR_GIT_WRITE_UNAVAILABLE } from './lib/cursor-lane.mjs';
import { companyDevice } from './lib/pipeline/common.mjs';
import { reportCompanyLoginToolProblems } from './lib/company-login-monitor.mjs';
import { withLock } from './lib/shared-file.mjs';
import { acquireDispatchRoute, taskContext } from './lib/route-data.mjs';
import { loadDigest } from './lib/global-rules.mjs';
import { featureReviewPasses, REVIEW_CATEGORIES, reviewRetrySource } from './lib/review-policy-data.mjs';
import { readReviewReport, reviewBriefHash, reviewLaunchProblem, reviewTaskDirProblem } from './lib/review-contract.mjs';
import { launcherIdentity, validOwner } from './lib/worker-events.mjs';
import { taskLaunchPaths } from './lib/launch-paths.mjs';
import { validateResTaskDir } from './lib/worker-launch.mjs';
import { deviceRouteWarning } from './lib/brief-lint.mjs';
import { approvalMismatchHints, mismatchHintText } from './lib/approval-diagnostics.mjs';
import { candidateAudit } from './lib/route-audit.mjs';
import { checkExclusionEvidence, describeExclusions, exclusionCounterfactuals, assertExclusionsJustified } from './lib/route-exclusions.mjs';
import { shellQuote } from './lib/pipeline/presentation.mjs';
import { providerAllowed, readWorkerProviders, switchLine } from './lib/worker-providers.mjs';
import { launchContract, validateTaskContract, assertBriefTuple, assertArtifactContract, readBriefContract, contractError } from './lib/launch-contract.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
if (process.argv.includes('--help') || process.argv.includes('-h') || process.argv[2] === 'help') {
  console.log('usage: route.mjs <category> [options]\n--needs-steering: use a steerable worker for tasks that need mid-turn input.\n--allow-low-priority-queue: allow an exhausted provider queue when no qualified alternative can start.\n--watcher: prefer a short company queue for a new observer of an already-running task.\nbrowser | ui-browser: --browser-origins <comma list of hosts or HTTP(S) origins> (required; --origins is an alias)\nbrowser | ui-browser: --browser-host mini (require main-mini proof via Claude-in-Chrome)\nbrowser: --browser-kind page|poll (default page; poll only reads status on a timer). Re-run after a tool failure with --exclude-account; use the full printed Claude launch, never pick its model by hand. See the browser row in references/model-evidence.md.\ncomputer-use: --computer-use-apps <comma list of bundle IDs> (--apps is an alias)\nBrowser origins and desktop apps are carried into the worker launch and --route-args. Never infer sites from a brief.\nClaude-in-Chrome: run node scripts/browser-identity.mjs serve --once on the target machine and give the URL/expected token in the brief; prove the machine in a new tab before task actions.\nUse --table for categories and references/worker-operations.md for task flags.');
  console.log('Exclusions: --exclude-account/model/lane SELECTORS --exclude-reason REF[,REF]. Browser evidence: capability:browser-host-proof, capability:browser-runtime, or a scoped worker receipt. Unverified selectors are rechecked.');
  console.log('Independent review: --review-class A|B|C|D --review-reason REASON (or --user-requested-review REF), --review-scope FEATURE and --artifact-ref ACCEPTED_BUILD. See references/review-rubric.md for the brief fields.');
  process.exit(0);
}
if (process.argv[2] === 'void') {
  // Void a route decision that was never launched, so it does not count (e.g. as a review round).
  const routeId = process.argv[3], i = process.argv.indexOf('--reason'), why = i > 0 ? process.argv[i + 1] : '';
  if (!/^route:[0-9a-f]{8,}$/.test(routeId ?? '') || !why) { console.error('usage: route.mjs void <route:id> --reason "<why it was never launched>"'); process.exit(2); }
  const shared = process.env.RULES_SHARED || path.join(process.env.HOME, '.claude/orchestrator/_shared');
  const log = process.env.ROUTE_LOG_FILE || path.join(shared, 'route-log.jsonl');
  const known = fs.readFileSync(log, 'utf8').split('\n').some((l) => l.includes(`"routeId":"${routeId}"`));
  if (!known) { console.error(`route: unknown ${routeId}`); process.exit(1); }
  fs.appendFileSync(log, JSON.stringify({ kind: 'void', routeId, reason: why, t: Date.now() }) + '\n');
  console.log(`voided ${routeId}`); process.exit(0);
}
try {
  let task = parseTaskSpec(process.argv.slice(2), taskContext());
  if (task.kind === 'table') {
    const table = task.categories.map(category => ({ category, engine: 'candidate-pipeline', note: ['implement','implement-hard','debug','science'].includes(category)?WORKER_NOTES.routeImpact:WORKER_NOTES.routeTuple }));
    const providers = readWorkerProviders();
    if (providers) for (const row of table) row.note += ` ${switchLine(providers)}`;
    else for (const row of table) {
      if (CURSOR_CATEGORIES.includes(row.category))
        row.note += ' Cursor CLI company lane (GPT-6.2 Sol / Astra / 6.1 Terra), one-shot only, after TRAE/TTADK, before personal.';
      else if (needsGitWrite(row.category, {})) row.note += ` ${CURSOR_GIT_WRITE_UNAVAILABLE}`;
    }
    console.log(process.argv.includes('--json') ? JSON.stringify(table) : table.map(r => `${r.category}  ${r.note}`).join('\n'));
  } else {
    if (task.needsRes && task.flags['task-dir']) validateResTaskDir(task.taskDir, task.flags.name);
    if (['browser', 'ui-browser'].includes(task.category) && !task.flags['browser-origins'] && !task.flags.origins)
      throw Object.assign(Error(`usage: route.mjs ${task.category} --browser-origins <comma list> [options]; name the allowed sites explicitly`), { code: 'BROWSER_ORIGINS_REQUIRED', exitCode: 2 });
    if (task.flags.owner !== undefined && !validOwner(task.flags.owner)) throw Error('--owner needs a public session ID');
    const reviewRun = REVIEW_CATEGORIES.includes(task.category);
    const briefText = task.flags['task-dir'] ? readBriefContract(task.taskDir).text : undefined;
    const owner = launcherIdentity(task.flags.owner).sessionId;
    const warning = deviceRouteWarning(briefText, { needsRes: task.needsRes, needsDevice: task.flags['needs-device'],
      deviceLease: task.flags['device-lease'], cwd: task.flags.cwd, taskDir: task.flags['task-dir'], name: task.flags.name,
      project: task.project, owner });
    if (warning) console.warn(`route: ${warning}`);
    const dirProblem = reviewTaskDirProblem(task.category, { cwd: task.flags.cwd, taskDir: task.flags['task-dir'], brief: reviewRun ? briefText : undefined });
    if (dirProblem) throw contractError(dirProblem.code, dirProblem.text);
    let reviewHash;
    if (task.flags['task-dir']) {
      if (reviewRun) {
        reviewHash = reviewBriefHash(briefText);
        task = createTaskSpec({ ...task, briefHash: reviewHash });
      }
      const problem = reviewLaunchProblem(task, briefText, readReviewReport(task.taskDir));
      if (problem) throw contractError(problem.code, problem.text);
    }
    const workerScope = { project: task.project, name: task.flags.name, replace: !!task.flags.replace };
    const workers = await taskWorkerState(workerScope);
    const input = {...task,owner:owner??'UNKNOWN'};
    const checked = (task, now, snapshot) => checkExclusionEvidence(task,{now,snapshot});
    const acquire = evidence => {
      const unverified = evidence.some(e => !e.ref);
      return acquireDispatchRoute(input, {root, refreshExclusions:unverified,
        ...(unverified && {probeTasks: current => exclusionCounterfactuals(current,evidence)})});
    };
    const initialEvidence = checked(input,Number(process.env.ROUTE_NOW ?? Date.now()));
    let context = await acquire(initialEvidence);
    let evidence = checked(context.task,context.now,context.snapshot);
    // Evidence can expire while the providers are being sampled.
    if (evidence.some((e,i) => !e.ref && initialEvidence[i]?.ref)) {
      context = await acquire(evidence);
      evidence = checked(context.task,context.now,context.snapshot);
    }
    context.exclusions = describeExclusions(context.snapshot,evidence);
    // Acquire providers before taking the short account-selection lock. The
    // pure snapshot carries the counter; only a nondry personal launch advances it.
    const select = () => {
      for (const alternate of exclusionCounterfactuals(context.task,evidence))
        assertExclusionsJustified(routePure(alternate,context.snapshot),context.snapshot,evidence,
          argv => [process.execPath, fileURLToPath(import.meta.url), ...argv].map(shellQuote).join(' '));
      return routePure(context.task, context.snapshot);
    };
    const rr = process.env.ROUTE_RR || path.join(process.env.RULES_SHARED || path.dirname(context.routeLog),'route-rotation.txt');
    const plan = companyDevice(context.snapshot) || task.flags.dry ? select() : withLock(rr, () => {
      let counter=context.snapshot.rotationState;
      try { const n=Number(fs.readFileSync(rr,'utf8')); if(Number.isSafeInteger(n)&&n>=0) counter=n; } catch {}
      context.snapshot=createSnapshot({...context.snapshot,rotationState:counter},{now:context.now});
      const selected=select();
      if(!task.flags.dry && selected.kind==='launch' && context.snapshot.accounts.some(a=>a.id===selected.primary.candidate.accountId&&a.kind==='chatgpt'))
        fs.writeFileSync(rr,String((counter+1)%Number.MAX_SAFE_INTEGER));
      return selected;
    });
    const reviewHistory = context.snapshot.reviewHistory;
    const retry = reviewRun ? reviewRetrySource(plan.task, reviewHistory) : null;
    if (reviewRun && task.flags['task-dir'] && plan.kind === 'launch' && !retry) {
      const { text } = readBriefContract(task.taskDir);
      const problem = reviewLaunchProblem(task, text, '', { priorPasses: featureReviewPasses(reviewHistory, plan.task, context.now).length });
      if (problem) throw contractError(problem.code, problem.text);
    }
    const launchPaths = Object.fromEntries([plan.primary ?? plan.primaryProposal, ...plan.reviewers, ...(plan.reviewerProposals ?? [])]
      .filter(s => s?.task.flags['task-dir']).map(s => [s.role, taskLaunchPaths(s.task.taskDir, s.role, s.task.needsRes)]));
    const view = renderPlan(plan, {...context, launchPaths, owner, digest: loadDigest()});
    if (!task.flags.dry) reportCompanyLoginToolProblems(context.loginProbeProblems, { now: context.now });
    const approvalHints = approvalMismatchHints(plan, context.snapshot, root, process.env.ORCHESTRATOR_OWNER);
    const out = { ...view, ...(workers.prior ? { existingThread: workers.prior } : {}), ...(approvalHints.length ? { approvalMismatchHints: approvalHints,
      needsUserOK: [...view.needsUserOK, ...approvalHints.map(mismatchHintText)] } : {}) };
    if (!task.flags.dry && out.executable && task.flags.cwd && task.flags['task-dir']) {
      const seatTask = plan.primary.task;
      const context = { ...seatTask, account: out.pick.account, vendor: out.pick.vendor, sandbox: out.pick.sandbox,
        flags: seatTask.flags, owner, name: seatTask.flags.name, routeArgs: process.argv.slice(2) };
      const { brief } = validateTaskContract(context);
      assertBriefTuple(brief, out.pick, context);
      assertArtifactContract({ taskDir: seatTask.taskDir, ...launchPaths.primary, brief });
      out.launchContract = { ...launchContract(out.pick, seatTask, owner, launchPaths.primary), routeArgs: process.argv.slice(2) };
    }
    let recorded = false;
    if (!task.flags.dry && process.env.ROUTE_LOG !== '0') {
      const tuple = p => p ? {vendor:p.vendor,model:p.model,effort:p.effort,account:p.account,sandbox:p.sandbox,company:p.company,
        ...(p.command && p.contextWindow !== undefined ? {contextWindow:p.contextWindow,autoCompactTokenLimit:p.autoCompactTokenLimit} : {})} : null;
      const rec = {t:context.now,kind:'route',project:plan.task.project,name:plan.task.flags.name??plan.task.taskId,requestId:plan.task.requestId,
        routeId:plan.routeId,planHash:plan.planHash,routeArgs:process.argv.slice(2),launchContract:out.launchContract,category:out.category,stakes:out.stakes,failures:out.failures,failureKind:out.failureKind,impact:plan.task.impact,
        review:plan.followups[0]?.category??null,security:out.security,adversarial:out.adversarial,defensive:out.defensive,signing:out.signing,
        background:out.background,tier:out.tier,deferred:out.deferred,kindResult:out.kind,executable:out.executable,env:plan.task.env,
        autoCheck:!!task.flags['auto-check'],runsTests:plan.task.runsTests,noLocalBuild:plan.task.execution==='remote',
        ...(task.flags.context ? {contextRequested:task.flags.context} : {}),
        noRedeem:!!task.flags['no-redeem'],excluded:plan.task.exclusions.filter(e=>e.scope==='account').map(e=>e.value),
        excludedLanes:plan.task.exclusions.filter(e=>e.accountId).map(e=>`${e.accountId}:${e.value}`),exclusions:out.exclusions,ttadk:!!out.pick?.company,
        pick:tuple(out.pick),second:tuple(out.secondOpinion),secondExecutable:!!out.secondOpinion?.command,why:out.why,needsOK:out.needsUserOK,tell:out.tellUser,
        personalApproved:out.executable&&!!out.pick&&!out.pick.company,approvalRef:out.pick?.approvalRef??task.flags['user-ok']??null,
        astraApprovalRef:out.pick?.astraApprovalRef??null,
        reviewClass:plan.task.reviewClass,reviewReason:plan.task.reviewReason,reviewScope:plan.task.reviewScope,userRequestedReview:plan.task.userRequestedReview,artifactRevision:plan.task.artifactRevision,reviewBriefHash:reviewHash,reviewResumeOf:retry?.auditId,reviewOverride:task.flags['review-override']??null,reviewRequired:task.flags['review-required']??null,profileOverride:task.flags['profile-override']??null,
        company:out.pick?.company?out.pick.account:null,owner:owner??null,quota:out.quotaSummary,balance:out.balance,
        workEstimateMin: plan.primary?.estimate.workMin ?? null,
        candidates:candidateAudit(plan,context.snapshot)};
      try { fs.mkdirSync(path.dirname(context.routeLog),{recursive:true}); fs.appendFileSync(context.routeLog,JSON.stringify(rec)+'\n'); recorded = true; }
      catch(e) { console.error(`route log write failed: ${e.code??e.message}`); }
    }
    if (task.flags.json) {
      for (const line of out.why.filter(line => line.startsWith('WARN exclusion '))) console.warn(line);
      const detachedLaunch = recorded && out.executable
        && owner && task.flags['task-dir'] && task.flags.cwd
        ? { taskDir: task.taskDir, owner, ...(task.deviceId || task.flags['needs-device'] || task.flags['device-lease'] ? { device: true } : {}) } : undefined;
      console.log(JSON.stringify({ ...out, detachedLaunch }));
    }
    else {
      if (workers.prior) console.log(workers.prior.suggestion);
      console.log(`${out.kind.toUpperCase()} ${out.category}${out.pick?` → ${out.pick.model} ${out.pick.effort} on ${out.pick.account??'claude'}`:''}`);
      // A --dry preview records no route decision: launching from it is an unrouted launch (Lynx T90, 2026-11-15).
      if(out.pick?.command) console.log(task.flags.dry ? `  launch (PREVIEW ONLY, not a route: run again without --dry and launch from that output): ${out.pick.command}` : `  launch: ${out.pick.command}`);
      if(out.secondOpinion) console.log(`  + second opinion: ${out.secondOpinion.model} ${out.secondOpinion.effort} on ${out.secondOpinion.account??'claude'}${out.secondOpinion.command?` — ${out.secondOpinion.command}`:' (blocked)'}`);
      if(out.redeemFirst) console.log(`  first: ${JSON.stringify(out.redeemFirst)}`);
      console.log(`  worker rules ${out.workerRulesVersion} are injected by the launcher; do not copy them into the brief`);
      for (const key of ['why','needsUserOK','tellUser','notes',...(task.flags.verbose?['fixedNotes']:[])]) {
        const lines = !task.flags.verbose && key==='why' ? out.shortWhy
          : !task.flags.verbose && key==='notes' ? [...new Set(out.shortNotes)] : out[key];
        for (const line of lines) console.log(`  ${key}: ${line}`);
      }
    }
  }
} catch(error) {
  console.error(`route: ${error.code??'INVALID_INPUT'}: ${error.message}`);
  process.exitCode=error.exitCode??2;
}
