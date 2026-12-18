import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendEvent, appendTalkback, answerQuestion, compactWorkerEvents, deliver, lifecycle, readEvents, readAck, inbox, auditWorkerEvents, readEventHistory } from '../lib/worker-events.mjs';
import { recordWorkerItem, readWorkerItems } from '../lib/worker-disposition.mjs';
import { nudgeContinuation, readContinuation, continuationCounts } from '../lib/continuation.mjs';
import { archiveTasks, boardFile, linkTask, readBoard, setTask } from '../lib/task-board.mjs';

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
  appendEvent({ ...meta, task: 'T2', turn: 'turn-2', event: 'needs-user', name: 'newer-result' });
  const question = appendTalkback({ ...meta, runId: 'asking-worker' }, { type: 'question', id: 'question-1', text: 'Proceed?', timeoutMin: 20, expiresAt: clock() + 20_000 });
  appendTalkback(meta, { type: 'question', id: question.questionId });
  assert.throws(() => deliver(owner, () => { throw Error('output interrupted'); }), /output interrupted/);
  deliver(owner, () => {});
  compactWorkerEvents();
  assert.equal(answerQuestion({ ...meta, questionId: question.questionId, text: 'Proceed' })?.text, 'Proceed',
    'delivered active asks remain answerable after normal event rotation');
  setTask(project, task, { state: 'done', note: 'Output verified and follow-up complete' });

  const pending = await readWorkerItems({ owner });
  assert.deepEqual(pending.map(row => row.event), ['finished', 'needs-user']);
  assert.equal(continuationCounts(await readContinuation(project)).resultsUnprocessed, 2);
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
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const dispose = () => run('codex-worker', 'dispose', old.id, '--owner', owner, '--as', 'landed', '--sha', commit.slice(0, 8));
  assert.match(run('codex-worker', 'dispose', old.id, '--owner', owner, '--as', 'landed', '--sha', 'not-a-commit').stderr, /Git commit ID/);
  const disposed = dispose();
  assert.equal(disposed.status, 0, disposed.stderr);
  assert.equal(JSON.parse(disposed.stdout).disposition.sha, commit);
  assert.equal(dispose().status, 0, 'repeat of the same explicit decision is idempotent');
  appendEvent({ ...meta, turn: 'turn-1', event: 'finished', name: 'late-follow' });
  assert.equal((await readWorkerItems({ owner })).length, 1, 'replay never reopens a disposed item');
  assert.ok(readEvents().filter(row => row.event === 'running').length <= 1, 'delivery and disposition do not dispatch');

  // Native background completion already delivered the artifact, but no inbox hook ran.
  const consumer = '8e016094-27f3-48e2-b45d-3d96f8493b4a';
  const owned = { ...meta, owner: consumer };
  const unrelated = appendEvent({ ...owned, runId: 'note', event: 'message', kind: 'info', text: 'unread' });
  const outFile = path.join(tmp, 'native-result.md'); fs.writeFileSync(outFile, 'Fixture result\n');
  Date.now = () => clock() - 5 * 60_000;
  let result;
  try { result = appendEvent({ ...owned, runId: 'native-first', event: 'finished', turn: 'native', outFile }); }
  finally { Date.now = clock; }
  const duplicate = appendEvent({ ...owned, runId: 'native-replay', event: 'finished', turn: 'native', outFile });
  const consumed = () => run('codex-worker', 'dispose', result.dispositionId, '--owner', consumer, '--as', 'parked', '--reason', 'result consumed');
  assert.equal(inbox(readEvents(), consumer, readAck(consumer)).pending.length, 3);
  assert.notEqual(run('codex-worker', 'dispose', result.dispositionId, '--owner', owner, '--as', 'cancelled').status, 0);
  assert.equal(readAck(consumer).noteAcks, undefined);
  assert.equal(fs.readFileSync(outFile, 'utf8'), 'Fixture result\n');
  assert.equal(consumed().status, 0);
  const receipt = readAck(consumer);
  assert.equal(receipt.highWater, 0, 'targeted ACK does not sweep older notices');
  assert.deepEqual(inbox(readEvents(), consumer, receipt).pending.map(r => r.id), [unrelated.id, duplicate.id]);
  assert.equal(consumed().status, 0);
  assert.deepEqual(readAck(consumer).noteAcks, receipt.noteAcks);
  compactWorkerEvents();
  const archived = readEventHistory().find(r => r.id === result.id);
  assert.equal(archived.ackAt, receipt.noteAcks[result.id]);
  const timing = auditWorkerEvents([archived])[0];
  assert.equal(timing.latencyUnknown, 0);
  assert.ok(timing.finishToAckMs.p90 >= 5 * 60_000 && timing.finishToAckMs.p90 < 30 * 60_000);
  console.log('PASS native result disposition promptly ACKs only the exact notice and retains its timestamp');

  const base = { ...meta, task: 'retry', name: 'retry', t: 100 };
  const provisional = recordWorkerItem({ ...base, event: 'failed', runId: 'pre-thread', thread: null });
  const failed = recordWorkerItem({ ...base, event: 'failed', runId: 'first', t: 101 });
  const peer = recordWorkerItem({ ...base, event: 'finished', name: 'parallel-seat', thread: 'peer', runId: 'peer', t: 102 });
  const retry = recordWorkerItem({ ...base, event: 'finished', thread: 'relaunched', runId: 'retry', startedAt: 103, t: 104 });
  const q1 = recordWorkerItem({ ...base, event: 'question', thread: 'relaunched', questionId: 'one', t: 105 });
  const q2 = recordWorkerItem({ ...base, event: 'question', thread: 'relaunched', questionId: 'two', t: 106 });
  const rows = new Map((await readWorkerItems({ owner, includeDisposed: true })).map(row => [row.id, row]));
  assert.equal(rows.get(provisional).disposition.as, 'superseded');
  assert.equal(rows.get(failed).disposition.by, retry);
  assert.equal(rows.get(q1).disposition.by, q2);
  assert.equal(rows.get(peer).disposition, undefined, 'parallel results are independent');
  const otherOwner = recordWorkerItem({ ...base, owner: 'different', event: 'finished', runId: 'other-owner' });
  const bulkArgs = ['--owner', owner, '--project', project, '--task', 'retry', '--as', 'parked', '--reason', 'later'];
  assert.match(run('codex-worker', 'dispose', ...bulkArgs, '--next', 'Run the retry build').stderr, /linked board task/);
  assert.equal(readBoard(project).tasks.some(row => row.id === 'retry'), false, 'no task is created for an unlinked result');
  setTask(project, 'retry', { state: 'parked', blocker: 'external:deferred' });
  assert.match(run('codex-worker', 'dispose', ...bulkArgs).stderr, /reason in its board note/);
  assert.ok((await readWorkerItems({ owner })).some(row => row.id === peer), 'bulk refusal leaves all items pending');
  setTask(project, 'retry', { note: 'Deferred until the next test cycle' });
  const bulk = run('codex-worker', 'dispose', ...bulkArgs);
  assert.equal(bulk.status, 0, bulk.stderr);
  assert.deepEqual(JSON.parse(bulk.stdout).map(row => row.id), [peer, retry, q2]);
  assert.equal((await readWorkerItems({ owner: 'different' }))[0].id, otherOwner);

  // T451: the worker finished publishing, but the owner still has to dispatch a test build.
  const blocker = 'external:owner review and disposition', next = 'Dispatch a host build to verify the WebView render path';
  setTask(project, 'T451', { state: 'review', blocker, note: 'Effect published' });
  linkTask(project, 'T451', 't451-worker', meta.account);
  const t451Owner = '1e016094-27f3-48e2-b45d-3d96f8493b4a';
  const t451 = appendEvent({ ...meta, owner: t451Owner, task: 'old-launch-name', thread: 't451-worker', turn: 't451-turn',
    runId: 't451-run', event: 'finished' });
  const park = (...args) => run('codex-worker', 'dispose', t451.dispositionId, '--owner', t451Owner, '--as', 'parked', '--reason', 'Build still needed', ...args);
  const boardRow = () => readBoard(project).tasks.find(row => row.id === 'T451');
  assert.match(park().stderr, /requires --next .* or .* already done\/parked/);
  assert.match(park('--next', '  ').stderr, /non-empty next step/);
  assert.match(park('--next').stderr, /non-empty next step/);
  assert.ok((await readWorkerItems({ owner: t451Owner })).some(row => row.id === t451.dispositionId));
  assert.ok(inbox(readEvents(), t451Owner, readAck(t451Owner)).pending.some(row => row.id === t451.id));
  assert.equal(boardRow().next, '');
  const saved = park('--next', next);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(JSON.parse(saved.stdout).disposition.next, next);
  assert.deepEqual([boardRow().state, boardRow().blocker, boardRow().next, boardRow().note], ['review', blocker, next, 'Effect published']);
  assert.equal((await readWorkerItems({ owner: t451Owner })).length, 0);
  assert.ok(!inbox(readEvents(), t451Owner, readAck(t451Owner)).pending.some(row => row.id === t451.id));
  setTask(project, 'T451', { next: 'Collect render output from the dispatched host build' });
  assert.equal(park('--next', next).status, 0, 'replaying the receipt does not overwrite new board actions');
  assert.match(boardRow().next, /Collect render output/);

  const archiveProject = 'archive-fixture';
  setTask(archiveProject, task, { state: 'done', note: 'Result accepted' }, clock() - 1_000);
  assert.equal(archiveTasks(archiveProject, 0).length, 1);
  const archivedResult = recordWorkerItem({ ...meta, project: archiveProject, event: 'finished', turn: 'archived-turn', t: clock() });
  const parkedArchived = run('codex-worker', 'dispose', archivedResult, '--owner', owner, '--as', 'parked', '--reason', 'Already complete');
  assert.equal(parkedArchived.status, 0, parkedArchived.stderr);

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
  console.log('PASS worker disposition survives missed delivery, board edits and replay, and reconciles answered and superseded items; typed blocker lint is non-blocking');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
