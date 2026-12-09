import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { overLeaseAlert, treeFrame, simBootAlertSuppressed } from '../mini2-run.mjs';
import { continuationIssues } from '../lib/continuation.mjs';
import { refreshBoard } from '../lib/task-board.mjs';
import { appendWorkerAlert, deliver, hookEventLine, inbox, readEvents, workerRunStates } from '../lib/worker-events.mjs';

const row = { runId: 'run', cores: 2, at: 100, cpuPercent: 500, load1: 8, processCount: 9, simulatorCount: 0,
  unknown: 1, warning: { at: 100, cpuPercent: 500, seconds: 30 } };
const frame = value => '[mini2-tree] ' + JSON.stringify(value);
assert.deepEqual(treeFrame(frame({ ...row, argv: ['not-evidence'] }), 'run', 2), row);
assert.equal(treeFrame(frame(row), 'other', 2), null);
assert.equal(treeFrame(frame(row), 'run', 3), null);
assert.equal(treeFrame(frame({ ...row, load1: '8' }), 'run', 2), null);
assert.equal(treeFrame(frame({ ...row, warning: { ...row.warning, seconds: 29 } }), 'run', 2).warning, null);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mini2-owner-alert-'));
const originalShared = process.env.RULES_SHARED, originalRoot = process.env.ORCH_ROOT;
Object.assign(process.env, { RULES_SHARED: path.join(tmp, '_shared'), ORCH_ROOT: tmp });
try {
  const owner = '36f5a9fd-1a0a-49b7-8baa-165a6cba0995';
  const lease = { alertOwner: owner, slot: 'mini2-exec-1', project: 'fixture-project', task: 'T123', weights: [2, 1, 8] };
  const priced={...lease,simBoot:{schema:1,kind:'warm',reserveCores:10,startedAt:100,settledAt:null}};
  assert.equal(overLeaseAlert('boot-run',priced,{at:399,cpuPercent:800,seconds:30}),null);
  assert.equal(simBootAlertSuppressed(priced,{at:459,seconds:30}),true);
  assert.equal(simBootAlertSuppressed(priced,{at:460,seconds:30}),false);
  assert.equal(readEvents().length,0);
  const id = overLeaseAlert('fixture-run', lease, row.warning);
  assert.equal(overLeaseAlert('fixture-run', lease, row.warning), id);
  let events = readEvents();
  assert.equal(events.length, 1);
  assert.deepEqual(events.map(({ runId, project, task, event, wake, name, thread }) =>
    ({ runId, project, task, event, wake, name, thread })),
  [{ runId: 'fixture-run', project: 'fixture-project', task: 'T123', event: 'owner-alert', wake: true,
    name: undefined, thread: undefined }]);
  assert.equal(workerRunStates(events).size, 0);
  assert.equal(inbox(events, owner).pending[0].id, id);
  const observed = [];
  deliver(owner, rows => observed.push(...rows.map(hookEventLine)));
  assert.equal(observed.length, 1);
  assert.match(observed[0], /^owner alert \[mini2-over-lease\]: mini2-exec-1 run fixture-run \(fixture-project\/T123\)/);
  // Existing legacy alert notes must not seed the removed stray task again.
  appendWorkerAlert({ runId: 'legacy-run', owner, project: lease.project, event: 'message',
    account: 'monitor', name: 'mini2-run', kind: 'risk', wake: true, text: 'legacy warning' }, 'mini2-over-lease:legacy-run');
  events = readEvents();
  const board = await refreshBoard(lease.project, { facts: { launches: [], events, live: { threads: [], unresolved: [] } } });
  assert.deepEqual(board.tasks, []);
  assert.deepEqual(continuationIssues(board), []);
} finally {
  for (const [name, value] of Object.entries({ RULES_SHARED: originalShared, ORCH_ROOT: originalRoot })) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

// This subset is portable. Kernel identity, cable and sandbox acceptance remain in mini2-scenarios.
const result = spawnSync('python3', ['-B', '-m', 'unittest', 'discover', '-s', 'scripts/res/test', '-p', 'test_mini2_*.py'],
  { stdio: 'inherit' });
if (result.error) throw result.error;
assert.equal(result.status, 0);
