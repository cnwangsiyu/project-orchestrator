#!/usr/bin/env node
import fs from 'node:fs/promises';
import { REPLY_LANGUAGE_REMINDER } from './lib/reply-language.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { orchestrator, readSmall } from './lib/hook-context.mjs';
import { heartbeatFile, writeHookHeartbeat } from './lib/hook-heartbeat.mjs';
import { readHookInbox } from './lib/hook-inbox.mjs';
import { validRulesSession, readSeen, withRulesDelivery, hookOutput, cleanupRulesDelivery } from './lib/rules-delivery.mjs';
import { validOwner, deliverAsync, hasWatcherAsync, hookEventLine, followerAlive } from './lib/worker-events.mjs';
import { captureStopTasks, stopBackgroundState } from './lib/worker-background.mjs';
import { deliverAnswers, answerLine } from './lib/user-queue.mjs';
import { projectForOwner } from './lib/task-board.mjs';
import { continuationProject } from './lib/continuation-context.mjs';
import { nudgeContinuation } from './lib/continuation.mjs';
import { pushWorkerRules } from './lib/worker-rules-push.mjs';

process.on('uncaughtException', () => process.exit(0));
process.on('unhandledRejection', () => process.exit(0));
// Bound work inside the process; the settings timeout also covers cold process startup.
const startedAt = Date.now();
const deadlineAt = startedAt + 220;
const timeout = async () => {
  await Promise.race([cleanupRulesDelivery(), new Promise(resolve => setTimeout(resolve, 40))]);
  process.exit(0);
};
const deadline = setTimeout(timeout, 220);
try {
  let raw = '';
  for await (const part of process.stdin) { raw += part; if (Buffer.byteLength(raw) > 1024 * 1024) throw Error('large input'); }
  const input = JSON.parse(raw);
  if (!input || !validOwner(input.session_id) || !validRulesSession(input.session_id) || !['Stop', 'SessionStart'].includes(input.hook_event_name)
    || (input.hook_event_name === 'SessionStart' && !['startup', 'resume', 'compact', 'fork', 'clear'].includes(input.source))) process.exit(0);
  let isOrchestrator = await orchestrator(input, {}, { cheap: true });
  if (isOrchestrator === false) process.exit(0);
  if (isOrchestrator === null) {
    // Claude's hook payload often has no title. A previous validated heartbeat is
    // a tiny recognition cache; explicit/registered worker exclusions ran above.
    try {
      const prior = JSON.parse(await readSmall(heartbeatFile(input.session_id), 4096));
      if (prior.sessionId === input.session_id && ['Stop', 'SessionStart'].includes(prior.event)) isOrchestrator = true;
    } catch {}
  }
  if (isOrchestrator) await writeHookHeartbeat(input.session_id, input.hook_event_name, startedAt);
  // Slow/corrupt rules history must not starve the independent inbox. Retry rules on the next hook.
  let rulesAvailable = false, rulesTimer;
  const seen = await Promise.race([
    readSeen().then(value => { rulesAvailable = true; return value; }).catch(() => ({})),
    new Promise(resolve => { rulesTimer = setTimeout(() => resolve({}), 15); }),
  ]);
  clearTimeout(rulesTimer);
  const useRules = rulesAvailable;
  if (isOrchestrator === null) {
    isOrchestrator = await orchestrator(input, seen);
    if (isOrchestrator) await writeHookHeartbeat(input.session_id, input.hook_event_name, startedAt);
  }
  await captureStopTasks(input).catch(() => {});
  if (!isOrchestrator) process.exit(0);
  const owner = input.session_id, start = input.hook_event_name === 'SessionStart';
  const scanned = await readHookInbox(owner, { deadlineAt: Math.min(Date.now() + 60, deadlineAt - 110) });
  if (!scanned.complete) process.exit(0);
  const snapshot = scanned.snapshot;
  // A continuation never blocks or acknowledges again. Remember the registry so the next Stop can recognise a reported exit.
  if (!start && input.stop_hook_active === true) {
    await stopBackgroundState(owner, input.background_tasks, snapshot, { ancestryDeadline: Math.min(Date.now() + 20, deadlineAt - 100) });
    process.exit(0);
  }
  if (start && process.env.CLAUDE_ENV_FILE) {
    // Append only the public owner ID; never read or copy the environment file.
    await fs.appendFile(process.env.CLAUDE_ENV_FILE, `\nexport ORCHESTRATOR_OWNER='${owner}'\n`);
  }
  const deliveryAction = async (rules) => {
    let rulesReason = rules?.reason;
    if (rules) {
      // The tracked watcher also polls worker rules. Inbox results take priority;
      // network probes must never extend this hook's fixed user-facing deadline.
      const deferred = [`UNCONFIRMED worker rules (deferred to watcher; retry codex-worker rules-push --owner ${owner})`];
      let pushTimer;
      const lines = snapshot.pending.length ? deferred : await Promise.race([
        pushWorkerRules({ owner, digest: rules.digest }).catch(() => ['NOT DELIVERED worker rules (tracking state unavailable)']),
        new Promise(resolve => { pushTimer = setTimeout(() => resolve(deferred), Math.max(1, Math.min(40, deadlineAt - Date.now() - 100))); }),
      ]);
      clearTimeout(pushTimer);
      rulesReason = [rulesReason, ...lines].join('\n');
    }
    const background = start ? { covered: new Set(), suppressed: new Set() }
      : await stopBackgroundState(owner, input.background_tasks, snapshot, { ancestryDeadline: Math.min(Date.now() + 20, deadlineAt - 100) });
    const output = async (notice) => {
      const reason = `${notice}\n\n${REPLY_LANGUAGE_REMINDER}`;
      await hookOutput(start ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: reason } }
        : { decision: 'block', reason });
      if (rules) rules.delivered = true;
    };
    const outputWithAnswers = async (reason, onlyAnswers = false) => {
      let printed = false;
      await deliverAnswers({ owner, project: process.env.ORCHESTRATOR_PROJECT, projectOfOwner: () => projectForOwner(owner),
        print: async items => { await output([reason, items.map(answerLine).join('\n'), rulesReason].filter(Boolean).join('\n\n')); printed = true; } }).catch(() => {});
      if (!printed && !onlyAnswers) { await output([reason, rulesReason].filter(Boolean).join('\n\n')); printed = true; }
      return printed;
    };
    let visible = false;
    const delivery = await deliverAsync(owner, async (rows) => {
      rows = rows.filter((row) => !background.suppressed.has(row.id));
      if (!rows.length) return;
      visible = true;
      const reason = rows.map(hookEventLine).join('\n')
        + '\nAnswer open questions promptly with codex-worker reply; after its timeout the worker proceeds with its stated default (or ends BLOCKED without one). Handle finished workers first; use codex-worker watch as a run_in_background task for asks/risk notes; live tracked start/turn/exec followers cover completion wakes.';
      await outputWithAnswers(reason);
    }, 10, { rows: scanned.rows });
    if (delivery.failed || visible) return;
    if (await outputWithAnswers('', true)) return;
    if (rules) { await output(rulesReason); return; }
    const continueBoard = async () => {
      if (start) return;
      const project = continuationProject(input, seen);
      if (!project) return;
      const reason = await nudgeContinuation(project);
      if (!reason) return;
      await new Promise((resolve, reject) => process.stderr.write(`${reason}\n\n${REPLY_LANGUAGE_REMINDER}\n`, error => error ? reject(error) : resolve()));
      process.exitCode = 2;
    };
    const running = snapshot.running.filter((row) => !row.stale);
    if (!running.length) return continueBoard();
    const questions = snapshot.questions;
    const ownerPattern = owner.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Any registered task whose command runs this owner's watcher counts, whatever the task type label or node path; a watcher
    // armed without --owner takes the owner from ORCHESTRATOR_OWNER, so the live claim (checked below) identifies it.
    const watchTasks = Array.isArray(input.background_tasks) ? input.background_tasks.filter((task) => typeof task?.command === 'string'
      && /codex-worker(?:\.mjs)?["']?\s+(?:--\S+\s+\S+\s+)*watch\b/.test(task.command)) : null;
    const registered = !watchTasks || watchTasks.some((task) => !/--owner\b/.test(task.command)
      || new RegExp(`--owner[\\s=]+(?:'${ownerPattern}'|"${ownerPattern}"|${ownerPattern})(?=[\\s;&|)]|$)`).test(task.command));
    const claimed = await hasWatcherAsync(owner);
    if (registered && claimed) return continueBoard();
    const open = questions.filter((ask) => running.some((row) => row.account === ask.account && row.thread === ask.thread));
    const uncovered = running.filter((row) => !background.covered.has(row.runId));
    if (!open.length && !uncovered.length) return continueBoard();
    const workers = [...new Set([...uncovered.map((row) => `${row.name ?? row.thread ?? row.runId} (account=${row.account}, thread=${row.thread ?? '-'}: ${!Array.isArray(input.background_tasks) ? 'background_tasks missing; tracked launch cannot be verified' : !followerAlive(row) ? 'follower PID not live' : 'no matching tracked start/turn/exec follower'})`),
      ...open.map((ask) => `${ask.name ?? ask.thread} (account=${ask.account}, thread=${ask.thread}: open ask ${ask.questionId})`)])].join('; ');
    const why = `watcher claim ${claimed ? 'live' : 'absent or stale'}; background tasks ${watchTasks ? `${input.background_tasks.length} listed, ${watchTasks.length} run a watcher, owner ${registered ? 'matched' : 'not matched'}` : 'not listed'}`;
    const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'codex-worker.mjs');
    const reason = `arm the watcher: run ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} watch --owner ${owner} as a background task (run_in_background), never detach with &. Coverage required for ${workers}. ${running.length} worker(s) may still be running; reconcile with codex-worker mine --owner ${owner}. (${why})`;
    await output(reason);
  };
  if (useRules) await withRulesDelivery(input, seen, {}, deliveryAction);
  else await deliveryAction(null);
} catch {} finally {
  // Let a completed hook exit naturally, while keeping the deadline armed if
  // an abandoned heartbeat filesystem request is still holding the event loop.
  deadline.unref();
}
