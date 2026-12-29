// Claude runs this Stop hook in the background. Exit 2 asks the originating
// session to take a turn with stderr as its system reminder.
import path from 'node:path';
import { REPLY_LANGUAGE_REMINDER } from './lib/reply-language.mjs';
import { rulesShared } from './lib/global-rules.mjs';
import { currentQueueNotice } from './lib/worker-queue.mjs';
import { acquireLock } from './lib/shared-file.mjs';
import { validOwner, createEventTail, inbox, readAck, deliverAsync, hookEventLine } from './lib/worker-events.mjs';
import { orchestrator } from './lib/hook-context.mjs';
import { readSeen } from './lib/rules-delivery.mjs';
import { continuationProject } from './lib/continuation-context.mjs';
import { nudgeContinuation, waitForContinuation } from './lib/continuation.mjs';
import { isCompanyStatusWake, isLegacyCompanyOutageWake, LOGIN_ALERT_OWNER } from './lib/company-login.mjs';
import { deliverCompanyLoginOutages } from './lib/company-login-delivery.mjs';

import { lockWakeRequest, readWakeRequest, recoveryForStop } from './lib/session-health-paths.mjs';
import { hookStartedAt, releaseHandover } from './lib/release-handover.mjs';

const startedAt = hookStartedAt();

async function listen(raw) {
  const input = JSON.parse(raw);
  const owner = input.session_id;
  if (input.hook_event_name !== 'Stop' || !validOwner(owner)) return;
  const seen = await readSeen().catch(() => ({}));
  const boardOwner = await orchestrator(input, seen).catch(() => false);
  const writeReason = reason => new Promise((resolve, reject) => process.stderr.write(`${reason}${boardOwner ? `\n\n${REPLY_LANGUAGE_REMINDER}` : ''}\n`, error => error ? reject(error) : resolve()));
  const resolveProject = () => {
    try { return continuationProject(input, seen); } catch { return null; }
  };
  const recovery = () => recoveryForStop(owner, startedAt);
  // Only the live release may judge a reminder. While it cannot load, hold every reminder: each one stays in its store.
  const handover = releaseHandover(import.meta.url, { raw, startedAt });
  let live = 'current';
  const cancelled = () => recovery()?.claimed === true || live === 'ready';
  const withWake = async (emit, skipped) => {
    if (recovery()) return skipped;
    const release = lockWakeRequest(owner);
    if (!release) return skipped;
    try { return recovery() ? skipped : await emit(); }
    finally { release(); }
  };
  let project = boardOwner ? resolveProject() : null;
  const check = boardOwner ? async () => {
    if (live !== 'current') return '';
    project ??= resolveProject();
    return withWake(async () => {
      const reason = await nudgeContinuation(project, Date.now(), { owner }).catch(() => '');
      if (reason) await writeReason(reason);
      return reason;
    }, '');
  } : null;

  const tail = createEventTail(owner);
  const snapshot = async () => {
    await tail.read();
    return inbox(tail.rows(), owner, readAck(owner));
  };
  const watchLogin = owner === LOGIN_ALERT_OWNER;
  const isWakeNotice = row => (watchLogin && isCompanyStatusWake(row) && !isLegacyCompanyOutageWake(row))
    || (['queue-stalled','queue-waiting','queue-choice-applied','queue-choice-failed','queue-cutover-blocked','queue-cutover-recovery'].includes(row.kind) && row.wake && currentQueueNotice(row, tail.rows()));
  const hasNotice = state => state.pending.some(isWakeNotice);
  const initial = await snapshot();
  if (!check && !watchLogin && !hasNotice(initial) && !initial.running.some(row => !row.stale)) return;
  const lastRecovery = readWakeRequest(owner);
  const recoveryAt = Date.parse(lastRecovery?.at);
  // A fresh Stop can arm while the old generation is still sleeping.
  const listener = lastRecovery?.claimed && recoveryAt < startedAt ? `${owner}.${recoveryAt}` : owner;
  const release = acquireLock(path.join(rulesShared(), 'queue-rewake', listener), { timeoutMs: 0, ownerPid: true });
  if (!release) return;
  try {
    const { reason, queueWake } = await waitForContinuation({
      check, cancelled,
      queueTick: async () => {
        if (recovery()) return 2000;
        live = handover.state();
        if (live !== 'current') return 2000;
        if (boardOwner && await withWake(() => deliverCompanyLoginOutages(owner, writeReason).catch(() => false), false)) return 0;
        const state = await snapshot();
        if (hasNotice(state)) return withWake(async () => {
          // Deliver the pending prefix together, preserving the shared inbox cursor.
          let woke = false;
          await deliverAsync(owner, async rows => {
            if (!rows.some(isWakeNotice)) return;
            await writeReason(rows.filter(row => !isLegacyCompanyOutageWake(row)).map(hookEventLine).join('\n'));
            woke = true;
          }, Infinity, { rows: tail.rows() });
          if (woke) return 0;
          return 2000;
        }, 2000);
        const running = state.running.some(row => !row.stale);
        if (!check && !watchLogin && !running) return Infinity;
        return running ? 2000 : 30_000;
      },
    });
    if (reason || queueWake) process.exitCode = 2;
  } finally { release(); }
  if (live === 'ready' && !recovery()?.claimed) handover.replace();
}

try {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw) > 65536) throw Error('large input');
  }
  await listen(raw);
} catch {}
