import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const HISTORY_LIMIT = 32 * 1024 * 1024;
export const HISTORY_NAME = /^\d{4}-\d{2}-\d{2}(?:\.compact)?\.ndjson$/;
const DAY = 86_400_000;
const CHECKPOINT_MS = 5 * 60_000;

export async function atomic(file, content) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, content, { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}

async function appendBounded(file, line, limit) {
  const bytes = Buffer.byteLength(line);
  if (bytes > limit) throw Error('history snapshot exceeds daily byte limit');
  const size = await fs.stat(file).then(stat => stat.size).catch(error => {
    if (error.code === 'ENOENT') return 0;
    throw error;
  });
  if (size + bytes <= limit) return fs.appendFile(file, line, { mode: 0o600 });

  // Leave room for new samples; only read enough of the old tail to keep
  // complete recent rows, even if the existing file is unexpectedly huge.
  const keep = Math.min(size, limit - bytes, Math.floor(limit / 2));
  const tail = Buffer.alloc(keep);
  const fd = await fs.open(file, 'r');
  try { await fd.read(tail, 0, keep, size - keep); } finally { await fd.close(); }
  const newline = keep === size ? -1 : tail.indexOf(10);
  const retained = keep < size && newline < 0 ? Buffer.alloc(0) : tail.subarray(newline + 1);
  await atomic(file, Buffer.concat([retained, Buffer.from(line)]));
}

export async function archiveSnapshot(dir, snapshot, prior, { limit = HISTORY_LIMIT } = {}) {
  // History is for the rendered board, not a copy of the source caches. In
  // particular, quota history must never be embedded back into history.
  const { at, blocks, ...rest } = snapshot;
  const blockStatus = Object.fromEntries(Object.entries(blocks).map(([id, { data, ...meta }]) => [id, meta]));
  const state = Object.fromEntries(Object.entries(blockStatus).map(([id, { updatedAt, ...meta }]) =>
    [id, meta.stale ? { updatedAt, ...meta } : meta]));
  const digest = createHash('sha256').update(JSON.stringify({ ...rest, blocks: state })).digest('hex');
  const day = at.slice(0, 10);
  if (prior?.digest === digest && prior.at?.slice(0, 10) === day && Date.parse(at) - Date.parse(prior.at) < CHECKPOINT_MS)
    return prior;
  await fs.mkdir(dir, { mode: 0o700, recursive: true });
  await appendBounded(path.join(dir, `${day}.compact.ndjson`), `${JSON.stringify({ at, ...rest, blocks: blockStatus })}\n`, limit);
  return { at, digest };
}

export async function pruneHistory(dir, now) {
  const cutoffDay = new Date(now - 2 * DAY).toISOString().slice(0, 10);
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    // Let legacy files age out as whole UTC days. Never rewrite gigabytes
    // from the boundary day on the collector's foreground path.
    if (entry.isFile() && HISTORY_NAME.test(entry.name) && entry.name.slice(0, 10) < cutoffDay)
      await fs.unlink(path.join(dir, entry.name));
  }
}
