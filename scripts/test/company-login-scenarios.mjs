import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect } from '../board/collect.mjs';
import { companyLoginBanner, LOGIN_ALERT_OWNER, loginStateFile, parseCompanyLogin, probeCompanyLogin } from '../lib/company-login.mjs';
import { deliverCompanyLoginOutages } from '../lib/company-login-delivery.mjs';
import { monitorCompanyLogins } from '../lib/company-login-monitor.mjs';
import { inbox, readAck, readEvents } from '../lib/worker-events.mjs';
import { VERSION } from '../lib/pipeline/common.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'company-login-'));
const originalShared = process.env.RULES_SHARED;
process.env.RULES_SHARED = temp;
const registry = { ttadk: { kind: 'ttadk', ttadkBin: '/fixture/bin/ttadk' },
  trae: { kind: 'trae', bin: '/fixture/bin/traecli' }, main: { kind: 'chatgpt' }, b: {} };
const hour = 3600000, start = Date.parse('2026-12-07T12:00:00Z');
const canary = 'private-status-value-must-not-leak';
const expiredAt = new Date(start + 11 * hour).toISOString();
const ttadk = (state, expiresAt = expiredAt) => ({ status: 0, stdout: JSON.stringify({
  account: canary, providers: [{ provider: 'sso', status: state, expiresAt, ignored: canary }] }) });
let now = start;
let raw = { ttadk: ttadk('active'), trae: { status: 0, stderr: `Logged in as ${canary}` },
  cursor: { status: 0, stdout: 'Logged in' } };
const sample = (kind, bin) => probeCompanyLogin(kind, bin, { now: () => now, run: (file, args) => {
  assert.deepEqual(args, kind === 'ttadk' ? ['auth', 'status', '-f', 'json'] : kind === 'trae' ? ['login', 'status'] : ['status']);
  return raw[kind];
} });
const tick = (options = {}) => monitorCompanyLogins({ shared: temp, registry, cursor: () => ({ bin: '/fixture/bin/run-cursor' }),
  env: {}, clock: () => now, probe: sample, ...options });
const messages = () => readEvents().filter(row => row.event === 'message');
const cli = (script, args, extraEnv = {}, input) => spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args],
  { encoding: 'utf8', env: { ...process.env, HOME: temp, RULES_SHARED: temp, ORCHESTRATOR_OWNER: '', ...extraEnv },
    input, timeout: 10000, maxBuffer: 5 << 20 });

