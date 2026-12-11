import { setTimeout as delay } from 'node:timers/promises';

export const QUEUE_CONTROL_TIMEOUT_MS = 3000;
export const QUEUE_CONTROL_ATTEMPTS = 3;
const transportTimeout = error => error?.code === 'ETIMEDOUT' || error?.code === 'QUEUE_CONTROL_TIMEOUT'
  || /timed? out|timeout/i.test(error?.message ?? '');

// Retry only exact-turn reads and interrupts, never dispatch or the whole choice.
// An interrupt must read back the same turn immediately before a retry.
export async function retryQueueControl(method, request, {timeoutMs = QUEUE_CONTROL_TIMEOUT_MS,
  attempts = QUEUE_CONTROL_ATTEMPTS, backoffMs = 250, beforeRetry, onRetry = () => {}} = {}) {
  if (!['thread/read', 'turn/interrupt'].includes(method) || method === 'turn/interrupt' && !beforeRetry)
    throw Error('queue control retries require a read or an interrupt with readback');
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let timer;
    try {
      const attemptTimeoutMs=timeoutMs * Math.min(4,2 ** (attempt-1));
      return await Promise.race([Promise.resolve().then(()=>request({timeoutMs:attemptTimeoutMs,attempt})), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(Error(`${method} timed out`), {code:'QUEUE_CONTROL_TIMEOUT'})), attemptTimeoutMs);
      })]);
    } catch (error) {
      clearTimeout(timer);
      if (!transportTimeout(error) || error.rpcError) throw error;
      if (attempt === attempts) throw Object.assign(Error(`queue control RPC ${method} timed out after ${attempts} attempts; source/successor state must be read back before manual relaunch`),
        {code:'QUEUE_CONTROL_TIMEOUT', method, attempts, cause:error});
      onRetry({method, attempt, attempts});
      await delay(backoffMs * 2 ** (attempt - 1));
      if (beforeRetry && !await beforeRetry()) return;
    } finally { clearTimeout(timer); }
  }
}
