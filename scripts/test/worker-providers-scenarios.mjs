#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// The global provider switch: synthetic accounts, a shim `claude`, no provider calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createTaskSpec, createSnapshot, routePure, renderPlan, validatePlan } from '../lib/pipeline/index.mjs';
import { CATEGORIES } from '../lib/pipeline/taskspec.mjs';
import { normalizeWorkerProviders, readWorkerProviders, switchLine } from '../lib/worker-providers.mjs';
import { reviewFlags } from './helpers/review-intent.mjs';

const exec = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const now = 1800000000000, SOL = 'gpt-6.1-sol';
const ON = JSON.parse(fs.readFileSync(path.join(root, 'references/kit-config.json'), 'utf8')).workerProviders;
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const kinds = [['trae', 'trae', [SOL, 'deepseek-v4.1-flash']], ['ttadk', 'ttadk', [SOL, 'kimi-k3']], ['cursor', 'cursor', ['gpt-6.2-sol']],
  ['main', 'chatgpt', [SOL, 'gpt-6-astra']], ['b', 'chatgpt', [SOL]], ['claude', 'claude', ['haiku', 'sonnet', 'opus', 'fable']]];
const codexSide = kinds.slice(0, 5);
const caps = Object.fromEntries(['search', 'browser', 'signed-in-browser', 'vision', 'claude-tools', 'origin:https://example.test',
  'desktop-tool', 'image-generation', 'app:com.example.app'].map(key => [key, true]));
const claudeCaps = { ...caps, 'desktop-tool': false, 'image-generation': false, 'app:com.example.app': false };
const fixture = (workerProviders, claude = {}) => ({ schemaVersion: 'pipeline-v1', collectedFrom: now, collectedThrough: now, decisionAt: now,
  ...(workerProviders === undefined ? {} : { workerProviders }), personalAccounts: ['main', 'b'],
  accounts: kinds.map(([id, kind, catalog]) => ({ id, kind, catalog, auth: true, transport: true, health: true, providerDenied: false,
    capabilities: kind === 'claude' ? claudeCaps : caps, ...(kind === 'claude' ? claude : {}),
    // A budget has its own status key, so it needs an explicit observation wrapper.
    budget: { status: 'KNOWN', sampledAt: now, receivedAt: now, value: kind === 'claude' && 'budget' in claude ? claude.budget : { status: 'spare', room: 60, deadline: 168 } } })),
  models: [...new Set(kinds.flatMap(row => row[2]))].map(id => ({ id, efforts, capabilities: caps })),
  lanes: kinds.flatMap(([accountId, kind, models]) => models.map(modelId => ({ id: `${accountId}:${modelId}`, accountId, modelId,
    harness: kind === 'claude' ? 'claude-bg' : 'hub', efforts, capabilities: kind === 'claude' ? claudeCaps : caps,
    mode: kind === 'trae' ? 'priority' : 'standard', selectable: true, readyAt: now, position: 0, loadPercent: 1 }))),
  resources: { held: false, ownedReturned: true }, health: [], approvals: [], projectProfiles: {}, reviewHistory: [] });
const scope = { browser: { 'browser-origins': 'https://example.test' }, 'ui-browser': { 'browser-origins': 'https://example.test' },
  'computer-use': { apps: 'com.example.app' }, 'second-opinion': { against: 'claude' } };
const task = (category, flags = {}, extra = {}) => createTaskSpec({ taskId: 'switch-task', requestId: 'fixture', project: 'fixture', category, sandboxCeiling: 'danger-full-access', ...extra,
  flags: reviewFlags(category, { name: 'switch-task', cwd: '/fixture/workspace', 'task-dir': '/fixture/task',
    ...(['implement', 'implement-hard', 'debug', 'science'].includes(category) ? { impact: 'service' } : {}), ...scope[category], ...flags }) });
