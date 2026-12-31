import { recordReadyTransitions, READY_POOLS } from './task-readiness.mjs';
import { BOARD_VERSION, boardFile, readBoard } from './task-board-reader.mjs';
import { canonicalProject, projectRenameInProgress } from './project-aliases.mjs';
import { boardTaskId, canonicalBoardProject, nightlyReviewTask, readBoardAliases, retiredBoardProject, sameBoardProject } from './board-projects.mjs';
import { archiveFile, persistBoardImports, readBoardSnapshot } from './board-state.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { isOwnerAlert, processWorker, readEvents, workerKey } from './worker-events.mjs';
import { rolloutReadPath } from './rollout-redaction.mjs';
import { acquireLock } from './shared-file.mjs';
import { OWNER_VERIFY_BLOCKER, typedBlocker, validateBoardBlocker, workerBlocker } from './board-blocker.mjs';
import { orchRoot, sharedDir, publicId, iso, timeOf, oneLine, maskSecrets, readJson, readText,
  jsonLines, atomicJson, appendLogLocked } from './task-storage.mjs';

export { archiveFile, boardFile, BOARD_VERSION, readBoard };
export const TASK_STATES = ['queued', 'running', 'blocked', 'waiting-user', 'review', 'done', 'parked', 'cancelled'];
const writeBoard = (file, board, previous, now = Date.now(), { shared, root } = {}) => {
  recordReadyTransitions(board, previous, now, readBoardSnapshot(board.project, { file, shared, root, withArchive: true }).archive);
  const before = new Map(previous.tasks.map(task => [task.id, task]));
  for (const task of board.tasks) {
    const prior = before.get(task.id);
    if (!task.aliasOf && (task.state !== prior?.state || task.blocker !== prior?.blocker)) validateBoardBlocker(board.project, task);
  }
  // Alias-only deployment must not change the on-disk board header on an
  // ordinary write; old long-running readers still open this directory.
  const spelling = readJson(file, null)?.project ?? board.project;
  atomicJson(file, { ...board, project: spelling });
};
export const visibleBoard = board => ({ ...board, tasks: board.tasks.filter(task => !task.aliasOf) });
// Check before and after acquiring the project's normal lock. The rename
// publishes the marker first, then refuses any board lock in either spelling.
const acquireBoardLock = (project, file, suffix, options) => {
  const { shared, root } = options;
  const createParent = options.createParent ?? !fs.existsSync(path.dirname(file));
  if (projectRenameInProgress(project, shared) || createParent && file !== boardFile(project, { shared, root })) return null;
  let release;
  try { release = acquireLock(file + suffix, { ...options, createParent }); }
  catch (error) { if (!createParent && error.code === 'ENOENT') return null; throw error; }
  if (!release) return null;
  try {
    if (!projectRenameInProgress(project, shared) && file === boardFile(project, { shared, root })) return release;
  } catch (error) { release(); throw error; }
  release();
  return null;
};
export const mutateBoard = (project, fn, options = { timeoutMs: 1800, retryMs: 20 }) => {
  const { shared, root = orchRoot(shared), now } = options;
  const aliases = readBoardAliases(shared);
  project = aliases.resolve(project);
  if (aliases.isRetired(project)) throw Error(`retired board project: ${project}`);
  if (projectRenameInProgress(project, shared)) throw Error(`project rename in progress: ${project}`);
  const file = boardFile(project, { shared, root }), release = acquireBoardLock(project, file, '', { ...options, shared, root });
  if (!release) throw Error(projectRenameInProgress(project, shared) ? `project rename in progress: ${project}` : `lock busy: ${file}.lock`);
  try {
    if (!persistBoardImports(project, file, { shared, root })) throw Error(`legacy board lock busy: ${project}`);
    const { board } = readBoardSnapshot(project, { file, shared, root }), before = JSON.stringify(board);
    const result = fn(board);
    if (JSON.stringify(board) !== before) { board.updatedAt = iso(Date.now()); writeBoard(file, board, JSON.parse(before), now, { shared, root }); }
    return result ?? board;
  } finally { release(); }
};
// Unlike normal board mutations, reconciliation never imports aliases or creates
// tasks. The callback runs under the normal board lock.
export function normalizeBoardStates(project, { shared, root, now }, normalize, beforeWrite) {
  const aliases = readBoardAliases(shared);
  if (aliases.isRetired(project)) return [];
  const file = boardFile(project, { shared, root });
  if (!fs.existsSync(file)) return [];
  const release = acquireBoardLock(project, file, '', { shared, root, createParent: false, timeoutMs: 0, ownerPid: true });
  if (!release) return null;
  try {
    const board = readJson(file, null);
    if (!board) return [];
    if (board.schemaVersion !== BOARD_VERSION || !aliases.same(board.project, project) || !Array.isArray(board.tasks))
      throw Error('invalid reconciliation board');
    const changes = normalize(board);
    for (const change of changes) {
      const task = board.tasks.find(row => row.id === change.task && !row.aliasOf);
      Object.assign(task, change.after, { stateSource: 'reconciler', stateUpdatedAt: iso(now), updatedAt: iso(now) });
      if (change.note !== undefined) task.note = change.note;
      if (change.clearQueueWait) { delete task.queueWait; delete task.userWaitSince; }
      validateBoardBlocker(project, task);
    }
    if (changes.length) {
      beforeWrite(changes);
      atomicJson(file, { ...board, updatedAt: iso(now) });
    }
    return changes;
  } finally { release(); }
}
const authored = task => Boolean(task.orchestratorUpdatedAt);
const canonicalTask = (board, id) => {
  const seen = new Set();
  let task = board.tasks.find(row => row.id === id);
  while (task?.aliasOf) {
    if (seen.has(task.id)) throw Error('cyclic task alias');
    seen.add(task.id);
    task = board.tasks.find(row => row.id === task.aliasOf);
    if (!task) throw Error('missing alias target');
  }
  return task;
};
const newTask = (id, title = id, now = Date.now()) => ({ id: publicId(id, 'task'), title: oneLine(title, 500), state: 'queued',
  next: '', blocker: '', deps: [], deadline: null, note: '', updatedAt: iso(now), orchestratorUpdatedAt: null,
  stateUpdatedAt: null, stateSource: null, auto: { workers: [], updatedAt: null } });
