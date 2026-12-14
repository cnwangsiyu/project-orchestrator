import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { rulesShared, SKILL_ROOT } from './global-rules.mjs';

export const readSmall = async (file, limit = 262144) => {
  let fd;
  try {
    fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > limit) return '';
    const buf = Buffer.alloc(stat.size);
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch { return ''; } finally { if (fd) await fd.close().catch(() => {}); }
};

export const openTranscript = async (file) => {
  if (typeof file !== 'string' || !file.endsWith('.jsonl')) return null;
  try {
    const actual = await fs.realpath(file);
    const roots = [path.join(os.homedir(), '.claude/projects'),
      ...(process.env.CLAUDE_CONFIG_DIR ? [path.join(process.env.CLAUDE_CONFIG_DIR, 'projects')] : [])];
    const canonical = await Promise.all(roots.map((root) => fs.realpath(root).catch(() => null)));
    if (!canonical.some((root) => root && actual.startsWith(`${root}${path.sep}`))) return null;
    return await fs.open(actual, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch { return null; }
};

export const readTranscriptHint = async (fd, stat) => {
  if (!stat.isFile() || !stat.size) return false;
  const marker = /project-orchestrator\/SKILL\.md|# project-orchestrator/;
  const n = Math.min(stat.size, 16384), buf = Buffer.alloc(n);
  const tail = await fd.read(buf, 0, n, stat.size - n);
  if (marker.test(buf.subarray(0, tail.bytesRead).toString())) return true;
  if (stat.size <= n) return false;
  // Preserve recognition from the initial skill load, even after a long conversation.
  const head = await fd.read(buf, 0, n, 0);
  return marker.test(buf.subarray(0, head.bytesRead).toString());
};

const transcriptHint = async (file) => {
  const fd = await openTranscript(file);
  if (!fd) return false;
  try { return await readTranscriptHint(fd, await fd.stat()); }
  catch { return false; } finally { await fd.close().catch(() => {}); }
};

export const registeredWorker = async (sessionId, shared = rulesShared()) => {
  const root = path.join(shared, 'worker-context');
  let accounts = []; try { accounts = await fs.readdir(root); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (accounts.length > 64) throw Error('worker context account limit exceeded');
  for (const account of accounts.filter((name) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(name))) {
    const file = path.join(root, account, `${sessionId}.json`), raw = await readSmall(file);
    if (!raw) {
      try { await fs.lstat(file); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      throw Error('unreadable public worker context');
    }
    const worker = JSON.parse(raw);
    if (worker?.thread === sessionId && worker.account === account && worker.owner) return true;
  }
  return false;
};

export const retiredOrchestratorTitle = title =>
  typeof title === 'string' && /^(?:mini\s+)?(?:工作秘书|秘书|secretary)(?:主对话)?(?:$|[\s（(])/i.test(title.trim());

export const orchestratorRoster = async (shared = rulesShared()) =>
  new Set((await readSmall(path.join(shared, 'orchestrators.txt'))).split('\n')
    .map(line => line.trim()).filter(line => line && !line.startsWith('#') && !retiredOrchestratorTitle(line)));

export const orchestratorTitle = (title, roster) =>
  typeof title === 'string' && !retiredOrchestratorTitle(title) && (/主对话$/.test(title.trim()) || roster?.has(title.trim()));

const inputTitle = input => input.session_title ?? input.session_name ?? input.title ?? input.name;
export const excludesOrchestrator = input => Boolean(input.agent_id || process.env.CODEX_WORKER_THREAD === input.session_id
  || retiredOrchestratorTitle(inputTitle(input)));

export const orchestratorMetadata = async (input) => {
  const title = inputTitle(input);
  return orchestratorTitle(title) || (typeof input.cwd === 'string' && path.resolve(input.cwd) === SKILL_ROOT)
    || (typeof title === 'string' && orchestratorTitle(title, await orchestratorRoster()));
};

export const orchestrator = async (input, seen, { cheap = false } = {}) => {
  // Explicit worker metadata wins over a shared skill cwd, transcript marker or cached recognition.
  if (excludesOrchestrator(input) || retiredOrchestratorTitle(seen[input.session_id]?.title) || await registeredWorker(input.session_id)) return false;
  if (seen[input.session_id]?.orchestrator || await orchestratorMetadata(input)) return true;
  // Heartbeats must not wait for the shared rules history or transcript probes.
  return cheap ? null : await transcriptHint(input.transcript_path);
};
