import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { boardTaskId, readBoardAliases } from './board-projects.mjs';
import { acquireLock } from './shared-file.mjs';
import { appendLogLocked, atomicJson, iso, jsonLines, orchRoot, publicId, readText, timeOf } from './task-storage.mjs';
import { workerKey } from './worker-events.mjs';

export const BOARD_VERSION = 1;
export const boardFile = (project, { shared, root = orchRoot() } = {}) => path.join(
  readBoardAliases(shared).directory(publicId(project, 'project'), slug => path.join(root, slug)), 'board.json');
export const archiveFile = (project, file = boardFile(project)) => path.join(path.dirname(file), 'board-archive.jsonl');
export const ownedTask = task => Boolean(task.orchestratorUpdatedAt || task.stateSource === 'orchestrator' || task.stateSource === 'queue' || task.links?.length);
const emptyBoard = project => ({ schemaVersion: BOARD_VERSION, project, tasks: [], updatedAt: null });
const parseBoard = (text, file, project, aliases) => {
  const board = text ? JSON.parse(text) : null;
  if (board && (board.schemaVersion !== BOARD_VERSION || !aliases.same(board.project, project) || !Array.isArray(board.tasks)))
    throw Error(`unsupported or invalid board: ${file}`);
  return board;
};
const chronologically = rows => rows.sort((a, b) => timeOf(a.archivedAt) - timeOf(b.archivedAt));
const workerAt = worker => timeOf(worker.eventAt) || timeOf(worker.finishedAt) || timeOf(worker.startedAt);
const sameWorker = (first, second) => workerKey(first) === workerKey(second) || first.runId && first.runId === second.runId;
const stateAt = task => timeOf(task?.stateUpdatedAt) || timeOf(task?.updatedAt);

function normalizeTask(project, task, aliases) {
  const canonical = id => boardTaskId(project, id, aliases);
  const id = canonical(task.id), aliasOf = canonical(task.aliasOf), deps = task.deps?.map(canonical);
  const blocker = task.blocker?.startsWith('dep:') ? `dep:${canonical(task.blocker.slice(4))}` : task.blocker;
  if (id === task.id && aliasOf === task.aliasOf && blocker === task.blocker && deps?.every((dep, i) => dep === task.deps[i]) !== false) return task;
  const result = { ...task, id, ...(task.title === task.id && { title: id }), ...(aliasOf && { aliasOf }),
    ...(deps && { deps: [...new Set(deps.filter(dep => dep !== id))] }), ...(blocker !== task.blocker && { blocker }) };
  if (aliasOf === id) delete result.aliasOf;
  return result;
}

function mergeTasks(board, legacy, archive, aliases) {
  const tasks = new Map(board.tasks.map(task => [task.id, task]));
  const tombstones = new Map(archive.map(row => [row.task?.id, timeOf(row.archivedAt)]));
  const newest = workers => Math.max(0, ...workers.map(workerAt));
  for (const original of legacy.tasks) {
    const incoming = normalizeTask(board.project, original, aliases), current = tasks.get(incoming.id);
    const cutoff = Math.max(tombstones.get(original.id) ?? 0, tombstones.get(incoming.id) ?? 0);
    const incomingWorkers = (incoming.auto?.workers ?? []).filter(worker => !cutoff || workerAt(worker) > cutoff);
    if (cutoff && Math.max(newest(incomingWorkers), timeOf(incoming.orchestratorUpdatedAt),
      timeOf(incoming.stateUpdatedAt)) <= cutoff) continue;
    // State and its owner fields come from one row; newer state wins across board aliases.
    const base = !current || stateAt(incoming) > stateAt(current)
      || stateAt(incoming) === stateAt(current) && !ownedTask(current) && ownedTask(incoming)
      ? incoming : current;
    const workers = [...(current?.auto?.workers ?? [])];
    for (const worker of incomingWorkers) {
      const i = workers.findIndex(prior => sameWorker(prior, worker));
      // Prefer current facts on a tie, but keep the account/thread identity when a start acquired its thread.
      if (i < 0) workers.push(worker);
      else if (workerAt(worker) > workerAt(workers[i]) || workerAt(worker) === workerAt(workers[i]) && !workers[i].thread && worker.thread)
        workers[i] = worker;
    }
    const links = [...(current?.links ?? [])];
    for (const link of incoming.links ?? [])
      if (!links.some(prior => prior.thread === link.thread && prior.account === link.account)) links.push(link);
    const autoAt = Math.max(timeOf(current?.auto?.updatedAt), timeOf(incoming.auto?.updatedAt), ...workers.map(worker => timeOf(worker.updatedAt)));
    const updatedAt = Math.max(timeOf(current?.updatedAt), timeOf(incoming.updatedAt));
    const importedWorkerEventAt = Math.max(base.importedWorkerEventAt ?? 0, newest(base === incoming ? workers : incomingWorkers));
    tasks.set(incoming.id, { ...base, ...(links.length && { links }), updatedAt: updatedAt ? iso(updatedAt) : base.updatedAt,
      // Preserve a fallback state clock before aggregating the rows' activity timestamps.
      ...(stateAt(base) && { stateUpdatedAt: iso(stateAt(base)) }),
      ...(['orchestrator', 'queue'].includes(base.stateSource) && importedWorkerEventAt && { importedWorkerEventAt }),
      auto: { ...base.auto, workers: workers.map(worker => ({ ...worker, project: board.project, task: incoming.id })), updatedAt: autoAt ? iso(autoAt) : null } });
  }
  return [...tasks.values()];
}

