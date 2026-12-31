// Census of Claude background workers, read from `claude agents --json --all`. These sessions are started directly with
// `claude --bg`, so no hub or worker event knows about them. Only metadata is read: never message contents.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { readBoardAliases } from './board-projects.mjs';
import { launchedThread, remoteControlOff } from './claude-launch.mjs';
import { orchestratorRoster, orchestratorTitle } from './hook-context.mjs';
import { nodeCliCommand, nodeCliEnv } from './node-cli-env.mjs';
import { canonicalProject, projectDataRoot, projectShared, projectStateRoot, validProjectSlug } from './project-aliases.mjs';

export const CLAUDE_SOURCE = 'claude-agents';
export const CLAUDE_CENSUS_TIMEOUT_MS = 5000;
// The supervisor stops the process of a waiting session after about an hour, so a missing process does not settle an
// open question. After this long without activity it is an abandoned session, not a task.
export const CLAUDE_STALE_MS = 3 * 86_400_000;
// A worker that ended its turn to wait, in a task whose board row does not explain the wait, may have been forgotten.
export const CLAUDE_IDLE_NOTICE_MS = 2 * 3_600_000;
// While a command's permission check runs, the job state asks for an approval, and most checks end by themselves.
export const CLAUDE_APPROVAL_GRACE_MS = 5 * 60_000;
const PUBLISHED_MAX_AGE_MS = 5 * 60_000;
// The supervisor can restart a process that exited in the middle of a turn. Report the exit only if it stays gone.
const EXIT_GRACE_MS = 5 * 60_000;
// A new session needs a moment to appear in `claude agents`, and the board can say running just before the launch.
const APPEAR_GRACE_MS = 60_000;
// An idle worker still owns its unfinished task, so it counts as a live link: no replacement, and no finish notice.
const liveState = state => ['running', 'idle', 'needs-attention'].includes(state);
const closedTask = task => ['done', 'cancelled'].includes(task.state);
const TRANSCRIPT_CHUNK = 256 * 1024, TRANSCRIPT_LIMIT = 8 * 1024 * 1024;
const exec = promisify(execFile);
const time = value => typeof value === 'number' ? value : Date.parse(value);

// `status` (busy, waiting, idle) describes a live process; `state` is the last turn's outcome. `blocked` always needs
// the user, even while a background command keeps the process busy. So `busy` covers a worker whose own background job
// runs, and `idle` with state `working` is a worker that ended its turn to wait: nothing runs. The board page, the link
// check and the finish reminder all use this one result. With its job state, a worker whose permission check started
// less than five minutes ago is still running.
export function classifyClaudeSession({ pid, status, state }, job, now = Date.now()) {
  if (status === 'waiting' || state === 'blocked')
    return now - claudeApprovalSince(job) < CLAUDE_APPROVAL_GRACE_MS ? 'running' : 'needs-attention';
  if (status === 'busy') return 'running';
  if (state === 'working') return !pid ? 'interrupted' : status === 'idle' ? 'idle' : 'running';
  if (status === 'idle' || ['done', 'failed', 'stopped'].includes(state)) return 'finished';
  return 'unknown';
}

// Start of an open permission check, or null. The supervisor writes `approve <tool>[: <command>]` into `needs` once when
// the check starts, so `updatedAt` does not move until it ends. A question that ended a turn can also begin with
// "approve", but it has `needsAsk`. A plan and new MCP servers always need an answer.
export function claudeApprovalSince(job) {
  if (job?.tempo !== 'blocked' || job.needsAsk || typeof job.needs !== 'string') return null;
  return /^approve (?!plan$|\d+ new project MCP )/.test(job.needs) ? time(job.updatedAt) || null : null;
}

// Publish a fixed reason, never the question itself.
const waits = new Set(['permission prompt', 'input needed', 'sandbox request', 'worker request', 'dialog open']);
export const claudeAttention = ({ waitingFor }) => waits.has(waitingFor) ? waitingFor : 'reply needed';

export function claudeTaskRoots({ shared = projectShared(), home = os.homedir() } = {}) {
  const roots = [projectStateRoot(shared), projectDataRoot(), path.join(home, '.claude/orchestrator'),
    path.join(home, 'code/.claude-data/orchestrator'), ...(path.basename(shared) === '_shared' ? [path.dirname(shared)] : [])];
  return [...new Set(roots.flatMap(root => { try { return [root, realpathSync(root)]; } catch { return [root]; } }))];
}

