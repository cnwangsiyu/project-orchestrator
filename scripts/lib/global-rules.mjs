import { projectShared, readProjectAliases, sameProject } from './project-aliases.mjs';
import fs from 'node:fs';
import { contractError, readBriefContract, repairLaunch } from './launch-contract.mjs';
import { fixedWorkerInstructions } from './fixed-worker-notes.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { modelId, company } from './pipeline/common.mjs';
import { modelFamily } from './worker-model.mjs';
import { assertExclusiveNewThread } from './personal-launch-admission.mjs';
import { withLock } from './shared-file.mjs';
import { accountKind, providerRefusal } from './worker-providers.mjs';
import { featureReviewPasses, REVIEW_CATEGORIES, reviewLaunchHistory, reviewRoundProblem } from './review-policy-data.mjs';
import { readReviewReport, reviewBriefHash, reviewLaunchProblem, reviewTaskDirProblem } from './review-contract.mjs';
import { acceptedSource, checkReviewGrowth } from './review-growth.mjs';

export const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const rulesShared = projectShared;
export const rulesLog = () => process.env.ROUTE_LOG_FILE || path.join(rulesShared(), 'route-log.jsonl');
export const parseDigest = (source) => {
  const text = source.trim();
  const version = text.match(/^version: (\d{4}-\d{2}-\d{2}\.\d+)$/m)?.[1];
  const orchestrator = text.split(/^## Orchestrator Rules\s*$/m)[1]?.split(/^## /m)[0]?.trim();
  const worker = text.split(/^## Worker Rules\s*$/m)[1]?.split(/^## /m)[0]?.trim();
  if (!version || !worker) throw Error('global rules digest is missing version/worker rules');
  return { text, version, orchestrator, coreWorker:worker, worker: `${worker}\n${fixedWorkerInstructions()}` };
};
export const digestFile = () => path.resolve(process.env.RULES_DIGEST || path.join(SKILL_ROOT, 'references/global-rules.md'));
export const loadDigest = () => parseDigest(fs.readFileSync(digestFile(), 'utf8'));
export const workerInstructions = (digest = loadDigest(), { project, vendor } = {}) => {
  const profiles = JSON.parse(fs.readFileSync(path.join(SKILL_ROOT, 'references/project-risk-profiles.json'), 'utf8'));
  const profile = readProjectAliases().setting(profiles, project);
  const core = vendor === 'claude'
    ? digest.coreWorker.split('\n').filter(line => !line.startsWith('- Mid-turn talkback:')).join('\n') : digest.coreWorker;
  const worker = vendor === 'claude' || profile?.workerLanding === 'ff-main'
    ? `${core}\n${fixedWorkerInstructions({ ...profile, vendor })}` : digest.worker;
  return `Global worker rules ${digest.version}\n${worker}`;
};
export const readRecords = (file) => {
  try { return fs.readFileSync(file, 'utf8').split('\n').flatMap((line) => {
    try { const row = JSON.parse(line); return row && typeof row === 'object' ? [row] : []; } catch { return []; }
  }); } catch { return []; }
};
export const isRouteDecision = (row) => row && (!row.kind || row.kind === 'route') && typeof row.category === 'string';
const projectNames = (project, name, scope, aliases) => {
  const original = [name, project && `${project}-${name}`].filter(Boolean);
  if (!scope || !aliases.hasAlias(project) || !aliases.same(scope, project)) return original;
  const bare = aliases.bareTask(project, name);
  return [...original, bare, ...aliases.names(project).map(slug => `${slug}-${bare}`)];
};
export const nameMatches = (name, row, project, aliases = project ? readProjectAliases() : null) => typeof name === 'string' && typeof row.name === 'string'
  && projectNames(row.project, row.name, project, aliases).some(base => name === base || name.startsWith(`${base}-`));
export const findDecision = (records, name, time = Date.now(), project, aliases = readProjectAliases()) => records.filter((row) => isRouteDecision(row)
  && (project===undefined||aliases.same(row.project, project))
  && Number.isFinite(row.t) && row.t <= time && row.t >= time - 86400000 && nameMatches(name, row, project, aliases))
  .sort((a, b) => b.t - a.t)[0] ?? null;
export const routedSeat = (decision, name, role='primary', project, aliases = project ? readProjectAliases() : null) => {
  const second=role==='second'||projectNames(decision?.project, decision?.name, project, aliases).some(base=>name===`${base}-second`);
  return second?decision?.second:decision?.pick;
};
export const companyAccount = (account, profiles={}) => ['ttadk','trae','cursor'].includes(account)||company(profiles[account]);
export function compareLaunch(expected, actual, profiles={}) {
  if(!expected) return null;
  const differences=[];
  for(const field of ['account','model','effort','sandbox']) {
    if(expected[field]==null||actual[field]==null) continue;
    const value=x=>field==='model'?modelId(x):x;
    if(value(expected[field])!==value(actual[field])) differences.push({field,routed:expected[field],actual:actual[field]});
  }
  const sameCompany=expected.company===true&&expected.account===actual.account&&profiles[actual.account]===undefined;
  const personal=actual.vendor==='claude'||actual.account!=null&&!sameCompany&&!companyAccount(actual.account,profiles);
  const companyToPersonal=(expected.company===true||companyAccount(expected.account,profiles))&&personal;
  if(companyToPersonal&&!differences.some(d=>d.field==='account')) differences.push({field:'account',routed:expected.account,actual:actual.account});
  const levels=['read-only','workspace-write','danger-full-access'];
  const family=m=>['haiku','sonnet','opus','fable'].includes(modelId(m))?'claude':modelFamily(m);
  return differences.length?{differences,companyToPersonal,
    modelFamilyChanged:!!expected.model&&!!actual.model&&family(expected.model)!==family(actual.model),
    widerSandbox:levels.includes(actual.sandbox)&&levels.includes(expected.sandbox)&&levels.indexOf(actual.sandbox)>levels.indexOf(expected.sandbox)}:null;
}
// `continuation` (a thread id) marks a further turn on an already launched thread: it is recorded as a launch but is not a new,
// unrouted launch (its routing was decided when the thread started).
export const auditLaunch = ({ name, project, account, model, effort, vendor = 'codex', sandbox, userOK, role='primary', seat, continuation, reviewTransportRetry, cwd, taskDir, routeArgs, owner, time = Date.now(), log = rulesLog() }) => {
  let profiles={};try { profiles=JSON.parse(fs.readFileSync(process.env.CODEX_ACCOUNTS||path.join(rulesShared(),'codex-accounts.json'),'utf8'))??{}; } catch {}
  const records = readRecords(log);
  const matching = seat?.routeId ? records.filter(row => row.routeId === seat.routeId) : records;
  const decision = findDecision(matching, name, time, project) ?? (continuation && seat?.routeId
    ? matching.find(row => isRouteDecision(row) && row.t <= time && nameMatches(name, row, project)) : null);
  const supplied=seat&&seat.name===name&&(project===undefined||sameProject(seat.project, project))?seat:null;
  const recorded=routedSeat(decision,name,role,project);
  const expected=recorded?{...recorded,sandbox:recorded.sandbox??supplied?.sandbox,
    company:recorded.company??(decision.company===recorded.account||supplied?.account===recorded.account&&supplied?.company===true)}:supplied;
  const approvalRef=decision?decision.approvalRef:supplied?.approvalRef;
  const base = { auditId:randomUUID(),name: name ?? null, account: account ?? null, model: model ?? null, effort:effort??null,vendor, t: time,
    sandbox: sandbox ?? null, project: project??decision?.project??supplied?.project??null, routeAt: decision?.t ?? null,
    routeId:decision?.routeId??supplied?.routeId??null,role,userOK:typeof userOK==='string'?userOK:typeof approvalRef==='string'?approvalRef:null,
    ...(decision?.ownerDecision ? {ownerDecision:decision.ownerDecision,decidedBy:decision.decidedBy??'owner'} : {}),
    routeApprovalRef:typeof approvalRef==='string'?approvalRef:null,routed:expected??null };
  const mismatch=compareLaunch(expected,base,profiles);
  let admissionError;
  const providerOff = providerRefusal('launch', account ?? (vendor === 'claude' ? 'claude' : 'main'),
    vendor === 'claude' ? 'claude' : accountKind(account, profiles[account]));
  if (providerOff) admissionError = Object.assign(Error(providerOff), { code: 'WORKER_PROVIDER_OFF', exitCode: 2 });
  else try { assertExclusiveNewThread({ account: account ?? 'main', vendor, continuation, profiles, shared: rulesShared(), name }); }
  catch (error) { admissionError = error; }
  const unrouted = !continuation && (!decision || decision.executable === false);
  const incomplete = !continuation && vendor !== 'claude' && ['account', 'model', 'effort', 'sandbox']
    .some(field => typeof expected?.[field] !== 'string' || typeof base[field] !== 'string');
  const blocked=!!admissionError||!!mismatch||unrouted||incomplete;
  const fix = repairLaunch({ category: decision?.category ?? seat?.category, name, project, cwd, taskDir, routeArgs: routeArgs ?? decision?.routeArgs, owner });
  if(mismatch) process.stderr.write(`launch-mismatch: ${name??'(unnamed)'} ${mismatch.differences.map(d=>`${d.field} ${d.routed} -> ${d.actual}`).join('; ')}${blocked?'; re-route or pass the approval recorded on the route decision':''}\n`);
  if (unrouted) process.stderr.write(`unrouted-launch: ${name ?? '(unnamed)'} ${account ?? '?'} ${model ?? '?'}; route it first\n`);
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const scope = { ...decision, project: base.project, category: role === 'second' ? 'second-opinion' : decision?.category ?? seat?.category };
    const reviewRun = REVIEW_CATEGORIES.includes(scope.category);
    const dir = decision?.launchContract?.taskDir ?? taskDir;
    const worktree = decision?.launchContract?.cwd ?? cwd;
    const brief = !blocked && dir ? readBriefContract(dir).text : undefined;
    const dirProblem = !blocked && reviewTaskDirProblem(scope.category, { cwd: worktree, taskDir: dir, brief });
    if (dirProblem) throw contractError(dirProblem.code, dirProblem.text);
    const report = !blocked && dir ? readReviewReport(dir, role === 'second' ? 'report-second.md' : 'report.md') : '';
    const append = () => {
      let growth, baseline, samePass;
      if (!blocked) {
        const history = reviewLaunchHistory(readRecords(log));
        const passes = featureReviewPasses(history, scope);
        const paired = role === 'second' && decision?.second && history.some(row => row.routeId === decision.routeId && (row.role ?? 'primary') === 'primary');
        const usedPair = paired && history.some(row => row.routeId === decision.routeId && row.role === 'second');
        const matchingPass = row => row.name === name && row.role === role && sameProject(row.project, scope.project)
          && row.reviewScope?.toLowerCase() === scope.reviewScope?.toLowerCase() && row.reviewBriefHash === (scope.reviewBriefHash ?? reviewBriefHash(brief));
        samePass = reviewTransportRetry && continuation && history.some(row => row.routeId === scope.routeId && matchingPass(row))
          || scope.reviewResumeOf && history.some(row => row.auditId === scope.reviewResumeOf && matchingPass(row))
          && !history.some(row => row.routeId === scope.routeId && row.role === role);
        const problem = reviewLaunchProblem(scope, brief, report, { priorPasses: !paired && !samePass ? passes.length : 0 })
          ?? (reviewRun && role === 'second' && (!paired || usedPair && !samePass) ? { code: 'REVIEW_PAIR_REQUIRED', text: 'A second seat must be the unused paired reviewer of an admitted primary pass.' } : null)
          ?? (reviewRun && !paired && !samePass ? reviewRoundProblem(scope, history) : null);
        if (problem) throw contractError(problem.code, problem.text, fix);
        if (reviewRun && decision?.reviewBriefHash && reviewBriefHash(brief) !== decision.reviewBriefHash)
          throw contractError('REVIEW_BRIEF_CHANGED', 'The accepted review brief changed after routing; route the pinned build again.', fix);
        const directScope = decision?.reviewScope;
        if (reviewRun || directScope || /^(?:[-*]\s*)?(?:Feature base|First accepted source|Blocking findings to fix|Fix budget):/im.test(brief ?? '')) {
          try {
            baseline = acceptedSource(brief);
            growth = checkReviewGrowth({ cwd: worktree, task: scope, brief, history });
          } catch (error) { throw contractError('FIX_BUDGET_UNVERIFIED', error.message, fix); }
          if (growth) {
            process.stderr.write(`${growth.text}\n`);
            if (growth.exceeded) throw contractError('FIX_GROWTH_LIMIT', 'Stop patching; cut scope or simplify before dispatch.', fix);
          }
        }
      }
      const rows = [...(unrouted ? [{ kind: 'unrouted', ...base }] : []),
        ...(mismatch?[{kind:'launch-mismatch',...base,...mismatch,blocked}]:[]),{ kind: 'launch', ...base,blocked,
          ...(reviewRun && { reviewRun: true, category: scope.category, reviewScope: scope.reviewScope,
            userRequestedReview: scope.userRequestedReview, reviewBriefHash: scope.reviewBriefHash ?? reviewBriefHash(brief), acceptedSource: baseline, ...(samePass ? { reviewResume: true } : {}) }),
          ...(admissionError ? { admissionReason: admissionError.code } : {}), ...(continuation?{continuation}:{}) }];
      fs.appendFileSync(log, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    };
    // Recheck and consume a pass under one journal lock even across task names.
    if (reviewRun && !blocked) withLock(log, append, { ownerPid: true });
    else append();
  } catch (error) {
    if (error.exitCode || !blocked && (REVIEW_CATEGORIES.includes(decision?.category) || role === 'second')) throw error;
    process.stderr.write('launch-audit: route log unavailable; launch evidence not recorded\n');
  }
  if(admissionError) throw admissionError;
  if(unrouted) throw contractError('UNROUTED_LAUNCH', 'no recorded route decision matches this task and seat', fix);
  if(incomplete) throw contractError('ROUTE_LAUNCH_MISMATCH', 'new starts require a complete recorded and actual account/model/effort/sandbox tuple; missing recorded: '+['account','model','effort','sandbox'].filter(field=>typeof expected?.[field]!=='string').join(',')+'; missing actual: '+['account','model','effort','sandbox'].filter(field=>typeof base[field]!=='string').join(','), fix);
  if(mismatch) throw contractError('ROUTE_LAUNCH_MISMATCH', 'account/model/effort/sandbox must match the recorded route; scoped approval does not change its tuple', fix);
  return decision??(supplied?{project:supplied.project,category:supplied.category,pick:supplied}:null);
};
