import path from 'node:path';

export const HOMEBREW_PATH = Object.freeze(['/opt/homebrew/bin', '/opt/homebrew/sbin']);

export function withHomebrewPath(value = '/usr/bin:/bin') {
  const seen = new Set();
  const entries = value.split(path.delimiter).filter(entry => {
    if (!HOMEBREW_PATH.includes(entry)) return true;
    if (seen.has(entry)) return false;
    seen.add(entry);
    return true;
  });
  return [...HOMEBREW_PATH.filter(entry => !seen.has(entry)), ...entries].join(path.delimiter);
}

export const withHomebrewEnv = (env = process.env) => ({ ...env, PATH: withHomebrewPath(env.PATH) });
