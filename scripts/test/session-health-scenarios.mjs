#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanSessionHealth } from '../session-health.mjs';
import { heartbeatFile } from '../lib/hook-heartbeat.mjs';
import { ackFile, appendEvent, deliver } from '../lib/worker-events.mjs';
import { wakeRequestFile } from '../lib/session-health-paths.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-health-'));
const shared = path.join(root, 'shared'), claudeDir = path.join(root, 'claude');
process.env.RULES_SHARED = shared;
const M = 60_000, now = Date.now() + 30 * M;
const at = t => new Date(t).toISOString();
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
};
const job = (agent, file) => path.join(claudeDir, 'jobs', agent.id, file);
const agents = [], states = new Map();
const inFlight = (tasks, queued = 0) => ({ tasks, queued });
function agent(n, name, { state = 'done', tasks = 0, queued = 0, kind = 'background', end = now - 10 * M } = {}) {
  const id = String(n).padStart(8, '0'), sessionId = `${id}-aaab-4ccc-8ddd-000000000000`;
  const row = { id, sessionId, name, kind, pid: n + 1000, startedAt: now - 120 * M,
    state, status: state === 'working' ? 'busy' : 'idle' };
  const info = { name, sessionId, state, inFlight: inFlight(tasks, queued) };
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
const setFlight = (row, tasks, queued = 0) => {
  const info = states.get(row.id);
  info.inFlight = inFlight(tasks, queued);
  write(job(row, 'state.json'), info);
};
const script = name => fileURLToPath(new URL(`../${name}.mjs`, import.meta.url));
const invokeHook = (name, input, extra = []) => spawnSync(process.execPath, [...extra, script(name)], {
  input: JSON.stringify(input), encoding: 'utf8', timeout: 2000,
});

try {
  // Give the real hook functional fixture time even on a contended suite shard.
  const functionalClock = path.join(root, 'clock.mjs');
  fs.writeFileSync(functionalClock, `const timer = globalThis.setTimeout;
globalThis.setTimeout = (f, ms, ...args) => timer(f, ms === 220 || ms === 20 ? 1000 : ms, ...args);`);
  const heartbeatSession = '000000ff-aaab-4ccc-8ddd-000000000000';
  for (const event of ['SessionStart', 'Stop']) {
    const result = invokeHook('worker-inbox-hook', { session_id: heartbeatSession, hook_event_name: event,
      ...(event === 'SessionStart' ? { source: 'resume' } : { stop_hook_active: true }),
      session_title: 'Heartbeat 主对话', cwd: root }, ['--import', functionalClock]);
    assert.equal(result.status, 0, result.stderr);
    const { at: stamp, ...value } = JSON.parse(fs.readFileSync(heartbeatFile(heartbeatSession), 'utf8'));
    assert.ok(Number.isFinite(Date.parse(stamp)));
    assert.deepEqual(value, { sessionId: heartbeatSession, event });
  }
  assert.deepEqual(fs.readdirSync(path.dirname(heartbeatFile(heartbeatSession))), [path.basename(heartbeatFile(heartbeatSession))]);
  invokeHook('worker-inbox-hook', { session_id: 'worker-fixture', hook_event_name: 'Stop', session_title: 'Worker', cwd: root });
  assert.ok(!fs.existsSync(heartbeatFile('worker-fixture')));

  const stalledFs = path.join(root, 'stalled-heartbeat-io.mjs');
  fs.writeFileSync(stalledFs, `import fs from 'node:fs/promises';
const mkdir = fs.mkdir, timer = globalThis.setTimeout;
globalThis.setTimeout = (f, ms, ...args) => timer(f, ms === 220 ? 750 : ms, ...args);
fs.mkdir = (dir, ...args) => dir.endsWith('/hook-heartbeat')
  ? new Promise(() => { setInterval(() => {}, 10000); }) : mkdir(dir, ...args);`);
  const pendingWorker = 'inbox survives heartbeat stall';
  appendEvent({ owner: heartbeatSession, account: 'fixture', name: pendingWorker,
    event: 'finished', runId: pendingWorker });
  const unblocked = invokeHook('worker-inbox-hook', { session_id: heartbeatSession, hook_event_name: 'Stop',
    session_title: 'Heartbeat 主对话', cwd: root }, ['--import', stalledFs]);
  assert.equal(unblocked.status, 0, unblocked.error?.message);
  assert.ok(unblocked.stdout.includes(pendingWorker));

  const dead = agent(1, '全局规则主对话');
  writeHeartbeat(dead, now - 30 * M); // The most recent completed turn is 20 min after its last heartbeat.
  const overdue = agent(2, 'Roster entry', { queued: 1 });
  writeHeartbeat(overdue, now - 9 * M);
  fs.writeFileSync(path.join(shared, 'orchestrators.txt'), '# fixture\nRoster entry\n');
  const busy = agent(3, 'Busy 主对话', { state: 'working', tasks: 1 });
  const worker = agent(4, 'Worker ignored');
  const workerWithTitle = agent(5, 'Worker masquerading as 主对话');
  write(path.join(shared, 'worker-context', 'fixture', `${workerWithTitle.sessionId}.json`),
    { thread: workerWithTitle.sessionId, account: 'fixture', owner: dead.sessionId });
  const stalled = agent(6, 'State changed 主对话');
  const healthyIdle = agent(7, 'Healthy idle 主对话', { end: now - 85 * M });
  writeHeartbeat(healthyIdle, now - 80 * M); // Activity alone never proves a completed turn.
  const interactive = agent(8, 'Interactive 主对话', { kind: 'interactive' });
  const fallback = agent(9, 'Transcript mtime 主对话');
  const recent = agent(10, 'Recent 主对话');
  recent.startedAt = now - 19 * M;
  const quiet = agent(11, 'Quiet but live 主对话', { tasks: 1, end: now - 119 * M });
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
  add(overdue, 'Rendered', 'finished');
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
  let listings = 0;
  const scan = offset => scanSessionHealth({ claudeDir, clock: () => now + offset, run: async args => {
    if (args[0] === 'agents') {
      assert.deepEqual(args, ['agents', '--json']);
      if (++listings === 3) setFlight(stalled, 1); // Work appeared during the pre-respawn recheck.
      return JSON.stringify(agents);
    }
    assert.equal(args[0], 'respawn');
    const target = agents.find(row => row.id === args[1]);
    assert.equal(JSON.parse(fs.readFileSync(wakeRequestFile(target.sessionId))).sessionId, target.sessionId);
    respawns.push(target.id);
  } });
  const first = await scan(0);
  const forAgent = (scan, target) => scan.sessions.find(row => row.id === target.id);
  assert.deepEqual(respawns, [dead.id]);
  assert.equal(forAgent(first, dead).hooksDead, true);
  assert.equal(forAgent(first, dead).lastActivity, at(now - 3 * M));
  assert.equal(forAgent(first, dead).lastHeartbeat, at(now - 30 * M));
  assert.equal(forAgent(first, overdue).overdue, 6);
  assert.deepEqual(forAgent(first, overdue).overdueWorkers, ['Rendered', 'Failed', 'Questions', 'Risk', 'Scope']);
  assert.equal(forAgent(first, overdue).hooksDead, false);
  assert.equal(forAgent(first, busy).hooksDead, true);
  assert.equal(forAgent(first, busy).needsAttention, false);
  assert.equal(forAgent(first, healthyIdle).hooksDead, false);
  assert.equal(forAgent(first, recent).hooksDead, false);
  assert.equal(forAgent(first, quiet).hooksDead, true);
  writeHeartbeat(recent, now);
  assert.equal(forAgent(first, fallback).lastActivity, at(fs.statSync(transcript).mtimeMs));
  assert.equal(forAgent(first, interactive).busy, true);
  assert.equal(forAgent(first, stalled).busy, true);
  assert.ok(!forAgent(first, worker) && !forAgent(first, workerWithTitle));
  assert.equal(fs.existsSync(ackFile(dead.sessionId)), false);

  const thirty = await scan(30 * M);
  assert.deepEqual(respawns, [dead.id]);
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
  fs.appendFileSync(job(dead, 'timeline.jsonl'), '\n' + JSON.stringify({ at: at(now + 123 * M), state: 'done' }) + '\n');
  const recovered = await scan(124 * M);
  assert.equal(forAgent(recovered, dead).recoveryPending, false);
  assert.equal(forAgent(recovered, dead).needsAttention, false);
  console.log('PASS hook heartbeat, read-only overdue inbox, guarded respawn, cooldown, busy escalation and resume verification');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
