#!/usr/bin/env node
import { isMain } from './lib/is-main.mjs';
import { monitorCompanyLogins } from './lib/company-login-monitor.mjs';
import { sweepDevboxLeases } from './lib/devbox-lease-sweep.mjs';
import { sweepMini2Leases } from './lib/mini2-lease-sweep.mjs';
import { nodeCliCommand, nodeCliEnv } from './lib/node-cli-env.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { rulesShared } from './lib/global-rules.mjs';
import { lastHookAttempt, lastSuccessfulHeartbeat, readHookHeartbeat } from './lib/hook-heartbeat.mjs';
import { orchestratorRoster, orchestratorTitle, registeredWorker } from './lib/hook-context.mjs';
import { validRulesSession } from './lib/rules-delivery.mjs';
import { lockWakeRequest, readWakeRequest, wakeRequestFile } from './lib/session-health-paths.mjs';
import { acquireLock, writeJson } from './lib/shared-file.mjs';
import { appendWorkerAlert, readInboxAsync, workerContext } from './lib/worker-events.mjs';
import { readWorkerItems } from './lib/worker-disposition.mjs';
import { continuationProject } from './lib/continuation-context.mjs';
import { deliverStateHygiene } from './lib/state-hygiene.mjs';

const MINUTE = 60_000;
const OVERDUE = 15 * MINUTE, DEAD = 30 * MINUTE, ESCALATE = 30 * MINUTE, COOLDOWN = 120 * MINUTE;
const time = value => typeof value === 'number' ? value : Date.parse(value);
const iso = value => Number.isFinite(value) ? new Date(value).toISOString() : null;
const terminal = state => ['done', 'blocked'].includes(state);
const shortId = id => typeof id === 'string' && /^[a-f0-9]{8}$/i.test(id);
const sameJob = (agent, state) => state?.sessionId === agent.sessionId;
// Both kinds have been observed surviving a background respawn.
const RESTART_SAFE_KINDS = new Set(['artifact_watch', 'session_cron']);
const WORKSPACE_NOT_TRUSTED = 'workspace-not-trusted';
const manualRespawnReason = id => `needs manual \`claude respawn ${id}\` (home cwd not trusted)`;
function restartSafeFlight(inFlight) {
  const { tasks, queued, kinds = [] } = inFlight ?? {};
  if (![tasks, queued].every(count => Number.isSafeInteger(count) && count >= 0)) return false;
  if (!Array.isArray(kinds)) return false;
  // Older job states omit kinds. Positive counts need explicit kind information.
  if (kinds.length === 0) return tasks === 0 && queued === 0;
  return kinds.every(kind => RESTART_SAFE_KINDS.has(kind));
}
const idle = (agent, state) => agent.kind === 'background' && agent.status === 'idle' && terminal(agent.state)
  && terminal(state.state) && restartSafeFlight(state.inFlight);

