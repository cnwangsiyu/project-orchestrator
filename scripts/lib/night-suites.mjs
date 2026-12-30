import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { suiteRegistry } from './suite-registry.mjs';
import { readBoard, setTask } from './task-board.mjs';
import { atomicJson, readJson } from './task-storage.mjs';

const GROUP = 3, KEEP_RUNS = 14, INFRA_TRIES = 3;
export const nightStore = shared => path.join(shared, 'night-suites');
const stamp = time => { const d = new Date(time), two = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`; };

export function deadlineAt(text, now = Date.now()) {
  const [, hour, minute] = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text) ?? [];
  if (!hour) throw Error('--until needs a local HH:MM');
  return new Date(now).setHours(Number(hour), Number(minute), 0, 0);
}

// The marked suites, longest first, so that a group holds suites of similar length.
export function nightNames(kit, registry = suiteRegistry(kit)) {
  const durations = readJson(path.join(kit, 'scripts/test/suite-durations.json'), {});
  return registry.filter(suite => suite.alsoNightlyOn === 'mini2' && !suite.partOf).map(suite => suite.name)
    .sort((a, b) => (durations[b] ?? 0) - (durations[a] ?? 0));
}

// Why mini2 is not free for this low-priority run, or null. A run that already
// holds a lease gives way only to somebody who waits.
export function mini2Busy(kit, { holding = false, res = process.env.SUITE_RES_BIN || path.join(kit, 'scripts/res/res') } = {}) {
  const read = spawnSync(res, ['status', 'mini2', '--json'], { encoding: 'utf8', timeout: 60_000 });
  let row; try { row = JSON.parse(read.stdout); } catch { return holding ? null : 'its status is unavailable'; }
  if (row.queued > 0) return 'others wait for it';
  if (holding) return null;
  if (row.held > 0 || row.pending > 0) return 'others use it';
  return row.reason === 'open' ? null : `it is closed (${row.reason})`;
}

// One call of the normal runner. It stops, and cleans up, when somebody else waits for mini2.
export async function runGroup({ kit, names, dir, attempt, busy, pollMs = 20_000 }) {
  const report = path.join(dir, `results-${attempt}.json`), log = path.join(dir, `run-${attempt}.log`);
  const out = fs.openSync(log, 'w', 0o600);
  const child = spawn(process.execPath, [path.join(kit, 'scripts/test/run-all.mjs'), '--on', 'mini2', '--files', names.join(','),
    '--parallel', String(GROUP), '--report', report], { cwd: kit, stdio: ['ignore', out, out],
    env: { ...process.env, SUITE_MINI2_ADMISSION_TIMEOUT_MS: '0' } });
  fs.closeSync(out);
  let gaveWay = false;
  const watch = setInterval(() => { if (!gaveWay && busy()) { gaveWay = true; child.kill('SIGTERM'); } }, pollMs);
  const exit = await new Promise(resolve => { child.once('error', () => resolve(null)); child.once('close', resolve); });
  clearInterval(watch);
  const rows = readJson(report, {}).results ?? [];
  return { rows, log, exit, gaveWay: gaveWay && rows.length < names.length };
}

// One open task for the rules owner. A later night adds only suites that it does not name yet.
export function recordFailure({ store, failed, log, project = 'orchestrator', now = Date.now() }) {
  const file = path.join(store, 'open.json'), known = readJson(file, null);
  const open = known && readBoard(project).tasks.find(task => task.id === known.task && !['done', 'cancelled'].includes(task.state));
  const fresh = open ? failed.filter(name => !known.suites.includes(name)) : failed;
  if (!fresh.length) return null;
  const suites = open ? [...known.suites, ...fresh] : failed;
  const note = `${stamp(now).slice(0, 10)}: ${fresh.join(', ')} failed on mini2; log: ${log}`;
  const task = setTask(project, open?.id ?? `mini2-night-suites-${stamp(now)}`, open
    ? { note: [open.note, note].filter(Boolean).join(' | ') }
    : { title: `Night run on mini2: ${suites.length} suite(s) that pass on devboxes failed on a Mac`, state: 'queued',
      next: `Read ${log}`, note });
  atomicJson(file, { task: task.id, suites });
  return task.id;
}

export async function runNight({ store, until, names, busy, run, now = Date.now, pause = sleep, pauseMs = 60_000, record = recordFailure }) {
  const dir = path.join(store, stamp(now()));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const queue = [], failed = new Map(), passed = [];
  for (let at = 0; at < names.length; at += GROUP) queue.push({ names: names.slice(at, at + GROUP), infra: 0 });
  let reason, attempt = 0, gaveWay = 0;
  const lost = [];
  while (queue.length && now() < until) {
    reason = busy();
    if (reason) { await pause(pauseMs); continue; }
    const group = queue[0], result = await run(group.names, dir, ++attempt);
    const done = result.rows.filter(row => row.pass || row.status !== 'INFRA RETRYABLE' && row.status !== 'NOT RUN');
    for (const row of done) if (row.pass) passed.push(row.file); else failed.set(row.file, result.log);
    group.names = group.names.filter(name => !done.some(row => row.file === name));
    if (!group.names.length) { queue.shift(); continue; }
    if (result.gaveWay) { gaveWay++; reason = 'others wait for it'; }
    else if (!result.rows.length) {
      // The runner itself broke: no verdict and nobody to give way to.
      for (const name of group.names) failed.set(name, result.log);
      queue.shift(); continue;
    } else {
      reason = result.rows.find(row => row.reason)?.reason ?? 'no verified result';
      if (reason !== 'resource-busy' && ++group.infra >= INFRA_TRIES) { lost.push(...queue.shift().names); continue; }
    }
    await pause(pauseMs);
  }
  const skipped = [...lost, ...queue.flatMap(group => group.names)];
  const note = [skipped.length ? `skipped ${skipped.join(', ')}: mini2 was not free or gave no result (${reason ?? 'started too late'})` : '',
    gaveWay ? `gave way ${gaveWay} time(s)` : ''].filter(Boolean).join('; ');
  const state = failed.size ? 'failed' : skipped.length ? 'skipped' : 'passed';
  const summary = { state, note, passed, failed: Object.fromEntries(failed), skipped, endedAt: new Date(now()).toISOString(), dir };
  atomicJson(path.join(dir, 'summary.json'), summary);
  if (failed.size) {
    const [log] = failed.values();
    const task = record({ store, failed: [...failed.keys()], log, now: now() });
    if (task) atomicJson(path.join(dir, 'summary.json'), { ...summary, task });
  }
  const runs = fs.readdirSync(store).filter(name => /^\d{4}-\d\d-\d\d-\d{6}$/.test(name)).sort();
  for (const old of runs.slice(0, -KEEP_RUNS)) fs.rmSync(path.join(store, old), { recursive: true, force: true });
  return summary;
}
