import { sameProject } from '../lib/project-aliases.mjs';
import fs from 'node:fs';
import { readCardApproval } from '../board/card-approval.mjs';
import { need } from './dora-common.mjs';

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