const route = (t, raw) => {
  const snapshot = createSnapshot(raw), plan = routePure(t, snapshot);
  if (plan.kind === 'launch') assert.equal(validatePlan(plan, snapshot).ok, true);
  return { ...renderPlan(plan, { snapshot, root: '/fixture', owner: 'fixture-owner' }), snapshot };
};
const claudeLaunch = (view, model, label) => {
  assert.equal(view.kind, 'launch', `${label}: ${JSON.stringify(view.plan.reasons ?? view.plan.reason)}`);
  assert.equal(view.pick.vendor, 'claude', label);
  if (model) assert.equal(view.pick.model, model, label);
  assert.match(view.pick.command, /claude --bg --settings '\{"remoteControlAtStartup":false\}' --permission-mode bypassPermissions/, label);
  assert.match(view.pick.command, /\/fixture\/workspace/, label);
  assert.match(view.why.join('\n'), /Workers run on claude only since 2026-12-28 \(user decision\)/, label);
  assert.equal(view.needsUserOK.length, 0, label);
  for (const [id] of codexSide) assert.ok(!view.snapshot.accounts.some(a => a.id === id), `${label}: ${id} is no candidate`);
};

// Off: a missing and a null setting give the same plan, and it is not Claude-only.
for (const category of CATEGORIES) {
  const t = task(category), missing = route(t, fixture()), empty = route(t, fixture(null));
  assert.deepEqual(JSON.parse(JSON.stringify(empty.plan)), JSON.parse(JSON.stringify(missing.plan)), category);
  assert.ok(!missing.why.some(line => /Workers run on/.test(line)), category);
}
assert.notEqual(route(task('implement'), fixture()).pick.vendor, 'claude');
console.log('PASS switch off: missing and null settings keep the existing routes');

// On: the committed setting sends every category to Claude, by task size.
assert.deepEqual(ON.allow, ['claude']);
for (const category of CATEGORIES) for (const flags of [{}, { background: true }, { stakes: 'high' }, { 'exclude-account': 'trae,main' }])
  claudeLaunch(route(task(category, flags), fixture(ON)), ['lookup', 'extract'].includes(category) && flags.stakes !== 'high' ? 'sonnet' : 'opus',
    `${category} ${JSON.stringify(flags)}`);
for (const [category, flags, model] of [['browser', { 'browser-kind': 'poll' }, 'sonnet'], ['build-run', { watcher: true }, 'sonnet'],
  ['implement', { stakes: 'low' }, 'sonnet'], ['docs', { stakes: 'low' }, 'sonnet'], ['analysis', { stakes: 'low' }, 'opus'],
  ['debug', { stakes: 'low' }, 'opus'], ['implement', { 'needs-res': true }, 'opus'], ['implement', { 'needs-git-write': true }, 'opus']])
  claudeLaunch(route(task(category, flags), fixture(ON)), model, `${category} ${JSON.stringify(flags)}`);
assert.match(route(task('image-gen'), fixture(ON)).pick.command, /no image-generation model.*report BLOCKED/);
assert.match(route(task('computer-use'), fixture(ON)).pick.command, /First check that this session has a computer-use tool/);
console.log('PASS switch on: every category launches Claude; simple tasks on sonnet, the rest on opus, never haiku');

// Registered own-test signing: an opus writing worker in Bypass, only under the switch.
const signs = (flags = {}, extra = {}) => ({ category: 'build-run', flags: { signing: true, ...flags }, extra: { sandbox: 'danger-full-access', ...extra } });
const signing = ({ category, flags, extra }, raw) => route(task(category, flags, extra), raw);
const claudeRefusals = view => view.plan.trace.candidates.filter(r => r.candidate.accountId === 'claude')
  .map(r => r.predicates.find(p => p.ruleId === 'pSigning').reason);
