#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import { fixtureExclusions } from './helpers/route-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTaskSpec, createSnapshot, routePure, renderPlan, validatePlan } from '../lib/pipeline/index.mjs';
import { companyCannotServeApprovalRef, companyCannotServeDecision } from '../lib/pipeline/personal-fallback.mjs';
import { QUEUE_NO_WORK_DEADLINE_MIN } from '../lib/pipeline/policy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const policy = JSON.parse(fs.readFileSync(path.join(root, 'references/personal-fallback.json'), 'utf8'));
const now = Date.parse('2026-12-03T20:00:00Z'), reset = now + 3600000;
const sol = 'gpt-6.2-sol', astra = 'gpt-6.2-astra';
const caps = { 'cli:ssh': true };
const task = extra => createTaskSpec({ category: 'implement', impact: 'service', taskId: 'cannot-serve', requestId: 'cannot-serve',
  sandboxCeiling: 'danger-full-access', ...extra });
function fixture() {
  const kinds = [['ttadk', 'ttadk'], ['trae', 'trae'], ['cursor', 'cursor'], ['main', 'chatgpt'], ['b', 'chatgpt']];
  return { schemaVersion: 'pipeline-v1', decisionAt: now, collectedFrom: now, collectedThrough: now,
    personalFallback: policy, accounts: kinds.map(([id, kind]) => ({ id, kind, catalog: [sol, astra],
      auth: true, transport: true, health: true, providerDenied: false, capabilities: caps, quota: [] })),
    models: [sol, astra].map(id => ({ id, efforts: ['medium', 'high', 'xhigh', 'max'], capabilities: caps })),
    lanes: kinds.flatMap(([accountId, kind]) => [sol, astra].map(modelId => ({ id: `${accountId}:${modelId}`,
      accountId, modelId, harness: kind === 'cursor' ? 'cursor' : 'hub', efforts: ['medium', 'high', 'xhigh', 'max'],
      mode: kind === 'trae' ? 'priority' : 'standard', selectable: true, capabilities: caps,
      readyAt: now, queueState: 'ready', position: 0, drainPerMin: 1, loadPercent: 10, loadSource: 'model' }))),
    health: [], approvals: [], dependencies: [], resources: { held: false, ownedReturned: true } };
}
const companies = raw => raw.accounts.filter(a => ['ttadk', 'trae', 'cursor'].includes(a.kind));
const deny = raw => companies(raw).forEach(a => Object.assign(a, { providerDenied: true, denialResetAt: reset }));
const run = (raw, t = task()) => routePure(t, createSnapshot(raw));
function personal(raw, t = task()) {
  const p = run(raw, t);
  assert.equal(p.kind, 'launch', JSON.stringify({ reasons: p.reasons, gates: p.gates.map(g => g.kind),
    main: p.trace?.candidates.filter(r => r.candidate.accountId === 'main').map(r => r.predicates.filter(p => !p.ok).map(p => p.reason.code)) }));
  assert.ok(['main', 'b'].includes(p.primary.candidate.accountId), p.primary.candidate.accountId);
  assert.equal(p.primary.personalFallback.approvalRef, companyCannotServeApprovalRef);
  assert.equal(p.primary.personalFallback.quote, companyCannotServeDecision);
  assert.equal(p.primary.personalFallback.quotaApproved, true);
  assert.equal(validatePlan(p, createSnapshot(raw)).ok, true);
  const view = renderPlan(p, { snapshot: createSnapshot(raw), root, profiles: {} });
  assert.ok(view.pick.command);
  assert.ok(!p.gates.some(g => g.kind === 'personal-quota'));
  assert.match(view.why.join('\n'), /company cannot serve \(.+\) → personal (main|b)\/gpt-6\.2-.* under user rule 2026-12-03/);
  return p;
}
for (const category of ['implement', 'implement-hard']) for (const cause of ['denied', 'exhausted', 'excluded', 'capability']) {
  const raw = fixture();
  if (cause === 'denied') deny(raw);
  if (cause === 'exhausted') companies(raw).forEach(a => {
    a.quota = [sol, astra].map(bucketId => ({ bucketId, unit: 'tokens', authoritative: true,
      usage: { used: 100, limit: 100, depleted: true, resetsAt: reset } }));
    if (a.kind === 'cursor') Object.assign(a, { providerDenied: true, denialResetAt: reset });
    if (a.kind === 'trae') raw.lanes.filter(l => l.accountId === a.id).forEach(l => Object.assign(l,
      { mode: 'low-priority', readyAt: null, queueState: 'queued', position: 1, drainPerMin: 0 }));
  });
  if (cause === 'capability') companies(raw).forEach(a => { a.capabilities = { 'cli:ssh': false }; });
  const p = personal(raw, task({ category, ...(cause === 'capability' ? { capabilitiesNeeded: ['cli:ssh'] } : {}),
    flags: cause === 'excluded' ? { 'exclude-account': 'ttadk,trae,cursor' }
    : cause === 'capability' ? { 'needs-cli': 'ssh' } : {} }));
  assert.equal(p.primary.candidate.modelId, category === 'implement-hard' ? astra : sol);
  if (category === 'implement-hard') assert.equal(p.primary.personalFallback.astraApprovalRef, 'standing:hard-astra-2026-11-17');
  console.log(`PASS ${category} ${cause}: standing personal quota launches at the qualified tier`);
}
{
  const raw = fixture(); deny(raw);
  raw.accounts.find(a => a.id === 'main').providerDenied = true;
  assert.equal(personal(raw).primary.candidate.accountId, 'b');
  console.log('PASS denied main uses eligible personal b');
}
for (const wait of [0, 6, 15, 16, QUEUE_NO_WORK_DEADLINE_MIN]) for (const category of ['implement', 'implement-hard']) {
  const raw = fixture(); deny(raw);
  const a = raw.accounts.find(a => a.id === 'trae'); a.providerDenied = false;
  raw.lanes.filter(l => l.accountId === 'trae').forEach(l => Object.assign(l, {
    readyAt: wait ? null : now, position: wait, queueState: wait ? 'queued' : 'ready', mode: 'low-priority' }));
  const p = run(raw, task({ category }));
  assert.equal(p.kind, 'launch'); assert.equal(p.primary.candidate.accountId, 'trae');
  console.log(`PASS ${category} admitted TRAE queue ${wait} minutes stays company`);
}
for (const condition of ['late', 'stalled', 'load']) {
  const raw = fixture(); deny(raw); raw.accounts.find(a => a.id === 'trae').providerDenied = false;
  raw.lanes.filter(l => l.accountId === 'trae').forEach(l => Object.assign(l, {
    mode: 'low-priority', readyAt: null, position: condition === 'late' ? QUEUE_NO_WORK_DEADLINE_MIN + 1 : 1,
    drainPerMin: condition === 'stalled' ? 0 : 1, queueState: 'queued', loadPercent: condition === 'load' ? 121 : 10 }));
  personal(raw);
  console.log(`PASS rejected TRAE ${condition} admission allows personal`);
}
for (const [extra, gate] of [[{ requirements: { resetRedemption: true } }, 'reset-redemption'],
  [{}, 'max-effort']]) {
  const raw = fixture(); deny(raw);
  if (gate === 'max-effort') raw.lanes.filter(l => ['main', 'b'].includes(l.accountId)).forEach(l => { l.efforts = ['max']; });
  const p = run(raw, task(extra));
  assert.equal(p.kind, 'blocked'); assert.ok(p.gates.some(g => g.kind === gate));
  assert.ok(!p.gates.some(g => g.kind === 'personal-quota'));
  console.log(`PASS separate ${gate} approval remains required`);
}
{
  const raw = fixture(); deny(raw);
  Object.assign(raw.accounts.find(a => a.id === 'main'), { providerDenied: true,
    budget: { redemption: { cardId: 'fixture-card' } } });
  raw.accounts.find(a => a.id === 'b').providerDenied = true;
  const p = run(raw);
  assert.equal(p.kind, 'blocked'); assert.ok(p.gates.some(g => g.kind === 'reset-redemption'));
  console.log('PASS spent personal accounts still require a reset card');
}
{
  const raw = fixture(); deny(raw); Object.assign(raw.accounts.find(a => a.id === 'ttadk'), { catalog: null, providerDenied: false });
  const p = run(raw); assert.equal(p.kind, 'blocked');
  assert.ok(p.gates.some(g => g.kind === 'personal-quota'));
  console.log('PASS unknown company catalog retains the quota gate');
}
for (const model of ['opus', 'fable']) {
  const raw = fixture(); deny(raw);
  raw.accounts.filter(a => ['main', 'b'].includes(a.id)).forEach(a => { a.kind = 'claude'; a.catalog = [model]; });
  raw.models.push({ id: model, efforts: ['medium', 'high', 'xhigh', 'max'], capabilities: caps });
  raw.lanes = raw.lanes.filter(l => !['main', 'b'].includes(l.accountId));
  for (const accountId of ['main', 'b']) raw.lanes.push({ ...raw.lanes[0], id: `${accountId}:${model}`, accountId, modelId: model });
  const p = run(raw, task({ category: 'debug' }));
  assert.equal(p.kind, 'blocked'); assert.ok(p.gates.some(g => g.kind === 'personal-quota'));
  if (model === 'fable') assert.ok(p.gates.some(g => g.kind === 'fable'));
  console.log(`PASS ${model} keeps existing Claude quota and Fable approval gates`);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'company-cannot-serve-'));
try {
  const raw = fixture(); deny(raw);
  const snapshotFile = path.join(tmp, 'snapshot.json'); fs.writeFileSync(snapshotFile, JSON.stringify(raw));
  const env = { ...process.env, HOME: tmp, RULES_SHARED: tmp, ROUTE_SNAPSHOT_FILE: snapshotFile, ROUTE_NOW: String(now),
    ROUTE_LOG: '0', QUOTA_LOG: '0', CODEX_ACCOUNTS: path.join(tmp, 'accounts.json') };
  const output = spawnSync(process.execPath, [path.join(root, 'scripts/route.mjs'), ...fixtureExclusions(['implement-hard', '--exclude-account',
    'trae,cursor', '--impact', 'service', '--project', 'video-agent', '--failures', '1', '--dry', '--json'],tmp,now)],
  { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(output.status, 0, output.stderr);
  const rendered = JSON.parse(output.stdout);
  assert.equal(rendered.kind, 'launch'); assert.equal(rendered.pick.model, astra);
  assert.equal(rendered.pick.approvalRef, companyCannotServeApprovalRef);
  console.log('PASS exact dry-run repro launches personal Astra with standing reference');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