// A shared read plan keeps the locked writers and abortable projections identical.
function* boardSnapshot(project, { shared, root = orchRoot(), file = boardFile(project, { shared, root }), withArchive = false } = {}) {
  const aliases = readBoardAliases(shared);
  project = aliases.resolve(project);
  if (aliases.isRetired(project)) return { board: emptyBoard(project), archive: [], imports: [], exists: false, needsWrite: false };
  const [text] = yield [file];
  const stored = parseBoard(text, file, project, aliases);
  let board = stored ? { ...stored, project } : emptyBoard(project);
  const imports = aliases.legacySlugs(project).filter(slug => !board.importedBoardSlugs?.includes(slug)).flatMap(slug => {
    const dir = path.join(root, slug), source = path.join(dir, 'board.json'), archive = archiveFile(project, source);
    return source !== file && fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && (fs.existsSync(source) || fs.existsSync(archive))
      ? [{ slug, source, archive }] : [];
  });
  const split = board.tasks.filter(task => boardTaskId(project, task.id, aliases) !== task.id);
  const paths = imports.flatMap(entry => [entry.source, entry.archive]);
  const includeArchive = withArchive || imports.length || split.length;
  if (includeArchive) paths.unshift(archiveFile(project, file));
  const texts = paths.length ? yield paths : [];
  const archive = includeArchive ? jsonLines(texts.shift()) : [];
  const eventKey = row => JSON.stringify({ ...row, project });
  const known = new Set(imports.length ? archive.map(eventKey) : []), append = [];
  const legacy = imports.map(entry => {
    const sourceText = texts.shift();
    for (const row of jsonLines(texts.shift())) {
      const key = eventKey(row);
      if (!known.has(key)) { known.add(key); append.push({ ...row, project }); }
    }
    return parseBoard(sourceText, entry.source, project, aliases);
  });
  const history = chronologically([...archive, ...append]);
  if (split.length) board = { ...board, tasks: mergeTasks({ ...board, tasks: board.tasks.filter(task => !split.includes(task)) }, { tasks: split }, history, aliases) };
  for (const incoming of legacy) if (incoming) board = { ...board, tasks: mergeTasks(board, incoming, history, aliases) };
  const normalized = board.tasks.map(task => normalizeTask(project, task, aliases));
  const needsWrite = imports.length > 0 || split.length > 0 || normalized.some((task, i) => task !== board.tasks[i]);
  board.tasks = normalized;
  if (imports.length) board.importedBoardSlugs = [...(board.importedBoardSlugs ?? []), ...imports.map(entry => entry.slug)];
  return { board, archive: history, imports, append, spelling: stored?.project, exists: Boolean(stored) || imports.length > 0, needsWrite };
}

export function readBoardSnapshot(project, options) {
  const plan = boardSnapshot(project, options);
  let step = plan.next();
  while (!step.done) step = plan.next(step.value.map(readText));
  return step.value;
}

export async function readBoardSnapshotAsync(project, { signal, ...options } = {}) {
  const read = async file => {
    try { return await fsp.readFile(file, { encoding: 'utf8', signal }); }
    catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  };
  signal?.throwIfAborted();
  const plan = boardSnapshot(project, options);
  let step = plan.next();
  while (!step.done) {
    const texts = await Promise.all(step.value.map(read));
    signal?.throwIfAborted();
    step = plan.next(texts);
  }
  return step.value;
}

export const readBoard = (project, file) => readBoardSnapshot(project, { file }).board;

// Caller owns the destination lock. Keep the old files intact, and publish the
// import marker with the merged board so retries cannot resurrect removed rows.
export function persistBoardImports(project, file, options = {}) {
  const snapshot = readBoardSnapshot(project, { ...options, file });
  if (!snapshot.needsWrite) return true;
  const releases = [];
  try {
    for (const { source } of snapshot.imports) {
      const release = acquireLock(source, { timeoutMs: 0, createParent: false });
      if (!release) return false;
      releases.push(release);
    }
    const { board, spelling, append } = readBoardSnapshot(project, { ...options, file });
    if (append.length) appendLogLocked(archiveFile(project, file), append);
    atomicJson(file, { ...board, project: spelling ?? board.project });
    return true;
  } finally { for (const release of releases.reverse()) release(); }
}
