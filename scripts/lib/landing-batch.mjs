import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readRegularFile, replaceRegularFile } from './shared-file.mjs';
import { processIdentity, processIdentityActive } from './process-identity.mjs';

const read = file => JSON.parse(readRegularFile(file));

export function registerLanding(state, item, options) {
  const directory = path.join(state, 'ready');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, randomUUID() + '.json');
  const policy = { live: options.live, rulesMode: options.rulesMode,
    switch: !options.opts['no-switch'], rulesPush: Boolean(options.opts['rules-push']),
    reload: Boolean(options.opts['reload-hubs']), keepGoing: Boolean(options.opts['keep-going']),
    explain: !options.opts['no-explain-failures'] && options.opts['explain-failures'] !== false,
    freshGate: Boolean(options.opts['fresh-gate']), priority: Boolean(options.opts.priority),
    accepted: [...new Set((options.opts['accept-not-run'] ?? '').split(',').filter(Boolean))].sort() };
  replaceRegularFile(file, JSON.stringify({ ...item, opts: options.opts, policy, status: 'ready',
    owner: processIdentity(process.pid), createdAt: Date.now() }) + '\n', { exclusive: true });
  return { file, read: () => read(file), write: value => replaceRegularFile(file, JSON.stringify(value) + '\n') };
}

const policyFlags = { live: 'installation', rulesMode: 'rulesLint', switch: '--no-switch',
  rulesPush: '--rules-push', reload: '--reload-hubs', keepGoing: '--keep-going',
  explain: '--explain-failures', freshGate: '--retry', priority: '--priority', accepted: '--accept-not-run' };
function policyDifference(a, b) {
  const value = v => Array.isArray(v) ? v.join(',') || '(none)' : String(v);
  const differences = Object.keys(policyFlags).filter(key => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
  return differences.map(key => `${policyFlags[key]}: ${value(key === 'switch' ? !a[key] : a[key])} vs ${value(key === 'switch' ? !b[key] : b[key])}`).join('; ') || 'same policy';
}

// Advisory only: never alter another owner's policy or claim its running gate.
export function landingBatchWarnings(state, own, members) {
  const current = own.read(), warnings = [];
  const peers = fs.readdirSync(path.join(state, 'ready')).filter(name => /^[a-f0-9-]+\.json$/.test(name))
    .map(name => ({ ...read(path.join(state, 'ready', name)), file: path.join(state, 'ready', name) }))
    .filter(row => row.file !== own.file && ['ready', 'claimed'].includes(row.status)
      && processIdentityActive(row.status === 'claimed' ? row.leader : row.owner));
  for (const row of peers) {
    const difference = policyDifference(current.policy, row.policy);
    if (row.gating && difference !== 'same policy')
      warnings.push(`${current.taskId}: ${row.taskId} is already gating with a different policy (${difference})`);
    if (members?.length === 1 && row.status === 'ready')
      warnings.push(`${current.taskId} is the only batch member while ${row.taskId} is ready (${difference})`);
  }
  return warnings;
}

export function markLandingBatchGating(items, gating) {
  for (const item of items) {
    const current = read(item.file);
    replaceRegularFile(item.file, JSON.stringify({ ...current, gating }) + '\n');
  }
}

export function markLandingPublication(submission, ready) {
  submission.write({ ...submission.read(), publicationAt: ready ? Date.now() : null });
}

// FIFO among publishable candidates, priority first. Work still gating does
// not reserve the publication lock, and an admitted publisher is not preempted.
export function landingTurn(state, own, publish = false) {
  const waiting = fs.readdirSync(path.join(state, 'ready')).filter(name => /^[a-f0-9-]+\.json$/.test(name))
    .map(name => { const file = path.join(state, 'ready', name); return { ...read(file), file }; })
    .filter(row => (row.status === 'claimed' && row.publicationAt && processIdentityActive(row.leader)) ||
      (!publish && row.status === 'ready' && processIdentityActive(row.owner)));
  waiting.sort((a, b) => Number(!a.publicationAt) - Number(!b.publicationAt) ||
    Number(!a.policy.priority) - Number(!b.policy.priority) ||
    (a.publicationAt ?? a.createdAt) - (b.publicationAt ?? b.createdAt) || a.file.localeCompare(b.file));
  if (!waiting.length) return true;
  if (publish) return waiting[0].file === own.file;
  return !waiting[0].publicationAt && (waiting[0].file === own.file ||
    JSON.stringify(waiting[0].policy) === JSON.stringify(own.read().policy));
}

// Call only while holding the landing lock. The oldest compatible ready
// submissions share one candidate and gate; incompatible policies keep waiting.
export function claimLandingBatch(state, own) {
  const current = own.read(), items = [];
  for (const name of fs.readdirSync(path.join(state, 'ready')).sort()) {
    if (!/^[a-f0-9-]+\.json$/.test(name)) continue;
    const file = path.join(state, 'ready', name);
    const row = read(file);
    if (row.status !== 'ready' || JSON.stringify(row.policy) !== JSON.stringify(current.policy)) continue;
    if (file !== own.file && !processIdentityActive(row.owner)) continue;
    items.push({ ...row, file });
  }
  items.sort((a, b) => a.createdAt - b.createdAt || a.file.localeCompare(b.file));
  for (const item of items) replaceRegularFile(item.file, JSON.stringify({ ...item, status: 'claimed', leader: current.owner }) + '\n');
  return items;
}

export function finishLandingBatch(items, revision, rejected = new Map(), error) {
  for (const item of items) replaceRegularFile(item.file, JSON.stringify({ ...item,
    status: error || rejected.has(item.file) ? 'failed' : 'done', revision,
    error: error ?? rejected.get(item.file) ?? null, finishedAt: Date.now() }) + '\n');
}

// First test the union. Only a definitive integration/test failure splits it.
// If both halves pass alone but interact, add the second half in smaller groups
// to the passing first half. This retains a passing union, not unchecked halves.
export async function isolateLandingBatch(items, evaluate) {
  const rejected = new Map();
  const attempt = async group => {
    try { await evaluate(group); return true; }
    catch (error) {
      if (!['GATE_FAILED', 'BATCH_CONFLICT'].includes(error.code)) throw error;
      return error;
    }
  };
  async function append(accepted, group) {
    if (!group.length) return accepted;
    const verdict = await attempt([...accepted, ...group]);
    if (verdict === true) return [...accepted, ...group];
    if (group.length === 1) { rejected.set(group[0].file, verdict.message); return accepted; }
    const middle = Math.ceil(group.length / 2);
    return append(await append(accepted, group.slice(0, middle)), group.slice(middle));
  }
  async function split(group) {
    const verdict = await attempt(group);
    if (verdict === true) return group;
    if (group.length === 1) { rejected.set(group[0].file, verdict.message); return []; }
    const middle = Math.ceil(group.length / 2);
    const left = await split(group.slice(0, middle));
    const right = await split(group.slice(middle));
    return append(left, right);
  }
  const accepted = await split(items);
  // A failing append can leave the checkout at the rejected candidate.
  if (accepted.length && rejected.size) await evaluate(accepted);
  return { accepted, rejected };
}
