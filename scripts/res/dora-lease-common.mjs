import { sameProject, readProjectAliases } from '../lib/project-aliases.mjs';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
const idPattern = /^[A-Za-z0-9._-]{1,120}$/;
import { readCardApproval } from '../board/card-approval.mjs';
import { need } from './dora-common.mjs';

export const doraDeviceLock = (platform, serial) => `dora-${platform}-` + createHash('sha256').update(serial).digest('hex').slice(0, 24);

export const leaseIdentity = ['by', 'project', 'task'];
export const matchesLeaseIdentity = (left, right, root) => leaseIdentity.every(name => name === 'project'
  ? sameProject(left?.project, right.project, root) : left?.[name] === right[name]);
export const writeNew = (file, data) => fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 });

export async function readDoraGrant(board, target, request, readApproval = readCardApproval) {
  const approval = await readApproval(board, target);
  need(!approval.error, approval.error);
  const decision = approval.evaluate(request);
  need(!decision.error, decision.error);
  return decision;
}

export async function withLeaseOwner(message, run) {
  const parent = process.ppid, signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  let interrupted = false;
  const stop = () => { interrupted = true; };
  const assertRunning = () => need(!interrupted && parent > 1 && process.ppid === parent, message);
  for (const signal of signals) process.on(signal, stop);
  try { return await run(assertRunning); }
  finally { for (const signal of signals) process.off(signal, stop); }
}

export function taskDirectory(root, { project, task }, { shared = false,
  supplied = process.env.CODEX_WORKER_TASK_DIR } = {}) {
  need(project !== '_shared' && [project, task].every(value => idPattern.test(value ?? '') && !['.', '..'].includes(value)),
    'invalid Dora project or task');
  const view = readProjectAliases(root);
  const primary = path.join(view.directory(project, slug => path.join(path.dirname(root), slug)), 'tasks', task);
  const alternate = path.join(view.directory(project, slug => path.join(os.homedir(), 'code/.claude-data/orchestrator', slug)), 'tasks', task);
  const dir = supplied || (shared || project === 'orchestrator' ? path.join(root, 'tasks', task) : fs.existsSync(primary) ? primary : alternate);
  const canonicalRoot = fs.realpathSync(root);
  const alternateRoot = path.join(os.homedir(), 'code/.claude-data/orchestrator');
  const aliases = readProjectAliases(root), input = path.resolve(dir);
  const resolved = fs.realpathSync(dir);
  const matches = [path.dirname(canonicalRoot), fs.existsSync(alternateRoot) ? fs.realpathSync(alternateRoot) : alternateRoot].some(parent => {
    const projectDir = aliases.directory(project, slug => path.join(parent, slug));
    if (resolved !== path.join(projectDir, 'tasks', task)) return false;
    if (input === resolved) return true;
    // Allow only the old project-root link created by the rename, not a
    // symlink at the task level or a link from an unrelated project/root.
    return aliases.names(project).some(slug => {
      const oldDir = path.join(parent, slug);
      return slug !== aliases.resolve(project) && path.basename(projectDir) === aliases.resolve(project)
        && input === path.join(oldDir, 'tasks', task)
        && fs.lstatSync(oldDir, { throwIfNoEntry: false })?.isSymbolicLink()
        && fs.readlinkSync(oldDir) === path.basename(projectDir);
    });
  });
  const sharedMatch = (shared || project === 'orchestrator') && input === resolved && resolved === path.join(canonicalRoot, 'tasks', task);
  need((matches || sharedMatch) && fs.statSync(resolved).isDirectory(), 'worker task directory does not match the lease project and task');
  return resolved;
}