const runClaude = async args => (await promisify(execFile)(nodeCliCommand('claude'), args, { timeout: 15_000, maxBuffer: 2 * 1024 * 1024, env: nodeCliEnv() })).stdout;
const listAgents = async run => {
  const result = JSON.parse(await run(['agents', '--json']));
  if (!Array.isArray(result) || result.some(row => !row || typeof row !== 'object')) throw Error('invalid agent list');
  return result;
};
const read = async file => {
  try { return await fs.readFile(file, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return ''; }
};
const json = async file => {
  const raw = await read(file);
  return raw ? JSON.parse(raw) : null;
};
const records = raw => raw.split('\n').flatMap(line => {
  try { return [JSON.parse(line)]; } catch { return []; } // A writer can be partway through the last line.
});

async function jobTranscript(claudeDir, state) {
  if (typeof state.linkScanPath !== 'string' || !state.linkScanPath.endsWith('.jsonl')) return null;
  const [root, file] = await Promise.all([path.join(claudeDir, 'projects'), state.linkScanPath]
    .map(candidate => fs.realpath(candidate).catch(() => null)));
  if (!root || !file?.startsWith(root + path.sep) || !file.endsWith('.jsonl')) return null;
  const stat = await fs.stat(file).catch(() => null);
  return stat?.isFile() ? { file, mtime: stat.mtimeMs } : null;
}

async function transcriptEnd(file, sessionId, now, lastEnd) {
  // The main conversation records a turn duration even while background work keeps the job working.
  // Stream large transcripts and only parse rows that can contain Claude's turn marker.
  const transcript = await fs.open(file, 'r').catch(() => null);
  if (!transcript) return lastEnd;
  try {
    for await (const line of transcript.readLines()) {
      if (!line.includes('"turn_duration"')) continue;
      const [row] = records(line);
      if (row?.type !== 'system' || row.subtype !== 'turn_duration'
        || row.sessionId !== sessionId || row.isSidechain) continue;
      const at = time(row.timestamp);
      if (at <= now && at > (lastEnd ?? -Infinity)) lastEnd = at;
    }
  } catch {
    // A transcript can disappear or become unreadable without affecting other jobs.
  } finally {
    await transcript.close();
  }
  return lastEnd;
}

async function jobActivity(job, claudeDir, state, now) {
  let lastActivity, lastEnd;
  for (const row of records(await read(path.join(job, 'timeline.jsonl')))) {
    const at = time(row?.at);
    if (!Number.isFinite(at) || at > now) continue;
    lastActivity = Math.max(lastActivity ?? 0, at);
    if (terminal(row.state)) lastEnd = Math.max(lastEnd ?? 0, at);
  }
  if (lastEnd === undefined && terminal(state.state)) {
    const at = time(state.firstTerminalAt);
    if (at <= now) lastEnd = at;
  }
  const transcript = await jobTranscript(claudeDir, state);
  if (transcript) {
    if (transcript.mtime <= now) lastActivity = Math.max(lastActivity ?? 0, transcript.mtime);
    lastEnd = await transcriptEnd(transcript.file, state.sessionId, now, lastEnd);
  }
  return { lastActivity, lastEnd };
}

const priority = row => ['finished', 'failed', 'needs-user', 'incomplete-report', 'question'].includes(row.event)
  || row.event === 'message' && ['risk', 'scope'].includes(row.kind);
async function overdueInbox(session, now, inbox) {
  inbox ??= await readInboxAsync(session);
  const pending = inbox.pending.filter(row => priority(row) && now - row.t > OVERDUE);
  if (!pending.length) return pending;
  const closed = new Set((await readWorkerItems({ owner: session, includeDisposed: true }))
    .filter(row => row.disposition).map(row => row.id));
  return pending.filter(row => !closed.has(row.dispositionId) && (row.event !== 'question' || row.expiresAt == null || row.expiresAt > now));
}
const workerName = row => row.name || row.thread || row.runId || 'unknown worker';
const logAction = (file, row) => fs.appendFile(file, JSON.stringify(row) + '\n', { mode: 0o600, flush: true });

export async function scanSessionHealth({ run = runClaude, clock = Date.now,
  claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') } = {}) {
  const shared = rulesShared(), now = clock(), at = iso(now);
  const dir = path.join(shared, 'session-health'), actionsFile = path.join(dir, 'actions.jsonl');
  const monitorStateFile = path.join(dir, 'state.json');
  const boardFile = path.join(shared, 'board', 'session-health.json');
  const release = acquireLock(actionsFile, { timeoutMs: 0, ownerPid: true });
  if (!release) return null;
  try {
    let monitoringSince = time((await json(monitorStateFile))?.monitoringSince);
    if (!Number.isFinite(monitoringSince)) {
      monitoringSince = now;
      writeJson(monitorStateFile, { monitoringSince: at });
    }
    const [agents, roster, prior, actions] = await Promise.all([
      listAgents(run), orchestratorRoster(shared), json(boardFile), read(actionsFile).then(records),
    ]);
    const lastAttempts = new Map(actions.filter(row => row?.action === 'respawn-attempt')
      .map(row => [row.sessionId, row]));
    const lastResults = new Map(actions.filter(row => row?.action === 'respawn-result')
      .map(row => [row.sessionId, row]));
    const previous = new Map((prior?.sessions ?? []).map(row => [row.sessionId, row]));
    const sessions = [];
    for (const agent of agents) {
      const { id, sessionId, pid } = agent;
      if (!shortId(id) || !validRulesSession(sessionId) || !Number.isSafeInteger(pid) || pid <= 0
        || !['background', 'interactive'].includes(agent.kind)) continue;
      const job = path.join(claudeDir, 'jobs', id), stateFile = path.join(job, 'state.json');
      const state = await json(stateFile);
      if (!sameJob(agent, state)) continue;
      const title = state.title || state.name || agent.title || agent.name;
      // Native Claude jobs outlive their launch command. The agent registry supplies
      // terminal evidence independently of the worker's or owner's hooks.
      const worker = workerContext('claude', sessionId, true);
      if (worker?.owner && worker.followerCommand === 'claude') {
        if (agent.kind === 'background' && agent.status === 'idle' && ['done', 'blocked', 'failed'].includes(state.state)
          && state.state === agent.state) {
          const event = { done: 'finished', blocked: 'needs-user', failed: 'failed' }[state.state];
          appendWorkerAlert({ ...worker, event, status: event === 'failed' ? 'failed' : 'completed', settled: true, mayRun: false },
            `claude-terminal:${sessionId}`);
        }
        continue;
      }
      if (!orchestratorTitle(title, roster) || await registeredWorker(sessionId, shared)) continue;
      const [{ lastActivity, lastEnd }, heartbeat, inbox] = await Promise.all([
        jobActivity(job, claudeDir, state, now), readHookHeartbeat(sessionId, shared), readInboxAsync(sessionId),
      ]);
      const hb = time(lastSuccessfulHeartbeat(heartbeat, sessionId));
      const lastHeartbeat = Number.isFinite(hb) && hb <= now ? hb : undefined;
      const hookAttempt = time(lastHookAttempt(heartbeat, sessionId));
      const lastAttempt = Number.isFinite(hookAttempt) && hookAttempt <= now ? hookAttempt : undefined;
      const started = time(agent.startedAt ?? state.createdAt);
      const heartbeatBaseline = lastAttempt ?? lastHeartbeat ?? Math.max(Number.isFinite(started) ? started : 0, monitoringSince);
      // A completed turn should have run the hook. An attempt proves liveness,
      // but only a successful Stop below can confirm recovery after a respawn.
      const hooksDead = lastEnd - heartbeatBaseline > DEAD;
      const hookIdentityReason = !hooksDead && lastAttempt !== undefined && heartbeat.event === 'identityUnknown'
        ? heartbeat.identityReason ?? 'identity-unavailable' : null;
      const overdue = await overdueInbox(sessionId, now, inbox);
      const overdueResults = overdue.filter(row => row.event !== 'message' && row.event !== 'question');
      const oldestOverdueResultAt = overdueResults.reduce((oldest, row) => Math.min(oldest, row.t), Infinity);
      const workers = [...new Set(overdue.map(workerName))];
      const before = previous.get(sessionId), attempt = lastAttempts.get(sessionId);
      const attemptAt = time(attempt?.at);
      let confirmedRecoveryAt = before?.confirmedRecoveryAt ?? null;
      if ((heartbeat?.event === 'Stop' || heartbeat?.lastSuccessEvent === 'Stop') && lastHeartbeat >= attemptAt) confirmedRecoveryAt = attempt.at;
      const result = lastResults.get(sessionId);
      const needsRecovery = hooksDead || overdue.length > 0;
      // A failed respawn is not a pending turn. Once the original issue clears,
      // its historical failure (including workspace trust) is no longer actionable.
      const failed = result?.at === attempt?.at && result?.outcome && result.outcome !== 'requested';
      const recoveryPending = Boolean(attempt && confirmedRecoveryAt !== attempt.at && (!failed || needsRecovery));
      const manualRespawn = recoveryPending && result?.at === attempt.at && result.outcome === WORKSPACE_NOT_TRUSTED;
      const unresolvedSince = needsRecovery || recoveryPending ? before?.unresolvedSince ?? at : null;
      let project = null;
      // Project metadata enriches the board without affecting recovery decisions.
      try { project = continuationProject({ session_id: sessionId, session_title: title, cwd: state.cwd ?? agent.cwd }, {}); }
      catch { /* The collector can still classify the session without a project match. */ }
      const hookAlertKey = hooksDead ? `hook-heartbeat-stale:${sessionId}:${heartbeatBaseline}` : null;
      if (hookAlertKey && before?.hookAlertKey !== hookAlertKey) {
        appendWorkerAlert({ owner: sessionId, project, account: 'monitor', runId: hookAlertKey, name: title.trim(),
          event: 'message', kind: 'hook-health', severity: 'risk', wake: true,
          text: `No inbox hook attempt for >30 min of recorded turn activity (baseline ${iso(heartbeatBaseline)}). Check hook status and workspace trust; use codex-worker mine --owner ${sessionId} to recover undisposed results.` }, hookAlertKey);
      }
      const row = { id, sessionId, title: title.trim(), project, lastActivity: iso(lastActivity), hookAlertKey,
        lastHeartbeat: iso(lastHeartbeat), lastHookAttempt: iso(lastAttempt), hookIdentityReason,
        hooksDead, hooksDeadSince: hooksDead ? iso(heartbeatBaseline) : null,
        overdue: overdue.length, overdueResults: overdueResults.length, oldestOverdueResultAt: iso(oldestOverdueResultAt),
        overdueWorkers: workers, attentionAction: hooksDead ? '检查主对话 Stop / SessionStart Hook 和工作区信任'
          : overdue.length ? `运行 codex-worker mine --owner ${sessionId}，优先处理列出的消息` : null, busy: !idle(agent, state), unresolvedSince,
        needsAttention: manualRespawn || Boolean(unresolvedSince && now - time(unresolvedSince) >= ESCALATE),
        manualRespawnReason: manualRespawn ? manualRespawnReason(id) : null,
        recoveryPending, recoveryWorkers: recoveryPending ? attempt.workers ?? [] : [],
        confirmedRecoveryAt, lastRespawnAttempt: attempt?.at ?? null };
      sessions.push(row);
      if (!needsRecovery || manualRespawn || row.busy || now - attemptAt < COOLDOWN) continue;

      // Recheck both sources after scanning. An idle session can take work at any time.
      const fresh = (await listAgents(run)).find(item => item.id === id && item.sessionId === sessionId);
      const releaseWake = lockWakeRequest(sessionId, shared);
      if (!releaseWake) continue;
      const wake = wakeRequestFile(sessionId, shared);
      let action;
      try {
        const current = await json(stateFile);
        if (!fresh || fresh.pid !== pid || !sameJob(fresh, current) || !idle(fresh, current)
          || !orchestratorTitle(current.title || current.name || fresh.title || fresh.name, roster)
          || await registeredWorker(sessionId, shared)) {
          row.busy = true;
          continue;
        }
        // A Stop listener may have delivered the notices while the scan was running.
        const pending = overdue.length ? await overdueInbox(sessionId, now) : [];
        if (!hooksDead && !pending.length) continue;
        // Journal before the side effect so an interrupted run cannot restart twice inside the cooldown.
        action = { at: iso(clock()), sessionId, id, title: row.title, hooksDead,
          overdue: pending.length, workers: [...new Set(pending.map(workerName))] };
        await logAction(actionsFile, { ...action, action: 'respawn-attempt' });
        writeJson(wake, { sessionId, at: action.at });
      } finally { releaseWake(); }
      row.lastRespawnAttempt = action.at;
      row.recoveryPending = true;
      row.recoveryWorkers = action.workers;
      let outcome = 'requested';
      try { await run(['respawn', id]); }
      catch (error) {
        outcome = [error?.stderr, error?.stdout, error?.message]
          .some(output => typeof output === 'string' && output.includes('Workspace not trusted'))
          ? WORKSPACE_NOT_TRUSTED : 'failed';
        if (outcome === WORKSPACE_NOT_TRUSTED) {
          row.needsAttention = true;
          row.manualRespawnReason = manualRespawnReason(id);
        }
        const releaseFailedWake = lockWakeRequest(sessionId, shared);
        if (releaseFailedWake) {
          try {
            const request = readWakeRequest(sessionId, shared);
            if (request?.at === action.at && !request.claimed) await fs.rm(wake, { force: true });
          } finally { releaseFailedWake(); }
        }
      }
      await logAction(actionsFile, { ...action, action: 'respawn-result', outcome });
      const label = row.title.replace(/[\r\n\x00-\x1f]+/g, ' ');
      await fs.appendFile(path.join(shared, 'rules-owner-ledger.md'),
        `\n- ${action.at} Session health respawn ${outcome} for ${label} (${id}). Hooks dead ${hooksDead}. Overdue worker notices ${action.overdue}.\n`,
        { mode: 0o600, flush: true });
    }
    const result = { at, sessions };
    await fs.mkdir(path.dirname(boardFile), { recursive: true, mode: 0o700 });
    writeJson(boardFile, result);
    return result;
  } finally { release(); }
}

if (isMain(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) console.log('usage: session-health.mjs');
  else {
    let health;
    try { health = await scanSessionHealth(); }
    catch { console.error('session health could not complete its scan'); process.exitCode = 1; }
    try { await sweepDevboxLeases({ sessions: health?.sessions }); }
    catch { console.error('devbox lease sweep could not complete its scan'); process.exitCode = 1; }
    try { await sweepMini2Leases({ sessions: health?.sessions }); }
    catch { console.error('mini2 lease sweep could not complete its scan'); process.exitCode = 1; }
    try { await deliverStateHygiene({ sessions: health?.sessions }); }
    catch { console.error('state hygiene check could not complete'); process.exitCode = 1; }
    try { monitorCompanyLogins(); }
    catch { console.error('company login monitor could not complete its scan'); process.exitCode = 1; }
  }
}