try {
  assert.equal(parseCompanyLogin('trae', { status: 1, stderr: 'network timeout' }, now), null);
  assert.equal(parseCompanyLogin('ttadk', { status: 0, stdout: JSON.stringify({ providers: [{}] }) }, now), null);
  const previousTz = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    assert.equal(parseCompanyLogin('ttadk', ttadk('active', expiredAt.slice(0, -1)), now).expiresAt, Date.parse(expiredAt));
    assert.equal(parseCompanyLogin('ttadk', ttadk('active', '2026-12-07 15:00:00'), now).expiresAt, Date.parse('2026-12-07T15:00:00Z'));
    assert.equal(parseCompanyLogin('ttadk', ttadk('active', '2026-12-07T15:00:00-08:00'), now).expiresAt, Date.parse(expiredAt));
  } finally {
    if (previousTz === undefined) delete process.env.TZ; else process.env.TZ = previousTz;
  }
  assert.equal(probeCompanyLogin('ttadk', '/fixture/bin/ttadk', { run: () => ({ error: { code: 'ETIMEDOUT' } }) }).problem, 'status-timeout');
  for (const kind of ['ttadk', 'trae', 'cursor']) {
    assert.equal(probeCompanyLogin(kind, '/fixture/bin/cli', { run: (_file, _args, opts) => {
      assert.equal(opts.timeout, 30000, 'monitor and quota use the same timeout');
      return { status: 1, stderr: 'network error' };
    } }).problem, 'status-unknown');
  }
  assert.equal(parseCompanyLogin('ttadk', { status: 1, stderr: 'Please run `ttadk auth login sso`.' }, now).state, 'signed-out');
  assert.equal(tick({ env: { COMPANY_LOGIN_WARNING_HOURS: '10' } }), 0);
  assert.equal(tick(), 1, 'default twelve-hour early warning');
  assert.equal(tick(), 0);
  assert.match(messages()[0].text, new RegExp(`login expires at ${expiredAt}`));
  assert.deepEqual(companyLoginBanner(temp, now), [], 'early warning is not a red outage');
  now += 11 * hour;
  raw.ttadk = ttadk('expired');
  assert.equal(tick(), 0, 'expiry is cached, not sent only to the rules-owner inbox');
  assert.equal(tick(), 0);
  assert.equal(inbox(readEvents(), 'another-owner').pending.length, 0);
  assert.equal(inbox(readEvents(), LOGIN_ALERT_OWNER).pending.length, 1);
  const expected = `company lane ttadk: login expired since ${expiredAt}; fix: ! ttadk auth login sso`;
  const red = companyLoginBanner(temp, now)[0];
  assert.equal(red.severity, 'outage');
  assert.match(red.text, /^公司通道 ttadk：登录已过期（自 .*）；最近确认：.*；修复：! ttadk auth login sso$/);
  const deliver = (owner, emit) => deliverCompanyLoginOutages(owner, emit, { shared: temp, now });
  const notices = [];
  await assert.rejects(deliver('delivery-a', () => { throw Error('fixture output interrupted'); }), /fixture output interrupted/);
  assert.equal(await deliver('delivery-a', text => notices.push(text)), true);
  now += 17 * hour;
  assert.equal(tick(), 0, 'the same expiry does not repeat the next morning');
  assert.equal(await deliver('delivery-a', text => notices.push(text)), false);
  assert.equal(await deliver('delivery-b', text => notices.push(text)), true);
  assert.deepEqual(notices, [expected, expected]);
  const confirmedAt = JSON.parse(fs.readFileSync(loginStateFile(temp))).accounts.ttadk.checkedAt;
  now += hour;
  raw.ttadk = { status: 127, stderr: `env: node: No such file or directory\n${canary}` };
  assert.equal(tick(), 0, 'a broken status command emits no login alert');
  assert.equal(tick(), 0);
  const toolAlerts = messages().filter(row => row.name === 'company-cli');
  assert.equal(toolAlerts.length, 1);
  assert.match(toolAlerts[0].text, /CLI not runnable \(cli-not-runnable\)/);
  assert.doesNotMatch(toolAlerts[0].text, /ttadk auth login sso/);
  assert.equal(JSON.parse(fs.readFileSync(loginStateFile(temp))).accounts.ttadk.checkedAt, confirmedAt);
  const lastOutage = companyLoginBanner(temp, now)[0];
  assert.equal(lastOutage.severity, 'outage');
  assert.match(lastOutage.text, /登录已过期.*当前状态未知.*检查失败.*! ttadk auth login sso/);

  const board = await collect({ data: path.join(temp, 'board-fixture'), shared: temp, home: temp, now, prune: false,
    command: async () => { throw Error('fixture has no live quota or resource commands'); },
    quotaSource: async () => { throw Error('fixture quota unavailable'); } });
  assert.deepEqual(board.companyLogins, [lastOutage]);
  assert.match(fs.readFileSync(path.join(root, 'scripts/board/page.html'), 'utf8'), /row\.severity === 'outage' \? 'notice login-notice' : 'notice'/);

  const stop = (id, title) => JSON.stringify({ hook_event_name: 'Stop', session_id: id, session_title: title });
  const wake = cli('queue-rewake-hook.mjs', [], {}, stop('login-wake-fixture', '项目主对话'));
  assert.equal(wake.status, 2, wake.stderr);
  assert.ok(wake.stderr.includes(expected), 'an idle project orchestrator wakes without any worker');
  const stopOutput = result => `${result.stdout}\n${result.stderr}`;
  const firstStop = cli('worker-inbox-hook.mjs', [], {}, stop('login-stop-fixture', '另一个主对话'));
  assert.ok(stopOutput(firstStop).includes(expected), stopOutput(firstStop));
  const secondStop = cli('worker-inbox-hook.mjs', [], {}, stop('login-stop-fixture', '另一个主对话'));
  assert.ok(!stopOutput(secondStop).includes(expected), 'a later Stop does not repeat the expiry');
  const unrecognised = cli('worker-inbox-hook.mjs', [], {}, stop('login-worker-fixture', 'ordinary worker'));
  assert.ok(!stopOutput(unrecognised).includes(expected));
  const ownerWake = cli('queue-rewake-hook.mjs', [], {}, stop(LOGIN_ALERT_OWNER));
  assert.equal(ownerWake.status, 2, ownerWake.stderr);
  assert.match(ownerWake.stderr, /login expires at/);
  assert.ok(!wake.stderr.includes(canary) && !stopOutput(firstStop).includes(canary));
  assert.equal(inbox(readEvents(), LOGIN_ALERT_OWNER, readAck(LOGIN_ALERT_OWNER)).pending.length, 0);

  raw.ttadk = ttadk('active', new Date(now + 48 * hour).toISOString());
  assert.equal(tick(), 0);
  assert.deepEqual(companyLoginBanner(temp, now), []);
  const recoveredBoard = await collect({ data: path.join(temp, 'board-fixture'), shared: temp, home: temp, now, prune: false,
    command: async () => '[]', quotaSource: async () => ({ items: [], hubs: [] }) });
  assert.deepEqual(recoveredBoard.companyLogins, []);
  const older = now - 3000;
  assert.equal(tick({ probe: (kind, bin) => kind === 'ttadk' ? { login: { state: 'expired', checkedAt: older } } : sample(kind, bin) }), 0);
  now += 2 * hour;
  const nextExpiry = new Date(now - hour).toISOString();
  raw.ttadk = ttadk('expired', nextExpiry);
  assert.equal(tick(), 0);
  assert.equal(await deliver('delivery-a', text => assert.match(text, new RegExp(`login expired since ${nextExpiry}`))), true);
  assert.equal(await deliver('delivery-a', () => assert.fail('new event repeated')), false);
  raw.trae = { status: 1, stderr: `Not currently logged in. ${canary}` };
  raw.cursor = { status: 1, stdout: 'Authentication status: unauthenticated' };
  raw.ttadk = { status: 1, stderr: `Not logged in. ${canary}` };
  assert.equal(tick(), 0);
  assert.equal(await deliver('delivery-a', text => {
    assert.match(text, /not logged in.*! ttadk auth login sso/);
    assert.match(text, /! traecli login --sso/);
    assert.match(text, /cursor-worker\/bin\/run-cursor" login/);
  }), true);
  raw.ttadk = ttadk('expired', nextExpiry);
  assert.equal(tick(), 0);
  assert.equal(await deliver('delivery-a', () => assert.fail('the same expiry reappeared after a signed-out sample')), false);

  const model = 'gpt-6.1-sol';
  const fixture = path.join(temp, 'snapshot.json'), log = path.join(temp, 'routes.jsonl');
  const caps = { search: true, vision: true };
  const rawSnapshot = { schemaVersion: VERSION, collectedFrom: now, collectedThrough: now, decisionAt: now,
    personalAccounts: ['main'], health: [], approvals: [], dependencies: [], resources: { held: false, ownedReturned: true },
    accounts: [['ttadk', 'ttadk'], ['main', 'chatgpt']].map(([id, kind]) => ({ id, kind, catalog: [model], auth: true,
      transport: true, health: true, capabilities: caps, providerDenied: false, quota: [] })),
    models: [{ id: model, efforts: ['medium', 'high', 'xhigh', 'max'], capabilities: caps, largeOutput: true }],
    lanes: ['ttadk', 'main'].map(accountId => ({ id: `${accountId}:${model}`, accountId, modelId: model,
      harness: 'hub', efforts: ['medium', 'high', 'xhigh', 'max'], mode: 'standard', selectable: true, readyAt: now, capabilities: caps })) };
  rawSnapshot.accounts[0].companyLogin = { state: 'expired', checkedAt: now, expiresAt: Date.parse(expiredAt), ignored: canary };
  const route = () => {
    fs.writeFileSync(fixture, JSON.stringify(rawSnapshot));
    return cli('route.mjs', ['analysis', '--json', '--name', 'login-fixture', '--project', 'fixture', '--user-ok', 'fixture-card'],
      { ROUTE_SNAPSHOT_FILE: fixture, ROUTE_NOW: String(now), ROUTE_LOG_FILE: log, ROUTE_LOG: '1' });
  };
  for (const approved of [false, true]) {
    const result = route();
    const output = JSON.parse(result.stdout);
    const routeReason = expected.replace('ttadk:', 'ttadk skipped:');
    assert.equal(output.pick?.account, 'main', JSON.stringify({ why: output.why, diagnostics: output.plan.trace.diagnostics,
      rejected: output.plan.trace.candidates.map(row => [row.candidate.accountId, row.candidate.effort, row.predicates.filter(p => !p.ok).map(p => p.reason.code)]) }));
    assert.equal(output.executable, approved, output.why.join('\n'));
    if (!approved) rawSnapshot.approvals = [{ id: 'fixture-card', userDecisionRef: 'fixture-decision', grantedAt: now - 1,
      expiresAt: now + hour, revoked: false, scopes: output.plan.gates.filter(g => g.kind === 'personal-quota').map(g => ({
        ...g.scope, allowPersonalWithCompany: true })) }];
    assert.ok(output.why.includes(routeReason));
    assert.ok(output.shortWhy.includes(routeReason));
    assert.ok(JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1)).why.includes(routeReason));
    assert.ok(!result.stdout.includes(canary) && !result.stderr.includes(canary));
  }
  assert.ok(!fs.readFileSync(loginStateFile(temp), 'utf8').includes(canary));
  assert.ok(!JSON.stringify(messages()).includes(canary));
  assert.ok(!fs.readFileSync(log, 'utf8').includes(canary));

  const scheduled = path.join(temp, 'scheduled'), bin = path.join(scheduled, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.slice(2).join(' ') === 'agents --json') console.log('[]');
