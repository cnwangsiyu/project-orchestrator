import fs from 'node:fs/promises';
import { constants, unlinkSync } from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { rulesShared } from './global-rules.mjs';
import { readSmall } from './hook-context.mjs';
import { createEventTail, eventFile, ownerKey, readInboxAsync } from './worker-events.mjs';

export const HOOK_SCAN_BYTES = 256 * 1024;
export const hookInboxFile = owner => path.join(rulesShared(), 'worker-hook-cursors', `${ownerKey(owner)}.json`);
const CACHE_LIMIT = 16 * 1024 * 1024;
// The end of the consumed prefix detects truncation/rewrite even when an inode is reused and regrows.
const boundary = async checkpoint => {
  let fd;
  try {
    fd = await fs.open(eventFile(), constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await fd.stat();
    if (`${stat.dev}:${stat.ino}` !== checkpoint.identity || stat.size < checkpoint.offset) return null;
    const buffer = Buffer.alloc(Math.min(64, checkpoint.offset));
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, checkpoint.offset - buffer.length);
    return createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex');
  } catch { return null; } finally { await fd?.close().catch(() => {}); }
};

export async function readHookInbox(owner, { deadlineAt = Date.now() + 80 } = {}) {
  const file = hookInboxFile(owner);
  let checkpoint;
  try {
    const cached = JSON.parse(await readSmall(file, CACHE_LIMIT));
    if (cached?.owner === owner && cached.boundary && cached.boundary === await boundary(cached)) checkpoint = cached;
  } catch {}
  const tail = createEventTail(owner, { checkpoint });
  await tail.read({ maxBytes: HOOK_SCAN_BYTES, deadlineAt });
  const next = tail.checkpoint();
  next.boundary = await boundary(next);
  if (next.boundary) {
    const text = JSON.stringify(next), tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    if (Buffer.byteLength(text) <= CACHE_LIMIT) {
      const cleanup = () => { try { unlinkSync(tmp); } catch {} };
      process.once('exit', cleanup);
      await fs.mkdir(path.dirname(file), { recursive: true });
      try { await fs.writeFile(tmp, text, { mode: 0o600 }); await fs.rename(tmp, file); }
      finally { await fs.unlink(tmp).catch(() => {}); process.removeListener('exit', cleanup); }
    }
  }
  const rows = tail.rows();
  // A partial scan must never advance a high-water acknowledgement or resolve short owners prematurely.
  return { rows, complete: tail.complete(), stats: tail.stats,
    snapshot: tail.complete() ? await readInboxAsync(owner, { rows }) : null };
}