const ensureTask = (board, id, title, now) => {
  let task = board.tasks.find(row => row.id === id);
  if (!task) { task = newTask(id, title, now); board.tasks.push(task); }
  return task;
};
export const setTask = (project, id, fields, now = Date.now()) => {
  id = boardTaskId(project, publicId(id, 'task'));
  const allowed = ['title', 'state', 'next', 'blocker', 'deps', 'deadline', 'note', 'reaskHours', 'readyPool', 'landingPriority', 'commit'];
  for (const key of Object.keys(fields)) if (!allowed.includes(key)) throw Error(`not an orchestrator field: ${key}`);
  if (fields.commit !== undefined && !/^(?:[a-f0-9]{7,64})?$/i.test(fields.commit)) throw Error('invalid commit SHA');
  if (fields.landingPriority !== undefined && typeof fields.landingPriority !== 'boolean') throw Error('invalid landing priority');
  if (fields.readyPool !== undefined && fields.readyPool !== '' && !READY_POOLS.includes(fields.readyPool)) throw Error('invalid ready pool');
  if (fields.reaskHours !== undefined && (!Number.isFinite(fields.reaskHours) || fields.reaskHours <= 0)) throw Error('re-ask interval needs positive hours');
  if (fields.state !== undefined && !TASK_STATES.includes(fields.state)) throw Error('invalid task state');
  if (fields.deps !== undefined && (!Array.isArray(fields.deps) || fields.deps.some(dep => { publicId(dep, 'dependency'); return dep === id; }))) throw Error('invalid dependencies');
  if (fields.deadline && (!/^\d{4}-\d\d-\d\dT/.test(fields.deadline) || !Number.isFinite(Date.parse(fields.deadline)))) throw Error('deadline needs an ISO timestamp');
  return mutateBoard(project, board => {
    const alias = board.tasks.find(row => row.id === id);
    if (alias?.aliasOf) throw Error(`${id} is an alias; use board.mjs set ${canonicalTask(board, id).id} instead`);
    const task = ensureTask(board, id);
    const isUser = row => typedBlocker(row.blocker, { legacy: true })?.type === 'user';
    const wasWaiting = task.state === 'waiting-user' || isUser(task);
    const priorWait = task.userWaitSince ?? task.stateUpdatedAt ?? task.orchestratorUpdatedAt ?? task.updatedAt;
    for (const [key, value] of Object.entries(fields)) task[key] = typeof value === 'string' ? maskSecrets(value) : value;
    if (fields.landingPriority !== undefined) task.landingPriority = fields.landingPriority;
    if (fields.state !== undefined || fields.blocker !== undefined) validateBoardBlocker(project, task);
    if (task.state === 'waiting-user' || isUser(task))
      task.userWaitSince = wasWaiting ? priorWait : iso(now);
    task.orchestratorUpdatedAt = task.updatedAt = iso(now);
    if (fields.state !== undefined) {
      task.stateUpdatedAt = iso(now); task.stateSource = 'orchestrator';
      if (fields.state !== 'waiting-user') delete task.queueWait;
    }
    if (task.state !== 'waiting-user' && !isUser(task)) delete task.userWaitSince;
    return task;
  }, { timeoutMs: 1800, retryMs: 20, now });
};
export const linkTask = (project, id, thread, account, forced) => {
  id = boardTaskId(project, publicId(id, 'task')); publicId(thread, 'thread'); if (account) publicId(account, 'account');
  return mutateBoard(project, board => {
    const task = canonicalTask(board, id) ?? ensureTask(board, id);
    const moved = [];
    // A manual link supersedes inferred names, and a thread cannot belong to two rows.
    for (const row of board.tasks) {
      const matches = worker => worker.thread === thread && (!account || !worker.account || worker.account === account);
      const workers = row.auto.workers.filter(matches);
      const linked = row.links?.some(matches);
      row.links = (row.links ?? []).filter(link => link.thread !== thread || account && link.account && link.account !== account);
      if (row !== task) {
        task.auto.workers.push(...workers);
        row.auto.workers = row.auto.workers.filter(worker => !matches(worker));
        if ((workers.length || linked) && !row.auto.workers.length && !row.links.length) moved.push(row);
      }
    }
    for (const row of moved) {
      if (authored(row)) row.aliasOf = task.id;
      else board.tasks = board.tasks.filter(other => other !== row);
    }
    for (const row of board.tasks) if (moved.some(source => source.id === row.aliasOf)) row.aliasOf = task.id;
    task.auto.workers = [...new Map(task.auto.workers.map(worker => [workerKey(worker), worker])).values()];
    task.auto.updatedAt = task.auto.workers.length ? iso(Math.max(...task.auto.workers.map(worker => timeOf(worker.updatedAt)))) : null;
    task.links.push({ thread, ...(account ? { account } : {}), ...(forced && { forced }) });
    task.orchestratorUpdatedAt = task.updatedAt = iso(Date.now());
    return task;
  });
};
// A Claude session can be linked by its full id or by the first 8 characters of it.
const sameThread = (first, second, account) => first === second || (!account || account === 'claude')
  && [[first, second], [second, first]].some(([short, full]) => /^[0-9a-f]{8}$/i.test(short) && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(full) && full.startsWith(short));
