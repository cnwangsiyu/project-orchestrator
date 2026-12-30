#!/usr/bin/env node
import fs from 'node:fs/promises';
import { REPLY_LANGUAGE_REMINDER } from './lib/reply-language.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeHookHeartbeat } from './lib/hook-heartbeat.mjs';
import { readHookInbox } from './lib/hook-inbox.mjs';
import { HOOK_IDENTITY_BUDGET_MS, readInboxIdentity } from './lib/hook-session.mjs';
import { readHookInput } from './lib/hook-input.mjs';
import { validRulesSession, readSeen, withRulesDelivery, hookOutput, cleanupRulesDelivery } from './lib/rules-delivery.mjs';
import { validOwner, deliverAsync, hasWatcherAsync, hookEventLine, followerAlive } from './lib/worker-events.mjs';
import { captureStopTasks, stopBackgroundState } from './lib/worker-background.mjs';
import { deliverAnswers, answerLine } from './lib/user-queue.mjs';
import { projectForOwner } from './lib/task-board.mjs';
import { continuationProject } from './lib/continuation-context.mjs';
import { nudgeContinuation } from './lib/continuation.mjs';
import { isLegacyCompanyOutageWake } from './lib/company-login.mjs';
import { deliverCompanyLoginOutages } from './lib/company-login-delivery.mjs';
import { pushWorkerRules } from './lib/worker-rules-push.mjs';
import { hookDeadlineMs } from './lib/hook-deadline.mjs';
import { publicKitPath } from './lib/is-main.mjs';
import { rgThreadLimitLine, workerSession } from './lib/hook-search-limit.mjs';