else if (process.argv.slice(2).join(' ') === '-p /usage') {
  if (process.env.FIXTURE_CLAUDE_COUNT) fs.appendFileSync(process.env.FIXTURE_CLAUDE_COUNT, 'x');
  console.log('Current week: 5% used');
} else process.exitCode = 8;
`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'traecli'), "#!/bin/sh\n[ \"$*\" = 'login status' ] || exit 8\nprintf 'Not logged in\\n' >&2\nexit 1\n", { mode: 0o700 });
  const accounts = path.join(scheduled, 'codex-accounts.json');
  fs.writeFileSync(accounts, JSON.stringify({ trae: { kind: 'trae', bin: path.join(bin, 'traecli') } }));
  const healthRun = cli('session-health.mjs', [], { HOME: scheduled, CLAUDE_CONFIG_DIR: scheduled,
    RULES_SHARED: scheduled, CODEX_ACCOUNTS: accounts, PATH: `${bin}:/usr/bin:/bin` });
  assert.equal(healthRun.status, 0, healthRun.stderr);
  assert.match(companyLoginBanner(scheduled, Date.now())[0].text, /公司通道 trae：未登录/);
  assert.ok(!fs.existsSync(path.join(scheduled, 'worker-events.jsonl')));

  const fakeTtadk = path.join(bin, 'ttadk'), brokenTtadk = path.join(bin, 'ttadk-broken');
  fs.writeFileSync(fakeTtadk, `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ');
