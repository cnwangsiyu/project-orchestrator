import fs from 'node:fs';
import path from 'node:path';
import { rulesLog, rulesShared } from './global-rules.mjs';
import { modelId, object } from './pipeline/common.mjs';
import { readRegularFile, replaceRegularFile, withLock } from './shared-file.mjs';

export const MODEL_NOT_FOUND = 'model-not-found';
export const MODEL_COOLDOWN_MS = 30 * 60_000;
const validId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(id);
const stateFile = shared => path.join(shared, 'model-availability.json');

export const isModelNotFound = error => {
  const diagnostic = typeof error === 'string' ? error : JSON.stringify(error ?? '');
  return /\bmodel(?:NotFound|[ _-]not[ _-]found)\b|\bmodel\b[^\r\n]{0,120}\b(?:not supported when using Codex with a ChatGPT account|does not exist)\b/i.test(diagnostic);
};

function readRows(file) {
  try {
    const state = JSON.parse(readRegularFile(file).toString('utf8'));
    if (!object(state) || !Array.isArray(state.pairs)) throw Error('Invalid model availability record');
    return state.pairs.filter(row => validId(row?.accountId) && validId(row?.modelId)
      && Number.isFinite(row.at) && row.until === row.at + MODEL_COOLDOWN_MS);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

// Expiry re-admits the pair to normal routing. The next eligible, authorized
// turn is the recovery probe; don't spend quota on unattended probes.
export const activeModelCooldowns = (shared, now = Date.now()) =>
  readRows(stateFile(shared)).filter(row => row.at <= now && now < row.until);

export function recordModelNotFound({ account, model, source = {}, now = Date.now(), shared = rulesShared(), log = rulesLog() }) {
  if (!validId(account) || !validId(model)) throw Error('model-not-found requires a valid account and --model');
  const id = modelId(model);
  const row = { accountId: account, modelId: id, at: now, until: now + MODEL_COOLDOWN_MS };
  fs.mkdirSync(shared, { recursive: true });
  const file = stateFile(fs.realpathSync.native(shared));
  withLock(file, () => {
    const pairs = readRows(file).filter(pair => pair.until > now);
    const previous = pairs.find(pair => pair.accountId === account && pair.modelId === id);
    if (!previous || previous.at <= now)
      replaceRegularFile(file, JSON.stringify({ pairs: [...pairs.filter(pair => pair !== previous), row] }) + '\n');
  });
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.appendFileSync(log, JSON.stringify({ kind: MODEL_NOT_FOUND, t: now, account, model: id,
    until: row.until, name: source.name, project: source.project, thread: source.thread, turn: source.turn,
    routeId: source.routeId, role: source.role }) + '\n');
  return row;
}
