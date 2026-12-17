import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isNightMode, nightEndsAt, userCardDeadline } from '../lib/night-mode.mjs';
import { deferNightItem, recordNightDecision, morningBatch, readNightQueue, pendingNightItems } from '../lib/night-queue.mjs';
import { readCardLog, foldCardLog, summarizeCards, overdueUserCards } from '../board/card-log.mjs';
import { classifyBoardHealth } from '../board/collect.mjs';
import { makeSources } from '../board/sources.mjs';
import { CONTINUATION_POLL_MS, CONTINUATION_NUDGE_MS, continuationIssues, nudgeContinuation, waitForContinuation } from '../lib/continuation.mjs';
import { readBoard, setTask } from '../lib/task-board.mjs';
import { typedBlocker } from '../lib/board-blocker.mjs';
import { statusMismatches } from '../lib/task-status.mjs';
import { clockArgs, FIXTURE_EPOCHS } from './fixtures/fixture-clock.mjs';

const at = Date.parse, iso = time => new Date(time).toISOString();
const night = at('2026-12-09T07:00:00Z'), morning = at('2026-12-09T15:00:00Z');
assert.equal(isNightMode(night - 1), false);
assert.equal(isNightMode(night), true);
assert.equal(isNightMode(morning - 1), true);
assert.equal(isNightMode(morning), false);
assert.equal(nightEndsAt(night), morning);
assert.equal(nightEndsAt(at('2026-03-08T07:00:00Z')), at('2026-03-08T14:00:00Z'));
assert.equal(nightEndsAt(at('2026-11-01T06:00:00Z')), at('2026-11-01T15:00:00Z'));
assert.equal(userCardDeadline(morning - 1), morning);
assert.equal(userCardDeadline(night - 1), night - 1);

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-night-'));
const root = fileURLToPath(new URL('../../', import.meta.url)), shared = path.join(temp, '_shared'), data = path.join(shared, 'board');
process.env.RULES_SHARED = shared;
process.env.ORCH_ROOT = temp;
// Each hook has an explicit logical time. Adding its startup duration can put
// the recorded post at a later time than the next pre, which advances only 1 ms.
const postDelay = path.join(temp, 'post-delay.mjs');
fs.writeFileSync(postDelay, 'await new Promise(resolve => setTimeout(resolve, 200));');
const spawn = (script, args, clock, input, { project = 'vak', imports = [], deadline = '10000' } = {}) => spawnSync(process.execPath, [...clockArgs(clock), ...(input?.hook_event_name === 'PostToolUse' ? ['--import', postDelay] : []), ...imports.flatMap(file => ['--import', file]), path.join(root, script), ...args], {
  env: { PATH: process.env.PATH, HOME: temp, RULES_SHARED: shared, ORCHESTRATOR_PROJECT: project, HOOK_DEADLINE_MS: deadline },
  input: input == null ? undefined : JSON.stringify(input), encoding: 'utf8',
  timeout: 15000,
});
const hook = (input, clock = night) => spawn('scripts/hooks/tool-guard.mjs', [], clock, input);
const card = { session_id: 'fixture-orchestrator', session_title: 'VAK 主对话', hook_event_name: 'PreToolUse', cwd: root,
  tool_name: 'AskUserQuestion', tool_use_id: 'morning-1', tool_input: { questions: [{ question: '现在继续吗？不回复继续停放。',
    options: [{ label: '暂缓（推荐）' }, { label: '另行说明' }] }] } };