// Removes one link and the worker facts that only it held on the task. The task state stays as it is.
export const unlinkTask = (project, id, thread, account) => {
  id = boardTaskId(project, publicId(id, 'task')); publicId(thread, 'thread'); if (account) publicId(account, 'account');
  const find = board => {
    const task = canonicalTask(board, id);
    const links = (task?.links ?? []).filter(link => (!account || !link.account || link.account === account) && sameThread(link.thread, thread, link.account));
    if (!links.length) throw Error(`no link from ${id} to ${thread}${account ? ` (${account})` : ''} in ${project}; nothing changed`);
    if (new Set(links.map(link => link.thread).filter(value => value.length > 8)).size > 1) throw Error(`${thread} matches more than one link on ${id}; pass the full id`);
    return { task, links };
  };
  find(readBoard(project)); // An unknown link must not write anything, not even a new board.
  return mutateBoard(project, board => {
    const { task, links } = find(board);
    const holds = (link, worker) => Boolean(worker.thread) && (!link.account || !worker.account || link.account === worker.account)
      && (link.thread === worker.thread || worker.account === 'claude' && sameThread(link.thread, worker.thread));
    task.links = task.links.filter(link => !links.includes(link));
    task.auto.workers = task.auto.workers.filter(worker => !links.some(link => holds(link, worker)) || task.links.some(link => holds(link, worker)));
    task.auto.updatedAt = task.auto.workers.length ? iso(Math.max(...task.auto.workers.map(worker => timeOf(worker.updatedAt)))) : null;
    task.orchestratorUpdatedAt = task.updatedAt = iso(Date.now());
    return { task: task.id, links };
  });
};
// Called before writing the disposition receipt. A missing link must never create a board task.
export function requireParkedFollowUp(project, id, workers, { next, shared = sharedDir(), now = Date.now() } = {}) {
  const missing = '--as parked requires --next "<concrete next step>" on the linked board task, or a linked task already done/parked with a reason in its board note';
  const aliases = readBoardAliases(shared), root = orchRoot(shared);
  if (!project || !id || !fs.existsSync(path.dirname(boardFile(project, { shared, root })))) throw Error(missing);
  id = boardTaskId(project, id, aliases);
  const closedWithReason = task => ['done', 'parked'].includes(task?.state) && task.note?.trim();
  return mutateBoard(project, board => {
    const named = canonicalTask(board, id);
    const linked = new Set(workers.map(worker => board.tasks.find(task => !task.aliasOf && worker.thread &&
      task.links?.some(link => link.thread === worker.thread && (!link.account || link.account === worker.account))) ?? named));
    if (linked.size > 1) throw Error('--as parked spans multiple linked board tasks; dispose each item separately');
    const [task] = linked;
    if (next && task) {
      if (task.next !== next) {
        task.next = next;
        task.orchestratorUpdatedAt = task.updatedAt = iso(now);
      }
      return;
    }
    if (!next && closedWithReason(task)) return;
    if (!next && !task) {
      const { archive } = readBoardSnapshot(project, { shared, root, withArchive: true });
      const archived = archive.findLast(row => boardTaskId(project, row.task?.id, aliases) === id);
      if (archived?.action !== 'remove' && closedWithReason(archived?.task)) return;
    }
    throw Error(missing);
  }, { shared, root, now, timeoutMs: 1800, retryMs: 20, createParent: false });
}

