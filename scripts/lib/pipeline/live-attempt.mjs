const terminal = new Set(['completed','succeeded','failed','interrupted','cancelled','cancelled-no-work','superseded','transport-failed']);
const account = a => a?.account ?? a?.accountId ?? a?.actual?.accountId;
const matches = (a,b) => !!a?.thread && !!a?.turn && !!account(a)
  && a.thread === b?.thread && a.turn === b?.turn && account(a) === account(b);
export const liveAttempts = task => {
  const prior=task.previousAttempts.filter(a=>a.taskId===task.taskId && (a.role??'primary')===task.role);
  return prior.filter(a=>['starting','queued','running','cancel-pending','UNKNOWN'].includes(a.state)
    && !prior.some(next=>terminal.has(next.state) && matches(a,next.supersedes)
      && Number.isFinite(a.t) && Number.isFinite(next.t) && next.t>a.t));
};

export function liveAttemptText(task, now) {
  const attempts = liveAttempts(task).map(a => {
    const minutes = Number.isFinite(a.queueSince) && a.queueSince <= now ? (now-a.queueSince)/60000 : a.queueWaitMinutes;
    const queued = ['queued','waiting'].includes(a.queueState) || a.state === 'queued';
    const state = queued ? `queued ${Number.isFinite(minutes) && minutes >= 0 ? `${Math.floor(minutes)} min` : '(duration unknown)'}` : a.state;
    return `account=${a.actual?.accountId ?? a.accountId ?? a.account ?? 'unknown'} model=${a.actual?.modelId ?? a.effectiveModel ?? a.requestedModel ?? a.model ?? 'unknown'} thread=${a.thread ?? 'unknown'} ${state}`;
  });
  return `ATTEMPT_RECONCILIATION_REQUIRED: task ${task.taskId} has a live attempt (${attempts.join('; ')}); use queue-choice on its notice, or interrupt then route.`;
}
