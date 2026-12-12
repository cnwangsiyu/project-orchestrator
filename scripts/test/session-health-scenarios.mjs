#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanSessionHealth } from '../session-health.mjs';
import { heartbeatFile } from '../lib/hook-heartbeat.mjs';
import { ackFile, appendEvent, deliver, ownerKey, readEvents, saveWorkerContext } from '../lib/worker-events.mjs';
import { readWorkerItems } from '../lib/worker-disposition.mjs';
import { wakeRequestFile } from '../lib/session-health-paths.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-health-'));
const shared = path.join(root, 'shared'), claudeDir = path.join(root, 'claude');
process.env.RULES_SHARED = shared;
const fixtureTime = Date.UTC(2026, 0, 15, 12);
const M = 60_000, now = fixtureTime + 30 * M;
const at = t => new Date(t).toISOString();
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
};
const job = (agent, file) => path.join(claudeDir, 'jobs', agent.id, file);
const agents = [], states = new Map();
const inFlight = (tasks, queued = 0, kinds) => ({ tasks, queued, kinds });
function agent(n, name, { state = 'done', tasks = 0, queued = 0, kinds, kind = 'background', end = now - 10 * M } = {}) {
  const id = String(n).padStart(8, '0'), sessionId = `${id}-aaab-4ccc-8ddd-000000000000`;
  const row = { id, sessionId, name, kind, pid: n + 1000, startedAt: now - 120 * M,
    state, status: state === 'working' ? 'busy' : 'idle' };
  const info = { name, sessionId, state, inFlight: inFlight(tasks, queued, kinds) };
  agents.push(row); states.set(id, info);
  write(job(row, 'state.json'), info);
  fs.writeFileSync(job(row, 'timeline.jsonl'), [
    { at: at(now - 60 * M), state: 'working' }, { at: at(end), state: 'done' },
    { at: at(now - 3 * M), state: 'working' },
  ].map(entry => JSON.stringify(entry)).join('\n') + '\n{partial');
  return row;
}
const writeHeartbeat = (row, t, event = 'Stop') =>
  write(heartbeatFile(row.sessionId), { sessionId: row.sessionId, event, at: at(t) });
const setFlight = (row, tasks, queued, kinds) => {
  const info = states.get(row.id);
  info.inFlight = inFlight(tasks, queued, kinds);
  write(job(row, 'state.json'), info);
};
const recordEnd = (row, t) => fs.appendFileSync(job(row, 'timeline.jsonl'),
  '\n' + JSON.stringify({ at: at(t), state: 'done' }) + '\n');
function watchTranscript(row) {
  const file = path.join(claudeDir, 'projects', 'fixture', `${row.sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  write(job(row, 'state.json'), { ...states.get(row.id), linkScanPath: file });
  return (t, fields) => fs.appendFileSync(file, JSON.stringify({
    type: 'system', subtype: 'turn_duration', sessionId: row.sessionId, isSidechain: false,
    timestamp: at(t), ...fields,
  }) + '\n');
}
const script = name => fileURLToPath(new URL(`../${name}.mjs`, import.meta.url));
const hookClock = path.join(root, 'hook-clock.mjs');
const invokeHook = (name, input, extra = []) => {
  const result = spawnSync(process.execPath, ['--import', hookClock, ...extra, script(name)], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 10_000,
    // Hook identity tests must not discover the scanner's separate fake jobs.
    env: { PATH: process.env.PATH, HOME: root, RULES_SHARED: shared },
  });
  assert.ifError(result.error);
  return result;
};
const invokeInbox = (input, extra) => invokeHook('worker-inbox-hook', input, extra);

try {
  mock.timers.enable({ apis: ['Date'], now: fixtureTime });
  // This fixture checks hook outcomes, not I/O deadlines. A busy shard must not
  // let a real timer win the 20 ms heartbeat race or expire the inbox scan.
  fs.writeFileSync(hookClock, `import { mock } from 'node:test';
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: ${fixtureTime} });
Object.defineProperty(performance, 'now', { value: () => 0 });`);
  const heartbeatSession = '000000ff-aaab-4ccc-8ddd-000000000000';
  for (const event of ['SessionStart', 'Stop']) {
    const result = invokeInbox({ session_id: heartbeatSession, hook_event_name: event,
      ...(event === 'SessionStart' ? { source: 'resume' } : { stop_hook_active: true }),
      session_title: 'Heartbeat 主对话', cwd: root });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(heartbeatFile(heartbeatSession), 'utf8')),
      { sessionId: heartbeatSession, event, at: at(fixtureTime) });
  }
  assert.deepEqual(fs.readdirSync(path.dirname(heartbeatFile(heartbeatSession))), [`${heartbeatSession}.json`]);
  const workerInput = invokeInbox({ session_id: 'worker-fixture', hook_event_name: 'Stop', session_title: 'Worker', cwd: root });
  assert.equal(workerInput.status, 0, workerInput.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(heartbeatFile('worker-fixture'), 'utf8')),
    { sessionId: 'worker-fixture', event: 'Input', at: at(fixtureTime), identityVerified: false },
    'input activity carries no worker/orchestrator identity conclusion');

  const stalledFs = path.join(root, 'stalled-heartbeat-io.mjs');
  const stalledMarker = path.join(root, 'heartbeat-write-started');
  fs.writeFileSync(stalledFs, `import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { mock } from 'node:test';
