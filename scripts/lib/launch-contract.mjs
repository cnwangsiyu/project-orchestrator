import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { canonicalPath } from './launch-paths.mjs';
import { readRegularFile } from './shared-file.mjs';
import { needsGitWrite } from './cursor-lane.mjs';
import { modelId } from './pipeline/common.mjs';
import { addExclusionRefs, cursorTaskDirRepair } from './route-args.mjs';

const launch = fileURLToPath(new URL('../launch', import.meta.url));
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const bounded = mode => ['read-only', 'workspace-write'].includes(mode);
export const commandHash = command => createHash('sha256').update(command).digest('hex');
export const contractError = (code, message, fix) => Object.assign(
  Error(`${code}: ${message}${fix ? `\nFix: ${fix}` : ''}`), { code, exitCode: 2 });

export function repairLaunch({ routeArgs, category = 'implement', project, name, cwd, taskDir, owner } = {}, changes = {}) {
  let args = [...(routeArgs ?? [category, ...(category.startsWith('implement') ? ['--impact', 'service'] : [])])];
  const supplied = { project, name, cwd, 'task-dir': taskDir, owner, ...changes };
  const priorExclusion = args.indexOf('--exclude-account');
  if (changes['exclude-account'] && priorExclusion >= 0)
    supplied['exclude-account'] = [...new Set([...args[priorExclusion + 1].split(','), changes['exclude-account']])].join(',');
  for (const [flag, value] of Object.entries(supplied)) {
    if (value === undefined) continue;
    for (let i = args.length - 1; i >= 0; i--) {
      if (args[i] === `--${flag}`) args.splice(i, ['read-only', 'needs-git-write'].includes(flag) ? 1 : 2);
      else if (args[i].startsWith(`--${flag}=`)) args.splice(i, 1);
    }
    if (value !== null) args.push(`--${flag}`, ...(value === true ? [] : [value]));
  }
  if (changes['exclude-account'] === 'cursor') args = addExclusionRefs(args,cursorTaskDirRepair);
  args = args.filter(arg => !['--dry', '--json'].includes(arg));
  return [launch, '--route', ...args].map(quote).join(' ');
}

export function readBriefContract(taskDir) {
  if (!taskDir) return {};
  let text;
  try { text = readRegularFile(canonicalPath(path.join(taskDir, 'brief.md'))).toString('utf8'); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  const result = {};
  for (const line of text.split('\n')) {
    const declaration = line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?(model|effort|sandbox|account)(?:\*\*)?\s*:\s*`?([\w.-]+)`?\s*$/i);
    if (declaration) {
      const field = declaration[1].toLowerCase(), value = declaration[2].toLowerCase();
      if (result[field] && result[field] !== value) throw contractError('BRIEF_CONTRACT_CONFLICT', `brief.md declares two different ${field} values`);
      result[field] = value;
    }
  }
  return { tuple: result, text };
}

export function cursorTaskDirProblem(sandbox, cwd, taskDir) {
  if (!cwd || !taskDir || !bounded(sandbox)) return null;
  const dir = canonicalPath(taskDir), workspace = canonicalPath(cwd);
  if (dir !== workspace && !dir.startsWith(workspace + path.sep)) return 'Cursor cannot grant the task directory outside its workspace';
  if (sandbox === 'read-only') return 'Cursor read-only cannot write task artifacts';
  return null;
}

