#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { probeHub, hubRPC } from '../lib/hub-state.mjs';
import { processIdentity } from '../lib/process-identity.mjs';
const scripts = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-monitor-'));
const sockets = new Set(), replies = new Map(), requests = [];
const turn = (id, status) => ({ id, status });
const server = http.createServer((req, res) => { res.end('healthy'); });
server.on('upgrade', (req, socket) => {
  sockets.add(socket); socket.once('close', () => sockets.delete(socket));
  socket.on('error', () => socket.destroy());
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  let pending = Buffer.alloc(0);
  socket.on('data', data => {
    pending = Buffer.concat([pending, data]);
    for (;;) {
      if (pending.length < 2) return;
      let len = pending[1] & 127, offset = 2;
      if (len === 126) { if (pending.length < 4) return; len = pending.readUInt16BE(2); offset = 4; }
      const masked = !!(pending[1] & 128), mask = pending.subarray(offset, offset + (masked ? 4 : 0));
      offset += masked ? 4 : 0;
      if (pending.length < offset + len) return;
      const op = pending[0] & 15, payload = Buffer.from(pending.subarray(offset, offset + len));
      pending = pending.subarray(offset + len);
      if (op === 8) { socket.end(Buffer.from([0x88, 0])); return; }
      if (masked) for (let n = 0; n < payload.length; n++) payload[n] ^= mask[n % 4];
      let row; try { row = JSON.parse(payload.toString()); } catch { continue; }
      if (row.id === undefined) continue;
      requests.push(row);
      let result = { server: 'fixture' };
      if (row.method === 'thread/read') {
        const id = row.params.threadId;
        const reply = replies.get(id);
        result = { thread: { id, ...(typeof reply === 'function' ? reply() : reply ?? { turns: [turn('active-turn', 'inProgress')] }) } };
      }
      const response = Buffer.from(JSON.stringify(result.thread?.unavailable ? { id: row.id, error: { code: -1 } } : { id: row.id, result }));
      const header = response.length < 126 ? Buffer.from([0x81, response.length]) : Buffer.from([0x81, 126, response.length >> 8, response.length & 255]);
      socket.write(Buffer.concat([header, response]));
    }
  });
});
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const hub = `ws://127.0.0.1:${server.address().port}`;
  assert.equal((await probeHub({ home: tmp, account: 'main', hub })).state, 'up');
  assert.equal((await hubRPC(hub, 'thread/read', { threadId: 'fixture', includeTurns: true })).thread.turns[0].status, 'inProgress');
  console.log('PASS HTTP health and actual read-only WebSocket initialize/thread probe');

  const skill = path.join(tmp, 'skill'), bin = path.join(tmp, 'bin'), shared = path.join(tmp, '.claude/orchestrator/_shared');
  fs.mkdirSync(path.join(skill, 'scripts'), { recursive: true }); fs.mkdirSync(bin); fs.mkdirSync(path.join(shared, 'hub-launchd'), { recursive: true });
  fs.cpSync(path.join(scripts, 'lib'), path.join(skill, 'scripts/lib'), { recursive: true });
  fs.cpSync(path.join(scripts, 'board'), path.join(skill, 'scripts/board'), { recursive: true });
  fs.cpSync(path.join(scripts, '../references'), path.join(skill, 'references'), { recursive: true });
  fs.copyFileSync(path.join(scripts, 'resource-policy.json'), path.join(skill, 'scripts/resource-policy.json'));
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nprintf "Current week (all models): 10%% used\\n"\n', { mode: 0o755 });
  const now = Date.now(), cache = path.join(tmp, 'quota.json'), profiles = path.join(tmp, 'profiles.json'), quotaLog = path.join(tmp, 'quota-log.jsonl');
  fs.writeFileSync(profiles, JSON.stringify({ main: { home: path.join(tmp, 'account'), hub: 'ws://127.0.0.1:1' } }));
  fs.writeFileSync(cache, JSON.stringify({ checkedAt: now, claude: [], codexAccounts: [{ name: 'main', home: path.join(tmp, 'account'), live: false, windows: [] }], errors: {}, history: {} }));
  fs.writeFileSync(path.join(shared, 'hub-launchd/main.state.json'), JSON.stringify({ mode: 'HEALTHY', failures: 0, t: now + 1, retryAt: null, reason: 'NONE' }));
  const called = path.join(tmp, 'called.jsonl');
  fs.writeFileSync(path.join(skill, 'scripts/codex-worker.mjs'), `import fs from 'node:fs';\nif(process.env.USAGE_FAIL==='1')process.exit(1);\nawait new Promise(r=>setTimeout(r,25));\nfs.appendFileSync(${JSON.stringify(called)},JSON.stringify({t:Date.now()})+'\\n');\nconsole.log(JSON.stringify({buckets:{codex:{secondary:{usedPercent:15,windowDurationMins:10080,resetsAt:Math.floor(Date.now()/1000)+86400}}}}));`);
  const driver = path.join(tmp, 'driver.mjs');
  fs.writeFileSync(driver, `import {readState,now} from ${JSON.stringify(path.join(skill, 'scripts/lib/state.mjs'))};\nconsole.log(JSON.stringify({data:readState(),captureStartedAt:now}));`);
  const env = { ...process.env, HOME: tmp, RULES_SHARED: shared, PATH: `${bin}:${process.env.PATH}`, QUOTA_CACHE: cache,
    CODEX_ACCOUNTS: profiles, QUOTA_LOG_FILE: quotaLog, QUOTA_LOG: '1', TRAE_PROBE: '0' };
  const result = JSON.parse(execFileSync(process.execPath, [driver], { env, encoding: 'utf8' }));
  assert.equal(result.data.codexAccounts[0].live, true, 'HEALTHY transition invalidates recently cached unavailable reading');
  assert.equal(fs.readFileSync(called, 'utf8').trim().split('\n').length, 1);
  const snapshot = JSON.parse(fs.readFileSync(quotaLog, 'utf8').trim());
  const call = JSON.parse(fs.readFileSync(called, 'utf8').trim());
  assert.ok(snapshot.t >= call.t); assert.ok(snapshot.t > snapshot.captureStartedAt);
  assert.equal(result.data.checkedAt, snapshot.t);
  console.log('PASS BC-17 successful supervisor start refreshes cache; AU-6 quota timestamps use capture end');

  fs.copyFileSync(path.join(scripts, 'quota.mjs'), path.join(skill, 'scripts/quota.mjs'));
  const stale = { label: 'week', used: 10, windowMins: 10080, resetsAt: Date.now() + 86400000 };
  const fiveHour = { label: '5h', used: 17, windowMins: 300, resetsAt: Date.now() + 3600000, scoped: false };
  fs.writeFileSync(profiles, JSON.stringify({ main: { home: path.join(tmp, 'account'), hub, windows: [fiveHour, stale], seenAt: Date.now() - 2 * 86400000 } }));
  fs.writeFileSync(cache, JSON.stringify({ checkedAt: Date.now(), claude: [], codexAccounts: [{ name: 'main', live: false, windows: [fiveHour, stale] }], errors: {}, history: {} }));
  const liveEvent = { id: 'active', runId: 'active', event: 'running', t: Date.now(), account: 'main', thread: 'active-thread', turn: 'active-turn', pid: process.pid, owner: 'quota-owner', model: 'fixture-model' };
  fs.writeFileSync(path.join(shared, 'worker-events.jsonl'), JSON.stringify(liveEvent) + '\n');
  const panel = JSON.parse((await promisify(execFile)(process.execPath, [path.join(skill, 'scripts/quota.mjs'), '--json'], { env: { ...env, USAGE_FAIL: '1' }, encoding: 'utf8' })).stdout);
  assert.equal(panel.hubs[0].state, 'up'); assert.equal(panel.codex[0].live, true); assert.equal(panel.codex[0].usageLive, false);
  assert.deepEqual(panel.codex[0].windows, [fiveHour, stale]);
  assert.equal(panel.running.byAccount.main.length, 1);
  assert.equal(typeof panel.browserReadiness.main.ready,'boolean');
  assert.match(panel.browserReadiness.main.why,/main browser runtime/);
  assert.ok(panel.browserReadiness.main.checkedAt>=result.data.checkedAt);
  console.log('PASS quota keeps hub connectivity separate from stale usage and counts an active event while usage fails');

  // Force the CLI response past the pipe buffer using synthetic history. A
  // redirected file does not reproduce the async stdout loss seen by execFile.
  const truncatedEvent = { ...liveEvent, id: 'large-history', runId: 'large-history', thread: 'history-thread', event: 'truncated',
    status: 'TRUNCATED', t: Date.now(), reason: 'fixture-history-'.repeat(8000) };
  fs.writeFileSync(path.join(shared, 'worker-events.jsonl'), [liveEvent, truncatedEvent].map(JSON.stringify).join('\n') + '\n');
  const large = await promisify(execFile)(process.execPath, [path.join(skill, 'scripts/quota.mjs'), '--running', '--json'],
    { env, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
  assert.ok(Buffer.byteLength(large.stdout) > 65536);
  const largePanel = JSON.parse(large.stdout);
  assert.equal(largePanel.threads[0].thread, liveEvent.thread);
  assert.equal(largePanel.truncated[0].reason, truncatedEvent.reason);
  assert.equal(large.stderr, '');
  const textPanel = await promisify(execFile)(process.execPath, [path.join(skill, 'scripts/quota.mjs'), '--running'],
    { env, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
  assert.doesNotMatch(textPanel.stdout, /TRUNCATED|quota-warning|UNKNOWN/);
  assert.ok(textPanel.stderr.includes(truncatedEvent.reason), 'diagnostics also flush completely to stderr');
  fs.writeFileSync(path.join(shared, 'worker-events.jsonl'), JSON.stringify(liveEvent) + '\n');
  console.log('PASS quota worker JSON flushes beyond 64 KiB and text diagnostics use stderr');

  const eventFile = path.join(shared, 'worker-events.jsonl');
  const run = (id, thread, extra = {}) => ({ ...liveEvent, id, runId: id, turn: id, thread, ...extra });
  const identity = processIdentity(process.pid);
  assert.ok(identity);
  const ghost = run('ghost', 'ghost-thread', { t: now + 2, pidIdentity: { ...identity, started: 'previous follower' }, reporting: true, status: 'completed' });
  const failed = run('failed', ghost.thread, { t: now + 1, pid: null });
  const interrupted = run('interrupted', 'interrupted-thread', { pid: null });
  const reporting = run('reporting', 'reporting-thread', { pidIdentity: identity, reporting: true });
  const resumed = run('resumed', 'resumed-thread', { pid: null });
  const unavailable = run('unavailable', 'unavailable-thread', { pid: null });
  const unconfirmed = run('unconfirmed', 'unconfirmed-thread', { pid: null });
  const attached = run('attached', 'attached-thread', { pidIdentity: identity });
  const exec = run('exec', 'exec-thread', { followerCommand: 'exec' });
  const race = run('race', 'race-thread', { pid: null });
  const successor = run('successor', race.thread, { t: race.t + 1, owner: 'new-owner' });
  replies.set(liveEvent.thread, { currentTurn: turn(liveEvent.turn, 'inProgress'), turns: [turn(liveEvent.turn, 'completed')] });
  replies.set(ghost.thread, { status: { type: 'notLoaded' }, turns: [turn(failed.turn, 'failed'), turn(ghost.turn, 'completed'), turn('final-summary', 'completed')] });
  replies.set(interrupted.thread, { turns: [turn(interrupted.turn, 'interrupted')] });
  replies.set(reporting.thread, { turns: [turn(reporting.turn, 'completed')] });
  replies.set(resumed.thread, { activeTurn: turn('newer-turn', 'inProgress'), turns: [turn(resumed.turn, 'completed')] });
  replies.set(unavailable.thread, { unavailable: true });
  replies.set(attached.thread, { unavailable: true });
  replies.set(unconfirmed.thread, { turns: [turn('different-turn', 'completed')] });
  replies.set(race.thread, () => {
    fs.appendFileSync(eventFile, JSON.stringify(successor) + '\n');
    replies.set(race.thread, { turns: [turn(race.turn, 'completed'), turn(successor.turn, 'inProgress')] });
    return { turns: [turn(race.turn, 'completed')] };
  });
  fs.writeFileSync(eventFile, [liveEvent, failed, ghost, interrupted, reporting, resumed, unavailable, unconfirmed, attached, exec, race]
    .map(JSON.stringify).join('\n') + '\n');
  const startRequest = requests.length;
  const listRunning = async () => JSON.parse((await promisify(execFile)(process.execPath,
    [path.join(skill, 'scripts/quota.mjs'), '--running', '--json'], { env, encoding: 'utf8' })).stdout);
  const reconcile = await listRunning();
  assert.deepEqual(reconcile.threads.map(row => row.turn).sort(), [liveEvent.turn, attached.turn, exec.turn].sort());
  assert.equal(reconcile.threads.find(row => row.turn === liveEvent.turn).basis, 'hub-thread');
  assert.equal(reconcile.threads.find(row => row.turn === attached.turn).basis, 'follower-pid');
  assert.deepEqual(reconcile.unresolved.map(row => row.thread).sort(), [resumed.thread, unavailable.thread, unconfirmed.thread].sort());
  const observed = () => fs.readFileSync(eventFile, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.event === 'observed');
  const observations = observed();
  assert.deepEqual(observations.map(row => [row.turn, row.status]).sort(), [['failed', 'failed'], ['ghost', 'completed'], ['interrupted', 'interrupted']]);
  assert.ok(observations.every(row => row.settled && !row.mayRun && !row.dispositionId && row.reason === 'hub-terminal-reconciliation'));
  assert.equal(observations.find(row => row.turn === ghost.turn).runId, ghost.runId);
  const again = await listRunning();
  assert.ok(again.threads.some(row => row.turn === successor.turn && row.owner === successor.owner));
  assert.deepEqual(observed(), observations, 'subsequent reads must not reappend observations or settle active work');
  const probes = requests.slice(startRequest);
  assert.ok(probes.every(row => row.method === 'initialize' || row.method === 'thread/read'));
  assert.ok(!probes.some(row => row.params?.threadId === exec.thread), 'exec sessions are not hub threads');
  fs.writeFileSync(eventFile, JSON.stringify(liveEvent) + '\n');
  console.log('PASS quota reconciles exact terminal turns despite recycled PIDs; preserves live, unknown and racing runs');

  const priorityFile = path.join(shared, 'personal-priority-window.json');
  const priority = { account: 'main', mode: 'exclusive', from: '2026-11-21T00:00:00Z', until: null,
    userDecisionRef: 'standing:personal-priority-fixture', quote: 'fixture priority', revoked: false };
  for (const variant of [null, { ...priority, revoked: true }, { ...priority, account: 'retired-account' }, 'invalid json']) {
    if (variant === null) { if (fs.existsSync(priorityFile)) fs.unlinkSync(priorityFile); }
    else fs.writeFileSync(priorityFile, typeof variant === 'string' ? variant : JSON.stringify(variant));
    const output = JSON.parse((await promisify(execFile)(process.execPath, [path.join(skill, 'scripts/quota.mjs'), '--json'],
      { env: { ...env, USAGE_FAIL: '1' }, encoding: 'utf8' })).stdout);
    assert.equal(output.codexPick, 'main');
    assert.equal(output.codexOut, false);
  }
  console.log('PASS quota CLI treats missing, revoked, unknown-account and malformed retired priority windows as no window');

  const quotaCLI = (args, opts = {}) => promisify(execFile)(process.execPath,
    [path.join(skill, 'scripts/quota.mjs'), ...args], { env: { ...env, ...opts }, encoding: 'utf8' });
  fs.unlinkSync(priorityFile);
  const worker = path.join(skill, 'scripts/codex-worker.mjs');
  const stub = fs.readFileSync(worker, 'utf8');
  fs.writeFileSync(worker, `if(process.env.USAGE_EXPIRED==='1'){console.error('401 token_expired');process.exit(1);}\n${stub}`);
  const mainExpired = JSON.parse((await quotaCLI(['--fresh', '--json'], { USAGE_EXPIRED: '1' })).stdout);
  assert.equal(mainExpired.codex[0].loginState, 'expired');
  assert.equal(mainExpired.codex[0].windows, null);
  assert.equal(mainExpired.codex[0].usageLive, false);
  assert.equal(mainExpired.codexPick, null);
  const mainText = (await quotaCLI([], { USAGE_EXPIRED: '1' })).stdout;
  assert.match(mainText, /main .*unavailable \(login expired\)/);
  assert.doesNotMatch(mainText, /codex  main .*% used/);
  const eventsOf = kind => fs.readFileSync(eventFile, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.kind === kind);
  assert.equal(eventsOf('codex-login-expired').length, 1);
  const mainRecovered = JSON.parse((await quotaCLI(['--fresh', '--json'])).stdout);
  assert.equal(mainRecovered.codex[0].loginState, null);
  assert.equal(mainRecovered.codex[0].windows[0].used, 15);
  console.log('PASS expired personal login overrides old usage and alerts the owner');

  const traeHome = fs.mkdtempSync(path.join(tmp, 'trae-'));
  const dispatch = path.join(skill, 'fixture-plan.mjs');
  fs.writeFileSync(dispatch, `
import { traeQuota } from './scripts/lib/state.mjs';
import { noteFailure, noteSuccess, claimProbes, startPlanProbe, planProbeResult } from './scripts/lib/trae-health.mjs';
const [home, operation] = process.argv.slice(2), model = 'gpt-6.2-sol', now = Date.now();
if (operation === 'deny') {
  noteFailure(home, 'usage quota for this period', now - 31 * 60000, model);
  noteFailure(home, 'usage quota for this period', now, model);
  const [probe] = claimProbes(home, now);
  startPlanProbe(home, model, probe.claim, now);
  planProbeResult(home, model, probe.claim, false, now);
} else if (operation === 'exempt') {
  noteSuccess(home, 'deepseek-v4.1-flash', now);
} else {
  const next = now + 31 * 60000;
  const [probe] = claimProbes(home, next);
  startPlanProbe(home, model, probe.claim, next);
  planProbeResult(home, model, probe.claim, true, next);
}
console.log(JSON.stringify(traeQuota({ dailyUsage: [{ quotaKey: model, quotaUsed: '0', quotaLimit: '80', quotaRemaining: '80', resetTime: Math.floor(now / 1000) + 3600 }],
  usage: { quota_limit: 300, quota_remaining: 300, reset_time: Math.floor(now / 1000) + 86400 } }, now)));
`);
  const quota = JSON.parse(execFileSync(process.execPath, [dispatch, traeHome, 'deny'], { env, encoding: 'utf8' }));
  assert.equal(quota.daily['gpt-6.2-sol'].used, 0);
  assert.equal(quota.weekly.used, 0);
  assert.equal(quota.weekly.limit, 300);
  const liveCache = JSON.parse(fs.readFileSync(cache, 'utf8'));
  const trae = { name: 'trae', kind: 'trae', home: traeHome, hub, healthy: true, live: true, models: ['gpt-6.2-sol'] };
  liveCache.codexAccounts.push({ ...trae, seenAt: Date.now(), quota });
  liveCache.companyAccounts = [{ name: 'trae', kind: 'trae' }];
  fs.writeFileSync(cache, JSON.stringify(liveCache));
  const registry = JSON.parse(fs.readFileSync(profiles, 'utf8'));
  fs.writeFileSync(profiles, JSON.stringify({ ...registry, trae }));
  const denied = JSON.parse((await quotaCLI(['--json'])).stdout);
  assert.equal(denied.trae.healthy, false);
  assert.equal(denied.trae.quota, null);
  assert.ok(denied.trae.planQuota.lastProbeAt >= denied.trae.planQuota.since);
  const deniedText = (await quotaCLI([])).stdout;
  assert.match(deniedText, /trae +PLAN QUOTA EXHAUSTED since \d\d:\d\d, last probe \d\d:\d\d/);
  assert.doesNotMatch(deniedText, /trae +(?:gpt.*day|week).*% used/);
  assert.equal(eventsOf('trae-plan-quota').length, 1);
  execFileSync(process.execPath, [dispatch, traeHome, 'exempt'], { env, encoding: 'utf8' });
  const exempted = JSON.parse((await quotaCLI(['--json'])).stdout);
  assert.equal(exempted.trae.healthy, false, 'an exempt model outside the catalog does not mark TRAE usable');
  assert.ok(exempted.trae.planQuota, 'an exempt model success leaves the plan incident active');
  assert.deepEqual(exempted.trae.planQuota.exempt, ['deepseek-v4.1-flash']);
  assert.match((await quotaCLI([])).stdout, /trae +PLAN QUOTA EXHAUSTED/);
  assert.equal(eventsOf('trae-plan-quota').length, 1, 'an exempt-only success emits no recovery alert');
  execFileSync(process.execPath, [dispatch, traeHome, 'recover'], { env, encoding: 'utf8' });
  const recovered = JSON.parse((await quotaCLI(['--json'])).stdout);
  assert.equal(recovered.trae.healthy, true);
  assert.equal(recovered.trae.quota.weekly.used, 0);
  assert.deepEqual(eventsOf('trae-plan-quota').map(row => row.alertId.split(':').at(-1)), ['exhausted', 'recovered']);
  console.log('PASS plan status replaces priority counts and emits one owner alert per transition');

  console.log('\nall pass');
} finally {
  for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}
