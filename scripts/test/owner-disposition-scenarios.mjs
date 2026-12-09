import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appendEvent, appendTalkback, answerQuestion, deliver, lifecycle, readEvents } from '../lib/worker-events.mjs';
import { readWorkerItems } from '../lib/worker-disposition.mjs';
import { nudgeContinuation, readContinuation, continuationCounts } from '../lib/continuation.mjs';
import { boardFile, readBoard, setTask } from '../lib/task-board.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-disposition-'));
process.env.RULES_SHARED = path.join(tmp, '_shared');
const owner = 'ee016094-27f3-48e2-b45d-3d96f8493b4a', project = 'fixture', task = 'T1';
const meta = { account: 'fixture', owner, project, task, thread: 'thread-1' };
const run = (script, ...args) => spawnSync(process.execPath, [`scripts/${script}.mjs`, ...args], { encoding: 'utf8' });

try {
  const clock = Date.now;
  Date.now = () => clock() - 3 * 60 * 60_000;
  const worker = lifecycle({ ...meta, turn: 'turn-1', name: 'aged-result' });
  try { worker.result('finished', { settled: true }); worker.end(0); }
  finally { Date.now = clock; }
  const old = (await readWorkerItems({ owner }))[0];
  const replay = appendEvent({ ...meta, turn: 'turn-1', runId: 'reattached', event: 'finished', name: 'replayed-result' });
  assert.equal(replay.dispositionId, old.id);
  appendEvent({ ...meta, turn: 'turn-2', event: 'needs-user', name: 'newer-result' });
  const question = appendTalkback(meta, { type: 'question', id: 'question-1', text: 'Proceed?', timeoutMin: 20, expiresAt: clock() + 20_000 });
  appendTalkback(meta, { type: 'question', id: question.questionId });
  assert.throws(() => deliver(owner, () => { throw Error('output interrupted'); }), /output interrupted/);
  deliver(owner, () => {});
  answerQuestion({ ...meta, questionId: question.questionId, text: 'Proceed' });
  setTask(project, task, { state: 'done' });

  const pending = await readWorkerItems({ owner });
  assert.deepEqual(pending.map(row => row.event), ['finished', 'needs-user', 'question']);
  assert.equal(continuationCounts(await readContinuation(project)).resultsUnprocessed, 3);
  const reminder = await nudgeContinuation(null, clock(), { owner });
  assert.match(reminder, /aged-result .*\(>2h\)/);
  assert.ok(reminder.indexOf('aged-result') < reminder.indexOf('newer-result'));
  assert.equal(await nudgeContinuation(null, clock(), { owner }), '', 'bounded Stop nudge');
  const listing = run('codex-worker', 'mine', '--owner', owner);
  assert.equal(listing.status, 0, listing.stderr);
  assert.ok(listing.stdout.indexOf('aged-result') < listing.stdout.indexOf('newer-result'));
  assert.doesNotMatch(listing.stdout, /replayed-result/);
  assert.equal(run('codex-worker', 'dispose', old.id, '--owner', 'other', '--as', 'cancelled').status, 2);
  assert.notEqual(run('codex-worker', 'dispose', old.id, '--owner', owner, '--as', 'parked').status, 0);
  const dispose = () => run('codex-worker', 'dispose', old.id, '--owner', owner, '--as', 'landed', '--sha', 'abc1234');
  assert.equal(dispose().status, 0);
  assert.equal(dispose().status, 0, 'repeat of the same explicit decision is idempotent');
  appendEvent({ ...meta, turn: 'turn-1', event: 'finished', name: 'late-follow' });
  assert.equal((await readWorkerItems({ owner })).length, 2, 'replay never reopens a disposed item');
  assert.equal(readEvents().filter(row => row.event === 'running').length, 1, 'delivery and disposition do not dispatch');

  for (const state of ['blocked', 'review', 'parked']) {
    const rejection = run('board', 'set', task, '--project', project, '--state', state, '--blocker', 'free text');
    assert.notEqual(rejection.status, 0);
    assert.match(rejection.stderr, /dep:<task-id>, external:<reason>, user:<decision>, resource:/);
    assert.equal(readBoard(project).tasks[0].state, 'done');
  }
  const legacy = readBoard(project);
  legacy.tasks[0].state = 'blocked'; legacy.tasks[0].blocker = 'free text';
  fs.writeFileSync(boardFile(project), JSON.stringify(legacy));
  setTask(project, 'independent', { state: 'running' });
  const lint = run('board', 'lint', '--project', project, '--json');
  assert.equal(lint.status, 1);
  assert.deepEqual(JSON.parse(lint.stdout), [{ project, task, state: 'blocked' }]);
  setTask(project, task, { blocker: 'resource:available test device' });
  assert.equal(run('board', 'lint', '--project', project).status, 0);
  console.log('PASS worker disposition survives missed delivery, board edits, replay, and talkback answers; typed blocker lint is non-blocking');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
