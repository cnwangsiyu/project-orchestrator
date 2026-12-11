import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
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
const reasons = new Set([
  'bulk', 'several', 'single', 'default-branch', 'rule-disabled', 'non-origin', 'no-updates',
  'non-default-ref', 'not-kit', 'canonical-landing', 'explicit-exception', 'pkill', 'killall',
  'pgrep-substitution', 'pgrep-pipe', 'kill-all', 'card-lint', 'card-recorded', 'watch',
  'claude-worker', 'user-card', 'stale-batch', 'input-empty', 'input-too-large', 'input-read',
  'invalid-json', 'invalid-envelope', 'invalid-bash', 'invalid-card', 'invalid-git-refs',
  'input', 'settings', 'evaluation', 'counters', 'deadline',
]);
const reasonCode = reason => reasons.has(reason) ? reason : 'unclassified';
const rules = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'night-mode']);
const surfaces = new Set(['claude', 'native', 'git-pre-push', 'shim']);
const outcomes = new Set(['allow', 'block', 'hint', 'fail-open']);

function appendLine(shared, name, line) {
  try {
    fs.mkdirSync(shared, { recursive: true });
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const fd = fs.openSync(path.join(shared, name), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (stat.isFile() && stat.nlink === 1) fs.writeSync(fd, line + '\n');
    } finally { fs.closeSync(fd); }
  } catch {} // Observability must never change a guard decision.
}

export function hookError(stage, reason, shared = rulesShared()) {
  appendLine(shared, 'hook-errors.log', `${new Date().toISOString()} tool-guard ${reasonCode(stage)} ${reasonCode(reason)}`);
}

export function receipt(surface, { rule, action, kind }, selfTest, shared = rulesShared()) {
  if (!surfaces.has(surface) || !outcomes.has(action)) return;
  // Do not persist result.message, exception justifications, paths or caller IDs.
  appendLine(shared, 'tool-guard-events.ndjson', JSON.stringify({
    at: new Date().toISOString(), eventId: randomUUID(), surface,
    rule: rules.has(rule) ? rule : null, reasonCode: reasonCode(kind), outcome: action, selfTest: selfTest === true,
  }));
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