// <root>/<project>/tasks/<TASK>[/...] or <root>/_shared/tasks/<TASK>[/...]; shared tasks belong to the rules project.
export function claudeTaskPath(cwd, roots = claudeTaskRoots()) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  const file = path.normalize(cwd);
  for (const root of roots) {
    if (!file.startsWith(root + path.sep)) continue;
    const [slug, tasks, task] = file.slice(root.length + 1).split(path.sep);
    if (tasks !== 'tasks' || !task || slug !== '_shared' && !validProjectSlug(slug)) continue;
    return { project: slug === '_shared' ? 'orchestrator' : slug, task, taskDir: path.join(root, slug, 'tasks', task) };
  }
  return null;
}

// Threads attached with `board.mjs link`, as full or 8-character session ids. A thread that belongs to a hub names its account.
export async function claudeLinks(shared = projectShared()) {
  const root = projectStateRoot(shared), aliases = readBoardAliases(shared), links = new Map();
  const boards = await Promise.all((await fs.readdir(root).catch(() => [])).filter(validProjectSlug).map(async slug => {
    try { return { slug, board: JSON.parse(await fs.readFile(path.join(root, slug, 'board.json'), 'utf8')) }; } catch { return {}; }
  }));
  // An imported board stays on disk. Its old links must not undo a later link or unlink on the board that took it over.
  const imported = new Set(boards.flatMap(({ board }) => board?.importedBoardSlugs ?? []));
  for (const { slug, board } of boards) {
    if (!slug || imported.has(slug)) continue;
    for (const task of board?.tasks ?? []) for (const { thread, account } of task.links ?? []) if (!account || account === 'claude') {
      const found = links.get(thread) ?? [];
      links.set(thread, [...found, { project: aliases.resolve(slug), task: task.aliasOf ?? task.id }]);
    }
  }
  return links;
}

export function claudeModelLabel(model) {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[\w+\])?$/.exec(model ?? '');
  return match ? `${match[1][0].toUpperCase()}${match[1].slice(1)} ${[match[2], match[3]].filter(Boolean).join('.')}` : model ?? '';
}

