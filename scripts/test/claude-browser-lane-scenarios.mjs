#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { routeFixture } from './helpers/route-fixture.mjs';
import { parseTaskSpec, deriveReview } from '../lib/pipeline/index.mjs';
import { recordBrowserBlock } from '../lib/route-exclusions.mjs';
import { isBrowserHostMachine } from '../lib/browser-host.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-browser-lane-'));
// Test both sides of 23:00 in Los Angeles without aging the browser probes.
const night = Date.parse('2026-12-10T07:00:00Z');
const script = new URL('../route.mjs', import.meta.url).pathname, now = night - 1;
const accounts = path.join(tmp, 'accounts.json'), quota = path.join(tmp, 'quota.json');
const env = { ...process.env, HOME: tmp, RULES_SHARED: tmp, CODEX_ACCOUNTS: accounts, QUOTA_CACHE: quota,
  ROUTE_NOW: String(now), ROUTE_REQUEST_ID: 'claude-browser-lane', ROUTE_LOG: '0', ROUTE_LOG_FILE: path.join(tmp, 'routes.jsonl') };
const base = { checkedAt: now, claude: [{ used: 10, windowMins: 10080, resetsAt: now + 7 * 86400000 }], codexAccounts: [
  { name: 'ttadk', kind: 'ttadk', home: tmp, healthy: true, live: true, seenAt: now, models: ['gpt-6.1-sol'],
    browser: true, windows: [], usage: { used: 1, limit: 500000000, resetsAt: now + 12 * 3600000 },
    browserRuntime: { ready: true, checkedAt: now, why: 'fixture browser runtime ready' } }] };
