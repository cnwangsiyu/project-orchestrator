import { QUEUE_NO_WORK_DEADLINE_MIN } from './pipeline/policy.mjs';

export const QUEUE_NO_MOVEMENT_MIN = 5;
export const queueHasNotMoved = (queue, now) => Number.isFinite(queue.position) && queue.position > 0
  && Number.isFinite(queue.since) && Number.isFinite(queue.lastAdvanceAt) && queue.lastAdvanceAt >= queue.since
  && now - queue.lastAdvanceAt >= QUEUE_NO_MOVEMENT_MIN * 60000;
export function queueRemainingWait(queue, now) {
  const measuredMinutes=queue.drainMeasuredMinutes;
  return Number.isFinite(queue.position) && queue.position>0 && queue.drainPerMin>0
    && measuredMinutes>=QUEUE_NO_MOVEMENT_MIN && (!Number.isFinite(queue.drainMeasuredAt)||now-queue.drainMeasuredAt<=120000)
    ? queue.position/queue.drainPerMin : null;
}
export function queueHandoffDue(queue, now, quotaExhausted = false) {
  if(queue.workStarted||!Number.isFinite(queue.since)||now<queue.since)return false;
  const waited=(now-queue.since)/60000,remaining=queueRemainingWait(queue,now);
  return waited>=QUEUE_NO_WORK_DEADLINE_MIN || remaining>QUEUE_NO_WORK_DEADLINE_MIN || queueHasNotMoved(queue,now)
    || quotaExhausted && waited>=QUEUE_NO_MOVEMENT_MIN && remaining==null;
}
export const queueRetryDelayMs = failures => Math.min(30,2**Math.min(5,Math.max(1,failures)))*60000;