async function findTranscript(projects, cwd, sessionId) {
  if (!/^[\w-]+$/.test(sessionId ?? '')) return null;
  const at = async dir => {
    const file = path.join(projects, dir, `${sessionId}.jsonl`);
    return await fs.stat(file).then(stat => stat.isFile(), () => false) ? file : null;
  };
  const direct = await at(cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  if (direct) return direct;
  // A session that moved into a worktree keeps the transcript under its first directory.
  const found = await Promise.all((await fs.readdir(projects).catch(() => [])).map(at));
  return found.find(Boolean) ?? null;
}

// Walk back from the end to the last main-thread assistant row. Keep only its model, effort and the newest timestamp.
export async function readClaudeActivity(file) {
  const result = { model: null, effort: null, lastActivityAt: null };
  const fd = await fs.open(file, 'r');
  try {
    let position = (await fd.stat()).size, rest = Buffer.alloc(0);
    const floor = Math.max(0, position - TRANSCRIPT_LIMIT);
    while (position > floor && !result.model) {
      const size = Math.min(TRANSCRIPT_CHUNK, position - floor), chunk = Buffer.alloc(size);
      position -= size;
      await fd.read(chunk, 0, size, position);
      const buffer = Buffer.concat([chunk, rest]);
      const first = position === 0 ? 0 : buffer.indexOf(10) + 1;
      if (position > 0 && first === 0) { rest = buffer; continue; }
      rest = position === 0 ? Buffer.alloc(0) : buffer.subarray(0, first);
      for (const line of buffer.subarray(first).toString('utf8').split('\n').reverse()) {
        if (!/"type":"(?:assistant|user)"/.test(line)) continue;
        let row; try { row = JSON.parse(line); } catch { continue; }
        if (!['assistant', 'user'].includes(row.type) || row.isSidechain) continue;
        result.lastActivityAt ??= time(row.timestamp) || null;
        const model = row.type === 'assistant' && row.message?.model;
        if (typeof model !== 'string' || model.startsWith('<')) continue;
        result.model = model.slice(0, 100);
        result.effort = typeof row.effort === 'string' ? row.effort : null;
        break;
      }
    }
  } finally { await fd.close(); }
  return result;
}

const claudeConfig = (home = os.homedir()) => process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
const readObject = async file => {
  try { const value = JSON.parse(await fs.readFile(file, 'utf8')); return value && typeof value === 'object' ? value : null; } catch { return null; }
};
// The supervisor's own state of a session: launch flags, tempo, and the open question of a waiting one.
export const readClaudeJob = async (id, jobs = path.join(claudeConfig(), 'jobs')) =>
  /^[\w-]+$/.test(id ?? '') ? readObject(path.join(jobs, id, 'state.json')) : null;

async function listAgents(signal) {
  // launchd jobs may not have the per-user install directory in PATH.
  const env = { ...process.env, PATH: [process.env.PATH, path.join(os.homedir(), '.local/bin')].filter(Boolean).join(path.delimiter) };
  const { stdout } = await exec(nodeCliCommand('claude', env), ['agents', '--json', '--all'], { cwd: os.tmpdir(), env: nodeCliEnv(env), signal,
    timeout: CLAUDE_CENSUS_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

// The working directory of each listed session that a link to `thread` attaches, as its task directory or null.
export async function claudeSessionPlaces(thread, { shared = projectShared(), home = os.homedir(), list = listAgents,
  roots = claudeTaskRoots({ shared, home }) } = {}) {
  try {
    const sessions = JSON.parse(await list());
    return sessions.filter(session => typeof session?.cwd === 'string' && [session.sessionId, session.sessionId?.slice(0, 8), session.id].includes(thread))
      .map(session => claudeTaskPath(session.cwd, roots));
  } catch { return null; }
}

// A failed or unreadable listing is `unknown`; callers must not read it as zero workers.
export async function claudeWorkers({ shared = projectShared(), home = os.homedir(), now = Date.now(), signal, list = listAgents, links,
  roots = claudeTaskRoots({ shared, home }), projects = path.join(claudeConfig(home), 'projects'), jobs = path.join(claudeConfig(home), 'jobs') } = {}) {
  let sessions;
  try {
    sessions = JSON.parse(await list(signal));
    if (!Array.isArray(sessions)) throw Error('unexpected output');
  } catch (error) {
    const reason = error?.killed || error?.name === 'AbortError' ? 'timed out' : error?.code === 'ENOENT' ? 'claude not found'
      : error instanceof SyntaxError || error?.message === 'unexpected output' ? 'output not recognized' : 'command failed';
    return { state: 'unknown', reason: `claude agents: ${reason}`, threads: [], unresolved: [], finished: [], sessions: new Map() };
  }
  const [roster, linked] = await Promise.all([orchestratorRoster(shared), links ?? claudeLinks(shared)]), known = new Map();
  // An explicit link names the task, wherever the session runs. Its own project wins if two boards link it.
  const linkId = session => [session.sessionId, session.sessionId?.slice(0, 8), session.id].find(id => linked.has(id));
  const attachedTo = session => linked.get(linkId(session));
  const placeOf = session => {
    const located = claudeTaskPath(session.cwd, roots), attached = attachedTo(session);
    if (!attached) return located;
    const own = canonicalProject(located?.project, shared), link = attached.find(row => row.project === own) ?? attached[0];
    // Only such a link gives the session to another project, so a published row must not outlive it.
    return { ...located, ...link, ...(link.project !== own && { placedByLink: linkId(session) }) };
  };
  // The launch record places a worker that runs outside every task directory.
  const launchPlace = async job => {
    const thread = launchedThread(job?.respawnFlags ?? []);
    const record = thread && await readObject(path.join(shared, 'worker-context', 'claude', `${thread}.json`));
    const task = record?.task ?? record?.name;
    return record?.thread === thread && validProjectSlug(record.project) && typeof task === 'string' ? { project: record.project, task } : null;
  };
  const launched = new Map();
  const rows = (await Promise.all(sessions.map(async session => {
    if (session?.kind !== 'background' || typeof session.cwd !== 'string') return null;
    let state = classifyClaudeSession(session), job;
    if (state === 'needs-attention') state = classifyClaudeSession(session, job = await readClaudeJob(session.id, jobs), now);
    if (session.sessionId) known.set(session.sessionId, state);
    if (orchestratorTitle(session.name, roster)) return null;
    let place = placeOf(session);
    if (!place) {
      place = await launchPlace(job ??= await readClaudeJob(session.id, jobs));
      if (!place) return null;
      launched.set(session, place);
    }
    const thread = session.sessionId ?? session.id;
    const file = await findTranscript(projects, session.cwd, session.sessionId);
    // Most listed sessions finished long ago. Do not read their transcripts.
    if (state === 'finished' && !(file && now - (await fs.stat(file)).mtimeMs <= CLAUDE_STALE_MS)) return null;
    const activity = file ? await readClaudeActivity(file).catch(() => null) : null;
    const startedAt = time(session.startedAt) || null;
    // startedAt is the process start. The supervisor can restart an idle session, which is not activity.
    const lastActivityAt = activity?.lastActivityAt ?? startedAt;
    if ((state === 'finished' || !session.pid) && !(now - lastActivityAt <= CLAUDE_STALE_MS)) return null;
    // Every worker launch turns Remote Control off for its session. The user's own sessions do not.
    const assigned = Boolean(attachedTo(session)) || remoteControlOff((job ?? await readClaudeJob(session.id, jobs))?.respawnFlags ?? []);
    const approvalSince = state === 'needs-attention' ? claudeApprovalSince(job) : null;
    return { account: 'claude', thread, turn: null, owner: null, model: activity?.model ?? null, effort: activity?.effort ?? null,
      project: canonicalProject(place.project, shared), task: place.task, name: session.name ?? place.task, runId: null, followerCommand: 'claude',
      ...(place.placedByLink && { placedByLink: place.placedByLink }),
      pid: session.pid ?? null, startedAt, lastActivityAt, taskDir: place.taskDir ?? null, sessionShortId: session.id ?? null, outFile: null, basis: CLAUDE_SOURCE, state, assigned,
      ...(state === 'needs-attention' && { attention: approvalSince ? 'permission prompt' : claudeAttention(session), approvalSince }) };
  }))).filter(Boolean).sort((a, b) => a.startedAt - b.startedAt);
  const live = row => liveState(row.state);
  // Every listed session with a process, main conversations and idle ones included, to attribute CPU use on the board.
  const processes = sessions.filter(session => Number.isSafeInteger(session?.pid) && session.pid > 1).map(session => {
    const main = orchestratorTitle(session.name, roster), place = main ? null : placeOf(session) ?? launched.get(session);
    return { pid: session.pid, name: String(session.name ?? place?.task ?? 'Claude 会话').slice(0, 80), kind: main ? 'main' : place ? 'worker' : 'session',
      project: place ? canonicalProject(place.project, shared) : null, task: place?.task ?? null };
  });
  return { state: 'ok', sessions: known, processes, threads: rows.filter(live), finished: rows.filter(row => row.state === 'finished'),
    unresolved: rows.filter(row => !live(row) && row.state !== 'finished').map(row => ({ ...row,
      reason: row.state === 'interrupted' ? 'Claude process gone before the turn finished' : 'Claude session state not recognized' })) };
}

// Add the Claude census to a hub census, in place. It replaces what the event log says about the same session.
export async function addClaudeWorkers(running, options) {
  const { state, reason, threads, unresolved, finished, sessions, processes } = await claudeWorkers(options);
  running.claudeWorkers = { state, ...(reason && { reason }) };
  if (state !== 'ok') return running;
  Object.assign(running.claudeWorkers, { finished, processes });
  const logged = new Map([...running.threads, ...running.unresolved].filter(row => row.followerCommand === 'claude').map(row => [row.thread, row]));
  const merge = row => {
    const { owner, project, task, effort, runId } = logged.get(row.thread) ?? {};
    return { ...row, owner: owner ?? null, project: project ?? row.project, task: task ?? row.task, effort: row.effort ?? effort ?? null, runId: runId ?? null };
  };
  const counted = new Set([...threads, ...unresolved].map(row => row.thread));
  const other = row => row.followerCommand !== 'claude' || !counted.has(row.thread) && sessions.get(row.thread) !== 'finished';
  running.threads = [...running.threads.filter(other), ...threads.map(merge)];
  running.unresolved = [...running.unresolved.filter(other), ...unresolved.map(merge)];
  const claude = running.threads.filter(row => row.account === 'claude');
  if (claude.length || running.byAccount?.claude) running.byAccount = { ...running.byAccount, claude };
  return running;
}

// Directory names carry a suffix (`W1622-first-export`) that the board id may lack (`W1622`).
const claudeTaskIds = (row, aliases) =>
  [row.task, row.name, aliases.bareTask(row.project, row.name), /^[A-Z]+\d+[a-z]?(?=[-_])/.exec(row.task ?? '')?.[0]].filter(Boolean);
export function claudeWorkerMatches(row, task, project, aliases) {
  return row.basis === CLAUDE_SOURCE && aliases.same(row.project, project) && claudeTaskIds(row, aliases).includes(task.id);
}

// Hooks have no time to start a CLI. They read the census in the board collector's last snapshot.
function publishedRows(snapshot, now) {
  const block = snapshot?.version === 1 ? snapshot.blocks?.claudeWorkers : null;
  const age = now - Date.parse(block?.updatedAt);
  if (block?.stale !== false || !Array.isArray(block.data) || !(age >= 0 && age <= PUBLISHED_MAX_AGE_MS)) return null;
  return { data: block.data, at: now - age };
}

export function publishedClaudeState(snapshot, now = Date.now()) {
  const census = publishedRows(snapshot, now);
  if (!census) return () => 'unknown';
  return (task, project, aliases) => {
    const states = census.data.filter(row => row.state !== 'finished' && claudeWorkerMatches(row, task, project, aliases)).map(row => row.state);
    if (states.some(liveState)) return 'live';
    // This census is too old to show the worker of a task that has just become running. The next one decides.
    const changedAt = task.state === 'running' ? Date.parse(task.stateUpdatedAt) : NaN;
    if (changedAt <= now && census.at < changedAt + APPEAR_GRACE_MS) return 'pending';
    return states.length ? 'unknown' : 'absent';
  };
}

// What the project's orchestrator must hear about its Claude workers. `kind` is
// - finished or exited: the turn ended, and the task is open or not on the board (`listed` false);
// - waiting: the worker asks for an answer, which must come from its orchestrator, or its permission check has been open
//   for five minutes (`approvalSince`);
// - open: the task is closed, but the session still has a process or an open question;
// - idle: the worker has waited for two hours in an open task that is not blocked or parked, and no other session works on it.
// The key changes only when the session takes another turn, so the later exit of an idle process, or the stop of a
// waiting one, is the same notice. One turn can hold several permission checks, so each has its own key, and `turn` is
// recorded with it. Sessions that no orchestrator launched or linked are left out.
export function publishedClaudeFinishes(snapshot, { tasks, project }, aliases, now = Date.now(), archive = []) {
  let archived;
  const census = publishedRows(snapshot, now)?.data ?? [];
  const occupied = (row, ids) => census.some(other => other !== row && ['running', 'needs-attention'].includes(other.state)
    && other.basis === CLAUDE_SOURCE && aliases.same(other.project, project) && claudeTaskIds(other, aliases).some(id => ids.includes(id)));
  return census.flatMap(row => {
    if (row.basis !== CLAUDE_SOURCE || !row.assigned || !aliases.same(row.project, project)) return [];
    // `board.mjs unlink` can be newer than the snapshot.
    if (row.placedByLink && !tasks.some(task => task.links?.some(link => link.thread === row.placedByLink))) return [];
    const at = Date.parse(row.lastActivityAt), age = now - at;
    const ended = row.state === 'needs-attention' ? 'waiting' : row.state === 'finished' ? 'finished'
      : row.state === 'interrupted' && age > EXIT_GRACE_MS ? 'exited' : row.state === 'idle' && age >= CLAUDE_IDLE_NOTICE_MS ? 'idle' : null;
    if (!ended || !(age <= CLAUDE_STALE_MS)) return [];
    const ids = claudeTaskIds(row, aliases), turn = `${row.id}:${at}`;
    const approvalSince = Date.parse(row.approvalSince) || null, key = approvalSince ? `approve:${row.id}:${approvalSince}` : turn;
    const found = tasks.filter(task => ids.includes(task.id)).map(task => tasks.find(({ id }) => id === task.aliasOf) ?? task);
    if (ended === 'idle' && occupied(row, ids)) return [];
    const notice = { key: ended === 'idle' ? `idle:${key}` : key, turn, approvalSince, at, kind: ended, listed: true, name: row.name, session: row.sessionShortId, attention: row.attention };
    const task = found.find(task => !closedTask(task));
    if (task) return ended === 'idle' && ['blocked', 'parked'].includes(task.state) ? [] : [{ ...notice, task: task.id }];
    archived ??= new Map(archive.map(({ task }) => [task?.id, task]));
    const closed = found[0] ?? ids.map(id => archived.get(id)).find(Boolean);
    if (!closed) return [{ ...notice, task: row.task, listed: false }];
    return row.sessionShortId && (ended === 'waiting' || ended === 'finished' && row.open)
      ? [{ ...notice, key: `open:${key}`, kind: 'open', waiting: ended === 'waiting', pid: row.pid, task: closed.id }] : [];
  });
}