for (const flags of [{}, { stakes: 'low' }, { watcher: true }, { stakes: 'high' }, { background: true }]) {
  const view = signing(signs(flags), fixture(ON)), label = `signing ${JSON.stringify(flags)}`;
  claudeLaunch(view, 'opus', label);
  assert.equal(view.signing, true, label);
  for (const text of [/registered by manifest and hash in ~\/\.claude\/orchestrator\/_shared\/user-signing\/registry\.json/,
    /user-signing\/identities\.json allowlist; check both at action time/, /mask the logs/, /Re-lock the keychain/, /write a receipt under user-signing\/receipts\//,
    /Anything else is BLOCKED/]) assert.match(view.pick.command, text, label);
}
claudeLaunch(signing({ ...signs({ stakes: 'low' }), category: 'implement' }, fixture(ON)), 'opus', 'a simple edit that signs');
claudeLaunch(signing(signs(), fixture({ ...ON, models: null })), 'opus', 'signing without a model map');
assert.doesNotMatch(route(task('build-run'), fixture(ON)).pick.command, /own-test signing \(--signing\)/, 'other launches carry no signing scope');
for (const [label, refused] of [['read-only sandbox', signs({ sandbox: 'read-only' })], ['workspace-write sandbox', signs({ sandbox: 'workspace-write' })],
  ['no write intent', { ...signs(), category: 'analysis' }], ['review', { ...signs({ writes: true }), category: 'review' }]]) {
  const view = signing(refused, fixture(ON));
  assert.equal(view.kind, 'blocked', label); assert.ok(!view.pick?.command, label);
  assert.ok(claudeRefusals(view).every(reason => reason?.code === 'SIGNING_FULL_ACCESS_REQUIRED'), label);
}
const signingOff = signing(signs(), fixture());
assert.deepEqual(JSON.parse(JSON.stringify(signing(signs(), fixture(null)).plan)), JSON.parse(JSON.stringify(signingOff.plan)));
assert.equal(signingOff.kind, 'launch'); assert.equal(signingOff.pick.vendor, 'codex'); assert.equal(signingOff.pick.sandbox, 'danger-full-access');
assert.ok(claudeRefusals(signingOff).length && claudeRefusals(signingOff).every(reason => reason?.code === 'SIGNING_FULL_ACCESS_REQUIRED'
  && /full-access Codex-family worker/.test(reason.text)));
console.log('PASS signing: Claude opus with the scoped signing text under the switch; read-only and review tasks refused; switch off unchanged');

// Earlier attempts, on Claude or on a lane that is now off, still lead to Claude.
const attempt = (accountId, modelId, effort, failureKind = 'quality') => ({ previousAttempts: [{ id: 'a1', taskId: 'switch-task', role: 'primary',
  state: 'failed', actualStatus: 'KNOWN', actual: { accountId, modelId, effort }, failureKind }] });
for (const prior of [attempt('trae', SOL, 'xhigh'), attempt('claude', 'sonnet', 'medium'), attempt('main', 'gpt-6-astra', 'xhigh', 'infra')])
  claudeLaunch(route(task('implement', {}, prior), fixture(ON)), 'opus', JSON.stringify(prior));
claudeLaunch(route(task('lookup', {}, attempt('claude', 'sonnet', 'medium')), fixture(ON)), 'opus', 'a failed simple task');
assert.equal(route(task('implement', {}, attempt('claude', 'opus', 'high')), fixture(ON)).pick.effort, 'xhigh');
console.log('PASS retries: other vendors set no unreachable floor and a failed simple task moves up to opus');

// Review: one vendor, so a fresh Claude session reviews Claude's work.
for (const author of ['claude', 'codex']) for (const [category, reviewClass] of [['review', 'A'], ['review', 'B'], ['review-high', 'C'], ['review', 'D']]) {
  const view = route(task(category, { author, 'review-class': reviewClass, 'review-reason': 'fixture basis' }), fixture(ON));
  claudeLaunch(view, 'opus', `${category} ${reviewClass} by ${author}`);
  assert.match(view.why.join('\n'), /fresh claude session that did not write the change is the independent reviewer/);
  if (view.secondOpinion) { assert.equal(view.secondOpinion.vendor, 'claude'); assert.match(view.secondOpinion.command, /switch-task-second/); }
}
const conflict = createSnapshot(fixture());
assert.ok(routePure(task('review', { author: 'claude', 'review-class': 'B', 'review-reason': 'fixture basis' }), conflict).trace.candidates
  .filter(r => r.candidate.family === 'claude').every(r => r.predicates.some(p => p.reason?.code === 'REVIEWER_VENDOR_CONFLICT')));
