import fs from 'node:fs';
import path from 'node:path';
import { processAlive, processIdentity, sameProcessIdentity } from './process-identity.mjs';
import { readRegularFile, replaceRegularFile, withLock } from './shared-file.mjs';

export const CURSOR_MODELS = Object.freeze({ light: 'gpt-6.1-terra', normal: 'gpt-6.2-sol', hard: 'gpt-6.2-astra' });
export const cursorModelAllowed = (tier, model) => model === CURSOR_MODELS[tier]
  || tier === 'hard' && model === CURSOR_MODELS.normal;
export const CURSOR_CATEGORIES = Object.freeze(['review', 'review-high', 'second-opinion', 'lookup', 'extract']);
export const CURSOR_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

export const needsGitWrite = (category, flags) =>
  ['implement', 'implement-hard'].includes(category) || Boolean(flags['needs-git-write']);
export const CURSOR_GIT_WRITE_UNAVAILABLE = 'The Cursor workspace sandbox cannot write Git metadata for commits or worktrees.';

export function cursorScope(category, flags, sandbox) {
  return CURSOR_CATEGORIES.includes(category) && !needsGitWrite(category, flags)
    && ['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox)
    && !['needs-steering', 'needs-res', 'needs-device', 'needs-cli', 'security', 'adversarial', 'signing', 'device-lease',
      'browser-origins', 'computer-use-apps', 'shared-lock'].some(flag => flags[flag])
    && flags.network === undefined && flags.impact !== 'release';
}

const read = (file, fallback) => {
  try { return JSON.parse(readRegularFile(file).toString('utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
};
const groupAlive = pgid => pgid && processAlive(-pgid);
const active = run => sameProcessIdentity(run.owner) || groupAlive(run.pgid);

export function cursorProfile(shared) {
  const dir = path.resolve(shared, 'cursor-worker');
  const config = read(path.join(dir, 'lane.json'), null);
  if (!config) return null;
  const { concurrency = 4, cooldownMinutes = 30 } = config;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32
    || !Number.isSafeInteger(cooldownMinutes) || cooldownMinutes < 1 || cooldownMinutes > 1440)
    throw Error('Cursor lane.json needs concurrency (1–32) and cooldownMinutes (1–1440)');
  const bin = path.join(dir, 'bin', 'run-cursor');
  fs.accessSync(bin, fs.constants.X_OK);
  return { bin, concurrency, cooldownMinutes, stateFile: path.join(dir, 'runtime.json') };
}

function state(profile) {
  const data = read(profile.stateFile, { cooldownUntil: 0, runs: {} });
  if (!Number.isFinite(data?.cooldownUntil) || !data?.runs || typeof data.runs !== 'object')
    throw Error('Cursor lane runtime state is invalid');
  return data;
}

export function cursorAvailability(profile, now) {
  const data = state(profile);
  const full = Object.values(data.runs).filter(active).length >= profile.concurrency;
  return { cooldownUntil: data.cooldownUntil, full, ready: data.cooldownUntil <= now && !full };
}

export function claimCursor(profile, runId, thread, paths) {
  const owner = processIdentity(process.pid);
  if (!owner) throw Error('Cursor follower process identity is unavailable');
  const change = update => withLock(profile.stateFile, () => {
    const data = state(profile);
    for (const [id, run] of Object.entries(data.runs)) if (!active(run)) delete data.runs[id];
    update(data);
    replaceRegularFile(profile.stateFile, JSON.stringify(data) + '\n');
  }, { ownerPid: true });
  change(data => {
    const runs = Object.values(data.runs);
    if (data.cooldownUntil > Date.now()) throw Error('Cursor provider quota is cooling down');
    if (runs.length >= profile.concurrency) throw Error('Cursor concurrency limit is full');
    if (thread && runs.some(run => run.thread === thread)) throw Error('Cursor chat already has a running turn');
    if (runs.some(run => run.paths?.some(file => paths.includes(file)))) throw Error('Cursor launch outputs are already in use');
    data.runs[runId] = { owner, thread, paths };
  });
  return {
    child: pgid => change(data => { data.runs[runId].pgid = pgid; }),
    thread: id => change(data => { data.runs[runId].thread = id; }),
    finish: quota => change(data => {
      if (quota) data.cooldownUntil = Math.max(data.cooldownUntil, Date.now() + profile.cooldownMinutes * 60000);
      if (!groupAlive(data.runs[runId]?.pgid)) delete data.runs[runId];
    }),
  };
}
