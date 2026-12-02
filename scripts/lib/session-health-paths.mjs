import fs from 'node:fs';
import path from 'node:path';
import { rulesShared } from './global-rules.mjs';
import { acquireLock, writeJson } from './shared-file.mjs';
import { ownerKey } from './worker-events.mjs';

export const wakeLifetimeMs = 10 * 60_000;
export const wakeRequestFile = (sessionId, shared = rulesShared()) =>
  path.join(shared, 'session-health', 'wake', `${ownerKey(sessionId)}.json`);

export const lockWakeRequest = (sessionId, shared, timeoutMs = 0) =>
  acquireLock(wakeRequestFile(sessionId, shared), { timeoutMs, retryMs: 10, ownerPid: true });

export function readWakeRequest(sessionId, shared) {
  try {
    const row = JSON.parse(fs.readFileSync(wakeRequestFile(sessionId, shared), 'utf8'));
    if (row?.sessionId === sessionId && Number.isFinite(Date.parse(row.at))) return row;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return null;
}

// Keep the claimed generation so an older Stop listener stays superseded after resume.
export function claimWakeRequest(sessionId, now = Date.now()) {
  const release = lockWakeRequest(sessionId, undefined, 100);
  if (!release) return false;
  try {
    const request = readWakeRequest(sessionId), age = now - Date.parse(request?.at);
    if (!request || request.claimed || !(age >= 0 && age < wakeLifetimeMs)) return false;
    writeJson(wakeRequestFile(sessionId), { ...request, claimed: true });
    return true;
  } finally { release(); }
}

export function recoveryForStop(sessionId, startedAt, now = Date.now()) {
  const request = readWakeRequest(sessionId);
  const at = Date.parse(request?.at);
  if (at >= startedAt && (request.claimed || now - at < wakeLifetimeMs)) return request;
  return null;
}