console.log('PASS review: a fresh Claude session is accepted under the switch and still refused without it');

// Quota short: ask the user, even though every other lane is healthy.
for (const category of CATEGORIES) for (const background of [false, true]) {
  for (const short of [{ providerDenied: true, denialResetAt: now + 3600000 }, { budget: { status: 'over', room: 0, resetsAt: now + 3600000 } }]) {
    const view = route(task(category, background ? { background } : {}), fixture(ON, short)), label = `${category} ${JSON.stringify(short)}`;
    assert.equal(view.kind, 'blocked', label); assert.ok(!view.pick?.command, label);
    assert.match(view.needsUserOK.join('\n'), /No allowed worker can start.*2027-01-15T09:00:00\.000Z.*no fallback to another provider/s, label);
    assert.ok(!view.plan.trace.candidates.some(r => r.candidate.accountId !== 'claude'), label);
  }
}
const shortRaw = fixture(ON, { budget: { status: 'over', room: 0 } });
const gated = route(task('implement'), shortRaw).plan.gates.find(g => g.kind === 'personal-quota');
shortRaw.approvals = [{ id: 'fixture-ok', userDecisionRef: 'C-fixture', grantedAt: now - 1, expiresAt: now + 60000, revoked: false, scopes: [gated.scope] }];
assert.equal(route(task('implement', { 'user-ok': 'fixture-ok' }), shortRaw).kind, 'launch');
const unread = route(task('implement'), fixture(ON, { budget: null }));
claudeLaunch(unread, 'opus', 'unreadable usage'); assert.match(unread.why.join('\n'), /usage is unreadable/);
const projected = route(task('implement'), fixture(ON, { budget: { status: 'over', room: 30 } }));
claudeLaunch(projected, 'opus', 'over projection'); assert.match(projected.why.join('\n'), /30% is left/);
console.log('PASS quota: short Claude quota blocks and asks; a scoped approval, unreadable usage or a high projection still launches');

for (const bad of [[], { ...ON, allow: [] }, { ...ON, allow: ['Claude'] }, { ...ON, reviewOn: 'soon' }, { ...ON, models: { simple: 'sonnet' } }])
  assert.throws(() => normalizeWorkerProviders(bad), { code: 'WORKER_PROVIDERS_INVALID' });
