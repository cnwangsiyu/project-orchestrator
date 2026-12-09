import fs from 'node:fs';
import path from 'node:path';
import { projectShared as rulesShared } from './project-aliases.mjs';
import { readRegularFile, replaceRegularFile, withLock } from './shared-file.mjs';
import { defaults } from './tool-guard-rules.mjs';

const optional = (file, fallback) => {
  try { return JSON.parse(readRegularFile(file)); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
};
export function settings(shared = rulesShared()) {
  const saved = optional(path.join(shared, 'tool-guard.json'), {});
  if (!saved || Array.isArray(saved) || typeof saved !== 'object' || Object.keys(defaults).some(k => k in saved && typeof saved[k] !== 'boolean')) throw Error('invalid configuration');
  return { ...defaults, ...saved };
}
export function hookError(stage, shared = rulesShared()) {
  // Never include a command, a card, exception text, argv or hook input in diagnostics.
  try { fs.mkdirSync(shared, { recursive: true }); fs.appendFileSync(path.join(shared, 'hook-errors.log'), `${new Date().toISOString()} tool-guard ${stage}\n`, { mode: 0o600 }); } catch {}
}
export function count(result, shared = rulesShared()) {
  if (!result.rule) return;
  const file = path.join(shared, 'tool-guard-stats.json');
  withLock(file, () => {
    const stats = optional(file, {}), row = stats[result.rule] ??= { matches: 0, blocks: 0 };
    row.matches++; if (result.action === 'block') row.blocks++;
    if (result.reason) row.exceptions = [...(row.exceptions ?? []).slice(-99), { at: new Date().toISOString(), reason: result.reason }];
    replaceRegularFile(file, JSON.stringify(stats) + '\n');
  }, { timeoutMs: 150, retryMs: 5 });
}