process.on('uncaughtException', () => process.exit(0));
process.on('unhandledRejection', () => process.exit(0));
// Bound work inside the process; the settings timeout also covers cold process startup.
const startedAt = Date.now();
const budget = hookDeadlineMs('inbox');
const deadlineAt = startedAt + budget;
const timeout = async () => {
  await Promise.race([cleanupRulesDelivery(), new Promise(resolve => setTimeout(resolve, 40))]);
  process.exit(0);
};
const deadline = setTimeout(timeout, budget);
try {
  let inputStamp;
  const input = await readHookInput(process.stdin, owner => {
    if (!validOwner(owner) || !validRulesSession(owner)) return;
    // Activity is evidence that the hook received input, never an identity decision.
    // Start it before history I/O, without making notification wait on the stamp.
    inputStamp = writeHookHeartbeat(owner, 'Input', startedAt);
  });
  if (!input || !validOwner(input.session_id) || !validRulesSession(input.session_id) || !['Stop', 'SessionStart'].includes(input.hook_event_name)
    || (input.hook_event_name === 'SessionStart' && !['startup', 'resume', 'compact', 'fork', 'clear'].includes(input.source))) {
    await inputStamp;
    process.exit(0);
  }
  // Only SessionStart can export the owner, and no later Stop repairs a missed export. Let its identity check use the
  // hook's own budget, less the time to deliver, instead of giving up at the short Stop limit on a loaded machine.
  const start = input.hook_event_name === 'SessionStart';
  const identity = await readInboxIdentity(input, { beforeHistory: inputStamp,
    ...(start && { budgetMs: Math.max(HOOK_IDENTITY_BUDGET_MS, deadlineAt - Date.now() - 250) }) });
  if (start && identity.deliver && process.env.CLAUDE_ENV_FILE) {
    // Export before any other work can spend the budget or fail. Whatever proves delivery to this session also proves
    // its own ID. Append only the public owner ID; never read or copy the environment file.
    await fs.appendFile(process.env.CLAUDE_ENV_FILE, `\nexport ORCHESTRATOR_OWNER='${input.session_id}'\n`).catch(() => {});
  }
  if (start && process.env.CLAUDE_ENV_FILE && (identity.deliver || workerSession(input))) {
    // The public kit path survives a release switch while the session keeps running.
    const config = publicKitPath(fileURLToPath(new URL('./hooks/ripgreprc', import.meta.url)));
    await fs.appendFile(process.env.CLAUDE_ENV_FILE, rgThreadLimitLine(config)).catch(() => {});
  }
  const identityStamp = identity.reason ? Promise.resolve(inputStamp).then(() =>
    writeHookHeartbeat(input.session_id, 'identityUnknown', startedAt, { identityReason: identity.reason })) : inputStamp;
  if (!identity.deliver) {
    await identityStamp;
    process.exit(0);
  }
  const stampSuccess = async () => {
    await identityStamp;
    if (!identity.reason) await writeHookHeartbeat(input.session_id, input.hook_event_name, startedAt);
  };
  // Slow/corrupt rules history must not starve the independent inbox. Retry rules on the next hook.
  let rulesAvailable = false, rulesTimer;
  const seen = identity.reason ? {} : await Promise.race([
    Promise.resolve(inputStamp).then(() => readSeen()).then(value => { rulesAvailable = true; return value; }).catch(() => ({})),
    new Promise(resolve => { rulesTimer = setTimeout(() => resolve({}), 15); }),
  ]);
  clearTimeout(rulesTimer);
  const useRules = rulesAvailable;
  await captureStopTasks(input).catch(() => {});
  const owner = input.session_id;
  const scanned = await readHookInbox(owner, { deadlineAt: Math.min(Date.now() + 60, deadlineAt - 110) });
  const snapshot = scanned.snapshot;
  // A continuation never blocks or acknowledges again. Remember the registry so the next Stop can recognise a reported exit.
  if (!start && input.stop_hook_active === true) {
    await stopBackgroundState(owner, input.background_tasks, snapshot, { ancestryDeadline: Math.min(Date.now() + 20, deadlineAt - 100), partial: !scanned.complete });
    if (scanned.complete) await stampSuccess();
    process.exit(0);
  }
  let deliveryFailed = false;
  const deliveryAction = async (rules) => {
    let rulesReason = rules?.reason;
    if (rules) {
      // The tracked watcher also polls worker rules. Inbox results take priority;
      // network probes must never extend this hook's fixed user-facing deadline.
      const deferred = [`UNCONFIRMED worker rules (deferred to watcher; retry codex-worker rules-push --owner ${owner})`];
      let pushTimer;
      const lines = !scanned.complete || snapshot.pending.length ? deferred : await Promise.race([
        pushWorkerRules({ owner, digest: rules.digest }).catch(() => ['NOT DELIVERED worker rules (tracking state unavailable)']),
        new Promise(resolve => { pushTimer = setTimeout(() => resolve(deferred), Math.max(1, Math.min(40, deadlineAt - Date.now() - 100))); }),
      ]);
      clearTimeout(pushTimer);
      rulesReason = [rulesReason, ...lines].join('\n');
    }
    const background = start ? { covered: new Set(), suppressed: new Set() }
      : await stopBackgroundState(owner, input.background_tasks, snapshot, { ancestryDeadline: Math.min(Date.now() + 20, deadlineAt - 100), partial: !scanned.complete });
    let continuation, continuationDelivered = false;
    const boardReason = () => {
      if (start || continuationDelivered) return Promise.resolve('');
      return continuation ??= (async () => {
        let project;
        try { project = continuationProject(input, seen); } catch {}
        // Reserve time for the inbox output and its acknowledgement. Slow board
        // I/O stays eligible for the next Stop without starving worker results.
        const budget = Math.min(40, deadlineAt - Date.now() - 40);
        if (budget <= 0) return '';
        const signal = AbortSignal.timeout(budget);
        let ownerReason, projectReason;
        await Promise.race([
          Promise.all([
            nudgeContinuation(null, Date.now(), { owner, signal }).then(reason => { ownerReason = reason; }).catch(() => {}),
            nudgeContinuation(project, Date.now(), { signal }).then(reason => { projectReason = reason; }).catch(() => {}),
          ]),
          new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })),
        ]);
        return [ownerReason, projectReason].filter(Boolean).join('\n\n');
      })().catch(() => '');
    };
    const output = async (notice) => {
      const reminder = await boardReason();
      const print = login => {
        const reason = [login, notice, reminder, REPLY_LANGUAGE_REMINDER].filter(Boolean).join('\n\n');
        return hookOutput(start ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: reason } }
          : { decision: 'block', reason });
      };
      if (start || !await deliverCompanyLoginOutages(owner, print).catch(() => false)) await print('');
      if (reminder) continuationDelivered = true;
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
    const delivery = scanned.complete ? await deliverAsync(owner, async (rows) => {
      rows = rows.filter((row) => !background.suppressed.has(row.id) && !isLegacyCompanyOutageWake(row));
      if (!rows.length) return;
      visible = true;
      const reason = rows.map(hookEventLine).join('\n')
        + '\nAnswer open questions promptly with codex-worker reply; after its timeout the worker proceeds with its stated default (or ends BLOCKED without one). Handle finished workers first; use codex-worker watch as a run_in_background task for asks/risk notes; live tracked start/turn/exec followers cover completion wakes.';
      await outputWithAnswers(reason);
    }, 10, { rows: scanned.rows }) : { failed: false };
    deliveryFailed = delivery.failed;
    if (delivery.failed || visible) return;
    if (await outputWithAnswers('', true)) return;
    if (rules) { await output(rulesReason); return; }
    const continueBoard = async () => {
      const reason = await boardReason();
      const print = async login => {
        const text = [login, reason, REPLY_LANGUAGE_REMINDER].filter(Boolean).join('\n\n');
        await new Promise((resolve, reject) => process.stderr.write(`${text}\n`, error => error ? reject(error) : resolve()));
        process.exitCode = 2;
      };
      if (!start && await deliverCompanyLoginOutages(owner, print).catch(() => false)) return;
      if (reason) await print('');
    };
    const running = snapshot.running.filter((row) => !row.stale);
    if (!running.length) {
      if (!scanned.complete && !start && !await hasWatcherAsync(owner))
        await output(`Inbox scan continues next Stop. Arm codex-worker watch --owner ${owner} as a tracked background task.`);
      return continueBoard();
    }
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
  // Only a completed inbox pass counts, even if a rules-version commit fails
  // later. Never stamp on a partial scan, a stalled output or a failed ack.
  let attempted = false;
  const deliver = async rules => {
    attempted = true;
    await deliveryAction(rules);
    if (scanned.complete && !deliveryFailed) await stampSuccess();
  };
  if (useRules) {
    try { await withRulesDelivery(input, seen, {}, deliver); }
    catch (error) { if (attempted) throw error; }
  }
  if (!attempted) await deliver(null);
} catch {} finally {
  // Let a completed hook exit naturally, while keeping the deadline armed if
  // an abandoned heartbeat filesystem request is still holding the event loop.
  deadline.unref();
}