if (process.env.FIXTURE_HEALTHY_COUNT) require('node:fs').appendFileSync(process.env.FIXTURE_HEALTHY_COUNT, 'x');
if (args === 'auth status -f json') console.log(JSON.stringify({
  providers: [{ provider: 'sso', status: 'active', expiresAt: new Date(Date.now() + 14 * 86400000).toISOString() }]
}));
else if (args === 'models -f json') console.log(JSON.stringify([{ id: 'gpt-6.2-sol', availableAgents: ['codex'] }]));
else process.exitCode = 1;
`, { mode: 0o700 });
  fs.writeFileSync(brokenTtadk, `#!/bin/sh
[ -z "${'$'}{FIXTURE_FAILED_COUNT:-}" ] || printf x >> "$FIXTURE_FAILED_COUNT"
printf 'env: node: No such file or directory\\n' >&2
exit 127
`, { mode: 0o700 });
  const cache = path.join(scheduled, 'quota.json');
  const quota = (ttadkBin, fresh) => {
    const profile = { kind: 'ttadk', ttadkBin, hub: 'ws://127.0.0.1:1', home: scheduled };
    fs.writeFileSync(accounts, JSON.stringify({ ttadk: profile }));
    const source = `import { readState, analyze, leanLines } from ${JSON.stringify(new URL('../lib/state.mjs', import.meta.url).href)};
      const data = readState({ fresh: ${fresh}, readClaudeUsage: () => [{ label: 'week', used: 5, windowMins: 10080 }] });
      const st = analyze(data);
      const row = data.codexAccounts[0];
      console.log(JSON.stringify({ healthy: row.healthy, login: row.companyLogin, reason: row.reason, problem: row.companyLoginProblem,
        lean: leanLines(st) }));`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', timeout: 15000,
      env: { ...process.env, PATH: '', HOME: scheduled, RULES_SHARED: scheduled, CODEX_ACCOUNTS: accounts, QUOTA_CACHE: cache, QUOTA_LOG: '0' } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const healthy = quota(fakeTtadk, true);
  assert.equal(healthy.healthy, true, healthy.reason);
  assert.equal(healthy.login.state, 'active');
  const lastGood = JSON.parse(fs.readFileSync(cache)).codexAccounts[0];
  const broken = quota(brokenTtadk, true);
  assert.equal(broken.problem, 'cli-not-runnable');
  assert.match(broken.reason, /CLI not runnable/);
  assert.doesNotMatch(broken.lean.join('\n'), /ttadk auth login sso/);
  assert.deepEqual(JSON.parse(fs.readFileSync(cache)).codexAccounts[0], lastGood, 'failed probe preserves the shared sample and timestamp');
  assert.equal(quota(fakeTtadk, false).healthy, true, 'another session can still read the last good sample');

  const counts = Object.fromEntries(['CLAUDE', 'FAILED', 'HEALTHY'].map(label => [label, path.join(scheduled, `count-${label}`)]));
  const count = label => fs.existsSync(counts[label]) ? fs.statSync(counts[label]).size : 0;
  const retry = () => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { readState } from ${JSON.stringify(new URL('../lib/state.mjs', import.meta.url).href)};
    for (let i = 0; i < 3; i++) {
      const data = readState({ recoveredHub: account => account.name === 'ttadk' });
      const lane = data.codexAccounts.find(a => a.name === 'ttadk');
      console.log(JSON.stringify([data.checkedAt, lane.companyLoginProblem ?? null, lane.companyLogin?.state ?? null]));
    }
  `], { encoding: 'utf8', timeout: 15000, env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HOME: scheduled,
    RULES_SHARED: scheduled, CODEX_ACCOUNTS: accounts, QUOTA_CACHE: cache, QUOTA_LOG: '0',
    ...Object.fromEntries(Object.entries(counts).map(([k, v]) => [`FIXTURE_${k}_COUNT`, v])) } });
  const profile = ttadkBin => ({ kind: 'ttadk', ttadkBin, hub: 'ws://127.0.0.1:1', home: scheduled });
  fs.writeFileSync(accounts, JSON.stringify({ ttadk: profile(brokenTtadk), 'ttadk-other': profile(fakeTtadk) }));
  fs.rmSync(cache);
  const cold = retry();
  assert.equal(cold.status, 0, cold.stderr);
  assert.equal(count('FAILED'), 1, 'three calls with no last good sample run only one failed probe');
  assert.equal(count('CLAUDE'), 1, 'three calls run Claude usage only on initial cache fill');
  assert.deepEqual(cold.stdout.trim().split('\n').map(line => JSON.parse(line)[1]), Array(3).fill('cli-not-runnable'));
  const sharedQuota = JSON.parse(fs.readFileSync(cache));
  assert.equal(sharedQuota.codexAccounts.some(a => a.name === 'ttadk'), false);
  assert.equal(sharedQuota.companyLoginFailures.ttadk.problem, 'cli-not-runnable');
  assert.ok(sharedQuota.companyLoginFailures.ttadk.at > sharedQuota.checkedAt - 15000);
  const stale = { ...lastGood, seenAt: Date.now() - 11 * 60000 };
  sharedQuota.codexAccounts.push(stale);
  sharedQuota.companyLoginFailures.ttadk.at = stale.seenAt;
  fs.writeFileSync(cache, JSON.stringify(sharedQuota));
  const healthyCalls = count('HEALTHY');
  const warm = retry();
  assert.equal(warm.status, 0, warm.stderr);
  assert.equal(count('FAILED'), 2, 'the stale account retries once when the failed check leaves the TTL');
  assert.equal(count('CLAUDE'), 1, 'a lane-only retry does not run Claude usage');
  assert.equal(count('HEALTHY'), healthyCalls, 'a lane-only retry does not touch unrelated provider and hub reads');
  assert.deepEqual(warm.stdout.trim().split('\n').map(JSON.parse), [
    [sharedQuota.checkedAt, 'cli-not-runnable', null], [sharedQuota.checkedAt, null, 'active'], [sharedQuota.checkedAt, null, 'active']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(cache)).codexAccounts.find(a => a.name === 'ttadk'), stale);
  assert.equal(quota(fakeTtadk, true).login.state, 'active');
  assert.equal(JSON.parse(fs.readFileSync(cache)).companyLoginFailures.ttadk, undefined, 'success clears failure backoff');

  const cursorDir = path.join(scheduled, 'cursor-test'), cursorBin = path.join(cursorDir, 'bin'),
    agentDir = path.join(cursorDir, 'versions', '2026.12.02-8b70b6c');
  fs.mkdirSync(cursorBin, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  const wrapper = path.join(cursorBin, 'run-cursor');
  fs.copyFileSync(path.join(root, 'scripts/run-cursor-worker.sh'), wrapper);
  fs.chmodSync(wrapper, 0o700);
  fs.writeFileSync(path.join(cursorDir, 'state-path'), scheduled + '\n');
  fs.symlinkSync(process.execPath, path.join(agentDir, 'node'));
  fs.writeFileSync(path.join(agentDir, 'cursor-agent'), `#!/bin/sh
exec "${'$'}{0%/*}/node" -e 'if (process.env.PATH === "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin:/usr/sbin:/sbin") console.log("Logged in"); else process.exit(9)'
`, { mode: 0o700 });
  assert.equal(probeCompanyLogin('cursor', wrapper).login?.state, 'active', 'Cursor uses the bundled runtime with only the fixed tool dirs on PATH');
  console.log('PASS company login warning, expiry, daily dedupe, recovery, unattended wake, board and route ledger');
} finally {
  if (originalShared === undefined) delete process.env.RULES_SHARED; else process.env.RULES_SHARED = originalShared;
  fs.rmSync(temp, { recursive: true, force: true });
}
