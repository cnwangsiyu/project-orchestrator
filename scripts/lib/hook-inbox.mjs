import fs from 'node:fs/promises';
import { constants, unlinkSync } from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { rulesShared } from './global-rules.mjs';
import { readSmall } from './hook-context.mjs';
import { acquireLock } from './shared-file.mjs';
import { createEventTail, eventFile, ownerKey, readInboxAsync, readAckAsync } from './worker-events.mjs';

export const HOOK_SCAN_BYTES = 256 * 1024;
export const HOOK_FULL_READ_BYTES = 1024 * 1024;
export const HOOK_CACHE_BYTES = 1024 * 1024;
export const HOOK_CACHE_WRITE_BYTES = 512 * 1024;
export const hookInboxFile = owner => path.join(rulesShared(), 'worker-hook-cursors', `${ownerKey(owner)}.json`);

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

// Append rows and a small scan checkpoint; unchanged Stops do not write the cache.
// Only a bounded size-triggered fold rewrites it. Interrupted appends leave the previous checkpoint retryable.
export async function readHookCursor(owner) {
  const raw = await readSmall(hookInboxFile(owner), HOOK_CACHE_BYTES);
  const rows = new Map(); let checkpoint = null;
  let offset = 0;
  while (offset < raw.length) {
    const end = raw.indexOf('\n', offset);
    const line = raw.slice(offset, end < 0 ? raw.length : end);
    offset = end < 0 ? raw.length : end + 1;
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.owner !== owner || entry.version !== 2) continue;
      if (entry.reset) { rows.clear(); checkpoint = null; }
      if (Array.isArray(entry.rows)) for (const row of entry.rows) if (typeof row?.id === 'string') rows.set(row.id, row);
      if (entry.checkpoint?.owner === owner) checkpoint = entry.checkpoint;
    } catch {}
  }
  const bytes = await fs.stat(hookInboxFile(owner)).then(stat => stat.size).catch(() => 0);
  return { checkpoint: checkpoint && { ...checkpoint, rows: [...rows.values()] }, bytes };
}

async function saveCursor(owner, tail, added, previous, cacheBytes, reset) {
  let next = tail.checkpoint(); next.boundary = await boundary(next);
  if (!next.boundary || previous && next.identity === previous.identity && next.offset === previous.offset) return;
  const pack = (checkpoint, rows, reset) => JSON.stringify({ version: 2, owner, reset,
    rows, checkpoint: { ...checkpoint, rows: undefined } }) + '\n';
  let text = pack(next, reset ? next.rows : added, reset);
  let fold = !previous && cacheBytes > 0 || cacheBytes + Buffer.byteLength(text) > HOOK_CACHE_BYTES;
  // An invalidated cursor starts a new scan generation. Persist its reset checkpoint
  // immediately, including a partial prefix; it must not wait for the old generation to finish.
  if (fold && !reset) {
    if (!tail.complete()) return;
    tail.prune(await readAckAsync(owner));
    next = { ...tail.checkpoint(), boundary: next.boundary };
    text = pack(next, next.rows, true);
  }
  if (Buffer.byteLength(text) > HOOK_CACHE_WRITE_BYTES) return;
  const file = hookInboxFile(owner), tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const release = acquireLock(file, { timeoutMs: 0, ownerPid: true });
  if (!release) return;
  const cleanup = () => { try { unlinkSync(tmp); } catch {} release(); };
  process.once('exit', cleanup);
  try {
    // Recheck under the nonblocking lock, so concurrent hooks cannot exceed the file cap.
    const size = await fs.stat(file).then(stat => stat.size).catch(() => 0);
    if (size + Buffer.byteLength(text) > HOOK_CACHE_BYTES && !fold) return;
    if (fold) { await fs.writeFile(tmp, text, { mode: 0o600 }); await fs.rename(tmp, file); }
    else await fs.appendFile(file, text, { mode: 0o600 });
  } finally { await fs.unlink(tmp).catch(() => {}); release(); process.removeListener('exit', cleanup); }
}

export async function readHookInbox(owner, { deadlineAt = Date.now() + 80 } = {}) {
  const cached = await readHookCursor(owner);
  let checkpoint = cached.checkpoint;
  if (checkpoint && checkpoint.boundary !== await boundary(checkpoint)) checkpoint = null;
  const stat = await fs.stat(eventFile()).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  const tail = createEventTail(owner, { checkpoint });
  // Compaction rewrites the hot log at least once a minute. Small logs must finish in one hook even after rotation.
  const added = await tail.read({ maxBytes: stat?.size <= HOOK_FULL_READ_BYTES ? HOOK_FULL_READ_BYTES : HOOK_SCAN_BYTES, deadlineAt });
  const rows = tail.rows(), complete = tail.complete();
  const snapshot = await readInboxAsync(owner, { rows });
  // Derived-cache I/O failure never prevents already scanned rules/background/inbox work.
  await saveCursor(owner, tail, added, checkpoint, cached.bytes, !checkpoint).catch(() => {});
  return { rows, complete, stats: tail.stats, snapshot };
}
