#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// The night run with a fixture runner, a fixture res and a fixture board. No mini2 and no live state.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'night-suites-')));
const root = path.join(home, 'orch'), shared = path.join(root, '_shared');
Object.assign(process.env, { HOME: home, ORCH_ROOT: root, RULES_SHARED: shared });
fs.mkdirSync(path.join(root, 'orchestrator'), { recursive: true }); fs.mkdirSync(shared, { recursive: true });
const { deadlineAt, mini2Busy, nightNames, nightStore, runGroup, runNight } = await import('../lib/night-suites.mjs');
const { readBoard, setTask } = await import('../lib/task-board.mjs');
const { suiteRegistry, suitePlacements } = await import('../lib/suite-registry.mjs');
const store = nightStore(shared), names = ['a', 'b', 'c', 'd'].map(name => `${name}-scenarios.mjs`);
const tasks = () => readBoard('orchestrator').tasks.filter(task => task.id.startsWith('mini2-night-suites-'));
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
let clock = Date.parse('2027-01-02T11:07:00Z');
const day = 24 * 3_600_000;
const night = async (verdict, { busy = () => null, hours = 3 } = {}) => {
  const calls = [], started = clock;
  const result = await runNight({ store, names, until: clock + hours * 3_600_000, now: () => clock, busy,
    pause: async ms => { clock += ms; },
    run: async (group, dir, attempt) => {
      calls.push(group); clock += 60_000;
      const log = path.join(dir, `run-${attempt}.log`);
      return { log, exit: 0, gaveWay: false, rows: [], ...verdict(group, attempt) };
    } });
  clock = started + day;
  return { ...result, calls };
};
const rows = (group, failing = []) => ({ rows: group.map(file => ({ file, pass: !failing.includes(file) })) });

