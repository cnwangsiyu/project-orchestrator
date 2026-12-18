#!/usr/bin/env node
import { isMain } from './lib/is-main.mjs';
import { boardTaskId } from './lib/board-projects.mjs';
import { parseOptions, oneLine } from './lib/task-storage.mjs';
import { resolveProject, setTask, linkTask, removeTask, archiveTasks, refreshBoard, visibleBoard, readBoard, boardProjects } from './lib/task-board.mjs';
import { BLOCKER_FORMS, invalidBoardBlocker } from './lib/board-blocker.mjs';
import { reconcileBoard } from './lib/board-reconcile.mjs';
import { requestBoardRefresh } from './lib/board-refresh.mjs';

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log('usage: board.mjs set <task> [--project p] [--title] [--state queued|running|blocked|waiting-user|review|done|parked|cancelled] [--next] [--blocker] [--deps a,b] [--deadline ISO] [--note] [--reask-hours N] [--ready-pool POOL] [--commit SHA] [--landing-priority | --normal-landing]\n       board.mjs show [--project p] [--task t] [--json]\n       board.mjs lint [--project p] [--json]\n       board.mjs link <task> --thread <id> [--account a] [--project p]\n       board.mjs remove <task> [--force] [--project p]\n       board.mjs archive --done-older-than <days> [--project p]\n       board.mjs refresh [--project p] [--thread t]\n       board.mjs reconcile\nOrchestrators write state/next/blocker; worker facts are filled automatically. See references/task-board.md.'); return 0; }
  const { opts, pos } = parseOptions(argv, { values: ['project', 'task', 'title', 'state', 'next', 'blocker', 'deps', 'deadline', 'note',
    'done-older-than', 'thread', 'account', 'reask-hours', 'ready-pool', 'commit'], booleans: ['json', 'force', 'background', 'landing-priority', 'normal-landing'] });
  const [cmd, id, ...extra] = pos;
  if (extra.length || !['set', 'show', 'archive', 'link', 'remove', 'refresh', 'lint', 'reconcile'].includes(cmd)) throw Error('usage: board.mjs set|show|archive|link|remove|refresh|lint|reconcile [task] [--project p]');
  if (cmd === 'reconcile') {
    if (id || Object.keys(opts).length) throw Error('reconcile takes no arguments');
    console.log(JSON.stringify(await reconcileBoard()));
    return;
  }
  if (cmd === 'lint') {
    if (id) throw Error('usage: board.mjs lint [--project p] [--json]');
    const projects = opts.project ? [resolveProject(opts.project)] : boardProjects();
    const violations = projects.flatMap(project => visibleBoard(readBoard(project)).tasks.filter(invalidBoardBlocker)
      .map(task => ({ project, task: task.id, state: task.state })));
    if (opts.json) console.log(JSON.stringify(violations));
    else if (!violations.length) console.log('no invalid typed blockers');
    else for (const row of violations) console.log(`${row.project}/${row.task} (${row.state}): expected ${BLOCKER_FORMS}`);
    return violations.length ? 1 : 0;
  }
  const project = resolveProject(opts.project);
  if (cmd === 'set') {
    if (!id) throw Error('set needs a task');
    const fields = Object.fromEntries(['title', 'state', 'next', 'blocker', 'deadline', 'note', 'commit'].filter(key => opts[key] !== undefined).map(key => [key, opts[key]]));
    if (opts['reask-hours', 'ready-pool'] !== undefined) fields.reaskHours = Number(opts['reask-hours', 'ready-pool']);
    if (opts['landing-priority'] && opts['normal-landing']) throw Error('choose --landing-priority or --normal-landing');
    if (opts['landing-priority'] || opts['normal-landing']) fields.landingPriority = Boolean(opts['landing-priority']);
    if (opts.deps !== undefined) fields.deps = opts.deps ? opts.deps.split(',').map(dep => dep.trim()) : [];
    console.log(JSON.stringify(setTask(project, id, fields))); return;
  }
  if (cmd === 'link') {
    if (!id || !opts.thread) throw Error('link needs a task and --thread');
    linkTask(project, id, opts.thread, opts.account);
    requestBoardRefresh({ project });
    console.log(`linked ${id} to ${opts.thread}`); return;
  }
  if (cmd === 'remove') {
    if (!id) throw Error('remove needs a task');
    console.log(JSON.stringify((await removeTask(project, id, { force: opts.force })).id)); return;
  }
  if (id) throw Error(`${cmd} takes no positional task; use --task`);
  if (cmd === 'archive') {
    if (opts['done-older-than'] === undefined || !opts['done-older-than'].trim()) throw Error('archive needs --done-older-than');
    console.log(JSON.stringify(archiveTasks(project, Number(opts['done-older-than'])).map(task => task.id))); return;
  }
  const board = visibleBoard(await refreshBoard(project, { thread: opts.thread, account: opts.account, nonBlocking: opts.background }));
  if (cmd === 'refresh') return;
  const tasks = opts.task ? board.tasks.filter(task => task.id === boardTaskId(project, opts.task)) : board.tasks;
  if (opts.json) console.log(JSON.stringify({ ...board, tasks }, null, 2));
  else {
    console.log(`${project}: ${tasks.length} task(s)`);
    for (const task of tasks) {
      console.log(`${task.id}\t${task.state}\t${oneLine(task.title, 100)}${task.next ? `\tnext: ${oneLine(task.next)}` : ''}${task.blocker ? `\tblocker: ${oneLine(task.blocker)}` : ''}`);
      for (const worker of task.auto.workers) console.log(`  ${worker.name}: ${worker.state} ${worker.account}/${worker.model ?? '?'} ${worker.effort ?? '?'} thread=${worker.followerCommand === 'exec' ? 'exec' : worker.thread ?? '-'} owner=${worker.owner ?? '?'} started=${worker.startedAt} ${worker.currentStep}`);
    }
  }
}
if (isMain(import.meta.url)) main().then(code => { if (code) process.exitCode = code; }).catch(error => { console.error(`board: ${error.message}`); process.exitCode = 1; });
