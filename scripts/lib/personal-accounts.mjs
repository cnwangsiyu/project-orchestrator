import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const legacy = ['main', 'b'];
const object = value => value && typeof value === 'object' && !Array.isArray(value);
export const accountRegistryPath = (env = process.env, home = os.homedir()) => env.CODEX_ACCOUNTS
  || path.join(env.RULES_SHARED || path.join(home, '.claude/orchestrator/_shared'), 'codex-accounts.json');

export function readAccountRegistry(file = accountRegistryPath(), { strict = true } = {}) {
  const profiles = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!object(profiles) || (strict && !Object.values(profiles).every(object))) throw Error('invalid account registry');
  return profiles;
}

export function personalAccountIds(profiles) {
  // The existing main and b rows predate the kind field. New profiles opt in with kind: chatgpt.
  if (!object(profiles)) return [...legacy];
  const ids = Object.keys(profiles).filter(id => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(id)
    && id !== 'by-quota' && object(profiles[id]) && (profiles[id].kind === 'chatgpt' || (profiles[id].kind === undefined && legacy.includes(id))));
  return ids.includes('main') ? ['main', ...ids.filter(id => id !== 'main')] : ids;
}

export function configuredPersonalAccounts(file = accountRegistryPath()) {
  try { return personalAccountIds(readAccountRegistry(file)); }
  catch { return personalAccountIds(null); }
}