try {
  // The marker decides which suites run; a gate still runs each of them on a devbox.
  const marked = nightNames(kit);
  assert.equal(marked.length, 10);
  for (const name of marked) assert.equal(suitePlacements[name].place, 'devbox', name);
  assert.deepEqual(nightNames(kit, [...suiteRegistry(kit), { name: 'later-scenarios.mjs', alsoNightlyOn: 'mini2' }]).filter(name => !marked.includes(name)),
    ['later-scenarios.mjs'], 'one word gives a suite the same net');
  assert.ok(!marked.some(name => name.includes(':part-')), 'a suite runs whole on a Mac');

  // All pass: nothing for anybody to read.
  let result = await night(group => rows(group));
  assert.deepEqual([result.state, result.note, result.calls.map(group => group.length)], ['passed', '', [3, 1]]);
  assert.deepEqual(tasks(), []);

  // A failure: one task with the log, whatever the number of suites.
  result = await night(group => rows(group, ['a-scenarios.mjs', 'd-scenarios.mjs']));
  assert.equal(result.state, 'failed');
  assert.equal(tasks().length, 1);
  const [task] = tasks(), written = JSON.stringify(task);
  assert.equal(task.state, 'queued');
  for (const part of ['a-scenarios.mjs', 'd-scenarios.mjs', path.join(result.dir, 'run-1.log')]) assert.ok(written.includes(part), part);

  // The same failure on the next night changes nothing; another suite joins the same task once.
  await night(group => rows(group, ['a-scenarios.mjs']));
  assert.deepEqual(tasks(), [task]);
  for (let count = 0; count < 2; count++) await night(group => rows(group, ['a-scenarios.mjs', 'b-scenarios.mjs']));
  assert.equal(tasks().length, 1);
  assert.equal(tasks()[0].note.match(/b-scenarios\.mjs/g).length, 1);
  assert.ok(tasks()[0].note.startsWith(task.note), 'the first note stays');
  // After the task is done, a new failure is news again.
  setTask('orchestrator', task.id, { state: 'done', note: 'fixed' });
  await night(group => rows(group, ['a-scenarios.mjs']));
  assert.deepEqual(tasks().map(row => row.state), ['done', 'queued']);
  setTask('orchestrator', tasks()[1].id, { state: 'done', note: 'fixed' });

  // Busy until the deadline: skipped with a note, no task and no run.
  result = await night(group => rows(group), { busy: () => 'others use it' });
  assert.deepEqual([result.state, result.calls.length, result.skipped], ['skipped', 0, names]);
  assert.match(json(path.join(result.dir, 'summary.json')).note, /skipped a-scenarios.*mini2 was not free.*others use it/);
  // Free later in the night: it still runs.
  let polls = 0;
  result = await night(group => rows(group), { busy: () => ++polls < 5 ? 'others use it' : null });
  assert.equal(result.state, 'passed');
  // It gives way in the middle, and repeats only what has no result yet.
  result = await night((group, attempt) => attempt === 1 ? { rows: [{ file: names[0], pass: true }], gaveWay: true } : rows(group));
  assert.deepEqual([result.state, result.note, result.calls[1]], ['passed', 'gave way 1 time(s)', names.slice(1, 3)]);
  // A lost link is not a failed suite. A runner without any result is a fault to report.
  result = await night(group => ({ rows: group.map(file => ({ file, pass: false, status: 'INFRA RETRYABLE', reason: 'host-unreachable' })) }));
  assert.deepEqual([result.state, result.calls.length], ['skipped', 6]);
  assert.equal(tasks().length, 2);
  result = await night(() => ({ rows: [], exit: 2 }));
  assert.equal(result.state, 'failed'); assert.equal(tasks().length, 3);
  // Five skipped nights in a row: one task with the reasons. A complete run starts the count again.
  for (const open of tasks().filter(row => row.state !== 'done')) setTask('orchestrator', open.id, { state: 'done' });
  const closed = tasks().length, skip = (count, reason) => Array.from({ length: count }).reduce(previous =>
    previous.then(() => night(group => rows(group), { busy: () => reason })), Promise.resolve());
  await night(group => rows(group));
  await skip(4, 'others use it');
  assert.equal(tasks().length, closed, 'four nights are only notes');
  await night(group => rows(group));
  await skip(4, 'others use it');
  assert.equal(tasks().length, closed, 'a complete run resets the count');
  // A partly skipped night is not a complete run.
  await night(group => group.length === 3 ? rows(group) : { rows: group.map(file => ({ file, pass: false, status: 'INFRA RETRYABLE', reason: 'host-unreachable' })) });
  assert.equal(tasks().length, closed + 1);
  const missed = tasks().at(-1);
  assert.equal(missed.state, 'queued'); assert.match(missed.title, /5 nights in a row/);
  assert.equal(missed.note.match(/others use it/g).length, 4); assert.match(missed.note, /host-unreachable/);
  await skip(6, 'others wait for it');
  assert.deepEqual(tasks().at(-1), missed, 'no second task and no new note while it is open');
  await night(group => rows(group, ['a-scenarios.mjs']));
  assert.equal(tasks().length, closed + 1); assert.match(tasks().at(-1).note, /a-scenarios\.mjs failed/, 'a failed suite joins the same task');
  setTask('orchestrator', missed.id, { state: 'done' });
  await skip(4, 'others use it');
  assert.equal(tasks().length, closed + 1);
  await skip(1, 'others use it');
  assert.equal(tasks().length, closed + 2, 'a new row after the task is done');
  console.log('PASS silent, one task, repeated, busy, giving way, lost link and broken runner');

  // Status of mini2, from a fixture res.
  const status = path.join(home, 'status.json'), res = path.join(home, 'res');
  fs.writeFileSync(res, `#!/bin/sh\ncat "${status}"\n`, { mode: 0o755 });
  const busy = (row, options) => { fs.writeFileSync(status, JSON.stringify(row)); return mini2Busy(kit, { res, ...options }); };
  const free = { held: 0, pending: 0, queued: 0, reason: 'open' };
  assert.equal(busy(free), null);
  for (const row of [{ held: 1 }, { pending: 1 }, { queued: 1 }, { reason: 'load5' }]) assert.ok(busy({ ...free, ...row }), JSON.stringify(row));
  assert.equal(busy({ ...free, held: 1 }, { holding: true }), null, 'its own lease');
  assert.ok(busy({ ...free, held: 1, queued: 1 }, { holding: true }));
  fs.writeFileSync(status, ''); assert.ok(mini2Busy(kit, { res }), 'unknown is not free');

  // The real call of the runner, and its stop when somebody waits.
  const fake = path.join(home, 'kit'); fs.mkdirSync(path.join(fake, 'scripts/test'), { recursive: true });
  fs.writeFileSync(path.join(fake, 'scripts/test/run-all.mjs'), `import fs from 'node:fs';
const at = name => process.argv[process.argv.indexOf(name) + 1];
if (at('--on') !== 'mini2' || process.env.SUITE_MINI2_ADMISSION_TIMEOUT_MS !== '0') process.exit(9);
if (process.env.FIXTURE_HANG) { process.on('SIGTERM', () => process.exit(143)); setInterval(() => {}, 1000); }
else fs.writeFileSync(at('--report'), JSON.stringify({ results: at('--files').split(',').map(file => ({ file, pass: true })) }));
`);
  const dir = path.join(home, 'group'); fs.mkdirSync(dir);
  let group = await runGroup({ kit: fake, names, dir, attempt: 1, busy: () => null });
  assert.deepEqual([group.rows.length, group.gaveWay, group.exit], [4, false, 0]);
  process.env.FIXTURE_HANG = '1';
  group = await runGroup({ kit: fake, names, dir, attempt: 2, busy: () => 'others wait for it', pollMs: 300 });
  assert.deepEqual([group.rows, group.gaveWay], [[], true]);

  // The command: a passed deadline skips with a note and needs no mini2.
  assert.throws(() => deadlineAt('6am'));
  const early = spawnSync(process.execPath, [path.join(kit, 'scripts/night-suites.mjs'), 'run', '--until', '00:00'],
    { encoding: 'utf8', env: { ...process.env, SUITE_RES_BIN: res } });
  assert.equal(early.status, 0, early.stderr); assert.match(early.stdout, /night-suites: skipped; .*started too late/);
  assert.match(fs.readFileSync(path.join(kit, 'scripts/nightly-review.sh'), 'utf8'), /== auto \]\]; then node "[^"]*\/night-suites\.mjs" start \|\| true; fi\nexec node/);
  assert.ok(fs.readdirSync(store).filter(name => /^\d{4}-/.test(name)).length <= 15, 'old runs are removed');
  console.log('PASS mini2 status, runner call, stop for a waiter and the command');
} finally { fs.rmSync(home, { recursive: true, force: true }); }