const mkdir = fs.mkdir;
fs.mkdir = (dir, ...args) => {
  if (path.basename(dir) !== 'hook-heartbeat') return mkdir(dir, ...args);
  writeFileSync(${JSON.stringify(stalledMarker)}, '');
  // Advance the heartbeat's 20 ms deadline after the hook has armed it.
  queueMicrotask(() => mock.timers.tick(20));
  return new Promise(() => {});
};`);
  const pendingWorker = 'inbox survives heartbeat stall';
  appendEvent({ owner: heartbeatSession, account: 'fixture', name: pendingWorker,
    event: 'finished', runId: pendingWorker });
  // The write never completes, but the virtual deadline lets the hook deliver
  // the inbox notice and exit without waiting for the filesystem.
  const unblocked = invokeInbox({ session_id: heartbeatSession, hook_event_name: 'Stop',
    session_title: 'Heartbeat 主对话', cwd: root }, ['--import', stalledFs]);
  assert.equal(unblocked.status, 0, unblocked.stderr);
  assert.ok(fs.existsSync(stalledMarker), 'heartbeat write reached the stalled filesystem call');
  assert.ok(unblocked.stdout.includes(pendingWorker));

  const dead = agent(1, '全局规则主对话');
  writeHeartbeat(dead, now - 41 * M); // A completed turn is 31 min after the last successful hook.
  const beforeUpgrade = path.join(path.dirname(heartbeatFile(dead.sessionId)), `${ownerKey(dead.sessionId)}.json`);
  fs.renameSync(heartbeatFile(dead.sessionId), beforeUpgrade);
  const overdue = agent(2, 'Roster entry', { queued: 1 });
  writeHeartbeat(overdue, now - 9 * M);
  fs.writeFileSync(path.join(shared, 'orchestrators.txt'), '# fixture\nRoster entry\n');
  const busy = agent(3, 'Busy 主对话', { state: 'working', tasks: 1 });
  writeHeartbeat(busy, now - 41 * M);
  const worker = agent(4, 'Worker ignored');
  const workerWithTitle = agent(5, 'Worker masquerading as 主对话');
  write(path.join(shared, 'worker-context', 'fixture', `${workerWithTitle.sessionId}.json`),
    { thread: workerWithTitle.sessionId, account: 'fixture', owner: dead.sessionId });
  const stalled = agent(6, 'State changed 主对话', { tasks: 1, kinds: ['artifact_watch'] });
  const healthyIdle = agent(7, 'Healthy idle 主对话', { end: now - 85 * M });
  writeHeartbeat(healthyIdle, now - 80 * M); // Activity alone never proves a completed turn.
  const interactive = agent(8, 'Interactive 主对话', { kind: 'interactive' });
  const fallback = agent(9, 'Transcript mtime 主对话');
  const recent = agent(10, 'Recent 主对话');
  recent.startedAt = now - 19 * M;
  const rolloutIdle = agent(11, 'Idle before rollout 主对话', { end: now - 119 * M });
  const watching = { state: 'working', tasks: 1, kinds: ['artifact_watch'], end: now - 30 * M };
  const silent = agent(12, 'Turns without heartbeats 主对话', watching);
  const healthyWatch = agent(22, 'Turns with heartbeats 主对话', watching);
  const silentTurn = watchTranscript(silent), healthyTurn = watchTranscript(healthyWatch);
  silentTurn(now - M);
  writeHeartbeat(fallback, now - 9 * M);
  fs.unlinkSync(job(fallback, 'timeline.jsonl'));
  const transcript = path.join(claudeDir, 'projects', 'fixture', 'test.jsonl');
  write(transcript, { only: 'mtime' });
  fs.utimesSync(transcript, (now - M) / 1000, (now - M) / 1000);
  write(job(fallback, 'state.json'), { ...states.get(fallback.id), linkScanPath: transcript });

  const add = (row, name, event, fields) => appendEvent({ owner: row.sessionId, account: 'fixture', name,
    event, runId: name, ...fields });
  const alreadyAcked = add(overdue, 'Already handled', 'finished');
  deliver(overdue.sessionId, () => {});
  const ackPath = ackFile(overdue.sessionId), priorAck = fs.readFileSync(ackPath);
  assert.ok(priorAck.includes(alreadyAcked.id));
  const rendered = add(overdue, 'Rendered', 'finished');
  add(overdue, 'Failed', 'failed');
  add(overdue, 'Questions', 'question', { questionId: 'q1' });
  add(overdue, 'Questions', 'question', { questionId: 'q2' });
  add(overdue, 'Risk', 'message', { kind: 'risk' });
  add(overdue, 'Scope', 'message', { kind: 'scope' });
  add(overdue, 'Routine', 'message', { kind: 'info' });
  add(overdue, 'Running', 'running');
  add(stalled, 'Late', 'finished');
  add(worker, 'Ignored', 'finished');
  add(workerWithTitle, 'Also ignored', 'finished');

  const respawns = [];
  let untrusted;
  let listings = 0;
  const scan = offset => scanSessionHealth({ claudeDir, clock: () => now + offset, run: async args => {
    if (args[0] === 'agents') {
      assert.deepEqual(args, ['agents', '--json']);
      if (++listings === 3) setFlight(stalled, 2, 0, ['artifact_watch', 'local_bash']);
      return JSON.stringify(agents);
    }
    assert.equal(args[0], 'respawn');
    const target = agents.find(row => row.id === args[1]);
    assert.equal(JSON.parse(fs.readFileSync(wakeRequestFile(target.sessionId))).sessionId, target.sessionId);
    respawns.push(target.id);
    if (target === untrusted) throw Object.assign(Error('respawn exited with status 1'), { stderr: 'Workspace not trusted' });
  } });
  const first = await scan(0);
  const forAgent = (scan, target) => scan.sessions.find(row => row.id === target.id);
  const monitorState = path.join(shared, 'session-health', 'state.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(monitorState, 'utf8')), { monitoringSince: at(now) });
  assert.deepEqual(respawns, [dead.id], 'no bootstrap respawn of idle sessions without a heartbeat');
  assert.equal(forAgent(first, dead).hooksDead, true);
  assert.equal(forAgent(first, dead).project, 'orchestrator');
  assert.equal(forAgent(first, dead).hooksDeadSince, at(now - 41 * M));
  assert.equal(forAgent(first, dead).lastActivity, at(now - 3 * M));
  assert.equal(forAgent(first, dead).lastHeartbeat, at(now - 41 * M));
  assert.equal(forAgent(first, overdue).overdue, 6);
  assert.equal(forAgent(first, overdue).overdueResults, 2);
  assert.equal(forAgent(first, overdue).oldestOverdueResultAt, at(rendered.t));
  assert.deepEqual(forAgent(first, overdue).overdueWorkers, ['Rendered', 'Failed', 'Questions', 'Risk', 'Scope']);
  assert.equal(forAgent(first, overdue).hooksDead, false);
  assert.equal(forAgent(first, busy).hooksDead, true);
  assert.equal(forAgent(first, busy).needsAttention, false);
  assert.equal(forAgent(first, healthyIdle).hooksDead, false);
  assert.equal(forAgent(first, recent).hooksDead, false);
  assert.equal(forAgent(first, rolloutIdle).hooksDead, false);
  assert.equal(forAgent(first, rolloutIdle).hooksDeadSince, null);
  assert.equal(forAgent(first, silent).hooksDead, false);
  writeHeartbeat(recent, now);
  assert.equal(forAgent(first, fallback).lastActivity, at(fs.statSync(transcript).mtimeMs));
  assert.equal(forAgent(first, interactive).busy, true);
  assert.equal(forAgent(first, stalled).busy, true);
  assert.ok(!forAgent(first, worker) && !forAgent(first, workerWithTitle));
  assert.equal(fs.existsSync(ackFile(dead.sessionId)), false);

  const lateStart = agent(13, 'Started after rollout 主对话', { state: 'working', tasks: 1 });
  lateStart.startedAt = now + 5 * M;
  silentTurn(now + 30 * M);
  silentTurn(now + 30 * M + 1, { isSidechain: true });
  silentTurn(now + 30 * M + 1, { sessionId: healthyWatch.sessionId });
  silentTurn(now + 30 * M + 1, { subtype: 'other' });
  const boundary = await scan(30 * M);
  assert.equal(forAgent(boundary, silent).hooksDead, false, 'exactly 30 minutes is not an outage');
  const beforeMainTurn = await scan(30 * M + 1);
  assert.equal(forAgent(beforeMainTurn, silent).hooksDead, false, 'only a completed turn from this conversation counts');
  silentTurn(now + 30 * M + 1);
  healthyTurn(now + 30 * M + 1);
  writeHeartbeat(healthyWatch, now + 30 * M + 1);
  recordEnd(lateStart, now + 30 * M + 1);
  const atDead = await scan(30 * M + 1);
  assert.equal(forAgent(atDead, silent).hooksDead, true);
  assert.equal(forAgent(atDead, silent).hooksDeadSince, at(now));
  assert.equal(forAgent(atDead, silent).busy, true);
  assert.equal(forAgent(atDead, healthyWatch).hooksDead, false);
  assert.equal(forAgent(atDead, healthyWatch).lastHeartbeat, at(now + 30 * M + 1));
  assert.equal(forAgent(atDead, lateStart).hooksDead, false);
  recordEnd(lateStart, now + 35 * M + 1);
  const thirty = await scan(35 * M + 1);
  assert.deepEqual(respawns, [dead.id]);
  assert.equal(forAgent(thirty, rolloutIdle).hooksDead, false, 'no post-rollout completed turn');
  assert.equal(forAgent(thirty, lateStart).hooksDead, true);
  assert.equal(forAgent(thirty, lateStart).hooksDeadSince, at(lateStart.startedAt));
  assert.deepEqual(JSON.parse(fs.readFileSync(monitorState, 'utf8')), { monitoringSince: at(now) });
  assert.equal(forAgent(thirty, busy).needsAttention, true);
  assert.equal(forAgent(thirty, overdue).needsAttention, true);
  assert.ok(forAgent(thirty, overdue).overdueWorkers.includes('Failed'));
  await scan(120 * M - 1);
  assert.deepEqual(respawns, [dead.id], 'cooldown is durable between scans');
  await scan(120 * M);
  assert.deepEqual(respawns, [dead.id, dead.id]);
  const actions = path.join(shared, 'session-health', 'actions.jsonl');
  assert.equal(fs.readFileSync(actions, 'utf8').trim().split('\n').length, 4);
  assert.match(fs.readFileSync(path.join(shared, 'rules-owner-ledger.md'), 'utf8'), /全局规则主对话/);
  assert.deepEqual(fs.readFileSync(ackPath), priorAck, 'health checks never acknowledge rows');

  // Only a targeted resume can consume a fresh request, and a continuation must reach Stop.
  const wake = wakeRequestFile(dead.sessionId);
  write(wake, { sessionId: dead.sessionId, at: at(Date.now() - 11 * M) });
  const hookInput = { session_id: dead.sessionId, hook_event_name: 'SessionStart' };
  const rewake = source => invokeHook('session-health-rewake-hook', { ...hookInput, source });
  assert.equal(rewake('resume').status, 0, 'expired marker');
  write(wake, { sessionId: dead.sessionId, at: at(Date.now()) });
  assert.equal(rewake('startup').status, 0);
  assert.equal(rewake('resume').status, 2);
  assert.equal(rewake('resume').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(wake)).claimed, true, 'claimed generation fences old Stop listeners');
  writeHeartbeat(dead, now + 121 * M, 'SessionStart');
  const resumed = await scan(122 * M);
  assert.equal(forAgent(resumed, dead).recoveryPending, true);
  assert.equal(forAgent(resumed, dead).hooksDead, false);
  writeHeartbeat(dead, now + 123 * M);
  recordEnd(dead, now + 123 * M);
  const recovered = await scan(124 * M);
  assert.equal(forAgent(recovered, dead).recoveryPending, false);
  assert.equal(forAgent(recovered, dead).needsAttention, false);

  const watch = agent(14, 'Artifact watch 主对话', { tasks: 2, queued: 1, kinds: ['artifact_watch'] });
  const cron = agent(15, 'Session cron 主对话', { tasks: 1, kinds: ['session_cron'] });
  writeHeartbeat(watch, now - 41 * M);
  writeHeartbeat(cron, now - 41 * M);
  const unsafe = [
    ['Shell and cron', { tasks: 2, kinds: ['session_cron', 'local_bash'] }],
    ['Shell and watch', { tasks: 2, kinds: ['artifact_watch', 'local_bash'] }],
    ['Agent', { kinds: ['agent'] }],
    ['Monitor', { kinds: ['monitor'] }],
    ['Unknown', { kinds: ['future_kind'] }],
    ['Missing kinds', { kinds: [] }],
    ['Working with watch', { state: 'working', kinds: ['artifact_watch'] }],
  ].map(([name, fields], index) => {
    const row = agent(23 + index, `${name} 主对话`, { tasks: 1, ...fields });
    writeHeartbeat(row, now - 41 * M);
    return row;
  });
  const beforeKinds = respawns.length;
  const kindsScan = await scan(125 * M);
  assert.equal(forAgent(kindsScan, watch).busy, false);
  assert.equal(forAgent(kindsScan, cron).busy, false);
  for (const row of unsafe) {
    assert.equal(forAgent(kindsScan, row).hooksDead, true, row.name);
    assert.equal(forAgent(kindsScan, row).busy, true, row.name);
  }
  assert.deepEqual(respawns.slice(beforeKinds), [watch.id, cron.id]);

  untrusted = agent(30, 'Home cwd 主对话');
  writeHeartbeat(untrusted, now - 41 * M);
  const trustFailure = await scan(126 * M);
  const reason = `needs manual \`claude respawn ${untrusted.id}\` (home cwd not trusted)`;
  const board = path.join(shared, 'board', 'session-health.json');
  assert.equal(forAgent(trustFailure, untrusted).unresolvedSince, at(now + 126 * M));
  const raised = forAgent(JSON.parse(fs.readFileSync(board, 'utf8')), untrusted);
  assert.equal(raised.needsAttention, true);
  assert.equal(raised.manualRespawnReason, reason);
  const result = JSON.parse(fs.readFileSync(actions, 'utf8').trim().split('\n').at(-1));
  assert.equal(result.id, untrusted.id);
  assert.equal(result.action, 'respawn-result');
  assert.equal(result.outcome, 'workspace-not-trusted');
  assert.equal(fs.existsSync(wakeRequestFile(untrusted.sessionId)), false);

  const pastCooldown = await scan(247 * M);
  assert.equal(forAgent(pastCooldown, untrusted).needsAttention, true);
  assert.equal(forAgent(pastCooldown, untrusted).manualRespawnReason, reason);
  assert.deepEqual(respawns.filter(id => id === untrusted.id), [untrusted.id]);
  write(heartbeatFile(untrusted.sessionId), { sessionId: untrusted.sessionId, event: 'Input',
    at: at(now + 248 * M), lastSuccessAt: at(now - 41 * M) });
  const streamingInput = await scan(248.5 * M);
  assert.equal(forAgent(streamingInput, untrusted).hooksDead, false, 'a recent Input proves liveness');
  assert.equal(forAgent(streamingInput, untrusted).lastHookAttempt, at(now + 248 * M));
  assert.equal(forAgent(streamingInput, untrusted).lastHeartbeat, at(now - 41 * M));
  assert.equal(forAgent(streamingInput, untrusted).confirmedRecoveryAt, null, 'Input cannot confirm recovery');
  write(heartbeatFile(untrusted.sessionId), { sessionId: untrusted.sessionId, event: 'identityUnknown',
    at: at(now + 248 * M), identityReason: 'identity-timeout', lastSuccessAt: at(now - 41 * M), lastSuccessEvent: 'Stop' });
  const degraded = forAgent(await scan(248.5 * M), untrusted);
  assert.equal(degraded.hooksDead, false);
  assert.equal(degraded.hookIdentityReason, 'identity-timeout');
  assert.equal(degraded.confirmedRecoveryAt, null);
  writeHeartbeat(untrusted, now + 248 * M);
  const manuallyRecovered = await scan(249 * M);
  assert.equal(forAgent(manuallyRecovered, untrusted).needsAttention, false);
  assert.equal(forAgent(manuallyRecovered, untrusted).manualRespawnReason, null);
  assert.equal(forAgent(manuallyRecovered, untrusted).recoveryPending, false);
  assert.equal(forAgent(manuallyRecovered, untrusted).confirmedRecoveryAt, result.at,
    'a fresh Stop heartbeat confirms the failed trust attempt without respawning again');
  assert.deepEqual(respawns.filter(id => id === untrusted.id), [untrusted.id]);
  // A refused identity and a hook crash both leave arrival evidence but no
  // successful stamp. An untrusted workspace never invokes the hook at all.
  const refused = agent(31, 'Unrecognized inside hook 主对话', { kind: 'interactive' });
  const crashed = agent(32, 'Hook crash 主对话', { kind: 'interactive' });
  const crashModule = path.join(root, 'crash-after-input.mjs');
  fs.writeFileSync(crashModule, `import fs from 'node:fs/promises';
const rename = fs.rename;
fs.rename = async (src, dest) => {
  await rename(src, dest);
  if (dest.includes('/hook-heartbeat/')) process.exit(77);
};`);
  const stop = row => ({ session_id: row.sessionId, hook_event_name: 'Stop', cwd: root });
  writeHeartbeat(refused, now - 41 * M);
  writeHeartbeat(crashed, now - 41 * M);
  const refusedStop = invokeInbox(stop(refused));
  assert.equal(refusedStop.status, 0, refusedStop.stderr);
  assert.equal(refusedStop.stdout, '');
  assert.equal(invokeInbox({ ...stop(crashed), session_title: crashed.name }, ['--import', crashModule]).status, 77);
  for (const row of [refused, crashed]) {
    const heartbeat = JSON.parse(fs.readFileSync(heartbeatFile(row.sessionId), 'utf8'));
    assert.equal(heartbeat.event, 'Input');
    assert.equal(heartbeat.lastSuccessAt, at(now - 41 * M));
  }
  for (const row of [untrusted, refused, crashed]) {
    const result = add(row, 'fixture result', 'finished');
    deliver(row.sessionId, () => {});
    assert.deepEqual((await readWorkerItems({ owner: row.sessionId })).map(item => item.id), [result.dispositionId]);
  }
  const native = agent(33, 'Native Claude worker');
  saveWorkerContext({ owner: refused.sessionId, thread: native.sessionId, account: 'claude', followerCommand: 'claude',
    runId: 'native-fixture', name: native.name, project: 'fixture' });
  const beforeScenarios = respawns.length;
  const attempted = await scan(250 * M);
  for (const row of [refused, crashed]) {
    assert.equal(forAgent(attempted, row).hooksDead, false, 'arrival alone means the hook ran');
    recordEnd(row, now + 250 * M);
  }
  const staleAttempts = await scan(251 * M);
  for (const row of [refused, crashed]) assert.equal(forAgent(staleAttempts, row).hooksDead, true);
  assert.equal(respawns.length, beforeScenarios, 'hook failures do not dispatch another worker');
  for (const row of [untrusted, refused, crashed]) {
    assert.equal(readEvents().filter(event => event.owner === row.sessionId && event.kind === 'hook-health').length, 1);
    assert.equal(readEvents().filter(event => event.owner === row.sessionId && event.event === 'running').length, 0);
  }
  assert.equal((await readWorkerItems({ owner: refused.sessionId })).filter(item => item.thread === native.sessionId).length, 1);
  console.log('PASS hook heartbeat, rollout grace, read-only overdue inbox, guarded respawn, restart-safe kinds, cooldown, busy escalation, trust failure and resume verification');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