export function validateTaskContract({ category, flags = {}, sandbox, cwd, taskDir, account, vendor = 'codex', role = 'primary', routeArgs, owner, name, project } = {}) {
  const context = { category, routeArgs, cwd, taskDir, owner, name, project };
  const brief = readBriefContract(taskDir);
  const instructions = (role === 'primary' ? brief.text ?? '' : '').split('\n').filter(line => !/^\s*(?:[-*]\s*)?(?:never|do not|no)\b/i.test(line)).join('\n');
  let repository = false;
  for (let dir = cwd && canonicalPath(cwd); dir; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) { repository = true; break; }
    if (dir === path.dirname(dir)) break;
  }
  const gitWrite = Boolean(flags['needs-git-write']) || repository && needsGitWrite(category, flags)
    || /\b(?:git\s+(?:worktree\s+add|commit|cherry-pick|rebase)|(?:create|make|add)\b[^\n.]{0,60}\bworktree|local commits? only)\b/i.test(instructions);
  if (vendor !== 'claude' && bounded(sandbox) && gitWrite)
    throw contractError('GIT_WRITE_SANDBOX_UNSUPPORTED', `${sandbox} protects repository Git metadata; commits and worktree creation require --needs-git-write`, repairLaunch(context, { sandbox: null, 'read-only': null, 'needs-git-write': true }));
  if (sandbox === 'read-only' && taskDir && cwd) {
    const dir = canonicalPath(taskDir), workspace = canonicalPath(cwd);
    if (workspace === dir || workspace.startsWith(dir + path.sep))
      throw contractError('TASK_DIRECTORY_SANDBOX_UNSUPPORTED', 'a writable task directory would cover the read-only source workspace; place task artifacts outside that workspace or explicitly request workspace-write', repairLaunch(context, { sandbox: 'workspace-write' }));
  }
  const cursorProblem = account === 'cursor' && cursorTaskDirProblem(sandbox,cwd,taskDir);
  if (cursorProblem) throw contractError('TASK_DIRECTORY_SANDBOX_UNSUPPORTED', cursorProblem, repairLaunch(context, { 'exclude-account': 'cursor' }));
  return { gitWrite, brief };
}

export function assertBriefTuple(brief, tuple, context) {
  for (const [field, value] of Object.entries(brief.tuple ?? {})) {
    const normalize = v => field === 'model' ? modelId(v)
      : field === 'account' ? v ?? 'claude' : field === 'sandbox' ? v ?? 'bypasspermissions' : v;
    if (normalize(value) !== normalize(tuple[field]))
      throw contractError('BRIEF_ROUTE_MISMATCH', `brief.md ${field}=${value} differs from route.out ${field}=${tuple[field]}; update the declaration to the routed value`, repairLaunch(context));
  }
}

export function assertArtifactContract({ taskDir, out, log, reportFile, brief }) {
  if (!taskDir) return;
  const outputs = [out, log].filter(Boolean).map(file => canonicalPath(file));
  const reports = [reportFile, ...(brief?.text ?? '').split('\n')
    .filter(line => !/^\s*(?:[-*]\s*)?(?:never|do not|no)\b/i.test(line))
    .flatMap(line => [...line.matchAll(/\b(?:write|save|create)\b[^\n.]{0,50}?\s[`'"]?([^\s`'"]*(?:report|notes?)[^\s`'"]*\.(?:md|txt|log|out))\b/gi)].map(match => match[1]))]
    .filter(Boolean).map(file => canonicalPath(file, taskDir));
  if (reports.some(file => outputs.includes(file)))
    throw contractError('OUTPUT_ARTIFACT_COLLISION', 'worker report/notes must be separate from launcher --out and --log; use report.md in the task directory');
}

export function launchContract(pick, task, owner, paths) {
  return { version: 1, commandHash: commandHash(pick.command), cwd: canonicalPath(task.cwd), taskDir: canonicalPath(task.taskDir),
    tuple: { account: pick.account ?? 'claude', model: pick.model, effort: pick.effort, sandbox: pick.sandbox },
    category: task.category, name: task.flags.name ?? task.taskId, project: task.project, owner,
    flags: { ...(task.flags['needs-git-write'] ? { 'needs-git-write': true } : {}) },
    routeArgs: pick.routeArgs ?? task.routeArgs,
    artifacts: { out: paths.out, log: paths.log },
    writableRoots: bounded(pick.sandbox) ? [...new Set([...(pick.sandbox === 'workspace-write' ? [canonicalPath(task.cwd)] : []), canonicalPath(task.taskDir)])] : [] };
}

// Explicit profiles are needed even in read-only mode: repository access stays
// read-only while the worker owns its separate task artifacts.
export function taskWorkerSandbox(mode, taskDir, network) {
  if (!bounded(mode) || !taskDir) return undefined;
  const dir = canonicalPath(taskDir);
  if (dir === path.parse(dir).root || !fs.statSync(dir).isDirectory())
    throw contractError('INVALID_TASK_DIRECTORY', 'task artifacts require an existing directory below the filesystem root');
  return { default_permissions: 'orchestrator_task', permissions: { orchestrator_task: {
    extends: mode === 'read-only' ? ':read-only' : ':workspace', filesystem: { [dir]: 'write' },
    ...(network === undefined ? {} : { network: { enabled: network } }),
  } } };
}
