// The global worker-provider switch: references/kit-config.json `workerProviders`.
// Missing or null leaves routing unchanged. An unreadable or malformed switch
// throws, so a damaged setting can never re-enable a lane the user turned off.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SWITCH_NAME = 'workerProviders';
export const PROVIDER_KINDS = Object.freeze(['claude', 'ttadk', 'trae', 'cursor', 'chatgpt']);
export const SWITCH_FIXTURE_ENV = 'KIT_WORKER_PROVIDERS';
const configFile = new URL('../../references/kit-config.json', import.meta.url);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const day = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value));
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item);
const invalid = text => Object.assign(Error(`${SWITCH_NAME} in references/kit-config.json is invalid: ${text}`),
  { code: 'WORKER_PROVIDERS_INVALID', exitCode: 2 });

export function normalizeWorkerProviders(raw) {
  if (raw === undefined || raw === null) return null;
  if (!record(raw)) throw invalid('expected an object or null');
  if (!strings(raw.allow) || !raw.allow.length || raw.allow.some(kind => !PROVIDER_KINDS.includes(kind)))
    throw invalid(`allow takes a nonempty list of ${PROVIDER_KINDS.join(', ')}`);
  if (!day(raw.since) || !day(raw.reviewOn)) throw invalid('since and reviewOn take YYYY-MM-DD');
  const models = raw.models ?? null, simple = raw.simple ?? {};
  if (models !== null && (!record(models) || !['simple', 'ordinary', 'hard'].every(key => ['haiku', 'sonnet', 'opus'].includes(models[key]))))
    throw invalid('models maps simple, ordinary and hard to haiku, sonnet or opus');
  if (!record(simple) || !strings(simple.categories ?? []) || !strings(simple.lowStakesEdits ?? [])
    || !['undefined', 'boolean'].includes(typeof simple.statusPolling)) throw invalid('simple takes categories, lowStakesEdits and statusPolling');
  return { allow: [...new Set(raw.allow)], since: raw.since, reviewOn: raw.reviewOn,
    reason: typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : 'user decision',
    models: models && { simple: models.simple, ordinary: models.ordinary, hard: models.hard },
    simple: { categories: simple.categories ?? [], lowStakesEdits: simple.lowStakesEdits ?? [], statusPolling: simple.statusPolling === true } };
}

// Fixtures set their own switch. The override is ignored whenever the process
// uses the user's real shared state, so it cannot bypass the live setting.
const isolated = env => {
  const home = os.userInfo().homedir;
  const shared = env.RULES_SHARED || path.join(env.HOME || home, '.claude/orchestrator/_shared');
  return path.resolve(shared) !== path.join(home, '.claude/orchestrator/_shared');
};

// Read on every call: hubs outlive a change of the setting.
export function readWorkerProviders(env = process.env) {
  let raw;
  try {
    if (env[SWITCH_FIXTURE_ENV] !== undefined && isolated(env)) raw = JSON.parse(env[SWITCH_FIXTURE_ENV]);
    else raw = JSON.parse(fs.readFileSync(configFile, 'utf8'))[SWITCH_NAME];
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw invalid(error.code ?? 'not valid JSON');
  }
  return normalizeWorkerProviders(raw);
}

// Account rows predating the kind field are personal ChatGPT accounts.
export const providerAllowed = (providers, kind) => !providers || providers.allow.includes(kind ?? 'chatgpt');
export const accountKind = (name, profile) => name === 'cursor' ? 'cursor' : profile?.kind ?? 'chatgpt';
export const switchApprovalRef = providers => `standing:worker-providers-${providers.since}`;
export const switchLine = (providers, now = Date.now()) =>
  `Workers run on ${providers.allow.join(', ')} only since ${providers.since} (${providers.reason}); switch ${SWITCH_NAME} in references/kit-config.json, `
  + (now >= Date.parse(providers.reviewOn) ? `REVIEW DUE since ${providers.reviewOn}.` : `review on ${providers.reviewOn}.`);

// The message for a start that the switch forbids, or null when it may proceed.
export function providerRefusal(action, account, kind, env = process.env) {
  const providers = readWorkerProviders(env);
  return providerAllowed(providers, kind) ? null
    : `WORKER_PROVIDER_OFF: ${action} on ${account} (${kind ?? 'chatgpt'}) refused. ${switchLine(providers)} Route the task again with route.mjs and use the launch it prints.`;
}

// Only allowed providers reach the pure pipeline, with every fact about the rest removed.
export function scopeToProviders(raw, providers) {
  if (!providers) return raw;
  const rows = value => Array.isArray(value) ? value : [];
  const accounts = rows(raw.accounts).filter(row => providerAllowed(providers, row?.kind)), ids = new Set(accounts.map(row => row.id));
  const owned = value => rows(value).filter(row => ids.has(row?.accountId));
  return { ...raw, workerProviders: providers, accounts, lanes: owned(raw.lanes), health: Array.isArray(raw.health) ? owned(raw.health) : raw.health,
    transportFailures: rows(raw.transportFailures).filter(row => ids.has(row?.account ?? row?.actual?.at?.(-1)?.account ?? row?.first?.account)),
    ...(providerAllowed(providers, 'chatgpt') ? {} : { personalAccounts: [], personalPriority: null, personalFallback: null }) };
}