export const removeTask = async (project, id, { force = false, facts, now = Date.now() } = {}) => {
  id = boardTaskId(project, publicId(id, 'task'));
  facts ??= await workerFacts();
  return mutateBoard(project, board => {
    const task = board.tasks.find(row => row.id === id);
    if (!task) throw Error(`no task: ${id}`);
    if (!authored(task)) throw Error('remove requires an orchestrator-owned row (use set first)');
    const attached = worker => task.auto.workers.some(row => workerKey(row) === workerKey(worker)
      || row.runId && row.runId === worker.runId) || task.links?.some(link => link.thread === worker.thread && (!link.account || link.account === worker.account));
    const latest = new Map();
    for (const event of [...facts.events].sort((a, b) => a.t - b.t || (a.seq ?? 0) - (b.seq ?? 0)))
      if (stateEvent(event.event)) latest.set(workerKey(event), event);
    const live = facts.live.threads.some(attached) || [...latest.values()].some(event => event.event === 'running' && attached(event));
    if (!force && live) throw Error('live worker attached; use --force to remove');
    const removed = board.tasks.filter(row => row === task || row.aliasOf === id);
    appendLogLocked(archiveFile(project), removed.map(row => ({ schemaVersion: BOARD_VERSION, action: 'remove', archivedAt: iso(now), project, task: row })));
    board.tasks = board.tasks.filter(row => !removed.includes(row));
    return task;
  });
};
export const archiveTasks = (project, days, now = Date.now()) => {
  if (!Number.isFinite(days) || days < 0) throw Error('done-older-than needs nonnegative days');
  return mutateBoard(project, board => {
    const done = board.tasks.filter(task => !task.aliasOf && task.state === 'done' && timeOf(task.stateUpdatedAt ?? task.updatedAt) < now - days * 86400000);
    const archived = board.tasks.filter(task => done.includes(task) || done.some(target => task.aliasOf === target.id));
    if (archived.length) {
      const prior = jsonLines(readText(archiveFile(project)));
      const pending = archived.filter(task => !prior.some(row => row.task.id === task.id && row.task.updatedAt === task.updatedAt));
      if (pending.length) appendLogLocked(archiveFile(project), pending.map(task => ({ schemaVersion: BOARD_VERSION, archivedAt: iso(now), project, task })));
      board.tasks = board.tasks.filter(task => !archived.includes(task));
    }
    return archived;
  });
};
const entries = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
export const readLaunches = () => {
  const root = path.join(sharedDir(), 'worker-launches'), launches = [];
  for (const account of entries(root).filter(entry => entry.isDirectory()).slice(0, 64)) {
    for (const entry of entries(path.join(root, account.name)).filter(entry => entry.isFile() && entry.name.endsWith('.json')).slice(0, 10000)) {
      const launch = readJson(path.join(root, account.name, entry.name), null);
      if (launch?.account && launch.thread && launch.defaults) launches.push(launch);
    }
  }
  return launches;
};
const routeValue = (launch, flag) => {
  try { const args = JSON.parse(launch.defaults?.['route-args'] ?? '[]'); const i = args.indexOf(`--${flag}`); return i < 0 ? null : args[i + 1]; } catch { return null; }
};
export const launchProject = launch => canonicalProject(launch?.defaults?.project ?? routeValue(launch ?? {}, 'project') ?? launch?.project ?? null);
export const projectForOwner = (owner, launches = readLaunches()) => owner
  ? launchProject(launches.filter(launch => launch.defaults.owner === owner && launchProject(launch)).sort((a, b) => b.t - a.t)[0]) : null;
export const resolveProject = (project, launches) => canonicalBoardProject(publicId(project || process.env.ORCHESTRATOR_PROJECT
  || projectForOwner(process.env.ORCHESTRATOR_OWNER || process.env.CODEX_WORKER_OWNER, launches) || '', 'project (pass --project or ORCHESTRATOR_PROJECT)'));
export const boardProjects = () => [...new Set(entries(orchRoot()).filter(entry => entry.isDirectory() && !entry.name.startsWith('_')
  && fs.existsSync(path.join(orchRoot(), entry.name, 'board.json'))).map(entry => canonicalBoardProject(entry.name)).filter(project => !retiredBoardProject(project)))];

