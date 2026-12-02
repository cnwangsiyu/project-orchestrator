// Claude runs this Stop hook in the background. Exit 2 asks the originating
// session to take a turn with stderr as its system reminder.
import path from 'node:path';
import { rulesShared } from './lib/global-rules.mjs';
import { currentQueueNotice } from './lib/worker-queue.mjs';
import { acquireLock } from './lib/shared-file.mjs';
import { validOwner, createEventTail, inbox, readAck, deliverAsync, hookEventLine } from './lib/worker-events.mjs';
import { orchestrator } from './lib/hook-context.mjs';
import { readSeen } from './lib/rules-delivery.mjs';
import { continuationProject } from './lib/continuation-context.mjs';
import { nudgeContinuation, waitForContinuation } from './lib/continuation.mjs';

const writeReason = reason => new Promise((resolve, reject) => process.stderr.write(reason + '\n', error => error ? reject(error) : resolve()));

async function listen(input) {
  const owner = input.session_id;
  if (input.hook_event_name !== 'Stop' || !validOwner(owner)) return;
  const seen = await readSeen().catch(() => ({}));
  const boardOwner = await orchestrator(input, seen).catch(() => false);
  const resolveProject = () => {
    try { return continuationProject(input, seen); } catch { return null; }
  };
  let project = boardOwner ? resolveProject() : null;
  const check = boardOwner ? async () => {
    project ??= resolveProject();
    return project ? nudgeContinuation(project).catch(() => '') : '';
  } : null;

  const tail = createEventTail(owner);
  const snapshot = async () => {
    await tail.read();
    return inbox(tail.rows(), owner, readAck(owner));
  };
  const hasNotice = state => state.pending.some(row => ['queue-stalled', 'queue-choice-failed'].includes(row.kind) && row.wake && currentQueueNotice(row, tail.rows()));
  const initial = await snapshot();
  if (!check && !hasNotice(initial) && !initial.running.some(row => !row.stale)) return;
  const release = acquireLock(path.join(rulesShared(), 'queue-rewake', owner), { timeoutMs: 0, ownerPid: true });
  if (!release) return;
  try {
    const { reason, queueWake } = await waitForContinuation({
      check,
      queueTick: async () => {
        const state = await snapshot();
        if (hasNotice(state)) {
          // Deliver the pending prefix together, preserving the shared inbox cursor.
          let woke = false;
          await deliverAsync(owner, async rows => {
            if (!rows.some(row => ['queue-stalled', 'queue-choice-failed'].includes(row.kind) && row.wake)) return;
            await writeReason(rows.map(hookEventLine).join('\n'));
            woke = true;
          }, Infinity, { rows: tail.rows() });
          if (woke) return 0;
          return 2000;
        }
        const running = state.running.some(row => !row.stale);
        if (!check && !running) return Infinity;
        return running ? 2000 : 30_000;
      },
    });
    if (reason) await writeReason(reason);
    if (reason || queueWake) process.exitCode = 2;
  } finally { release(); }
}

try {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (Buffer.byteLength(raw) > 65536) throw Error('large input');
  }
  await listen(JSON.parse(raw));
} catch {}
