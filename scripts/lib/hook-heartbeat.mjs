import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { rulesShared } from './global-rules.mjs';
import { hookDeadlineMs } from './hook-deadline.mjs';
import { ownerKey, validOwner } from './worker-events.mjs';

export const heartbeatFile = (sessionId, shared = rulesShared()) => {
  if (!validOwner(sessionId)) throw Error('invalid heartbeat session id');
  return path.join(shared, 'hook-heartbeat', `${sessionId}.json`);
};

export async function readHookHeartbeat(sessionId, shared = rulesShared()) {
  const file = heartbeatFile(sessionId, shared);
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') return null;
    // Keep the last successful baseline across the layout change.
    const old = path.join(path.dirname(file), `${ownerKey(sessionId)}.json`);
    return fs.readFile(old, 'utf8').then(JSON.parse).catch(() => null);
  }
}

const success = event => ['SessionStart', 'Stop'].includes(event);
const attempt = event => event === 'Input' || event === 'identityUnknown';

export function lastSuccessfulHeartbeat(heartbeat, sessionId) {
  if (heartbeat?.sessionId !== sessionId) return undefined;
  return success(heartbeat.event) ? heartbeat.at : attempt(heartbeat.event) ? heartbeat.lastSuccessAt : undefined;
}

export function lastHookAttempt(heartbeat, sessionId) {
  if (heartbeat?.sessionId === sessionId && (attempt(heartbeat.event) || success(heartbeat.event))) return heartbeat.at;
}

export async function writeHookHeartbeat(sessionId, event, startedAt, { identityReason } = {}) {
  // Keep each filesystem write small and inside the inbox hook's remaining budget.
  const budget = Math.min(20, startedAt + hookDeadlineMs('inbox') - Date.now());
  if (budget <= 0) return;
  const file = heartbeatFile(sessionId);
  const tmp = `${file}.${randomUUID()}.tmp`;
  let expired = false, timer;
  const write = async () => {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const prior = attempt(event) ? await readHookHeartbeat(sessionId) : null;
    if (expired) return;
    const entry = JSON.stringify({ sessionId, event, at: new Date().toISOString(), identityReason,
      ...(attempt(event) && { identityVerified: false, lastSuccessAt: lastSuccessfulHeartbeat(prior, sessionId),
        lastSuccessEvent: prior?.sessionId === sessionId ? success(prior.event) ? prior.event : prior.lastSuccessEvent : undefined }) });
    try {
      await fs.writeFile(tmp, entry, { flag: 'wx', mode: 0o600 });
      if (!expired) await fs.rename(tmp, file);
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
  };
  try {
    await Promise.race([write().catch(() => {}), new Promise(resolve => {
      timer = setTimeout(() => { expired = true; resolve(); }, budget);
    })]);
  } finally { clearTimeout(timer); }
}
