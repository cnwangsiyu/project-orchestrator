import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { acquireLock, withLock, writeJson } from './shared-file.mjs';
import { rulesShared } from './global-rules.mjs';
import { readEvents } from './worker-events.mjs';
import { trackedWorkers, runningWorker, terminalWorker } from './worker-running.mjs';
import { processIdentity, processIdentityActive } from './process-identity.mjs';
import { readProfiles, MAIN_PROFILE } from './state.mjs';
import { threadSize, sizeLimits } from './worker-thread-size.mjs';
import { workerContextPolicy } from './worker-context-policy.mjs';
import { shellQuote } from './pipeline/presentation.mjs';

const projectName = scope => scope.project ?? 'general';
const matches = (row, scope) => projectName(row) === projectName(scope)
  && (row.name ?? row.task) === scope.name;
const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { holders: [] }; throw error; } };
const guardFile = scope => path.join(rulesShared(), 'worker-starts',
  createHash('sha256').update(JSON.stringify([projectName(scope), scope.name])).digest('hex') + '.json');
const claudeWorkers = async () => {
  const rows = JSON.parse(execFileSync('claude', ['agents', '--all', '--json'], { encoding: 'utf8', timeout: 3000 }));
  if (!Array.isArray(rows)) throw Error('Claude status unavailable');
  return new Set(rows.filter(row => ['busy', 'waiting'].includes(row.status)).map(row => row.sessionId));
};

// Use public lifecycle records and bounded hub status only; never read turn bodies.
export async function taskWorkerState(scope, { rows = readEvents(), probe = runningWorker,
  size = threadSize, profiles, loadProfiles = readProfiles } = {}) {
  // Managed replacements have already checked their source. Do not add source
  // RPCs before the existing handoff/denial/dispatch gates.
  if (!scope.name || scope.replace) return { live: [], prior: null };
  const candidates = trackedWorkers(rows).filter(row => matches(row, scope));
  const live = [], idle = [], confirmedIdle = new Set();
  for (const row of candidates) {
    if (terminalWorker(row)) { idle.push(row); continue; }
    const status = await probe(row, { claudeWorkers, terminalThreadWins: true });
    if (status.running !== false) live.push(row);
    else { idle.push(row); confirmedIdle.add(row); }
  }
  if (live.length) return { live, prior: null };
  // A prior thread is a suggestion only; turn itself still verifies idle state.
  let prior = null;
  if (idle.some(row => row.thread) && profiles === undefined) {
    // Routing owns malformed/unavailable account handling. An optional reuse
    // hint must not change that behavior or read profiles for an unnamed task.
    try { profiles = loadProfiles(); } catch { profiles = {}; }
  }
  profiles ??= {};
  for (const row of idle.sort((a, b) => (b.t ?? 0) - (a.t ?? 0))) {
    const profile = profiles[row.account] ?? (row.account === 'main' ? { ...MAIN_PROFILE, kind: 'chatgpt' } : null);
    if (!row.thread || !profile || !['trae', 'ttadk', 'chatgpt'].includes(profile.kind)) continue;
    const usage = await size(profile.home, row.thread);
    const limit = sizeLimits({}, {}, usage.contextWindow, workerContextPolicy(profile.kind, row.model));
    if (usage.tokens === undefined || usage.tokens >= limit.tokens || usage.bytes >= limit.bytes) continue;
    if (!confirmedIdle.has(row)) {
      const status = await probe(row, { claudeWorkers, terminalThreadWins: true });
      if (status.running !== false) continue;
    }
    prior = { account: row.account, thread: row.thread, context: usage.tokens,
      suggestion: `Prior idle thread for ${projectName(scope)}/${scope.name} is below the context cap; use codex-worker --account ${shellQuote(row.account)} turn --thread ${shellQuote(row.thread)} with the follow-up prompt.` };
    break;
  }
  return { live, prior };
}

export const assertNoLiveTaskWorker = (scope, state) => {
  if (!scope.replace && state.live.length) throw Object.assign(Error(
    `LIVE_TASK_WORKER: ${projectName(scope)}/${scope.name} already has a live or unconfirmed worker; follow it or use --replace for an intentional replacement.`),
  { code: 'LIVE_TASK_WORKER', exitCode: 2 });
};

// Reserve before lifecycle registration. The shared lock closes concurrent-start races,
// including starts from another owner or a different worktree for the same task name.
export async function acquireWorkerStart(scope, options = {}) {
  if (!scope.name) return { release() {}, prior: null };
  const file = guardFile(scope), unlock = acquireLock(file, { timeoutMs: 1000, ownerPid: true });
  if (!unlock) throw Error('LIVE_TASK_WORKER: task start is being checked; retry after that launch settles');
  try {
    const record = read(file), holders = record.holders.filter(row => processIdentityActive(row.identity));
    if (!scope.replace && holders.length) assertNoLiveTaskWorker(scope, { live: holders });
    const state = await taskWorkerState(scope, options);
    assertNoLiveTaskWorker(scope, state);
    const identity = processIdentity(process.pid);
    if (!identity) throw Error('task start process identity unavailable');
    const id = randomUUID();
    writeJson(file, { holders: [...holders, { id, identity }] });
    let released = false;
    return { prior: state.prior, release: () => {
      if (released) return;
      withLock(file, () => {
        const current = read(file);
        const rest = current.holders.filter(row => row.id !== id && processIdentityActive(row.identity));
        if (rest.length) writeJson(file, { holders: rest }); else fs.rmSync(file, { force: true });
      }, { ownerPid: true });
      released = true;
    } };
  } finally { unlock(); }
}