try {
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'tool-guard.json'), JSON.stringify({ H4: false }));
  const denied = hook(card);
  assert.equal(denied.status, 2, denied.stderr);
  assert.match(denied.stderr, /recommended|most reasonable|routine/i);
  assert.match(denied.stderr, /defer-night/);
  assert.equal(hook({ ...card, agent_id: 'fixture-worker' }).status, 0);
  assert.equal(hook(card, morning).status, 0);
  const cli = (args, now) => spawn('scripts/user-queue.mjs', args, now);
  assert.equal(cli(['card', 'existing-card'], night).status, 1);
  assert.equal(cli(['add', '--project', 'vak'], night).status, 1);

  const project = 'video-agent';
  setTask(project, 'continued', { state: 'running', next: 'continue the reversible part' }, night);
  const first = deferNightItem({ project: 'vak', task: 'continued', kind: 'prod-capability', question: '确认新的生产能力？' }, night);
  const second = deferNightItem({ project, kind: 'physical-presence', question: '需要到场吗？' }, night + 1);
  const other = deferNightItem({ project: 'lynx-view', kind: 'scope', question: '确认新的范围？' }, night);
  assert.equal(typedBlocker(first.blocker).type, 'night-deferred');
  assert.equal(readBoard(project).tasks[0].state, 'running');
  assert.equal(deferNightItem({ project, kind: 'physical-presence', question: second.title }, night + 2).id, second.id);
  assert.throws(() => deferNightItem({ project, kind: 'routine', question: 'pick a default' }, night));
  assert.throws(() => deferNightItem({ project, kind: 'scope', question: 'new scope' }, morning));
  const decision = recordNightDecision({ project, task: 'continued', what: 'use local fixture', why: 'already available', undo: 'use original fixture' }, night);
  const items = readNightQueue();
  const empty = new Map();
  assert.equal(morningBatch(project, items, empty, morning - 1), null);
  const batch = morningBatch(project, items, empty, morning);
  assert.deepEqual(batch.items.map(row => row.id), [first.id, second.id]);
  assert.doesNotMatch(await nudgeContinuation(project, morning - 1), /AskUserQuestion/);
  assert.match(await nudgeContinuation(project, morning), /ONE Chinese AskUserQuestion card covering all 2/);
  assert.match(await nudgeContinuation(project, morning + CONTINUATION_NUDGE_MS), /ONE Chinese AskUserQuestion card covering all 2/);
  assert.doesNotMatch(await nudgeContinuation(project, morning + 2 * CONTINUATION_NUDGE_MS), /ONE Chinese AskUserQuestion/,
    'morning batch retains the two-per-hour nudge limit');
  const listing = cli(['morning', '--project', 'vak'], morning + 10);
  assert.equal(listing.status, 0, listing.stderr);
  assert.equal(JSON.parse(listing.stdout).decisions[0].id, decision.id);

  const question = `${first.title} ${second.title} 不回复则继续暂缓。${batch.marker}`;
  card.tool_input.questions[0].question = question;
  assert.equal(hook(card, morning + 60).status, 0);
  const post = { ...card, hook_event_name: 'PostToolUse', tool_response: { answers: { [question]: '暂缓（推荐）' } } };
  assert.equal(hook(post, morning + 61).status, 0);
  assert.equal((await readCardLog(data, morning + 61)).cards.size, 1, 'the card is visible at its supplied event time');
  assert.equal(hook(card, morning + 62).status, 2, 'same batch cannot send again after recording');
  const slowStartup = path.join(temp, 'slow-startup.mjs');
  fs.writeFileSync(slowStartup, `import fs from 'node:fs/promises';
await new Promise(resolve => setTimeout(resolve, 1000));
const open = fs.open;
fs.open = async (file, ...args) => {
  if (String(file).endsWith('rules-seen.json')) await new Promise(resolve => setTimeout(resolve, 1000));
  return open(file, ...args);
};`);
  const delayed = spawn('scripts/hooks/tool-guard.mjs', [], morning + 62, card, { imports: [slowStartup], deadline: '' });
  assert.equal(delayed.status, 2, delayed.error?.message ?? 'delayed startup and card module I/O must retain the block decision');
  assert.match(delayed.stderr, /already sent/);
  const overrun = spawn('scripts/hooks/tool-guard.mjs', [], morning + 62, card, { imports: [slowStartup], deadline: '25' });
  assert.equal(overrun.status, 0, overrun.error?.message ?? 'genuine guard overruns still fail open');
  assert.equal(overrun.stderr, '');
  assert.equal(hook(post, morning + 63).status, 0, 'duplicate post is harmless');
  const { cards } = await readCardLog(data, morning + 1000);
  assert.equal(cards.size, 1);
  assert.deepEqual(pendingNightItems(items, cards, morning + 1000).map(row => row.id), [other.id]);
  assert.equal(morningBatch(project, items, cards, morning + 1000), null);
  assert.equal(morningBatch('lynx-view', items, cards, morning + 1000).items.length, 1);
  const lynx = morningBatch('lynx-view', items, cards, morning + 1000);
  const lynxCard = { ...card, session_title: 'Lynx Game 主对话', tool_use_id: 'morning-2', tool_input: { questions: [{
    question: `确认新的范围？默认继续暂缓。${lynx.marker}`, options: card.tool_input.questions[0].options }] } };
  // Bind the fixture to a different owner project, as the installed hook does.
  const lynxTime = morning + 2000;
  const lynxInput = { ...lynxCard, hook_event_name: 'PostToolUse', tool_response: { answers: {} } };
  assert.equal(spawn('scripts/hooks/tool-guard.mjs', [], lynxTime, lynxInput, { project: 'lynx' }).status, 0);
  assert.equal(summarizeCards(await readCardLog(data, lynxTime + 1000), lynxTime + 1000).open[0].project, 'lynx-view');
  const source = makeSources({ data, now: morning - 1 }).cards;
  assert.equal((await source()).nightDeferred.length, 3);

  const waiting = { id: 'wait', state: 'waiting-user', blocker: 'user:approval', auto: { workers: [] } };
  const runnable = { id: 'unrelated', state: 'queued', next: 'start' };
  assert.deepEqual(continuationIssues({ project, tasks: [waiting, runnable] }, { now: night }).map(issue => issue.task), ['unrelated']);
  assert.ok(continuationIssues({ project, tasks: [waiting] }, { now: morning })[0].items.length);
  const mismatches = now => statusMismatches({ board: { tasks: [waiting] }, live: [], queue: [], now });
  assert.deepEqual(mismatches(night), []);
  assert.equal(mismatches(morning)[0].kind, 'waiting-without-question');
  const snapshot = foldCardLog([{ id: 'day-card', event: 'asked', project, at: iso(night - 1), defaultAt: iso(night + 1) }], night);
  const active = summarizeCards({ cards: snapshot }, night).open;
  assert.equal(active[0].deadlinePaused, true);
  assert.equal(active[0].defaultAt, iso(morning));
  assert.deepEqual(overdueUserCards({ cards: snapshot }, morning - 1), []);
  assert.equal(overdueUserCards({ cards: snapshot }, morning)[0].id, 'day-card');
  const health = { cards: active, continuation: [{ project, waitingUserUncarded: 1 }], sessionHealth: [{ project, title: 'VAK 主对话' }] };
  assert.equal(classifyBoardHealth(health, night).health.level, 'ok');
  assert.equal(classifyBoardHealth(health, morning).health.level, 'warn');

  let clock = morning - 1000;
  assert.deepEqual(await waitForContinuation({ clock: () => clock, queueTick: async () => Infinity,
    check: async () => { assert.equal(clock, morning); return 'morning'; }, sleep: async ms => { clock += ms; } }), { reason: 'morning' });
  const variant = process.env.SUITE_FIXTURE_CLOCK;
  if (variant) {
    assert.ok(Object.hasOwn(FIXTURE_EPOCHS, variant));
    const probe = { ...card, tool_use_id: 'matrix-card', tool_input: { questions: [{ ...card.tool_input.questions[0],
      question: '现在继续验证吗？不回复则继续暂缓。' }] } };
    const result = hook(probe, FIXTURE_EPOCHS[variant]);
    assert.equal(result.status, variant === 'night' ? 2 : 0, result.stderr);
    if (variant === 'night') assert.match(result.stderr, /defer-night/);
    console.log(`PASS fixture-clock ${variant} card guard`);
  }
  console.log('PASS night boundaries and DST, card guard, typed deferrals, per-project morning batch, unchanged independent work, and card health');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