// Read a bounded tail through a regular, non-symlink file descriptor, never a FIFO or auth/config file.
const tail = (file, cached, limit = 128 * 1024) => {
  if (typeof file !== 'string' || !/\.(?:jsonl|md|out)$/.test(file)) return null;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (cached?.file === file && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return { ...cached, unchanged: true };
    const offset = Math.max(0, stat.size - limit), buffer = Buffer.alloc(Math.min(stat.size, limit));
    const n = fs.readSync(fd, buffer, 0, buffer.length, offset);
    let text = buffer.subarray(0, n).toString('utf8');
    if (offset && (file.endsWith('.jsonl') || file.endsWith('.jsonl.out'))) text = text.slice(text.indexOf('\n') + 1);
    return { file, mtimeMs: stat.mtimeMs, size: stat.size, text };
  } catch (e) { if (['ENOENT', 'ELOOP', 'EACCES'].includes(e.code)) return null; throw e; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
};
const describeItem = item => {
  if (!item) return null;
  if (['commandExecution', 'exec_command', 'shell'].includes(item.type)) return `running: ${item.command ?? item.cmd ?? ''}`;
  if (item.type === 'fileChange') return `editing ${item.changes?.map(change => change.path).join(', ') ?? item.path ?? 'files'}`;
  if (item.type === 'agentMessage') return item.text;
  return null;
};
export const rolloutFields = (text, thread) => {
  let currentStep = '', tokens = null, at = 0;
  for (const row of jsonLines(text)) {
    const p = row.params ?? row.payload ?? {};
    if (p.threadId && thread && p.threadId !== thread) continue;
    let step = describeItem(p.item);
    if (row.type === 'response_item' && p.type === 'function_call') {
      let args; try { args = JSON.parse(p.arguments); } catch { args = {}; }
      step = args.cmd || args.command ? `running: ${args.cmd ?? args.command}`
        : /apply_patch/.test(p.name) ? `editing ${String(args.input ?? p.arguments ?? '').match(/\*\*\* (?:Update|Add) File: (.+)/)?.[1] ?? 'files'}`
          : `tool: ${p.name ?? 'call'}`;
    } else if (row.type === 'response_item' && p.type === 'custom_tool_call') {
      step = /apply_patch/.test(p.name) ? `editing ${String(p.input ?? '').match(/\*\*\* (?:Update|Add) File: (.+)/)?.[1] ?? 'files'}` : `tool: ${p.name}`;
    } else if (row.type === 'response_item' && p.type === 'message' && p.role === 'assistant') {
      step = p.content?.map(part => part.text ?? '').join(' ');
    } else if (row.method === 'item/agentMessage/delta') step = p.delta;
    else if (row.method === 'turn/completed') step = describeItem(p.turn?.items?.findLast(item => item.type === 'agentMessage'));
    else if (row.type === 'event_msg' && ['agent_message', 'agent_reasoning'].includes(p.type)) step = p.message ?? p.text;
    if (step?.trim()) { currentStep = oneLine(step); at = Math.max(at, timeOf(row.timestamp ?? row.t)); }
    const usage = p.tokenUsage?.total ?? p.info?.total_token_usage ?? (p.type === 'token_count' ? p.total_token_usage : null);
    if (usage) tokens = { input: usage.inputTokens ?? usage.input_tokens ?? 0, cached: usage.cachedInputTokens ?? usage.cached_input_tokens ?? 0,
      output: usage.outputTokens ?? usage.output_tokens ?? 0, total: usage.totalTokens ?? usage.total_tokens ?? null };
  }
  return { currentStep, tokens, at };
};
export const resultFields = text => {
  const summaryBlock = text.match(/^## Summary\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/mi)?.[1];
  const paragraph = (summaryBlock ?? text).trim().split(/\n\s*\n/).find(part => part.trim() && !/^#+\s/.test(part.trim())) ?? '';
  const commit = text.match(/\b(?:commit|sha)\b[^\n]*?\b([a-f0-9]{7,40})\b/i)?.[1] ?? null;
  const passed = text.match(/\b(\d+)\s+(?:tests?\s+)?pass(?:ed)?\b/i)?.[1] ?? text.match(/\bpass(?:ed)?\s*[:=]\s*(\d+)/i)?.[1];
  const failed = text.match(/\b(\d+)\s+(?:tests?\s+)?fail(?:ed)?\b/i)?.[1] ?? text.match(/\bfail(?:ed)?\s*[:=]\s*(\d+)/i)?.[1];
  return { summary: oneLine(paragraph, 1000), commit, tests: passed !== undefined || failed !== undefined
    ? { passed: passed === undefined ? null : +passed, failed: failed === undefined ? null : +failed } : null };
};
const stateEvent = event => ({ running: 'running', finished: 'finished', failed: 'failed', stalled: 'stalled', 'needs-user': 'blocked', 'incomplete-report': 'blocked',
  're-routed': 'rerouted', cancelled: 'interrupted', 'owner-interrupted': 'interrupted', 'follower-ended': 'unknown' })[event];
export const workerFacts = async ({ launches = readLaunches(), events = readEvents() } = {}) => {
  // Board writes from worker events do not need to load the worker census or routing state.
  const { runningWorkers } = await import('./running-workers.mjs');
  // This passive view uses public local evidence only. Missing followers stay UNKNOWN, never probe a hub on a read.
  const profiles = readJson(process.env.CODEX_ACCOUNTS || path.join(sharedDir(), 'codex-accounts.json'), {});
  const live = await runningWorkers({ rows: events, profiles, knownThread: async () => { throw Error('passive board: no hub probe'); } });
  return { launches, events, live };
};
// Messages under a run id that no launch, session or lifecycle event stands behind: an inbox notice, not a worker.
const noticeOnly = (events, launch) => !launch && events.length > 0
  && events.every(event => event.event === 'message' && !event.followerCommand && processWorker(event));
const refreshOnce = async (project, { thread, account, facts, now = Date.now(), write = true } = {}) => {
  facts ??= await workerFacts();
  project = resolveProject(project, facts.launches);
  const groups = new Map(), launchMap = new Map(facts.launches.map(launch => [workerKey(launch), launch]));
  for (const event of [...facts.events].sort((a, b) => a.t - b.t || (a.seq ?? 0) - (b.seq ?? 0))) {
    if (isOwnerAlert(event) || event.account === 'monitor' || event.kind === 'hook-health' || !event.thread && !event.runId) continue;
    if (thread && event.thread !== thread || account && event.account !== account) continue;
    const key = workerKey(event);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(event);
  }
  for (const launch of facts.launches) if ((!thread || launch.thread === thread) && (!account || launch.account === account)) {
    if (!groups.has(workerKey(launch))) groups.set(workerKey(launch), []);
  }
  const update = (board, history) => {
    const archived = new Map(history.map(row => [row.task.id, timeOf(row.archivedAt)]));
    const removed = history.filter(row => row.action === 'remove');
    for (const [key, events] of groups) {
      const launch = launchMap.get(key), defaults = launch?.defaults ?? {}, latest = events.at(-1);
      if (noticeOnly(events, launch)) continue;
      const base = latest ?? launch; if (!base) continue;
      const manual = board.tasks.find(task => task.links?.some(link => link.thread === base.thread && (!link.account || link.account === base.account)));
      const existing = board.tasks.find(task => task.auto.workers.some(worker => workerKey(worker) === key || base.runId && worker.runId === base.runId));
      const owner = latest?.owner ?? defaults.owner;
      const inferredProject = launchProject(launch) ?? [...events].reverse().find(event => event.project)?.project ?? projectForOwner(owner, facts.launches);
      if (!manual && !existing && !sameBoardProject(inferredProject, project)) continue;
      const inferredId = manual?.id ?? boardTaskId(project, defaults.task ?? latest?.task ?? existing?.id ?? defaults.name ?? latest?.name);
      const id = canonicalTask(board, inferredId)?.id ?? inferredId;
      if (!id) continue;
      try { publicId(id, 'task'); }
      catch { console.warn('board: skipping worker event with invalid task id'); continue; }
      const stateRows = events.filter(event => stateEvent(event.event)), stateRow = stateRows.at(-1);
      const eventAt = stateRow?.t ?? launch?.t ?? 0;
      if (!existing && !manual && archived.has(id) && eventAt <= archived.get(id)) continue;
      if (!existing && !manual && removed.some(row => eventAt <= timeOf(row.archivedAt)
        && (row.task.auto.workers.some(worker => workerKey(worker) === key || base.runId && worker.runId === base.runId)
          || row.task.links?.some(link => link.thread === base.thread && (!link.account || link.account === base.account))))) continue;
      // Do not seed a migration with old completions, even if later notes were appended.
      const live = facts.live.threads.find(worker => workerKey(worker) === key);
      if (!existing && !manual && !live && ['finished', 'failed', 'owner-interrupted'].includes(stateRow?.event) && eventAt < now - 86400000) continue;
      const task = ensureTask(board, id, nightlyReviewTask(project, id) ?? defaults.name ?? latest?.name ?? id, eventAt || now);
      // Collapse the provisional start row into its final account/thread identity.
      const prior = task.auto.workers.find(worker => workerKey(worker) === key || base.runId && worker.runId === base.runId);
      if (prior?.eventAt > eventAt) continue;
      const runId = stateRow?.runId ?? base.runId ?? prior?.runId ?? null;
      const sameRun = !prior?.runId || !runId || prior.runId === runId;
      const starts = [events.find(event => event.event === 'running' && event.runId === runId)?.t,
        sameRun ? timeOf(prior?.startedAt) : 0].filter(Boolean);
      const startedAt = starts.length ? Math.min(...starts) : launch?.t || eventAt;
      const worker = { name: defaults.name ?? latest?.name ?? id, thread: base.thread ?? null, account: base.account ?? null,
        owner: owner ?? null, project, task: id, followerCommand: base.followerCommand ?? prior?.followerCommand ?? null,
        model: launch?.actualModel ?? latest?.actualModel ?? launch?.effectiveModel ?? latest?.model ?? defaults.model ?? prior?.model ?? null,
        effort: latest?.effort ?? launch?.effort ?? defaults.effort ?? prior?.effort ?? null, state: stateEvent(stateRow?.event) ?? prior?.state ?? 'unknown',
        startedAt: iso(startedAt || eventAt || now), lastActivityAt: iso(Math.max(latest?.t ?? launch?.t ?? 0, live?.lastActivityAt ?? 0, timeOf(prior?.lastActivityAt))),
        currentStep: prior?.currentStep ?? '', lastProgress: prior?.lastProgress ?? '', lastProgressAt: prior?.lastProgressAt ?? null,
        eta: latest?.eta ?? prior?.eta ?? null, tokens: latest?.tokens ?? prior?.tokens ?? null,
        result: sameRun ? prior?.result ?? null : null, finishedAt: null,
        runId, eventAt, updatedAt: prior?.updatedAt ?? iso(eventAt || now) };
      if (['exec', 'cursor'].includes(worker.followerCommand) && worker.state === 'running' && !live) {
        worker.state = 'failed';
        worker.eventAt = prior?.state === 'failed' ? prior.eventAt : now;
      }
      const output = defaults.out ?? latest?.outFile;
      const log = defaults.log ?? latest?.logFile ?? (output ? path.join(path.dirname(output), 'codex.jsonl') : null);
      const files = [...new Set([log, latest?.rolloutFile ?? launch?.rolloutFile].filter(Boolean))];
      let stepAt = 0;
      for (const file of files) {
        const priorCache = file === log ? prior?._rollout : prior?._session;
        const rollout = tail(file === log ? file : rolloutReadPath(file), priorCache);
        if (!rollout) continue;
        const parsed = rollout.unchanged ? priorCache.fields : rolloutFields(rollout.text, worker.thread);
        worker[file === log ? '_rollout' : '_session'] = { file: rollout.file, mtimeMs: rollout.mtimeMs, size: rollout.size, fields: parsed };
        if (parsed.currentStep && (parsed.at || rollout.mtimeMs) >= stepAt) { worker.currentStep = parsed.currentStep; stepAt = parsed.at || rollout.mtimeMs; }
        if (parsed.tokens) worker.tokens = parsed.tokens;
        worker.lastActivityAt = iso(Math.max(timeOf(worker.lastActivityAt), rollout.mtimeMs, parsed.at));
      }
      const progress = events.findLast(event => event.event === 'message' && ['progress', 'info'].includes(event.kind));
      if (progress && progress.t >= timeOf(worker.lastProgressAt)) { worker.lastProgress = oneLine(progress.text, 500); worker.lastProgressAt = iso(progress.t); }
      if (worker.state === 'interrupted') worker.finishedAt = iso(worker.eventAt);
      if (['finished', 'failed', 'stalled', 'blocked'].includes(worker.state)) {
        worker.finishedAt = worker.state === 'stalled' ? null : iso(worker.eventAt);
        const result = stateRow?.reportStatus === 'INCOMPLETE-REPORT' ? null
          : tail(stateRow?.reportStatus ? stateRow.reportFile : output, prior?._result);
        if (result && result.mtimeMs >= startedAt) {
          const parsed = result.unchanged ? prior._result.fields : resultFields(result.text);
          worker._result = { file: result.file, mtimeMs: result.mtimeMs, size: result.size, fields: parsed };
          worker.result = parsed;
        } else if (stateRow?.reportStatus === 'INCOMPLETE-REPORT') worker.result = resultFields(stateRow.finalLine);
        else if (!worker.result && latest?.finalLine) worker.result = resultFields(latest.finalLine);
      }
      if (JSON.stringify({ ...worker, updatedAt: null }) !== JSON.stringify({ ...prior, updatedAt: null })) worker.updatedAt = iso(now);
      task.auto.workers = task.auto.workers.filter(row => workerKey(row) !== key && !(base.runId && row.runId === base.runId));
      task.auto.workers.push(worker);
      task.auto.workers.sort((a, b) => workerKey(a).localeCompare(workerKey(b)));
      task.auto.updatedAt = iso(Math.max(...task.auto.workers.map(row => timeOf(row.updatedAt))));
      task.updatedAt = iso(Math.max(timeOf(task.orchestratorUpdatedAt), timeOf(task.auto.updatedAt)));
    }
    for (const task of board.tasks) {
      if (task.aliasOf || ['done', 'cancelled', 'parked'].includes(task.state)) continue;
      let workers = task.auto.workers.filter(worker => !['rerouted', 'interrupted'].includes(worker.state));
      const recent = [...workers].sort((a, b) => b.eventAt - a.eventAt)[0];
      // A nightly retry supersedes the prior attempt for state, not for worker history.
      if (recent && nightlyReviewTask(project, task.id)) workers = [recent];
      if (task.state === 'waiting-user' && task.queueWait) continue;
      if (!recent || recent.eventAt <= Math.max(timeOf(task.stateUpdatedAt), task.importedWorkerEventAt ?? 0)) continue;
      // Active peers prevent an earlier finisher from moving a multi-worker task into review.
      const active = workers.filter(worker => worker.state === 'running');
      const failed = workers.filter(worker => ['failed', 'stalled', 'blocked'].includes(worker.state) && worker.eventAt >= (active.length ? Math.max(...active.map(row => row.eventAt)) : 0));
      const state = failed.length ? 'blocked' : active.length ? 'running' : workers.every(worker => worker.state === 'finished') ? 'review' : null;
      if (!state) continue;
      task.state = state; task.stateSource = 'worker'; task.stateUpdatedAt = iso(recent.eventAt);
      const provisional = /^(?:external:)?worker /.test(task.blocker) || task.blocker === workerBlocker('blocked') ||
        task.blocker === workerBlocker('review') || task.blocker === OWNER_VERIFY_BLOCKER;
      if (failed.length) {
        const failedWorker = failed.sort((a, b) => b.eventAt - a.eventAt)[0];
        const event = facts.events.findLast(row => workerKey(row) === workerKey(failedWorker) && stateEvent(row.event));
        task.blocker = oneLine(`external:worker ${failedWorker.state}: ${event?.reason || event?.finalLine || `exit ${event?.exit ?? 'unknown'}; see worker result`}`, 500);
      } else if (state === 'review' && (!typedBlocker(task.blocker) || provisional)) task.blocker = workerBlocker(state);
      else if (state === 'running' && provisional) task.blocker = '';
    }
    return board;
  };
  // Rollout/result I/O and parsing must never hold the board lock. Compare-and-swap
  // against a fresh snapshot so concurrent set/link/remove edits are not overwritten.
  for (let attempt = 0; attempt < 3; attempt++) {
    const file = boardFile(project), { board: snapshot, archive } = readBoardSnapshot(project, { file, withArchive: true });
    const before = JSON.stringify(snapshot);
    const candidate = update(structuredClone(snapshot), archive);
    recordReadyTransitions(candidate, snapshot, now, archive);
    if (!write) {
      if (JSON.stringify(candidate) !== before) candidate.updatedAt = iso(now);
      return candidate;
    }
    const release = acquireBoardLock(project, file, '', { timeoutMs: 0 });
    if (!release) return readBoard(project);
    try {
      if (!persistBoardImports(project, file)) return readBoard(project, file);
      const { board: current, archive: currentArchive } = readBoardSnapshot(project, { file, withArchive: true });
      if (JSON.stringify(current) !== before || JSON.stringify(currentArchive) !== JSON.stringify(archive)) continue;
      if (JSON.stringify(candidate) !== before) {
        candidate.updatedAt = iso(now); writeBoard(file, candidate, current, now);
      }
      return candidate;
    } finally { release(); }
  }
  return readBoard(project);
};
// The board as a refresh would leave it, computed in memory: no lock, import or write.
export const viewBoard = async (project, options = {}) => {
  project = resolveProject(project, options.facts?.launches);
  if (retiredBoardProject(project) || projectRenameInProgress(project)) return readBoard(project);
  return refreshOnce(project, { ...options, write: false });
};
export const refreshBoard = async (project, options = {}) => {
  project = resolveProject(project, options.facts?.launches);
  if (retiredBoardProject(project)) return readBoard(project);
  if (projectRenameInProgress(project)) return readBoard(project);
  const file = boardFile(project), pending = `${file}.refresh.pending`;
  const acquire = () => acquireBoardLock(project, file, '.refresh', { timeoutMs: 0, ownerPid: true });
  let release = acquire();
  if (!release) {
    if (projectRenameInProgress(project) || file !== boardFile(project)) return readBoard(project);
    try { fs.writeFileSync(pending, ''); }
    catch (error) { if (error.code === 'ENOENT') return readBoard(project); throw error; }
    // Close the final-check/release race: either the owner sees pending, or we take over.
    release = acquire();
    if (!release && !options.nonBlocking) {
      const until = Date.now() + 5000;
      while (!release && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 20));
        release = acquire();
      }
    }
    if (!release) return readBoard(project);
  }
  let board;
  let nextOptions = options;
  try {
    do {
      try { fs.unlinkSync(pending); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      board = await refreshOnce(project, nextOptions);
      nextOptions = { ...options, thread: undefined, account: undefined };
    } while (fs.existsSync(pending));
  } finally { release(); }
  if (fs.existsSync(pending)) return refreshBoard(project, nextOptions);
  return board;
};
