#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { modelhubRate, MODELHUB_LIMITS, retryAfterMs } from '../lib/modelhub-rate.mjs';
import { proxyArgs, MODELHUB_MODEL } from '../lib/responses-proxy-account.mjs';
import { admitHubTurn, cappedHubTurnCount } from '../lib/hub-admission.mjs';
import { workerContextPolicy } from '../lib/worker-context-policy.mjs';
import { maskLogText } from '../lib/nightly-audit.mjs';
import { acquireRoute } from '../lib/route-data.mjs';
import { parseTaskSpec, routePure, renderPlan } from '../lib/pipeline/index.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modelhub-suite-')));
const registry = path.join(dir, 'accounts.json');
const env = { ...process.env, HOME: dir, RULES_SHARED: dir, CODEX_ACCOUNTS: registry };
const cli = (script, args) => execFileSync(process.execPath, [path.join(root, 'scripts', script), ...args],
  { cwd: dir, env, encoding: 'utf8' });
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
let child;
async function stopProxy() {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill();
    await once(child, 'close');
  }
  child = null;
}
const fixtureValue = 'fixture-' + 'modelhub-example-only';
let behavior = 'success', seen = [];
const upstream = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  seen.push({ request, valid: req.headers.authorization === 'Bearer ' + fixtureValue });
  if (behavior === 'codex') {
    const shell = request.tools?.find(tool => tool.name === 'exec_command' || tool.name === 'shell');
    const ran = request.input?.some(item => item.type === 'function_call_output' && item.call_id === 'fixture-call');
    const command = 'if [ -z "${MODELHUB_AK+x}" ]; then echo fixture-env-clear; else echo fixture-env-present; fi';
    const output = ran
      ? { type: 'message', id: 'm_1', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'fixture finished', annotations: [] }] }
      : { type: 'function_call', id: 'fc_1', call_id: 'fixture-call', name: shell?.name ?? 'exec_command',
        arguments: JSON.stringify(shell?.name === 'shell' ? { command: ['/bin/sh', '-c', command] } : { cmd: command }),
        status: 'completed' };
    const response = { id: ran ? 'resp_2' : 'resp_1', object: 'response', model: MODELHUB_MODEL,
      status: 'completed', output: [output], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } };
    const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.end(event('response.created', { response: { ...response, output: [] } })
      + event('response.output_item.added', { item: output, output_index: 0 })
      + event('response.output_item.done', { item: output, output_index: 0 })
      + event('response.completed', { response }));
  }
  if (behavior === '429') {
    res.writeHead(429, { 'retry-after': '90' });
    return res.end('{}');
  }
  if (behavior === 'code') {
    res.setHeader('retry-after', '90');
    return res.end(JSON.stringify({ error: { code: -2004 } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const message = { type: 'response.completed', response: { usage: {
    input_tokens: 120, input_tokens_details: { cached_tokens: 100 }, output_tokens: 20,
  } } };
  return res.end(`event: response.completed\ndata: ${JSON.stringify(message)}\n\n`);
});
upstream.listen(0, '127.0.0.1');
await once(upstream, 'listening');
try {
  // The key file may be shared with another project outside the account home.
  const sharedKey = path.join(dir, 'shared', 'llm.env');
  fs.mkdirSync(path.dirname(sharedKey));
  cli('codex-worker.mjs', ['modelhub-setup', '--modelhub-env-path', sharedKey]);
  const profile = read(registry).modelhub;
  assert.equal(profile.envFile, sharedKey);
  const firstConfig = fs.readFileSync(path.join(profile.home, 'config.toml'), 'utf8');
  cli('codex-worker.mjs', ['modelhub-setup']);
  assert.deepEqual(read(registry).modelhub, profile);
  assert.equal(profile.maxTurns, 3);
  assert.deepEqual(profile.models, [MODELHUB_MODEL]);
  assert.match(firstConfig, /exclude = \["MODELHUB_AK"\]/);
  assert.match(firstConfig, /model_auto_compact_token_limit = 240000/);
  assert.deepEqual(workerContextPolicy('modelhub', MODELHUB_MODEL), workerContextPolicy('ttadk', MODELHUB_MODEL));
  assert.ok(!maskLogText(`MODELHUB_AK=${fixtureValue}`).text.includes(fixtureValue));
  const output = path.join(dir, 'launchd');
  cli('render-hub-launchd.mjs', ['--out', output]);
  assert.match(fs.readFileSync(path.join(output, 'dev.project-orchestrator.hub.modelhub.plist'), 'utf8'),
    /<string>modelhub<\/string>/);

  const base = `http://127.0.0.1:${profile.searchPort}`;
  const status = () => fetch(base + '/__modelhub/status', { signal: AbortSignal.timeout(1000) }).then(r => r.json());
  const startProxy = async () => {
    child = spawn(process.execPath, proxyArgs(path.join(root, 'scripts/codex-worker.mjs'), {
      ...profile, upstream: `http://127.0.0.1:${upstream.address().port}`,
    }), { stdio: ['ignore', 'ignore', 'inherit'], env });
    for (let i = 0; i < 40; i++) {
      try { return await status(); } catch { await delay(25); }
    }
    throw Error('fixture proxy did not start');
  };
  assert.match((await startProxy()).unavailable, /missing or unreadable/);
  assert.equal((await fetch(base + '/__health')).status, 503);
  await stopProxy();
  fs.writeFileSync(profile.envFile, 'MODELHUB_AK=' + fixtureValue + '\n', { mode: 0o644 });
  assert.match((await startProxy()).unavailable, /missing or unreadable/, 'a key file others can read is refused');
  await stopProxy();
  fs.chmodSync(profile.envFile, 0o600);
  assert.equal((await startProxy()).unavailable, undefined);
  const request = (session, model = MODELHUB_MODEL) => fetch(base + '/responses', {
    method: 'POST', headers: { 'content-type': 'application/json', 'session-id': session, authorization: 'Bearer ignored' },
    body: JSON.stringify({ model, input: 'fixture' }),
  });
  assert.equal((await request('wrong', 'gpt-6.2-astra')).status, 400);
  const replies = await Promise.all([request('first'), request('second')]);
  for (const reply of replies) assert.match(await reply.text(), /response.completed/);
  assert.equal(seen.length, 2);
  assert.ok(seen.every(row => row.valid && row.request.tools.some(tool => tool.type === 'web_search')));
  const tally = await status();
  assert.deepEqual(tally.today, { date: new Date().toISOString().slice(0, 10), input: 240, cached: 200, output: 40 });
  assert.deepEqual(tally.lastMinute, { requests: 2, input: 240 });
  assert.deepEqual(Object.values(tally.workerPeaks), [{ qpm: 1, tpm: 120 }, { qpm: 1, tpm: 120 }]);
  if (process.env.MODELHUB_CODEX_FIXTURE === '1') {
    behavior = 'codex';
    const scratch = path.join(dir, 'scratch');
    fs.mkdirSync(scratch);
    // Use the real CLI with only the synthetic provider and account home.
    const run = promisify(execFile)('codex', ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only',
      'Run the fixture shell command.'], { cwd: scratch, env: { ...env, CODEX_HOME: profile.home, MODELHUB_AK: fixtureValue },
      timeout: 15000 });
    run.child.stdin.end();
    await run.catch(error => {
      const diagnostics = (error.stderr + '\n' + error.stdout).split('\n').filter(line =>
        /error|failed|timeout|status|reconnect|warning/i.test(line) && !/key|auth|password|token|credential|secret/i.test(line)
        && !line.includes(fixtureValue)).slice(-12);
      throw Error(`Codex shell fixture failed (exit ${error.code ?? error.signal}, requests ${seen.length}): ${diagnostics.join('\n')}`);
    });
    const call = seen.at(-1)?.request.input?.find(item => item.call_id === 'fixture-call' && item.type === 'function_call_output');
    assert.match(JSON.stringify(call ?? {}), /fixture-env-clear/);
    const sessions = path.join(profile.home, 'sessions');
    const rollouts = fs.readdirSync(sessions, { recursive: true }).filter(file => file.endsWith('.jsonl'));
    assert.ok(rollouts.length);
    assert.ok(rollouts.every(file => !fs.readFileSync(path.join(sessions, file), 'utf8').includes(fixtureValue)));
  }
  behavior = '429';
  const limited = await request('first');
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '90');
  assert.ok(!JSON.stringify(tally).includes(fixtureValue));
  assert.ok(!fs.readFileSync(path.join(profile.home, 'modelhub-rate.json'), 'utf8').includes(fixtureValue));
  assert.ok(!fs.readFileSync(path.join(profile.home, 'search-proxy.log'), 'utf8').includes(fixtureValue));

  await stopProxy();
  // A clean limiter state tests a 200 response carrying the provider limit code.
  fs.renameSync(path.join(profile.home, 'modelhub-rate.json'), path.join(dir, 'rate-after-429.json'));
  await startProxy();
  behavior = 'code';
  const providerLimit = await request('first');
  assert.equal(providerLimit.status, 429);
  assert.equal(providerLimit.headers.get('retry-after'), '90');

  let now = 1800000000000;
  const rate = modelhubRate(path.join(dir, 'rate-fixture.json'), () => now);
  for (let i = 0; i < MODELHUB_LIMITS.pacedQpm; i++) assert.ok(rate.reserve(10, 'fixture').row);
  assert.equal(rate.reserve(10).wait, 60000);
  now += 59000;
  assert.equal(rate.reserve(10).wait, 1000);
  now += 1000;
  assert.ok(rate.reserve(MODELHUB_LIMITS.pacedTpm, 'fixture').row);
  assert.equal(rate.reserve(1).wait, 60000);
  assert.ok(rate.reserve(MODELHUB_LIMITS.pacedTpm + 1).oversized);
  assert.equal(rate.limited('2'), 2000);
  assert.equal(rate.limited(null), 2000);
  assert.equal(rate.limited(null), 60000);
  assert.equal(rate.status().pausedUntil, now + 60000);
  assert.equal(retryAfterMs(new Date(now + 3000).toUTCString(), now), 3000);

  const runtime = { hub: profile.hub, pid: process.pid, childPid: process.pid, startedTick: process.hrtime.bigint().toString() };
  const holds = new Map();
  const start = thread => admitHubTurn(dir, profile.hub, thread, async () => ({ turn: { id: thread } }),
    (id, clear) => holds.set(id, clear), path.join(dir, 'fixture-script'), { maxTurns: 3, runtime: () => runtime });
  await Promise.all(['a', 'b', 'c'].map(start));
  assert.equal(cappedHubTurnCount(dir, profile.hub, runtime), 3);
  await assert.rejects(start('d'), /no free turn slots/);
  holds.get('a')();
  await start('d');
  for (const clear of holds.values()) clear();

  const fixtureCache = path.join(dir, 'quota.json');
  const fixtureEnv = { ...env, ROUTE_NOW: String(now), QUOTA_CACHE: fixtureCache };
  const account = (name, kind, models) => ({ name, kind, models, healthy: true, live: true, windows: [] });
  const modelhub = { ...account('modelhub', 'modelhub', [MODELHUB_MODEL]), search: true, searchLive: true };
  const ttadk = { ...account('ttadk', 'ttadk', [MODELHUB_MODEL]), usage: { used: 10, limit: 100, resetsAt: now + 3600000 } };
  const trae = { ...account('trae', 'trae', [MODELHUB_MODEL]),
    quota: { sampledAt: now, daily: { [MODELHUB_MODEL]: { used: 10, limit: 100, remaining: 90, resetsAt: now + 3600000 } } } };
  const flash = { ...ttadk, models: ['deepseek-v4.1-flash'] };
  function route(codexAccounts, category = 'implement') {
    fs.writeFileSync(fixtureCache, JSON.stringify({ checkedAt: now, claude: [], codexAccounts }));
    const spec = parseTaskSpec([category, '--impact', 'service', '--dry'], { taskId: 'fixture', requestId: 'fixture' });
    const context = acquireRoute(spec, { root, now, env: fixtureEnv });
    return { context, plan: routePure(context.task, context.snapshot) };
  }
  assert.equal(route([modelhub, ttadk, trae]).plan.primary.candidate.accountId, 'trae');
  assert.equal(route([modelhub, ttadk]).plan.primary.candidate.accountId, 'ttadk');
  const { context, plan } = route([modelhub, flash]);
  assert.equal(plan.primary.candidate.accountId, 'modelhub');
  assert.match(JSON.stringify(renderPlan(plan, context).why), /ModelHub company Sol/);
  assert.notEqual(route([{ ...modelhub, quotaOut: { resetsAt: now + 60000 } }, flash]).plan.primary.candidate.accountId, 'modelhub');
  assert.notEqual(route([{ ...modelhub, active: 3, maxTurns: 3 }, flash]).plan.primary.candidate.accountId, 'modelhub');
  console.log('ModelHub setup, supervisor rendering, Responses proxy, pacing, quotas, turn admission and routing passed');
} finally {
  await stopProxy();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
}