const route = (extra = [], cache = base, approve = true) => {
  fs.writeFileSync(quota, JSON.stringify(cache));
  return JSON.parse(routeFixture(script, ['browser', '--browser-origins', 'https://example.test',
    '--exclude-account', 'ttadk', ...extra, '--json'], { env, dir: tmp, approve, timeout: 10000 }));
};
const launchArgs = view => {
  const result = spawnSync('python3', ['-c', 'import json,shlex,sys; print(json.dumps(shlex.split(sys.stdin.read())))'],
    { input: view.pick.command, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const args = JSON.parse(result.stdout), at = args.findIndex((arg, i) => arg === 'claude' && args[i + 1] === '--bg');
  assert.ok(at >= 0, 'the printed command includes the actual Claude background launch'); return args.slice(at);
};
const value = (args, flag) => args[args.indexOf(flag) + 1];
const check = (view, model, effort) => {
  assert.equal(view.blocked, false, JSON.stringify(view.why)); assert.equal(view.pick.vendor, 'claude');
  assert.equal(view.pick.model, model); assert.equal(view.pick.effort, effort);
  const args = launchArgs(view);
  for (const flag of ['--bg', '--chrome']) assert.ok(args.includes(flag));
  assert.ok(!args.includes('--remote-control')); assert.equal(value(args, '--settings'), '{"remoteControlAtStartup":false}');
  assert.equal(value(args, '--permission-mode'), 'bypassPermissions');
  assert.equal(value(args, '--model'), model); assert.equal(value(args, '--effort'), effort);
  assert.match(view.pick.command, /launch-audit\.mjs/); assert.match(view.pick.command, /launch-claude-worker\.mjs/);
};
try {
  fs.writeFileSync(accounts, JSON.stringify({ ttadk: { kind: 'ttadk', home: tmp, browser: true, models: ['gpt-6.1-sol'] } }));
  const blocked = route([], base, false);
  assert.equal(blocked.blocked, true); assert.equal(blocked.pick.command, null, 'personal quota still needs a scoped decision');
  for (const flags of [[], ['--browser-kind', 'page'], ['--stakes', 'high'], ['--stakes', 'low'], ['--background'], ['--auto-check']])
    check(route(flags), 'sonnet', 'medium');
  check(route(['--failure-kind', 'tool', '--failures', '1', '--actual', 'codex:gpt-6.1-sol:xhigh@ttadk']), 'sonnet', 'medium');
  console.log('PASS Claude page lane: reroute after missing Codex browser, full Chrome/background/Bypass launch, fixed Sonnet medium and quota gate');
  const sites = 'https://bits.bytedance.net,https://env.bytedance.net,https://sso.bytedance.com';
  const miniCache = { ...base, codexAccounts: [
    { ...base.codexAccounts[0], browserRuntime: { ready: false, checkedAt: now, why: 'TTADK runtime has no target-machine proof' } },
    { name: 'trae', kind: 'trae', home: tmp, healthy: true, live: true, seenAt: now, models: ['gpt-6.1-sol'], traeBrowser: false },
    { name: 'main', kind: 'chatgpt', home: tmp, healthy: true, live: true, allowed: false, seenAt: now, models: ['gpt-6.1-sol'], browser: true,
      windows: [{ used: 99, windowMins: 10080, resetsAt: now + 7 * 86400000 }],
      resets: { credits: [{ id: 'fixture-reset', expiresAt: now + 86400000 }] },
      browserRuntime: { ready: true, checkedAt: now, why: 'fixture main runtime ready' } },
    { name: 'b', kind: 'chatgpt', home: tmp, healthy: true, live: true, seenAt: now, models: ['gpt-6.1-sol'], browser: true,
      windows: [], browserRuntime: { ready: false, checkedAt: now, why: 'b browser runtime not configured: CODEX_CLI_PATH' } },
  ] };
  fs.writeFileSync(accounts, JSON.stringify(Object.fromEntries(miniCache.codexAccounts.map(a => [a.name,
    { kind: a.kind, home: tmp, browser: a.browser, models: a.models }]))));
  const miniRoute = (approve, extra = [], at = now) => {
    fs.writeFileSync(quota, JSON.stringify(miniCache));
    return JSON.parse(routeFixture(script, ['browser', '--browser-origins', sites, ...extra, '--json'],
      { env: { ...env, ROUTE_NOW: String(at) }, dir: tmp, approve, timeout: 10000 }));
  };
  const miniProposal = miniRoute(false);
  assert.equal(miniProposal.pick.vendor, 'claude', 'a reset card must not hide the available Claude channel');
  assert.equal(miniProposal.pick.model, 'sonnet'); assert.equal(miniProposal.blocked, true);
  assert.equal(miniProposal.pick.command, null, 'real personal quota is never inferred from runtime availability');
  assert.deepEqual(miniProposal.plan.gates.map(g => g.kind), ['personal-quota']);
  assert.ok(miniProposal.plan.rejected.some(p => p.reason?.code === 'RESET_REDEMPTION_OK_REQUIRED'));
  assert.ok(miniProposal.plan.rejected.some(p => p.reason?.code === 'RESET_REDEMPTION_OK_REQUIRED'
    && p.gate?.kind === 'reset-redemption' && p.gate.state === 'needsOK'));
  const nightProposal = miniRoute(false, [], night);
  assert.equal(nightProposal.pick.vendor, 'claude');
  assert.equal(nightProposal.blocked, true);
  assert.equal(nightProposal.pick.command, null);
  assert.deepEqual(nightProposal.plan.gates.map(g => g.kind), ['personal-quota']);
  const nightReset = nightProposal.plan.rejected.filter(p => p.reason?.code === 'RESET_REDEMPTION_OK_REQUIRED');
  assert.ok(nightReset.length > 0);
  assert.ok(nightReset.every(p => !p.gate), 'night mode explains the denial without proposing a reset card');
  assert.equal(nightProposal.redeemFirst, null);
  for (const extra of [[], ['--exclude-account', 'ttadk,main,b']]) {
    const approved = miniRoute(true, extra); check(approved, 'sonnet', 'medium');
    assert.equal(value(approved.pick.routeArgs, '--browser-origins'), sites);
  }
  // An available earlier channel still gets the normal scoped-approval offer.
  miniCache.codexAccounts.find(a => a.name === 'main').windows[0].used = 10;
  miniCache.codexAccounts.find(a => a.name === 'main').allowed = true;
  assert.equal(miniRoute(false).pick.account, 'main');
  // Runtime readiness is independent of host proof: every Codex/Playwright
  // lane below looks ready, including the ordinarily preferred company lanes.
  miniCache.codexAccounts[0].browserRuntime = structuredClone(base.codexAccounts[0].browserRuntime);
  miniCache.codexAccounts.find(a => a.name === 'trae').traeBrowser = true;
  miniCache.codexAccounts.find(a => a.name === 'b').browserRuntime.ready = true;
  const owner = '11111111-2222-4333-8444-555555555555';
  const w1490 = ['browser', '--project', 'vak', '--name', 'W1490', '--owner', owner,
    '--browser-origins', 'https://cloud.bytedance.net,https://sso.bytedance.com', '--writes'];
  fs.writeFileSync(quota, JSON.stringify(miniCache));
  const host = ['--browser-host', 'mini'];
  const run = (extra = [], { approve = false, args = w1490, at = now } = {}) => JSON.parse(routeFixture(script,
    [...args, ...extra, '--dry', '--json'], { env: { ...env, ROUTE_NOW: String(at) }, dir: tmp, approve, seedExclusions: false, timeout: 10000 }));
  assert.notEqual(run().pick.vendor, 'claude', 'unbound browser order is unchanged');
  const bound = run(host);
  assert.deepEqual(bound.plan.gates.map(g => g.kind), ['personal-quota']);
  assert.equal(bound.pick.vendor, 'claude');
  assert.equal(bound.pick.command, null);
  assert.ok(bound.plan.rejected.some(p => p.reason?.code === 'BROWSER_HOST_PROOF_REQUIRED'));
  assert.deepEqual(bound.plan.task.allowedOrigins, ['https://cloud.bytedance.net', 'https://sso.bytedance.com']);
  assert.match(bound.needsUserOK.join(' '), /vak task orchestrator.*scoped personal-Claude-quota approval card: W1490, claude sonnet medium.*No reset/);
  assert.match(run(host, { at: night }).needsUserOK.join(' '), /Night mode: do not send before/);
  assert.doesNotMatch(bound.needsUserOK.join(' '), /wait until company lane progress/);
  const approved = run(host, { approve: true });
  check(approved, 'sonnet', 'medium');
  assert.equal(value(approved.pick.routeArgs, '--browser-host'), 'mini');
  assert.match(approved.pick.command, /"browserHost":"mini"/);
  assert.match(approved.notes.join(' '), /no new quota or reset\/redemption card/);
  const ui = run(host, { approve: true, args: ['ui-browser', ...w1490.slice(1)] });
  assert.ok(['sonnet', 'opus'].includes(ui.pick?.model));
  assert.ok(['high', 'xhigh'].includes(ui.pick.effort), 'UI browser retains its higher effort floor');
  check(ui, ui.pick.model, ui.pick.effort);
  assert.equal(ui.pick.browserHost, 'mini');
  const hostExclusion = run([...host, '--exclude-account', 'ttadk,claude', '--exclude-reason', 'capability:browser-host-proof']);
  assert.equal(hostExclusion.exclusions.find(e => e.selector === 'exclude-account:ttadk').status, 'verified');
  assert.equal(hostExclusion.exclusions.find(e => e.selector === 'exclude-account:claude').status, 'warned');

  const lane = 'ttadk:gpt-6.1-sol';
  const ref = (() => {
    const prior = process.env.RULES_SHARED;
    process.env.RULES_SHARED = tmp;
    try {
      return recordBrowserBlock({ project: 'vak', name: 'W1490', owner, category: 'browser', thread: 'fixture-thread',
        turn: 'fixture-turn', account: 'ttadk', model: 'gpt-6.1-sol', reason: 'blocked-environment' });
    } finally { if (prior === undefined) delete process.env.RULES_SHARED; else process.env.RULES_SHARED = prior; }
  })();
  assert.match(ref, /^capability:/);
  const receiptFile = path.join(tmp, 'route-exclusion-evidence', `${ref}.json`);
  const row = { ...JSON.parse(fs.readFileSync(receiptFile, 'utf8')), t: now - 1 };
  fs.writeFileSync(receiptFile, JSON.stringify(row));
  const useReceipt = ['--exclude-lane', lane, '--exclude-reason', ref];
  assert.equal(run(useReceipt).exclusions[0].status, 'verified');
  const unverified = (extra, args = w1490) => {
    const result = spawnSync(process.execPath, [script, ...args, ...extra, '--dry', '--json'], { env, encoding: 'utf8', timeout: 10000 });
    if (result.status === 2) assert.match(result.stderr, /EXCLUSION_UNJUSTIFIED/);
    else {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).exclusions[0].status, 'warned');
    }
  };
  unverified(['--exclude-account', 'ttadk', '--exclude-reason', ref]);
  unverified(['--exclude-lane', 'trae:gpt-6.1-sol', '--exclude-reason', ref]);
  unverified(useReceipt, w1490.map(arg => arg === 'W1490' ? 'W1491' : arg));
  unverified(useReceipt, w1490.map(arg => arg === owner ? 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' : arg));
  unverified(useReceipt, w1490.map(arg => arg === 'vak' ? 'other-project' : arg));
  fs.writeFileSync(receiptFile, JSON.stringify({ ...row, t: now - 3600001 }));
  unverified(useReceipt);
  unverified(['--exclude-account', 'ttadk', '--exclude-reason', 'capability:browser-host-proof']);
  unverified(['--exclude-account', 'ttadk', '--exclude-reason', 'capability:browser-runtime']);
  miniCache.codexAccounts[0].browserRuntime.ready = false;
  fs.writeFileSync(quota, JSON.stringify(miniCache));
  assert.equal(run(['--exclude-account', 'ttadk', '--exclude-reason', 'capability:browser-runtime']).exclusions[0].status, 'verified');
  miniCache.codexAccounts[0].browserRuntime.checkedAt -= 31000;
  fs.writeFileSync(quota, JSON.stringify(miniCache));
  unverified(['--exclude-account', 'ttadk', '--exclude-reason', 'capability:browser-runtime']);
  console.log('PASS W1490 host selection and quota handoff; capability flags and task-scoped blocked receipts fail closed');
  fs.writeFileSync(accounts, JSON.stringify({ ttadk: { kind: 'ttadk', home: tmp, browser: true, models: ['gpt-6.1-sol'] } }));
  console.log('PASS mini browser fallback: missing TRAE pairing, unprovable TTADK, main reset and b runtime failure offer Claude; scoped approval launches it');
  for (const flags of [['--browser-kind', 'poll'], ['--browser-kind', 'poll', '--stakes', 'high'], ['--browser-kind', 'poll', '--background']]) {
    const view = route(flags); check(view, 'haiku', 'low');
    assert.equal(value(view.pick.routeArgs, '--browser-kind'), 'poll');
    assert.equal(view.plan.task.browserKind, 'poll'); assert.match(view.pick.command, /Only re-read the page and report status changes/);
  }
  const unavailable = route(['--exclude-lane', 'claude:sonnet']);
  assert.equal(unavailable.blocked, true); assert.notEqual(unavailable.pick?.model, 'opus');
  const failedQuality = route(['--failure-kind', 'quality', '--failures', '1', '--actual', 'claude:opus:high@claude']);
  assert.equal(failedQuality.blocked, true, 'real prior quality floors still apply'); assert.notEqual(failedQuality.pick?.model, 'opus');
  console.log('PASS Claude poll lane: fixed Haiku low, saved kind, no Opus substitution and prior quality floors preserved');
  for (const args of [['browser', '--browser-kind', 'other'], ['analysis', '--browser-kind', 'poll'],
    ['browser', '--browser-kind', 'poll', '--writes']]) {
    const result = spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 2); assert.match(result.stderr, /browser-kind/);
  }
  const task = parseTaskSpec(['browser', '--browser-origins', 'example.test', '--browser-kind', 'page', '--browser-host', 'mini', '--review-class', 'A',
    '--review-reason', 'external version review'], { taskId: 'browser-review-fixture', requestId: 'browser-review-fixture', sandboxCeiling: 'danger-full-access' });
  const reviewer = deriveReview(task);
  assert.equal(reviewer.category, 'review-high'); assert.equal(reviewer.flags['browser-kind'], undefined);
  assert.equal(reviewer.flags['browser-origins'], undefined, 'separate review category drops browser-only CLI flags');
  assert.equal(reviewer.browserKind, undefined);
  assert.equal(reviewer.browserHost, undefined);
  assert.equal(reviewer.flags['browser-host'], undefined);
  assert.equal(reviewer.sandbox, 'read-only');
  for (const args of [['browser', '--browser-origins', 'example.test', '--browser-host', 'mini2'],
    ['analysis', '--browser-host', 'mini'], ['ui-browser', '--browser-origins', '*.example.test', '--browser-host', 'mini']]) {
    const result = spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 2); assert.match(result.stderr, /--browser-host/);
  }
  console.log('PASS browser kind/host validation and separate review category scope');

  const launcher = new URL('../launch-claude-worker.mjs', import.meta.url).pathname;
  const fixture = path.join(tmp, 'proof-client.mjs');
  fs.writeFileSync(fixture, `import http from 'node:http';
const prompt = process.argv.at(-1);
const url = /Browser machine proof: (http:\\/\\/127\\.0\\.0\\.1:\\d+\\/identity)/.exec(prompt)?.[1];
const expected = /Expected marker: ([a-f0-9]+)/.exec(prompt)?.[1];
if (!url || !expected) process.exit(2);
if (process.argv.includes('--fail-fixture')) { console.log(JSON.stringify({ url })); process.exit(1); }
if (process.argv.includes('--background-fixture')) {
 console.log(JSON.stringify({ url, expected })); process.exitCode = 0;
} else {
setTimeout(() => process.exit(5), 30_000);
const read = () => http.get(url, res => { let body = ''; res.on('data', c => body += c); res.on('end', () => {
 const receipt = JSON.stringify({ url, matches: body.trim() === expected, status: res.statusCode,
   scoped: prompt.includes('https://bits.bytedance.net'), instructions: prompt.includes('current id') && prompt.includes('otherwise report BLOCKED') });
 console.log(receipt);
 process.exit(body.trim() === expected && res.statusCode === 200 ? 0 : 3);
}); }).on('error', () => process.exit(4));
process.stdin.once('end', read); process.stdin.resume();
}
`);
  const launchEnv = { ...env, ORCHESTRATOR_OWNER: '' };
  const launchArgsFor = (extra, metadataExtra = {}) => [launcher,
    JSON.stringify({ name: 'mini-proof-fixture', model: 'sonnet', effort: 'medium', browserOrigins: sites.split(','), ...metadataExtra }),
    process.execPath, fixture, '--chrome', ...extra, `Allowed browser origins: ${sites}. Fixture task.`];
  const launch = (extra = [], metadataExtra = {}) => spawnSync(process.execPath, launchArgsFor(extra, metadataExtra),
    { env: launchEnv, encoding: 'utf8', timeout: 60_000 });
  const proof = launch(); assert.equal(proof.status, 0, proof.stderr);
  const receipt = JSON.parse(proof.stdout); assert.equal(receipt.matches, true); assert.equal(receipt.status, 200);
  assert.equal(receipt.scoped, true); assert.equal(receipt.instructions, true);
  const refusesConnection = url => new Promise((resolve, reject) => {
    const req = http.get(url, () => reject(Error('proof listener survived cleanup')));
    req.once('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(error));
    req.setTimeout(30_000, () => req.destroy(Error('connection timeout')));
  });
  await refusesConnection(receipt.url);
  // The launcher forwards stdout only after the background CLI exits. Use that
  // event (not a sleep or a detached client's receipt) to start verification.
  const background = spawn(process.execPath, launchArgsFor(['--background-fixture']),
    { env: launchEnv, stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000 });
  const exited = once(background, 'close');
  const lines = createInterface({ input: background.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(30_000) }),
      exited.then(([code]) => { throw Error(`background launcher exited before publishing proof: ${code}`); }),
    ]);
    const { url, expected } = JSON.parse(line);
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    assert.equal(response.status, 200);
    assert.equal((await response.text()).trim(), expected, 'proof remains available after the background CLI exits');
    assert.deepEqual(await exited, [0, null]);
    await refusesConnection(url);
  } finally {
    lines.close();
    if (background.exitCode === null && background.signalCode === null) background.kill();
    await exited;
  }
  const failedLaunch = launch(['--fail-fixture']); assert.equal(failedLaunch.status, 1);
  await refusesConnection(JSON.parse(failedLaunch.stdout).url);
  assert.equal(launch([], { browserOrigins: [] }).status, 2);
  assert.equal(launch([], { browserHost: 'mini2' }).status, 2);
  assert.equal(isBrowserHostMachine('mini', 'Bytedances-Mac-mini-main.local'), true);
  if (!isBrowserHostMachine('mini', os.hostname())) {
    const wrongHost = launch([], { browserHost: 'mini' });
    assert.equal(wrongHost.status, 2);
    assert.match(wrongHost.stderr, /host-bound Claude browser launch must run on the main mini/);
  }
  console.log('PASS Claude launcher proof: target loopback marker served during and after startup, task origins and verification instructions, first-hit and failed-launch cleanup');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
