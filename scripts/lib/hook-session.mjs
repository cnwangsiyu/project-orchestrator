import fs from 'node:fs/promises';
import { unlinkSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readSmall } from './hook-context.mjs';
import { rulesShared } from './global-rules.mjs';
import { readSeen, seenFile } from './rules-delivery.mjs';
import { ownerKey } from './worker-events.mjs';

export const SESSION_INDEX_TTL_MS = 30_000;
export const sessionIndexFile = owner => path.join(rulesShared(), 'hook-session-index', `${ownerKey(owner)}.json`);
const stamp = async () => {
  try { const stat = await fs.lstat(seenFile()); return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : null; }
  catch (error) { if (error.code === 'ENOENT') return 'absent'; throw error; }
};

async function cacheSession(file, text) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  const cleanup = () => { try { unlinkSync(tmp); } catch {} };
  process.once('exit', cleanup);
  try { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(tmp, text, { mode: 0o600 }); await fs.rename(tmp, file); }
  catch {} finally { await fs.unlink(tmp).catch(() => {}); process.removeListener('exit', cleanup); }
}

// Cache only the actual rules-history row, tied to its source generation and a short recheck interval.
// A missing/unreadable history never falls back to an old heartbeat's recognition.
export async function readHookSession(owner, { budgetMs = 20, beforeHistory } = {}) {
  let timer;
  const read = async () => {
    const generation = await stamp();
    if (!generation) return null;
    const file = sessionIndexFile(owner);
    let cached;
    try { cached = JSON.parse(await readSmall(file, 4096)); } catch {}
    if (cached?.owner === owner && cached.generation === generation && Number.isFinite(cached.checkedAt)
      && Date.now() - cached.checkedAt >= 0 && Date.now() - cached.checkedAt < SESSION_INDEX_TTL_MS) {
      return cached.row ? { [owner]: cached.row } : {};
    }
    if (generation !== 'absent') await beforeHistory;
    const history = generation === 'absent' ? {} : await readSeen();
    if (await stamp() !== generation) return null;
    const previous = history[owner];
    const row = previous ? { title: previous.title, orchestrator: previous.orchestrator, version: previous.version } : null;
    const text = JSON.stringify({ owner, generation, checkedAt: Date.now(), row });
    // Deriving this tiny index cannot delay recognition once the source row has been checked.
    if (Buffer.byteLength(text) <= 4096) void cacheSession(file, text);
    return row ? { [owner]: row } : {};
  };
  try { return await Promise.race([read().catch(() => null), new Promise(resolve => { timer = setTimeout(() => resolve(null), budgetMs); })]); }
  finally { clearTimeout(timer); }
}
