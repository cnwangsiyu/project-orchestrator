import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkRulesDigest, checkRulesDigestChange, digestPath, readOrchestratorModels } from '../rules-lint.mjs';

const now = Date.parse('2026-12-08T12:00:00Z');
const rules = [
  '## Changes In This Version',
  'TRAE high-priority skips only above a 10-minute queue. A confirmed 10-minute no-work handoff uses normal routing.',
  '## Current Rules',
  '- Company providers skip a predicted start strictly above 20 minutes; exactly 20 minutes still serves.',
  '- TRAE low-priority waiting >5 min means skip; exclude load strictly above 100%.',
  '- TRAE low-priority skips only above 120% load.',
  '- A 5-minute notice stays advisory. At 20 minutes without work, hand off.',
  '- For compute briefs use `res place` or `claim-any`; name a machine only with a reason.',
  '- For compute briefs use res place or claim-any; name a machine only with a reason.',
  '- On registered shared test phones (iphone8/iphone11/s21), allow trust prompts for our own apps.',
  '- On registered shared test phones (iphone8/iphone11/s21), allow permission dialogs for our own app automatically.',
  '- Install project dependencies through package managers without a card.',
  '- Install project dependencies via normal package managers without a card.',
  '- TTADK SSO expires 2026-11-21. The decision was recorded on 2026-11-08.',
  '- All 主对话 use the opus alias (persisted in respawnFlags); --effort high.',
  '- Device idle timeout: 4 minutes. Device idle timeout: 7 minutes.',
].join('\n');
const models = [{ name: 'VAK', model: 'claude-opus-5', effort: 'medium' }];
const issues = checkRulesDigest(rules, { now, orchestrators: models });
const hits = (code, line) => issues.filter(row => row.code === code && row.line === line);
assert.equal(hits('threshold-conflict', 2).length, 2);
assert.equal(hits('threshold-conflict', 5).length, 1);
assert.equal(hits('threshold-conflict', 6).length, 1);
assert.equal(hits('threshold-conflict', 7).length, 0);
assert.equal(hits('threshold-conflict', 16).length, 1);
assert.equal(hits('duplicate-sentence', 9).length, 1);
for (const line of [9, 11, 13]) assert.equal(hits('duplicate-rule', line).length, 1);
assert.equal(hits('past-date', 14).length, 1);
assert.equal(hits('live-model', 15).length, 1);
assert.equal(hits('live-effort', 15).length, 1);
assert.deepEqual(checkRulesDigest(['# Digest', '## Current', 'The routing policy owns the config.'].join('\n'), { now }), []);
assert.deepEqual(checkRulesDigest('测'.repeat(134), { now }).map(row => row.code), ['line-bytes']);
assert.deepEqual(checkRulesDigest('\n'.repeat(60) + 'x', { now }).map(row => row.code), ['line-count']);
assert.ok(checkRulesDigest(('a'.repeat(390) + '\n').repeat(21), { now }).some(row => row.code === 'digest-bytes'));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-lint-'));
try {
  assert.deepEqual(checkRulesDigestChange({ repo: root, changedFiles: ['references/other.md'] }), []);
  const job = (id, data) => {
    const dir = path.join(root, 'jobs', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(data));
  };
  job('old', { name: 'VAK 主对话', state: 'stopped', updatedAt: '2026-12-08T10:00:00Z', respawnFlags: ['--model', 'opus'] });
  job('latest', { name: 'VAK 主对话', state: 'working', updatedAt: '2026-12-08T08:00:00Z', respawnFlags: ['--model=claude-opus-5', '--effort', 'medium'] });
  job('worker', { name: 'routine worker', state: 'working', respawnFlags: ['--model', 'other'] });
  const orchestrators = readOrchestratorModels({ jobs: path.join(root, 'jobs'), shared: root });
  assert.deepEqual(orchestrators.map(({ model, effort }) => [model, effort]), [['claude-opus-5', 'medium']]);
  const file = path.join(root, digestPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rules);
  assert.ok(checkRulesDigestChange({ repo: root, changedFiles: [digestPath], now, orchestrators }).some(row => row.code === 'live-model'));
  fs.writeFileSync(file, '# Global Rules\n- Read the routing policy for current lane thresholds.\n');
  assert.deepEqual(checkRulesDigestChange({ repo: root, changedFiles: [digestPath], now, orchestrators }), []);
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log('ok   rules lint checks digest budget, duplicate policy, scoped thresholds, stale dates and respawn drift');
