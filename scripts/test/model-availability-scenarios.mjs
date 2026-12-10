import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classifyBoardHealth } from '../board/collect.mjs';
import { activeModelCooldowns, isModelNotFound, MODEL_COOLDOWN_MS, recordModelNotFound } from '../lib/model-availability.mjs';
import { parseTaskSpec, routePure } from '../lib/pipeline/index.mjs';
import { acquireRoute } from '../lib/route-data.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'model-availability-'));
const log = path.join(shared, 'routing.jsonl'), cache = path.join(shared, 'quota.json');
const registry = path.join(shared, 'codex-accounts.json');
const env = { ...process.env, RULES_SHARED: shared, CODEX_ACCOUNTS: registry, ROUTE_LOG_FILE: log, QUOTA_CACHE: cache };
const sol = 'gpt-6.2-sol', astra = 'gpt-6.2-astra';
const profiles = Object.fromEntries(['main', 'c'].map(name => [name, { kind: 'chatgpt',
  home: path.join(shared, name), hub: 'ws://127.0.0.1:1', models: [sol, astra] }]));
try {
  fs.writeFileSync(registry, JSON.stringify(profiles));
  assert.ok(isModelNotFound({ codexErrorInfo: 'modelNotFound' }));
  assert.ok(isModelNotFound("The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account."));
  assert.ok(!isModelNotFound('temporary upstream outage: model unavailable'));
  const note = (account, ...args) => spawnSync(process.execPath,
    [path.join(root, 'scripts/codex-worker.mjs'), '--account', account, 'note-failure', ...args], { env, encoding: 'utf8' });
  assert.equal(note('c', '--model', sol, 'usage limit').status, 2);
  assert.equal(note('c', 'modelNotFound').status, 2);
  for (const account of ['c', 'cursor']) {
    const result = note(account, '--model', sol, 'modelNotFound');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /routing skips this pair/);
  }
  const receipts = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(receipts.map(row => [row.kind, row.account, row.model]),
    [['model-not-found', 'c', sol], ['model-not-found', 'cursor', sol]]);
  const expires = receipts[0].until;
  assert.equal(expires - receipts[0].t, MODEL_COOLDOWN_MS);
  const pick = { account: 'c', model: sol, effort: 'medium' };
  fs.appendFileSync(log, ['rejected-review', 'started-review', 'planned-review'].flatMap(routeId => {
    const route = { kind: 'route', t: receipts[0].t, routeId, project: 'fixture', name: routeId, category: 'review', reviewScope: 'fixture-feature', executable: true, pick };
    return [route, ...(routeId === 'planned-review' ? [] : [{ ...route, kind: 'launch', ...pick, role: 'primary' }])];
  }).map(row => JSON.stringify(row)).join('\n') + '\n');
  recordModelNotFound({ account: 'c', model: sol, now: receipts[0].t, shared, log,
    source: { routeId: 'rejected-review', role: 'primary' } });
  function routeAt(at) {
    fs.writeFileSync(cache, JSON.stringify({ checkedAt: at, codexAccounts: Object.entries(profiles).map(([name, profile]) =>
      ({ ...profile, name, seenAt: at, models: [sol, astra], live: true, healthy: true, loggedIn: true,
        windows: [{ label: 'week', used: 10, resetsAt: at + 86400000, windowMins: 10080 }] })) }));
    const { task, snapshot } = acquireRoute(parseTaskSpec(['implement', '--impact', 'service', '--cwd', shared],
      { taskId: 'model-availability-fixture', requestId: 'model-availability-request' }),
      { env: { ...env, ROUTE_NOW: String(at) }, root });
    assert.deepEqual(snapshot.reviewHistory.map(row => row.name), ['started-review']);
    return routePure(task, snapshot).trace.candidates;
  }
  const restrictions = rows => [...new Set(rows.filter(row =>
    row.predicates.some(p => p.reason?.code === 'ACTIVE_RESTRICTION'))
    .map(row => [row.candidate.accountId, row.candidate.modelId].join('/')))];
  assert.deepEqual(restrictions(routeAt(expires - 1)), [`c/${sol}`]);
  assert.deepEqual(restrictions(routeAt(expires)), []);
  const warning = classifyBoardHealth({ modelCooldowns: activeModelCooldowns(shared, expires - 1) }, expires - 1).health;
  assert.equal(warning.level, 'warn');
  assert.ok(warning.reasons.some(reason => /c \/ gpt-6.2-sol：供应商不支持此模型，暂停路由至/.test(reason)));
  assert.equal(classifyBoardHealth({ modelCooldowns: activeModelCooldowns(shared, expires) }, expires).health.reasons
    .some(reason => reason.startsWith('c /')), false);
  recordModelNotFound({ account: 'c', model: sol, now: expires, shared, log });
  assert.equal(activeModelCooldowns(shared, expires).find(row => row.accountId === 'c').until, expires + MODEL_COOLDOWN_MS);
  const tracked = source => spawnSync(process.execPath, [path.join(root, 'scripts/run-tracked.mjs'),
    '--model', astra, '--account', 'main', '--task-dir', shared, '--cwd', shared,
    '--', process.execPath, '-e', source], { env, encoding: 'utf8' });
  const rejection = 'console.log(JSON.stringify({type:"turn.failed",error:{codexErrorInfo:"modelNotFound"}})); process.exitCode=1;';
  assert.doesNotMatch(tracked('console.log(JSON.stringify({type:"item.started",item:{type:"command_execution"}}));' + rejection).stdout,
    /rejected before work/);
  assert.match(tracked(rejection).stdout, /rejected before work/);
  const execRecords = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
    .filter(row => row.account === 'main' && row.kind === 'model-not-found');
  assert.equal(execRecords.length, 1);
  assert.equal(execRecords[0].model, astra);
  console.log('PASS exact account/model cooldown, expiry and renewed denial, personal/Cursor CLI, route filtering and Chinese board warning');
} finally {
  fs.rmSync(shared, { recursive: true, force: true });
}
