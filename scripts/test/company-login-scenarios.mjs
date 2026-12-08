import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect } from '../board/collect.mjs';
import { companyLoginBanner, LOGIN_ALERT_OWNER, loginStateFile, parseCompanyLogin, probeCompanyLogin } from '../lib/company-login.mjs';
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
  assert.equal(tick({ env: { COMPANY_LOGIN_WARNING_HOURS: '10' } }), 0);
  assert.equal(tick(), 1, 'default twelve-hour early warning');
  assert.equal(tick(), 0);
  assert.match(messages()[0].text, new RegExp(`login expires at ${expiredAt}`));
  assert.deepEqual(companyLoginBanner(temp, now), [], 'early warning is not a red outage');
  now += 11 * hour;
  raw.ttadk = ttadk('expired');
  assert.equal(tick(), 1, 'expiry is a separate incident from early warning');
  assert.equal(tick(), 0);
  assert.equal(inbox(readEvents(), 'another-owner').pending.length, 0);
  assert.equal(inbox(readEvents(), LOGIN_ALERT_OWNER).pending.length, 2);
  const expected = `company lane ttadk: login expired since ${expiredAt}; fix: ! ttadk auth login sso`;
  assert.deepEqual(companyLoginBanner(temp, now), [expected]);
  now += 24 * hour;
  raw.ttadk = { status: 1, stderr: canary };
  assert.equal(tick(), 1, 'the next UTC day still warns, even if this probe was inconclusive');
  assert.deepEqual(companyLoginBanner(temp, now), [expected]);

  const board = await collect({ data: path.join(temp, 'board-fixture'), shared: temp, home: temp, now, prune: false,
    command: async () => { throw Error('fixture has no live quota or resource commands'); },
    quotaSource: async () => { throw Error('fixture quota unavailable'); } });
  assert.deepEqual(board.companyLogins, [expected]);
  assert.match(fs.readFileSync(path.join(root, 'scripts/board/page.html'), 'utf8'), /notice login-notice/);

  const wake = cli('queue-rewake-hook.mjs', [], {}, JSON.stringify({ hook_event_name: 'Stop', session_id: LOGIN_ALERT_OWNER }));
  assert.equal(wake.status, 2, wake.stderr);
  assert.ok(wake.stderr.includes(expected), 'idle rules-owner Stop listener wakes without any worker');
  assert.ok(!wake.stderr.includes(canary));
  assert.equal(inbox(readEvents(), LOGIN_ALERT_OWNER, readAck(LOGIN_ALERT_OWNER)).pending.length, 0);

  raw.ttadk = ttadk('active', new Date(now + 48 * hour).toISOString());
  assert.equal(tick(), 0);
  assert.deepEqual(companyLoginBanner(temp, now), []);
  const recoveredBoard = await collect({ data: path.join(temp, 'board-fixture'), shared: temp, home: temp, now, prune: false,
    command: async () => '[]', quotaSource: async () => ({ items: [], hubs: [] }) });
  assert.deepEqual(recoveredBoard.companyLogins, []);
  const older = now - 3000;
  assert.equal(tick({ probe: kind => kind === 'ttadk' ? { state: 'expired', checkedAt: older } : null }), 0);
  raw.ttadk = ttadk('expired');
  assert.throws(() => tick({ emit: () => { throw Error('fixture delivery interrupted'); } }), /fixture delivery interrupted/);
  let interruptedId;
  assert.throws(() => tick({ emit: (row, id) => { interruptedId = id; throw Error('fixture delivery interrupted'); } }), /fixture delivery interrupted/);
  assert.equal(tick(), 1, 'new incident and retry even on the same day');
  assert.equal(messages().at(-1).alertId, interruptedId);
  assert.equal(tick(), 0);
  raw.trae = { status: 1, stderr: `Not currently logged in. ${canary}` };
  raw.cursor = { status: 1, stdout: 'Authentication status: unauthenticated' };
  assert.equal(tick(), 2);
  assert.match(messages().find(row => row.account === 'trae').text, /! traecli login --sso/);
  assert.match(messages().find(row => row.account === 'cursor').text, /cursor-worker\/bin\/run-cursor" login/);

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
  fs.writeFileSync(path.join(bin, 'claude'), "#!/bin/sh\n[ \"$*\" = 'agents --json' ] || exit 8\nprintf '[]\\n'\n", { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'traecli'), "#!/bin/sh\n[ \"$*\" = 'login status' ] || exit 8\nprintf 'Not logged in\\n' >&2\nexit 1\n", { mode: 0o700 });
  const accounts = path.join(scheduled, 'codex-accounts.json');
  fs.writeFileSync(accounts, JSON.stringify({ trae: { kind: 'trae', bin: path.join(bin, 'traecli') } }));
  const healthRun = cli('session-health.mjs', [], { HOME: scheduled, CLAUDE_CONFIG_DIR: scheduled,
    RULES_SHARED: scheduled, CODEX_ACCOUNTS: accounts, PATH: `${bin}:/usr/bin:/bin` });
  assert.equal(healthRun.status, 0, healthRun.stderr);
  assert.match(companyLoginBanner(scheduled, Date.now())[0], /company lane trae: not logged in/);
  assert.ok(fs.existsSync(path.join(scheduled, 'worker-events.jsonl')));
  console.log('PASS company login warning, expiry, daily dedupe, recovery, unattended wake, board and route ledger');
} finally {
  if (originalShared === undefined) delete process.env.RULES_SHARED; else process.env.RULES_SHARED = originalShared;
  fs.rmSync(temp, { recursive: true, force: true });
}
