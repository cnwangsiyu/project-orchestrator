import fs from 'node:fs';
import path from 'node:path';
import { modelId, object } from './pipeline/common.mjs';
import { withLock, writeJson } from './shared-file.mjs';

const stateFile = home => path.join(home, 'model-unavailable.json');

export function ttadkModelDenial(error, now = Date.now()) {
  const message = typeof error === 'string' ? error : error?.message ?? '';
  if (typeof message !== 'string') return null;
  const status = error?.httpStatusCode ?? error?.statusCode ?? error?.codexErrorInfo?.responseStreamConnectionFailed?.httpStatusCode
    ?? error?.status ?? error?.code;
  if (!['401', '403'].includes(String(status))
    && !/^(?:HTTP\s+)?(?:(?:unexpected\s+)?status(?:\s+code)?\s*[:=]?\s*)?(?:401|403)\b/im.test(message)) return null;
  const match = /\bmodel[ _-]+(?:access|permissions?)\s+(?:(?:has been|has|was|is)\s+)?(expired|denied)\b/i.exec(message);
  if (!match) return null;
  const reason = match[1].toLowerCase();
  const expiry = /^\s+at\s+(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\s*[+-]\d{2}:?\d{2}))?)/i.exec(message.slice(match.index + match[0].length));
  const expiredAt = expiry && Date.parse(expiry[1]);
  return { reason, seenAt: now, ...(reason === 'expired' && Number.isFinite(expiredAt) ? { expiredAt } : {}) };
}

function readUnavailable(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!object(state?.models)) throw new Error('invalid model-unavailable.json');
    return state.models;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

export function availableTtadkModels(home, models) {
  const unavailable = new Set(Object.keys(readUnavailable(stateFile(home))).map(modelId));
  return models.filter(model => !unavailable.has(modelId(model)));
}

export function recordTtadkModelDenial(home, model, denial) {
  const file = stateFile(home), id = modelId(model);
  withLock(file, () => {
    const models = readUnavailable(file);
    if (!Object.hasOwn(models, id) || models[id]?.seenAt <= denial.seenAt) {
      writeJson(file, { models: { ...models, [id]: denial } });
    }
  });
}
