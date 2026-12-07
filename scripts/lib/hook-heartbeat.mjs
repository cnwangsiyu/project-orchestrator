import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { rulesShared } from './global-rules.mjs';
import { ownerKey } from './worker-events.mjs';

export const heartbeatFile = (sessionId, shared = rulesShared()) =>
  path.join(shared, 'hook-heartbeat', `${ownerKey(sessionId)}.json`);

export async function writeHookHeartbeat(sessionId, event, startedAt, { identityVerified } = {}) {
  // A slow filesystem must not use up the inbox hook's existing 220 ms deadline.
  const budget = Math.min(20, startedAt + 220 - Date.now());
  if (budget <= 0) return;
  const file = heartbeatFile(sessionId);
  const tmp = `${file}.${randomUUID()}.tmp`;
  const entry = JSON.stringify({ sessionId, event, at: new Date().toISOString(),
    ...(event === 'Input' && identityVerified === false ? { identityVerified: false } : {}) });
  let expired = false, timer;
  const write = async () => {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    if (expired) return;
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
