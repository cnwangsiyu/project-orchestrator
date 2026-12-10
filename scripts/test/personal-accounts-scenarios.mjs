import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import { fixtureExclusions } from './helpers/route-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configuredPersonalAccounts } from '../lib/personal-accounts.mjs';
import { readHubDiagnostics } from '../lib/hub-state.mjs';
import { parseQuota } from '../board/sources.mjs';
import { clockArgs, DAYTIME, realTime, setFixtureClock } from './fixtures/fixture-clock.mjs';

const startedAt = realTime();
setFixtureClock(DAYTIME, startedAt);
const clock = clockArgs(DAYTIME, startedAt);
const scripts = fileURLToPath(new URL('../', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-accounts-'));
const registry = path.join(tmp, 'codex-accounts.json'), cache = path.join(tmp, 'quota.json');
const approvals = path.join(tmp, 'approvals.json'), rpc = path.join(tmp, 'rpc.jsonl');
const now = Date.now(), hour = 3600000, reset = now + 24 * hour;
const SOL = 'gpt-6.2-sol';
const row = (name, used = 10) => ({ name, home: path.join(tmp, name), live: true, healthy: true, allowed: true, seenAt: now,
  models: [SOL], windows: [{ used, resetsAt: reset, windowMins: 10080 }] });
const [main, b, c] = ['main', 'b', 'c'].map(name => row(name));
const profile = a => ({ home: a.home, hub: 'ws://127.0.0.1:1', plan: 'team' });
const env = { ...process.env, HOME: tmp, RULES_SHARED: tmp, CODEX_ACCOUNTS: registry, QUOTA_CACHE: cache, ROUTE_APPROVAL_FILE: approvals,
  ROUTE_LOG_FILE: path.join(tmp, 'route.log'), ROUTE_NOW: String(now), ROUTE_SNAPSHOT_FILE: '', TRAE_PROBE: '0',
  ORCHESTRATOR_OWNER: '', NODE_OPTIONS: '', CLAUDE_JOB_DIR: '', MAIN_DENIAL_FIXTURE: JSON.stringify({ rpc }) };
const status = (args, bootstrap = []) => spawnSync(process.execPath, [...clock, ...bootstrap, ...fixtureExclusions(args,tmp,Number(env.ROUTE_NOW))], { cwd: tmp, encoding: 'utf8', env, timeout: 10000 });
const call = args => {
  const r = status(args);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return JSON.parse(r.stdout);
};
const save = (...accounts) => fs.writeFileSync(cache, JSON.stringify({ checkedAt: now, history: {}, codexAccounts: accounts }));
const taskArgs = ['implement', '--impact', 'service', '--project', 'fixture', '--name', 'personal-c'];
const routeFor = (category, ...args) => call([path.join(scripts, 'route.mjs'), category, ...taskArgs.slice(1), '--dry', '--json', ...args]);
const route = (...args) => routeFor('implement', ...args);
const priority = (...args) => call([path.join(scripts, 'personal-priority.mjs'), ...args]);
const registryRows = { b: profile(b), main: profile(main), c: { ...profile(c), kind: 'chatgpt' } };
try {
  assert.deepEqual(configuredPersonalAccounts(registry), ['main', 'b']);
  fs.writeFileSync(registry, '{');
  assert.deepEqual(configuredPersonalAccounts(registry), ['main', 'b']);
  fs.writeFileSync(registry, JSON.stringify({ trae: { kind: 'trae' } }));
  assert.deepEqual(configuredPersonalAccounts(registry), []);
  fs.writeFileSync(registry, JSON.stringify(registryRows));
  assert.deepEqual(configuredPersonalAccounts(registry), ['main', 'b', 'c']);
  fs.writeFileSync(registry, JSON.stringify({ c: registryRows.c, main: registryRows.main, b: registryRows.b }));
  assert.deepEqual(configuredPersonalAccounts(registry), ['main', 'c', 'b']);
  fs.writeFileSync(registry, JSON.stringify(registryRows));
  save(c, b, main);
  assert.equal(route().pick.account, 'main');
  assert.equal(route('--exclude-account', 'main').pick.account, 'b');
  assert.equal(route('--exclude-account', 'main,b').pick.account, 'c');
  save({ ...c, windows: [{ ...c.windows[0], used: 1 }] }, b, main);
  assert.equal(route().pick.account, 'c');
  console.log('ok   registry order breaks quota ties after main; higher independent quota wins');

  save(c, b, main);
  const ref = 'standing:personal-priority-fixture-c';
  const add = [path.join(scripts, 'personal-priority.mjs'), 'add', new Date(now - 1000).toISOString(),
    new Date(reset).toISOString(), ref, 'fixture c-first', '--mode', 'prefer-first', '--account'];
  for (const [bound, index] of [['from', 2], ['until', 3]]) {
    const missingSeconds = [...add, 'c'];
    missingSeconds[index] = missingSeconds[index].replace(/:\d{2}\.\d{3}Z$/, 'Z');
    const invalid = status(missingSeconds);
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, new RegExp(`${bound} UTC timestamp must include seconds`));
    assert.equal(fs.existsSync(path.join(tmp, 'personal-priority-window.json')), false);
  }
  assert.notEqual(status([...add, 'not-registered']).status, 0);
  assert.equal(call([...add, 'c']).account, 'c');
  assert.equal(priority('inspect').active, true);
  assert.equal(route().pick.account, 'c');
  assert.equal(routeFor('implement-hard').pick.account, 'c');
  const terra = 'gpt-5.6-terra';
  const trae = { ...row('trae'), kind: 'trae', models: [SOL, terra], windows: [],
    load: { [SOL]: { percent: 150, t: now }, [terra]: { percent: 30, t: now } },
    quota: { sampledAt: now, daily: { [SOL]: { used: 1, limit: 80, remaining: 79, depleted: false, resetsAt: reset } } } };
  fs.writeFileSync(registry, JSON.stringify({ ...registryRows, trae: { ...profile(trae), kind: 'trae' } }));
  save(c, b, main, trae);
  assert.equal(route().pick.account, 'c', 'an eligible prefer-first c is considered by the baseline rather than displaced by speculative company-first');
  priority('revoke', ref);
  const company = route();
  assert.equal(company.pick.account, 'trae');
  assert.deepEqual([company.queueAlternative?.account, company.queueAlternative?.model], ['trae', terra],
    'the ten-minute handoff excludes only the original lane and keeps the next eligible company rung');
  fs.writeFileSync(registry, JSON.stringify(registryRows));
  save(c, b, main);
  assert.equal(route().pick.account, 'main');
  console.log('ok   named c prefer-first window applies to ordinary normal and hard routes without changing the company override');

  const previousRegistry = process.env.CODEX_ACCOUNTS;
  process.env.CODEX_ACCOUNTS = registry;
  const diagnostics = readHubDiagnostics(tmp);
  if (previousRegistry === undefined) delete process.env.CODEX_ACCOUNTS;
  else process.env.CODEX_ACCOUNTS = previousRegistry;
  assert.deepEqual(diagnostics.entries.map(r => r.account), ['ttadk', 'trae', 'main', 'b', 'c']);
  assert.ok(diagnostics.entries.find(r => r.account === 'c').logs.some(r => r.name === 'c.log'));
  for (const fallback of [true, false]) {
    const rows = [c, b, main].map((r, i) => ({ ...r, week: r.windows[0], resets: { count: i },
      windows: [...r.windows, { used: 20, resetsAt: now + hour, windowMins: 300 }] }));
    const quota = parseQuota(fallback ? { codexAccounts: rows } : { codex: rows, hubs: [{ account: 'c', state: 'up' }] },
      fallback, now, configuredPersonalAccounts(registry));
    assert.deepEqual(quota.items.filter(r => Object.hasOwn(r, 'resetCards')).map(r => [r.id, r.percent, r.resetCards]),
      [['main-5h', 20, 2], ['main', 10, 2], ['b-5h', 20, 1], ['b', 10, 1], ['c-5h', 20, 0], ['c', 10, 0]]);
    assert.deepEqual(quota.hubs.at(-1), { name: 'c', state: 'up' });
  }
  const rendered = status([path.join(scripts, 'render-hub-launchd.mjs'), '--out', path.join(tmp, 'launchd'), '--home', tmp]);
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.deepEqual(rendered.stdout.trim().split('\n').map(file => path.basename(file)),
    ['main', 'b', 'c'].map(name => `dev.project-orchestrator.hub.${name}.plist`));
  console.log('ok   c appears in hub templates, diagnostics and both board quota inputs');

  const cCard = 'fixture-card-c';
  for (const account of [main, b, c]) {
    const cardId = `fixture-card-${account.name}`;
    save(...[main, b, c].map(r => r.name === account.name ? { ...r, allowed: false,
      resets: { count: 2, credits: [{ id: `${cardId}-later`, expiresAt: reset }, { id: cardId, expiresAt: now + hour }] } } : r));
    const args = ['--exclude-account', [main, b, c].filter(r => r !== account).map(r => r.name).join(',')];
    const plan = route(...args);
    assert.equal(plan.kind, 'blocked');
    assert.equal(plan.pick.command, null);
    assert.equal(plan.redeemFirst.cardId, cardId);
    assert.match(plan.needsUserOK.join(' '), /ask the user \(card\).*If unanswered, do not redeem/);
    assert.equal(route(...args, '--no-redeem').redeemFirst, null);
  }
  const board = path.join(tmp, 'board');
  fs.mkdirSync(board, { recursive: true });
  const at = delta => new Date(Date.now() + delta).toISOString();
  const ask = (id, account = 'c', delta = -60_000, cardId = cCard) => ({ id, event: 'asked', at: at(delta),
    action: 'reset-redemption', scope: { account, cardId } });
  const answer = (id, choice = '同意', delta = -1000) => ({ id, event: 'answered', at: at(delta), answer: choice });
  const boardRows = [ask('C-fixture'), answer('C-fixture'), ask('C-unanswered'), ask('C-declined'), answer('C-declined', '不同意'),
    ask('C-conflict'), { ...answer('C-conflict', '不同意'), approved: true }, ask('C-old', 'c', -90_000_000), answer('C-old', '同意', -89_000_000), ask('C-future'), answer('C-future', '同意', 60_000),
    ask('C-wrong-account', 'b'), answer('C-wrong-account'), ask('C-withdrawn'), answer('C-withdrawn'),
    { id: 'C-withdrawn', event: 'withdrawn', at: at(-500) }, ask('C-direct', 'main', -60_000, 'fixture-card-main'), answer('C-direct')];
  fs.writeFileSync(path.join(board, 'cards.ndjson'), boardRows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const approved = status([path.join(scripts, 'approval.mjs'), 'add', '--account', 'c', '--ref', 'C-fixture',
    '--until', new Date(reset).toISOString(), '--reset-redemption', '--', ...taskArgs, '--exclude-account', 'main,b']);
  assert.equal(approved.status, 0, approved.stderr);
  const approvalRef = approved.stdout.trim();
  // The approval subprocess advances the shared fixture clock; refresh the route decision time.
  env.ROUTE_NOW = String(Date.now());
  const blocked = route('--exclude-account', 'main,b', '--user-ok', approvalRef);
  assert.equal(blocked.pick.command, null);
  assert.equal(blocked.redeemFirst.approvalRef, 'C-fixture');
  assert.deepEqual(blocked.needsUserOK, []);
  const consume = (account, card, key, ...ok) => status([path.join(scripts, 'codex-worker.mjs'), '--account', account,
    'reset-credit-use', '--credit', card, '--key', key, ...ok], ['--import', path.join(scripts, 'test/fixtures/main-provider-denial-transport.mjs')]);
  const key = '00000000-0000-4000-8000-000000000001';
  const withApproval = ['--user-ok', 'C-fixture'];
  assert.match(consume('c', cCard, key).stderr, /send the card first:/);
  for (const ref of ['arbitrary free text', approvalRef, 'standing:old-reset', 'C-unanswered', 'C-declined', 'C-conflict',
    'C-old', 'C-future', 'C-wrong-account', 'C-withdrawn']) {
    const result = consume('c', cCard, key, '--user-ok', ref);
    assert.equal(result.status, 2, ref);
    assert.match(result.stderr, /send the card first:/, ref);
  }
  assert.notEqual(consume('b', cCard, key, ...withApproval).status, 0);
  assert.notEqual(consume('c', `${cCard}-later`, key, ...withApproval).status, 0);
  assert.equal(consume('c', cCard, key, ...withApproval).status, 0);
  assert.notEqual(consume('c', cCard, 'different-key', ...withApproval).status, 0);
  assert.equal(consume('c', cCard, key, ...withApproval).status, 0);
  assert.equal(consume('main', 'fixture-card-main', key, '--user-ok', 'C-direct').status, 0);
  assert.deepEqual(fs.readFileSync(rpc, 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.method.endsWith('/consume'))
    .map(r => [r.account, r.params.creditId, r.params.idempotencyKey]), [['c', cCard, key], ['c', cCard, key], ['main', 'fixture-card-main', key]]);
  assert.equal(route('--exclude-account', 'main,b', '--user-ok', approvalRef).redeemFirst.approvalRef, null);
  console.log('ok   every personal reset asks first; a real scoped ref allows only the approved account/card/key');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