assert.equal(normalizeWorkerProviders(undefined), null);
assert.match(switchLine(normalizeWorkerProviders(ON), Date.parse('2027-01-05')), /REVIEW DUE since 2027-01-04/);
// The fixture override never applies to the user's real shared state.
assert.deepEqual(readWorkerProviders({ KIT_WORKER_PROVIDERS: 'null', HOME: os.userInfo().homedir }), normalizeWorkerProviders(ON));
console.log('PASS setting: malformed values fail closed and the fixture override cannot reach live state');

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'worker-providers-')));
// The reset must stay ahead of the clock: a passed reset makes the reading stale.
const resetDay = new Date(Date.now() + 3 * 86400000).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' });
const usage = `Current week (all models): 3% used · day 7 of 7 · resets ${resetDay} at 9am (America/Los_Angeles)\nCurrent week (Fable): 0% used · resets ${resetDay} at 9am (America/Los_Angeles)\n`;
const claudeShim = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '-p') { process.stdout.write(${JSON.stringify(usage)}); process.exit(0); }
if (args[0] === 'agents') { console.log(JSON.stringify([{ name: 'P 主对话', id: 'p', sessionId: 'p-session', status: 'idle' }])); process.exit(0); }
fs.appendFileSync(path.join(process.env.HOME, 'claude.jsonl'), JSON.stringify(args) + '\\n');
const dir = /Read (\\S+)\\/brief\\.md and follow it/.exec(args.at(-1))[1];
fs.writeFileSync(path.join(dir, 'report.md'), 'fixture analysis');
fs.writeFileSync(path.join(dir, 'notify.json'), JSON.stringify({ actions: [], decisions: [] }));
fs.writeFileSync(path.join(dir, 'analysis-delivery.json'), JSON.stringify({ delivery: 'sent' }));
console.log('{}');
`;
const review = { reviews: { window: { byProject: {} } }, outcomes: { coverage: { completed: 1, autoCompleted: 1 }, byVendor: {} }, companyHealth: [],
  globalRules: { unrouted: [1, 2, 3, 4].map(i => ({ project: 'p', name: `task-${i}` })), launchMismatches: [], personalQuotaWithoutOK: [],
    coverage: { decisionsWithoutLaunchEvidence: 0 }, acknowledgements: [{ project: 'p', orchestrator: 'P 主对话', session: 'p-session', current: true }] }, workerInbox: [] };
const nodeShim = `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const args = process.argv.slice(2), name = path.basename(args[0] ?? '');
if (name === 'review-data.mjs') console.log(${JSON.stringify(JSON.stringify(review))});
else if (/^(?:orch-usage|resource-review|resource-sample|fleet-report)\\.mjs$/.test(name)) console.log('{}');
else process.exit(spawnSync(process.execPath, args, { stdio: 'inherit' }).status ?? 1);
`;
const home = name => {
  const dir = path.join(tmp, name), bin = path.join(dir, 'bin'), shared = path.join(dir, '.claude/orchestrator/_shared');
  fs.mkdirSync(bin, { recursive: true }); fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(bin, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(bin, 'claude'), claudeShim, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'node'), nodeShim, { mode: 0o755 });
  fs.writeFileSync(path.join(shared, 'codex-accounts.json'), JSON.stringify(Object.fromEntries(kinds.filter(([, kind]) => ['trae', 'ttadk', 'chatgpt'].includes(kind))
    .map(([id, kind, models]) => [id, { kind, home: path.join(dir, id), hub: 'ws://127.0.0.1:1', models }]))));
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, TMPDIR: tmp, RULES_SHARED: shared, KIT_WORKER_PROVIDERS: JSON.stringify(ON), TRAE_PROBE: '0' };
  const run = async (script, args, extra = {}) => {
    try { const r = await exec(process.execPath, [path.join(root, 'scripts', script), ...args], { env: { ...env, ...extra }, cwd: dir, timeout: 45000 }); return { code: 0, ...r }; }
    catch (e) { return { code: e.code, stdout: e.stdout, stderr: e.stderr }; }
  };
  return { dir, shared, env, run, events: () => fs.existsSync(path.join(shared, 'worker-events.jsonl')) };
};

async function workerCommands() {
  const h = home('worker'), refused = /WORKER_PROVIDER_OFF: .* refused\. Workers run on claude only .*switch workerProviders in references\/kit-config\.json.*route\.mjs/;
  const start = ['start', '--cwd', h.dir, '--effort', 'low', '--sandbox', 'read-only', '--log', path.join(h.dir, 'w.jsonl'), '--name', 'w', 'task'];
  await Promise.all(codexSide.flatMap(([account]) => [start, ['turn', '--thread', 'thread-1', '--effort', 'low', '--log', path.join(h.dir, 't.jsonl'), 'more'],
    ['probe', '--model', SOL]].map(async args => {
    const r = await h.run('codex-worker.mjs', ['--account', account, ...args]);
    assert.equal(r.code, 2, `${account} ${args[0]}: ${r.stderr}`); assert.match(r.stderr, refused);
  })));
  assert.match((await h.run('codex-worker.mjs', start)).stderr, refused, 'the default account is personal ChatGPT');
  assert.match((await h.run('run-tracked.mjs', ['--name', 'x', '--account', 'main', '--', 'true'])).stderr, refused);
  assert.match((await h.run('launch-audit.mjs', ['--name', 'x', '--account', 'trae', '--model', SOL, '--effort', 'low', '--sandbox', 'read-only'])).stderr, /WORKER_PROVIDER_OFF/);
  assert.ok(!h.events(), 'a refused start registers no worker');
  // Read-only and settling commands keep working on lanes that are off.
  await Promise.all([['mine', '--owner', 'fixture-owner'], ['accounts'], ['dispose', 'item', '--owner', 'fixture-owner', '--as', 'ignored', '--reason', 'x'],
    ['ack', '--note', 'n1', '--owner', 'fixture-owner'], ...['status', 'interrupt'].map(cmd => ['--account', 'trae', cmd, '--thread', 'thread-1']),
    ['--account', 'trae', 'steer', '--thread', 'thread-1', 'hint'], ['--account', 'trae', 'wait', '--thread', 'thread-1', '--log', path.join(h.dir, 'wait.jsonl')]].map(async args => {
    const r = await h.run('codex-worker.mjs', args); assert.doesNotMatch(`${r.stdout}${r.stderr}`, /WORKER_PROVIDER_OFF/, args.join(' '));
  }));
  const bad = await h.run('codex-worker.mjs', start, { KIT_WORKER_PROVIDERS: '{"allow":"claude"}' });
  assert.equal(bad.code, 2); assert.match(bad.stderr, /workerProviders .* is invalid/);
  const off = await h.run('codex-worker.mjs', ['--account', 'trae', 'probe'], { KIT_WORKER_PROVIDERS: 'null' });
  assert.doesNotMatch(off.stderr, /WORKER_PROVIDER_OFF/); assert.match(off.stderr, /probe is for the TRAE account/);
  const reroute = await exec(process.execPath, ['--input-type=module', '-e', `import { rerouteWorker } from ${JSON.stringify(path.join(root, 'scripts/lib/worker-reroute.mjs'))};
    process.exitCode = await rerouteWorker({ args: ['implement', '--impact', 'service'], depth: 0, reason: 'queue-too-slow', prompt: 'x', opts: {}, from: { account: 'trae', model: '${SOL}' } });`],
  { env: h.env }).catch(e => e);
  assert.equal(reroute.code, 8); assert.match(reroute.stdout, /reroute-skipped: WORKER_PROVIDER_OFF: automatic reroute on trae \(trae\)/);
  console.log('PASS codex-worker: start, turn, probe, one-shot, audit and automatic reroute are refused; status, ack, dispose, mine, wait, steer and interrupt pass');
}

async function routeCli() {
  const h = home('route'), args = ['--project', 'p', '--name', 'w', '--cwd', h.dir, '--json'];
  const view = JSON.parse((await h.run('route.mjs', ['implement', '--impact', 'service', ...args])).stdout);
  assert.equal(view.executable, true, JSON.stringify(view.needsUserOK)); assert.equal(view.pick.model, 'opus');
  assert.doesNotMatch(view.why.join('\n'), /unreadable/, 'the usage line with "day 7 of 7" is read');
  assert.equal(view.plan.primary.personalFallback.approvalRef, 'standing:worker-providers-2026-12-28');
  const sign = async (...extra) => JSON.parse((await h.run('route.mjs', ['build-run', '--signing', ...extra, ...args])).stdout);
  const signed = await sign('--stakes', 'low');
  assert.equal(signed.executable, true, JSON.stringify(signed.needsUserOK)); assert.equal(signed.pick.model, 'opus');
  assert.match(signed.pick.command, /check both at action time/);
  const narrowed = await sign('--sandbox', 'read-only');
  assert.equal(narrowed.executable, false); assert.ok(narrowed.plan.reasons.some(r => r.code === 'SIGNING_FULL_ACCESS_REQUIRED'));
  const blind = home('route-unreadable');
  fs.writeFileSync(path.join(blind.dir, 'bin/claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const unreadable = JSON.parse((await blind.run('route.mjs', ['analysis', '--project', 'p', '--name', 'w', '--cwd', blind.dir, '--json'])).stdout);
  assert.equal(unreadable.executable, true); assert.match(unreadable.why.join('\n'), /usage is unreadable/);
  // A browser tool that failed on a lane now off does not rule out Claude.
  const browser = JSON.parse((await h.run('route.mjs', ['browser', '--browser-origins', 'https://example.test', '--failures', '1', '--failure-kind', 'tool',
    '--actual', `codex:${SOL}:medium@trae`, ...args])).stdout);
  assert.equal(browser.pick?.vendor, 'claude', JSON.stringify(browser.needsUserOK)); assert.equal(browser.executable, true);
  console.log('PASS route CLI: parses the current usage text, survives unreadable usage and earlier browser failures elsewhere');
}

async function quotaCli() {
  const h = home('quota');
  const text = await h.run('quota.mjs', ['--fresh']);
  assert.equal(text.code, 0, text.stderr);
  assert.equal(text.stdout.match(/Workers run on claude only/g).length, 1); assert.match(text.stdout, /review on 2027-01-04|REVIEW DUE since 2027-01-04/);
  assert.match(text.stdout, /week \(all models\)\s+3% used/); assert.match(text.stdout, /lean: claude takes all worker tasks/);
  assert.doesNotMatch(text.stdout, /lean: .*(?:codex|TTADK|TRAE|ChatGPT|reset card|spend|underused)/i);
  const json = JSON.parse((await h.run('quota.mjs', ['--json'])).stdout);
  assert.deepEqual(json.workerProviders.allow, ['claude']); assert.equal(json.claude.week.used, 3);
  assert.equal(json.codexPick, null); assert.equal(json.redeem, null); assert.equal(json.stop, false);
  console.log('PASS quota: one switch line with the review date, Claude usage read, no spend hints for lanes that are off');
}

async function nightly() {
  const h = home('nightly'), day = '2026-12-28', dir = path.join(h.shared, 'routing-review');
  fs.mkdirSync(dir, { recursive: true });
  const r = await h.run('nightly-review.mjs', [], { NIGHTLY_DIR: dir, NIGHTLY_DAY: day, NIGHTLY_MODE: 'auto', NIGHTLY_DEADLINE: '23:59',
    NIGHTLY_POLL_MS: '100', NIGHTLY_PROBE_MS: '20000' });
  const status = JSON.parse(fs.readFileSync(path.join(dir, `${day}.run/status.json`), 'utf8'));
  assert.deepEqual([status.worker?.account, status.worker?.model], ['claude', 'opus'], `${status.note}\n${r.stdout}\n${r.stderr}`);
  const launches = fs.readFileSync(path.join(h.dir, 'claude.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(launches.length, 1); assert.deepEqual(launches[0].slice(0, 3), ['--bg', '--permission-mode', 'bypassPermissions']);
  assert.ok(!launches[0].includes('--remote-control')); assert.equal(launches[0].filter(arg => arg === '--settings').length, 1);
  const merged = JSON.parse(launches[0][launches[0].indexOf('--settings') + 1]);
  assert.equal(merged.remoteControlAtStartup, false, 'the launcher keeps the override next to its own hooks'); assert.ok(merged.hooks.Stop && merged.env);
  const reserved = await h.run('launch-claude-worker.mjs', ['{"name":"x"}', 'claude', '--bg', '--settings', '{"remoteControlAtStartup":false,"hooks":{}}', 'x']);
  assert.equal(reserved.code, 2); assert.match(reserved.stderr, /reserves --settings/);
  assert.match(fs.readFileSync(path.join(dir, `${day}.md`), 'utf8'), /fixture analysis/);
  console.log('PASS nightly review: the scheduled job routes through the switch and launches Claude');
}

try {
  const results = await Promise.allSettled([workerCommands(), routeCli(), quotaCli(), nightly()]);
  for (const { reason } of results) if (reason) { console.error(reason); process.exitCode = 1; }
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
