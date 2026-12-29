import fs from 'node:fs/promises';
import { unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { excludesOrchestrator, openTranscript, orchestratorMetadata, orchestratorRoster, orchestratorTitle,
  readSmall, readTranscriptHint, registeredWorker, retiredOrchestratorTitle } from './hook-context.mjs';
import { rulesShared } from './global-rules.mjs';
import { readSeen, seenFile } from './rules-delivery.mjs';
import { ownerKey } from './worker-events.mjs';

export const SESSION_INDEX_TTL_MS = 30_000;
export const HOOK_IDENTITY_TTL_MS = 30 * 60_000;
export const HOOK_IDENTITY_BUDGET_MS = 80;
export const sessionIndexFile = owner => path.join(rulesShared(), 'hook-session-index', `${ownerKey(owner)}.json`);
export const hookIdentityFile = owner => path.join(rulesShared(), 'hook-identity', `${ownerKey(owner)}.json`);
const stamp = async () => {
  try { const stat = await fs.lstat(seenFile()); return stat.isFile() ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : null; }
  catch (error) { if (error.code === 'ENOENT') return 'absent'; throw error; }
};
const readJsonBounded = async (file, limit = 4096) => {
  try { return JSON.parse(await readSmall(file, limit)); } catch { return null; }
};
const fresh = (checkedAt, ttl) => Number.isFinite(checkedAt) && Date.now() >= checkedAt && Date.now() - checkedAt < ttl;

async function cacheSession(file, entry) {
  const text = JSON.stringify(entry);
  if (Buffer.byteLength(text) > 4096) return;
  const tmp = `${file}.${randomUUID()}.tmp`;
  const cleanup = () => { try { unlinkSync(tmp); } catch {} };
  process.once('exit', cleanup);
  try { await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); await fs.writeFile(tmp, text, { mode: 0o600 }); await fs.rename(tmp, file); }
  catch {} finally { await fs.unlink(tmp).catch(() => {}); process.removeListener('exit', cleanup); }
}

// Cache only the actual rules-history row, tied to its source generation and a short recheck interval.
async function indexedHistory(owner, beforeHistory, attempts = 3) {
  const generation = await stamp();
  if (!generation) return null;
  const file = sessionIndexFile(owner);
  const cached = await readJsonBounded(file);
  if (cached?.owner === owner && cached.generation === generation && fresh(cached.checkedAt, SESSION_INDEX_TTL_MS)) {
    return cached.row ? { [owner]: cached.row } : {};
  }
  if (generation !== 'absent') await beforeHistory;
  const history = generation === 'absent' ? {} : await readSeen();
  // Another hook replaced the history during the read, as the rules hook does beside every SessionStart: read the new one.
  if (await stamp() !== generation) return attempts > 1 ? indexedHistory(owner, beforeHistory, attempts - 1) : null;
  const previous = history[owner];
  const row = previous ? { title: previous.title, orchestrator: previous.orchestrator, version: previous.version } : null;
  // Deriving this tiny index cannot delay recognition once the source row has been checked.
  void cacheSession(file, { owner, generation, checkedAt: Date.now(), row });
  return row ? { [owner]: row } : {};
}

async function withinBudget(read, budgetMs, onTimeout) {
  let timer;
  try { return await Promise.race([read(), new Promise(resolve => { timer = setTimeout(() => resolve(onTimeout()), budgetMs); })]); }
  finally { clearTimeout(timer); }
}

export async function readHookSession(owner, { budgetMs = 20, beforeHistory } = {}) {
  return withinBudget(() => indexedHistory(owner, beforeHistory).catch(() => null), budgetMs, () => null);
}

async function transcriptIdentity(input, refresh, expired) {
  const owner = input.session_id, file = hookIdentityFile(owner);
  const fd = await openTranscript(input.transcript_path);
  if (!fd) return null;
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || expired()) return null;
    const transcript = path.resolve(input.transcript_path);
    const generation = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`, revision = `${stat.mtimeMs}:${stat.ctimeMs}`;
    const cached = refresh ? null : await readJsonBounded(file);
    if (cached?.owner === owner && cached.transcript === transcript && cached.generation === generation
      && fresh(cached.checkedAt, HOOK_IDENTITY_TTL_MS)
      && (stat.size > cached.size || (stat.size === cached.size && cached.revision === revision))) return 'transcript-cache';
    if (expired() || !await readTranscriptHint(fd, stat) || expired()) return null;
    void cacheSession(file, { owner, transcript, generation, revision, size: stat.size, checkedAt: Date.now() });
    return 'transcript';
  } finally { await fd.close().catch(() => {}); }
}

async function knownJob(owner) {
  // Claude's public job state is keyed by the first eight UUID characters. Require the full
  // session ID and an orchestrator title; neither a prefix match nor a heartbeat grants delivery.
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(owner)) return false;
  const claude = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const state = await readJsonBounded(path.join(claude, 'jobs', owner.slice(0, 8), 'state.json'), 64 * 1024);
  if (state?.sessionId !== owner || ['stopped', 'failed', 'retired'].includes(state.state)) return false;
  const title = state.title || state.name;
  return orchestratorTitle(title) || orchestratorTitle(title, await orchestratorRoster());
}

export async function readInboxIdentity(input, { budgetMs = HOOK_IDENTITY_BUDGET_MS, beforeHistory } = {}) {
  const owner = input.session_id;
  const denied = { deliver: false };
  if (excludesOrchestrator(input)) return denied;
  const start = performance.now();
  const expired = () => performance.now() - start >= budgetMs;
  const refresh = input.hook_event_name === 'SessionStart';
  let notWorker = false, retired = false, fromHistory = false, fromJob = false;
  const unknown = reason => ({ deliver: notWorker && !retired && (fromHistory || fromJob), reason });
  const timedOut = () => unknown('identity-timeout');
  const read = async () => {
    const job = knownJob(owner).then(value => { fromJob = value; }).catch(() => {});
    const [history] = await Promise.all([
      indexedHistory(owner, beforeHistory).catch(() => null).then(seen => {
        retired = retiredOrchestratorTitle(seen?.[owner]?.title);
        fromHistory = seen?.[owner]?.orchestrator === true;
        return seen;
      }),
      registeredWorker(owner).then(worker => { notWorker = !worker; }),
      refresh ? fs.unlink(hookIdentityFile(owner)).catch(() => {}) : null,
    ]);
    if (!notWorker || retired) return denied;
    if (expired()) return timedOut();
    if (fromHistory) return { deliver: true, source: 'history' };
    if (!history) { await job; return unknown('history-unavailable'); }
    if (await orchestratorMetadata(input)) return { deliver: true, source: 'metadata' };
    const source = await transcriptIdentity(input, refresh, expired);
    if (source) return { deliver: true, source };
    await job;
    return fromJob ? { deliver: true, source: 'job' } : denied;
  };
  return withinBudget(async () => {
    try { const result = await read(); return expired() ? timedOut() : result; }
    catch { return unknown('identity-unavailable'); }
  }, budgetMs, timedOut);
}
