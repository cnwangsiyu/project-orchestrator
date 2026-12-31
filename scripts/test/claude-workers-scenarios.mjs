import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'claude-workers-')));
const home = path.join(scratch, 'home'), root = path.join(home, '.claude/orchestrator'), shared = path.join(root, '_shared');
const dataRoot = path.join(home, 'code/.claude-data/orchestrator'), projects = path.join(home, '.claude/projects');
Object.assign(process.env, { HOME: home, RULES_SHARED: shared, ORCH_DATA_ROOT: dataRoot });
delete process.env.ORCH_ROOT; delete process.env.CLAUDE_CONFIG_DIR;
const { addClaudeWorkers, claudeModelLabel, claudeTaskPath, claudeTaskRoots, claudeWorkers, classifyClaudeSession,
  publishedClaudeFinishes, publishedClaudeState, readClaudeActivity, claudeLinks, CLAUDE_STALE_MS } = await import('../lib/claude-workers.mjs');
const { readBoardAliases } = await import('../lib/board-projects.mjs');
const { workerStatus } = await import('../lib/board-reconcile.mjs');
const { continuationReason, continuationIssues, nudgeContinuation, readContinuation } = await import('../lib/continuation.mjs');
const { isNightMode } = await import('../lib/night-mode.mjs');
const { linkTask, setTask, readBoard } = await import('../lib/task-board.mjs');
const { statusMismatches } = await import('../lib/task-status.mjs');
const { parseClaudeWorkers, parseWorkers } = await import('../board/sources.mjs');
const { collect, taskStatus } = await import('../board/collect.mjs');

const now = Date.now(), minute = 60_000, iso = at => new Date(at).toISOString();
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let sequence = 0;
const session = (cwd, fields = {}) => ({ pid: 100, id: 'abcd1234', cwd, kind: 'background', startedAt: now - 30 * minute,
  sessionId: uuid(++sequence), name: path.basename(cwd), status: 'busy', state: 'working', ...fields });
const transcript = async (row, records, dir = row.cwd.replace(/[^a-zA-Z0-9]/g, '-')) => {
  const file = path.join(projects, dir, `${row.sessionId}.jsonl`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, records.map(record => JSON.stringify(record)).join('\n') + '\n');
  return file;
};
const said = (model, at, extra = {}) => ({ type: 'assistant', isSidechain: false, effort: 'medium', timestamp: iso(at),
  message: { model, content: [{ type: 'text', text: 'SECRET-BODY' }] }, ...extra });
const census = (sessions, options = {}) => claudeWorkers({ shared, home, now, list: async () => JSON.stringify(sessions), ...options });

try {
  await Promise.all([shared, dataRoot, path.join(root, 'video-agent'), path.join(dataRoot, 'lynx-view')].map(dir => fs.mkdir(dir, { recursive: true })));
  await fs.symlink(path.join(dataRoot, 'lynx-view'), path.join(root, 'lynx-view'));
  await fs.writeFile(path.join(shared, 'orchestrators.txt'), 'Named orchestrator\n');

  // Values seen in `claude agents --json`, plus the documented prompt waits.
  for (const [fields, expected] of [
    [{ pid: 1, status: 'busy', state: 'working' }, 'running'],
    [{ pid: 1, status: 'idle', state: 'working' }, 'idle'], // It ended its turn to wait. The task is not finished.
    [{ pid: 1, status: 'busy', state: 'done' }, 'running'], // A background command is still running.
    [{ pid: 1, status: 'busy', state: 'blocked' }, 'needs-attention'],
    [{ pid: 1, status: 'waiting', state: 'working', waitingFor: 'permission prompt' }, 'needs-attention'],
    [{ state: 'blocked' }, 'needs-attention'],
    [{ pid: 1, status: 'idle', state: 'done' }, 'finished'],
    [{ state: 'stopped' }, 'finished'], [{ state: 'failed' }, 'finished'],
    [{ state: 'working' }, 'interrupted'],
    [{ pid: 1, status: 'new-value', state: 'new-value' }, 'unknown'],
  ]) assert.equal(classifyClaudeSession(fields), expected, JSON.stringify(fields));

  const roots = claudeTaskRoots({ shared, home });
  const place = cwd => { const found = claudeTaskPath(cwd, roots); return found && [found.project, found.task]; };
  for (const base of [root, dataRoot]) {
    assert.deepEqual(place(`${base}/video-agent/tasks/W1622-first`), ['video-agent', 'W1622-first']);
    assert.deepEqual(place(`${base}/video-agent/tasks/W1622-first/worktree/scripts`), ['video-agent', 'W1622-first']);
    assert.deepEqual(place(`${base}/lynx-view/tasks/T9`), ['lynx-view', 'T9']);
    assert.deepEqual(place(`${base}/_shared/tasks/R-one/worktree`), ['orchestrator', 'R-one']);
  }
  for (const cwd of [home, root, `${root}/video-agent`, `${root}/video-agent/tasks`, `${root}/_shared/routing-review`,
    `${root}/../elsewhere/tasks/W1`, `${home}/code/repo/tasks/W1`, 'relative/tasks/W1', undefined]) assert.equal(place(cwd), null, String(cwd));

  for (const [id, label] of [['claude-opus-5-6', 'Opus 5.6'], ['claude-haiku-4-5-20251001', 'Haiku 4.5'], ['claude-fable-5', 'Fable 5'],
    ['claude-sonnet-5-5[1m]', 'Sonnet 5.5'], ['gpt-6.2-sol', 'gpt-6.2-sol'], [null, '']]) assert.equal(claudeModelLabel(id), label);

  const busy = session(`${dataRoot}/video-agent/tasks/W1622-first-export`);
  const nested = session(`${root}/_shared/tasks/R-one/worktree`, { name: 'R-one' });
  const asking = session(`${root}/video-agent/tasks/W1700-ask`, { status: 'waiting', waitingFor: 'permission prompt' });
  const parkedQuestion = session(`${root}/video-agent/tasks/W1701-question`, { pid: undefined, status: undefined, state: 'blocked', startedAt: now - 5 * 3600_000 });
  const abandoned = session(`${root}/video-agent/tasks/W671-old`, { pid: undefined, status: undefined, state: 'blocked', startedAt: now - 2 * CLAUDE_STALE_MS });
  const idle = session(`${root}/video-agent/tasks/W1096-old`, { status: 'idle', state: 'done', startedAt: now - 30 * 86_400_000 });
  const gone = session(`${root}/video-agent/tasks/W1702-gone`, { pid: undefined, status: undefined });
  const main = session(`${root}/video-agent/tasks/W1-main`, { name: 'Video Agent Kit 主对话' });
  const named = session(`${root}/video-agent/tasks/W2-main`, { name: 'Named orchestrator' });
  const interactive = session(`${root}/video-agent/tasks/W1703-terminal`, { kind: 'interactive' });
  const elsewhere = session(`${home}/code/repo`);
  const all = [busy, nested, asking, parkedQuestion, abandoned, idle, gone, main, named, interactive, elsewhere];

  // The last main-thread model wins, across a chunk boundary and past subagent and synthetic rows.
  const file = await transcript(busy, [said('claude-sonnet-5-5', now - 20 * minute), said('claude-opus-5-6', now - 9 * minute),
    said('claude-haiku-5-5', now - 8 * minute, { isSidechain: true }), said('<synthetic>', now - 7 * minute),
    { type: 'user', isSidechain: false, timestamp: iso(now - 6 * minute), message: { content: 'x'.repeat(700_000) } }, { type: 'custom-title' }]);
  assert.deepEqual(await readClaudeActivity(file), { model: 'claude-opus-5-6', effort: 'medium', lastActivityAt: now - 6 * minute });
  // A session that later moved keeps its transcript under the original directory.
  await transcript(nested, [said('claude-opus-5-6', now - minute)], 'original-directory');

  const found = await census(all);
  assert.equal(found.state, 'ok');
  assert.deepEqual(found.threads.map(row => [row.task, row.project, row.state, row.attention]).sort(), [
    ['R-one', 'orchestrator', 'running', undefined], ['W1622-first-export', 'video-agent', 'running', undefined],
    ['W1700-ask', 'video-agent', 'needs-attention', 'permission prompt'], ['W1701-question', 'video-agent', 'needs-attention', 'reply needed'],
  ]);
  assert.deepEqual(found.unresolved.map(row => [row.task, row.state]), [['W1702-gone', 'interrupted']]);
  const first = found.threads.find(row => row.task === 'W1622-first-export');
  assert.deepEqual([first.model, first.effort, first.startedAt, first.lastActivityAt], ['claude-opus-5-6', 'medium', busy.startedAt, now - 6 * minute]);
  assert.equal(found.threads.find(row => row.task === 'R-one').model, 'claude-opus-5-6');
  assert.doesNotMatch(JSON.stringify(found), /SECRET-BODY/);

  // Failure is unknown, never an empty census.
  const failure = async list => (await census([], { list })).reason;
  assert.match(await failure(async () => { throw Object.assign(Error('x'), { code: 'ENOENT' }); }), /not found/);
  assert.match(await failure(async () => { throw Object.assign(Error('x'), { killed: true }); }), /timed out/);
  assert.match(await failure(async () => 'not json'), /not recognized/);
  assert.match(await failure(async () => '{}'), /not recognized/);

  // The census replaces event-log rows for the same session, and drops one whose turn has finished.
  const logged = (row, extra) => ({ account: 'claude', followerCommand: 'claude', thread: row.sessionId, project: 'video-agent', task: 'from-log', ...extra });
  const codex = { account: 'trae', thread: 'hub', followerCommand: null };
  const running = await addClaudeWorkers({ threads: [codex, logged(busy, { owner: 'owner-1', task: 'W1622' }), logged(idle)],
    unresolved: [logged(gone), { ...logged(idle), thread: 'unlisted' }], byAccount: { trae: [codex] } },
  { shared, home, now, list: async () => JSON.stringify(all) });
  const { processes, ...listed } = running.claudeWorkers;
  assert.deepEqual(listed, { state: 'ok', finished: [] });
  // CPU attribution needs every session that has a process, idle ones and main conversations included.
  assert.equal(processes.length, all.filter(row => row.pid).length);
  assert.ok(processes.some(row => row.kind === 'worker' && row.project === 'video-agent' && row.task === 'W1622-first-export'));
  assert.ok(processes.some(row => row.kind === 'main' && row.task === null));
  assert.ok(processes.every(row => Object.keys(row).join() === 'pid,name,kind,project,task'), 'no directories or session ids');
  assert.equal(running.threads.filter(row => row.thread === busy.sessionId).length, 1);
  assert.deepEqual((({ owner, task }) => [owner, task])(running.threads.find(row => row.thread === busy.sessionId)), ['owner-1', 'W1622']);
  assert.equal(running.threads.some(row => row.thread === idle.sessionId), false);
  assert.deepEqual(running.unresolved.map(row => row.thread), ['unlisted', gone.sessionId]);
  assert.deepEqual([running.byAccount.trae.length, running.byAccount.claude.length], [1, 4]);
  const blind = await addClaudeWorkers({ threads: [codex], unresolved: [], byAccount: { trae: [codex] } },
    { shared, home, now, list: async () => { throw Error('broken'); } });
  assert.deepEqual([blind.claudeWorkers.state, blind.threads], ['unknown', [codex]]);

  // Link check: full id, bare ticket, waiting worker; other tasks and projects stay absent, a failed census is unknown.
  const aliases = readBoardAliases(shared), live = { threads: found.threads, unresolved: found.unresolved, claudeWorkers: { state: 'ok' } };
  const linked = (id, project = 'video-agent', data = live) => workerStatus(data, { id }, project, aliases);
  assert.deepEqual(['W1622-first-export', 'W1622', 'W1700-ask', 'W162', 'W1622-other', 'W1096-old', 'W1702-gone'].map(id => linked(id)),
    ['live', 'live', 'live', 'absent', 'absent', 'absent', 'unknown']);
  assert.equal(linked('W1622', 'lynx-view'), 'absent');
  assert.equal(linked('R-one', 'project-orchestrator'), 'live', 'shared tasks match board aliases of the rules project');
  assert.equal(linked('anything', 'video-agent', { threads: [], unresolved: [], claudeWorkers: { state: 'unknown' } }), 'unknown');

  const task = (id, state = 'running') => ({ id, title: id, state, next: 'go on', blocker: '', deps: [], auto: { workers: [] },
    stateUpdatedAt: iso(now - 2 * 3600_000), updatedAt: iso(now - 2 * 3600_000) });
  const board = { project: 'video-agent', schemaVersion: 1, tasks: [task('W1622'), task('W1800-ghost'), task('W1700-ask', 'queued'), task('W1801-ready', 'queued')] };
  const mismatches = statusMismatches({ board, live: found.threads.filter(row => row.project === 'video-agent' && row.task !== 'W1701-question'),
    claudeWorkers: { state: 'ok' }, queue: [], now });
  assert.deepEqual(mismatches.map(row => row.task ?? row.thread), ['W1800-ghost']);

  // The Stop hook reads the published census instead of starting the CLI.
  const block = (fields = {}) => ({ version: 1, blocks: { claudeWorkers: { stale: false, updatedAt: iso(now), data: parseClaudeWorkers(live, aliases), ...fields } } });
  const issues = snapshot => {
    const state = publishedClaudeState(snapshot, now);
    return continuationIssues(board, { now, aliases, claudeStateOf: row => state(row, 'video-agent', aliases) });
  };
  assert.deepEqual(issues(block()).map(row => [row.task, row.reconcileRunning, row.ready]), [['W1800-ghost', true, false], ['W1801-ready', false, true]]);
  assert.match(continuationReason(issues(block())), /W1800-ghost — marked running with no active linked worker: verify/);
  for (const snapshot of [null, {}, block({ stale: true }), block({ updatedAt: iso(now - 6 * minute) }), block({ updatedAt: iso(now + minute) })]) {
    assert.match(continuationReason(issues(snapshot)), /W1622 — marked running with no active linked worker found; Claude worker status UNKNOWN: verify/);
  }
  // A task that has just become running: only a census taken after the change can show that its worker is absent.
  const censusAfter = (id, seconds, { stale = false, changedAt = now - 2 * minute, state = 'running' } = {}) => {
    const row = { ...task(id, state), stateUpdatedAt: iso(changedAt) };
    const claudeState = publishedClaudeState(block({ stale, updatedAt: iso(changedAt + seconds * 1000) }), now);
    return continuationIssues({ ...board, tasks: [row] }, { now, aliases, claudeStateOf: value => claudeState(value, 'video-agent', aliases) });
  };
  assert.deepEqual(censusAfter('W1800-ghost', -14), [], 'a census from before the change proves nothing');
  assert.deepEqual(censusAfter('W1800-ghost', 16), [], 'the new session may not be listed yet');
  assert.deepEqual(censusAfter('W1702-gone', -14), [], 'nor does an earlier session that ended');
  assert.deepEqual(censusAfter('W1622', 90), [], 'the later census lists the worker');
  assert.match(continuationReason(censusAfter('W1800-ghost', 90)), /W1800-ghost — marked running with no active linked worker: verify/);
  for (const late of [censusAfter('W1800-ghost', -14, { stale: true }), censusAfter('W1800-ghost', -14, { changedAt: now - 5 * minute })])
    assert.match(continuationReason(late), /W1800-ghost — marked running with no active linked worker found; Claude worker status UNKNOWN: verify/);
  assert.equal(censusAfter('W1801-ready', -14, { state: 'queued' })[0].ready, true, 'other states do not wait for a census');
  await fs.writeFile(path.join(root, 'video-agent/board.json'), JSON.stringify(board));
  await fs.mkdir(path.join(shared, 'board'), { recursive: true });
  await fs.writeFile(path.join(shared, 'board/snapshot.json'), JSON.stringify(block()));
  assert.deepEqual((await readContinuation('video-agent', { shared, now })).issues.map(row => row.task), ['W1800-ghost', 'W1801-ready']);

  // Collector: rows, counts and history with a good census, then a failed one.
  const data = path.join(scratch, 'data');
  let output = JSON.stringify({ ...live, threads: [...live.threads, { account: 'trae', thread: 'hub', runId: 'hub', project: 'video-agent', task: 'W1900',
    name: 'W1900', model: 'gpt-6.2-sol', startedAt: now - minute, lastActivityAt: now }] });
  let censusCalls = 0;
  const command = async (bin, args) => {
    if (args.includes('--running')) { censusCalls++; if (output) return output; }
    throw Error('fixture: unavailable');
  };
  const run = at => collect({ data, shared, home, now: at, command, labels: { local: '主 mini', 'mini2-exec-1': 'mini2' },
    sourcePaths: { vakRoot: scratch, nightlyRoot: scratch, productionReleases: path.join(scratch, 'none'), kitRepo: scratch }, quotaSource: async () => ({ items: [], hubs: [] }) });
  const good = await run(now);
  assert.equal(censusCalls, 1, 'every consumer shares one census per refresh');
  const shown = Object.fromEntries(good.tasks.map(row => [row.task, row]));
  assert.deepEqual(Object.keys(shown).sort(), ['R-one', 'W1622-first-export', 'W1700-ask', 'W1701-question', 'W1702-gone', 'W1900']);
  assert.deepEqual((({ state, account, model, effort, startedAt, lastActivityAt }) => ({ state, account, model, effort, startedAt, lastActivityAt }))(shown['W1622-first-export']),
    { state: 'running', account: 'claude', model: 'Opus 5.6', effort: 'medium', startedAt: iso(busy.startedAt), lastActivityAt: iso(now - 6 * minute) });
  assert.equal(shown['W1622-first-export'].title, 'W1622', 'the task board title, found by ticket');
  assert.equal(shown['R-one'].title, 'R-one', 'the session name without a board row');
  assert.deepEqual([shown['W1700-ask'].state, shown['W1702-gone'].state], ['needs-attention', 'interrupted']);
  assert.match(shown['W1700-ask'].stateReason, /等待权限批准/);
  assert.match(shown['W1701-question'].stateReason, /等待你回复/);
  assert.deepEqual(good.continuation.find(row => row.project === 'video-agent').items.map(row => row.task).filter(id => id === 'W1622'), []);
  const archived = (await fs.readFile(path.join(data, 'history', `${iso(now).slice(0, 10)}.compact.ndjson`), 'utf8')).trim().split('\n').map(line => JSON.parse(line)).at(-1);
  assert.equal(archived.tasks.filter(row => row.account === 'claude').length, 5, 'the slider replays Claude rows');
  assert.deepEqual(archived.blocks.claudeWorkers, { updatedAt: iso(now), stale: false });

  const sample = JSON.parse(output);
  output = JSON.stringify({ ...sample, threads: sample.threads.filter(row => row.account !== 'claude'), unresolved: [], claudeWorkers: { state: 'unknown', reason: 'claude agents: timed out' } });
  const failed = await run(now + 1000);
  assert.deepEqual([failed.blocks.claudeWorkers.stale, failed.blocks.workers.stale], [true, false], 'hub workers stay current');
  assert.match(failed.blocks.claudeWorkers.error, /timed out/);
  assert.equal(failed.tasks.filter(row => row.account === 'claude').length, 5, 'the last good rows stay visible');
  await fs.rm(path.join(data, 'snapshot.json'));
  const cold = await run(now + 2000);
  assert.equal(cold.blocks.claudeWorkers.updatedAt, null);
  assert.equal(parseWorkers(live, aliases).length, 0, 'Claude rows are not counted twice');

  // 2026-12-29: W1622, W1630 and W1634b were idle in an unfinished task for hours, and the page showed them as running.
  // A worker whose own background command runs is `busy`, however long ago it last wrote.
  const hour = 60 * minute, day = 24 * hour, opened = now - 25 * hour - 5 * minute;
  const blockedTask = (id, state, blocker) => ({ ...task(id, state), blocker });
  await fs.writeFile(path.join(root, 'video-agent/board.json'), JSON.stringify({ ...board, tasks: [task('W1622'),
    blockedTask('W1630', 'blocked', 'external:12-30 01:00 nightly result'), blockedTask('W1634', 'parked', 'dep:W1630'), blockedTask('W1635', 'review', 'external:owner review and disposition'),
    task('W1636'), blockedTask('W1637', 'blocked', 'dep:owner-verify')] }));
  const idleRow = (id, quiet, fields) => ({ row: session(`${dataRoot}/video-agent/tasks/${id}`, { status: 'idle', startedAt: opened, id: id.toLowerCase(), ...fields }), quiet });
  const waitingRows = [idleRow('W1622', 3 * hour + 12 * minute), idleRow('W1630', 20 * minute), idleRow('W1634', 2 * day + hour), idleRow('W1635', 0), idleRow('W1637', hour),
    idleRow('W1636', 2 * hour, { status: 'busy' }), idleRow('W1638', 2 * hour, { status: 'busy', state: 'done' }),
    // Two sessions for one task: the one that works is shown, although the idle one is newer.
    idleRow('W1639', minute, { status: 'busy' }), idleRow('W1639', 5 * minute, { startedAt: now - hour })];
  for (const { row, quiet } of waitingRows) await transcript(row, [said('claude-opus-5-6', now - quiet)]);
  const idleCensus = await addClaudeWorkers({ threads: [], unresolved: [], byAccount: {} },
    { shared, home, now, list: async () => JSON.stringify(waitingRows.map(({ row }) => row)) });
  output = JSON.stringify(idleCensus);
  const waitingPage = await run(now + 3000);
  const reasons = Object.fromEntries(waitingPage.tasks.filter(row => row.account === 'claude').map(row => [row.task, [row.state, row.stateReason]]));
  assert.deepEqual(reasons, {
    W1622: ['idle', '空闲 3 小时 12 分钟'],
    W1630: ['idle', '空闲 20 分钟 · 任务板标为受阻，等外部条件：12-30 01:00 nightly result'],
    W1634: ['idle', '空闲 2 天 1 小时 · 任务板已搁置，等任务：W1630'],
    W1635: ['idle', '空闲 不到 1 分钟'],
    W1637: ['idle', '空闲 1 小时 · 任务板标为受阻，等主对话处理'],
    W1636: ['running', '会话已开 1 天 1 小时，最近活动 2 小时前'],
    W1638: ['running', '会话已开 1 天 1 小时，最近活动 2 小时前'],
    W1639: ['running', '会话已开 1 天 1 小时，最近活动 1 分钟前'],
  });
  // The board link check and the finish reminder agree: an idle worker is linked and has not finished.
  const idleBoard = { ...board, tasks: [task('W1622')] };
  const idleSnapshot = { version: 1, blocks: { claudeWorkers: waitingPage.blocks.claudeWorkers } };
  assert.equal(workerStatus(idleCensus, { id: 'W1622' }, 'video-agent', aliases), 'live');
  const idleState = publishedClaudeState(idleSnapshot, now + 3000);
  assert.deepEqual(continuationIssues(idleBoard, { now, aliases, claudeStateOf: row => idleState(row, 'video-agent', aliases) }), []);
  assert.deepEqual(publishedClaudeFinishes(idleSnapshot, idleBoard, aliases, now + 3000), []);

  // Page text for each case.
  const html = await fs.readFile(fileURLToPath(new URL('../board/page.html', import.meta.url)), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const label = vm.runInNewContext(`${script.match(/function queueLabel[\s\S]*?\n}\n/)[0]}${script.match(/function status\(task\)[\s\S]*?\n}\n/)[0]}status`);
  assert.deepEqual([...label({ state: 'needs-attention', stateRank: 0 })], ['warn', '等你', 0]);
  assert.deepEqual([...label({ state: 'running', stateRank: 2 })], ['ok', '运行中', 2]);
  assert.equal(label({ state: 'unknown' })[1], '状态未知');
  assert.deepEqual([...label({ state: 'idle', stateRank: 3 })], ['idle', '等待中', 3]);

  // The quota CLI uses the same census, through a `claude` found only in PATH.
  const bin = path.join(scratch, 'bin');
  await fs.mkdir(bin);
  const cli = async body => {
    await fs.writeFile(path.join(bin, 'claude'), `#!/bin/sh\n[ "$*" = "agents --json --all" ] || exit 1\n${body}\n`, { mode: 0o755 });
    return JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../quota.mjs', import.meta.url)), '--running', '--json'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } }));
  };
  await fs.writeFile(path.join(scratch, 'agents.json'), JSON.stringify([busy, idle, main]));
  const viaCli = await cli(`cat '${path.join(scratch, 'agents.json')}'`);
  assert.deepEqual([viaCli.claudeWorkers.state, viaCli.claudeWorkers.finished, viaCli.threads.map(row => row.task)], ['ok', [], ['W1622-first-export']]);
  assert.deepEqual(viaCli.claudeWorkers.processes.map(row => row.kind), ['worker', 'worker', 'main']);
  assert.equal((await cli('exit 3')).claudeWorkers.state, 'unknown');

  // T521: a session attached with board.mjs link counts by its id, whatever its directory or name.
  const project = 'webview-links', file2 = path.join(shared, 'board/snapshot.json');
  const full = session(`${home}/code/repo`, { name: 'unrelated-name', id: undefined });
  const short = session(`${root}/${project}/tasks/other-directory`, { name: 'another-name' });
  Object.assign(short, { id: 'abcdef12', sessionId: `abcdef12${short.sessionId.slice(8)}` });
  const hubThread = session(`${home}/code/repo`, { name: 'hub-owned' });
  const lead = session(`${home}/code/repo`, { name: 'Webview 主对话' });
  for (const id of ['T521', 'T522', 'T523', 'T524', 'T525']) setTask(project, id, { state: 'running', next: 'fix it' }, now - 3600_000);
  linkTask(project, 'T521', full.sessionId);
  linkTask(project, 'T522', 'abcdef12');
  linkTask(project, 'T523', hubThread.sessionId, 'trae');
  linkTask(project, 'T524', lead.sessionId);
  assert.equal((await claudeLinks(shared)).has(hubThread.sessionId), false, 'a link that names a hub account is not a Claude session');
  let at = now - 10 * minute;
  const sessions = () => [full, short, hubThread, lead];
  for (const row of sessions()) await transcript(row, [said('claude-opus-5-6', at)]);
  const publish = async (time = now) => {
    const value = await addClaudeWorkers({ threads: [], unresolved: [], byAccount: {} }, { shared, home, now: time, list: async () => JSON.stringify(sessions()) });
    const snapshot = { version: 1, blocks: { claudeWorkers: { stale: false, updatedAt: iso(time), data: parseClaudeWorkers(value, aliases) } } };
    await fs.writeFile(file2, JSON.stringify(snapshot));
    return value;
  };
  let value = await publish();
  assert.deepEqual(value.threads.map(row => [row.project, row.task, row.name]).sort(), [[project, 'T521', 'unrelated-name'], [project, 'T522', 'another-name']]);
  const linkState = id => workerStatus(value, readBoard(project).tasks.find(row => row.id === id), project, aliases);
  assert.deepEqual(['T521', 'T522', 'T523', 'T524'].map(linkState), ['live', 'live', 'absent', 'absent']);
  assert.deepEqual(statusMismatches({ board: readBoard(project), live: value.threads, claudeWorkers: value.claudeWorkers, queue: [], now })
    .map(row => row.task ?? row.thread).sort(), ['T523', 'T524', 'T525'], 'status counts both linked sessions as live and linked');
  const busyIssues = (await readContinuation(project, { shared, now })).issues.map(row => row.task);
  assert.deepEqual(busyIssues, ['T523', 'T524', 'T525'], 'no reminder for a busy linked session');
  for (const id of ['T523', 'T524', 'T525']) setTask(project, id, { state: 'done' }, now);
  assert.equal(await nudgeContinuation(project, now), '');

  // Each finish is reported once: not while busy, not again when the idle process exits, again after another turn.
  const finishLine = /T521 — Claude worker unrelated-name finished; its result needs handling/;
  Object.assign(full, { status: 'idle', state: 'done' });
  value = await publish();
  assert.equal(linkState('T521'), 'absent');
  const [one, two] = await Promise.all([nudgeContinuation(project, now), nudgeContinuation(project, now)]);
  assert.equal([one, two].filter(text => finishLine.test(text)).length, 1, 'concurrent hooks report one finish');
  assert.doesNotMatch(one + two, /T522/);
  assert.doesNotMatch(await nudgeContinuation(project, now + minute), finishLine);
  Object.assign(full, { pid: undefined, status: undefined });
  await publish();
  assert.doesNotMatch(await nudgeContinuation(project, now + minute), finishLine, 'the exit of an idle process is the same finish');
  Object.assign(full, { pid: 101, status: 'idle', startedAt: now });
  await publish();
  assert.doesNotMatch(await nudgeContinuation(project, now + minute), finishLine, 'so is a restart of the idle process');
  await transcript(full, [said('claude-opus-5-6', at), said('claude-opus-5-6', at + 5 * minute)]);
  await publish();
  assert.match(await nudgeContinuation(project, now + minute), finishLine, 'a later turn is a new finish');

  // A process that dies in the middle of a turn is reported after the restart grace.
  Object.assign(short, { pid: undefined, status: undefined, state: 'working' });
  await transcript(short, [said('claude-opus-5-6', now - minute)]);
  await publish();
  assert.doesNotMatch(await nudgeContinuation(project, now), /T522 — Claude worker/);
  await transcript(short, [said('claude-opus-5-6', now - 6 * minute)]);
  await publish();
  assert.match(await nudgeContinuation(project, now), /T522 — Claude worker another-name \(session abcdef12\) exited before finishing its turn/);
  // Closed tasks, old finishes and an unreadable census stay silent.
  Object.assign(short, { state: 'done' });
  await transcript(short, [said('claude-opus-5-6', now - 2 * minute)]);
  await publish();
  const quiet = JSON.parse(await fs.readFile(file2, 'utf8'));
  quiet.blocks.claudeWorkers.stale = true;
  await fs.writeFile(file2, JSON.stringify(quiet));
  assert.doesNotMatch(await nudgeContinuation(project, now), /Claude worker another-name/);
  await transcript(short, [said('claude-opus-5-6', now - 2 * CLAUDE_STALE_MS)]);
  assert.deepEqual((await publish()).claudeWorkers.finished.map(row => row.task), ['T521']);
  await transcript(short, [said('claude-opus-5-6', now - 2 * minute)]);
  setTask(project, 'T522', { state: 'done' }, now);
  await publish();
  assert.doesNotMatch(await nudgeContinuation(project, now), /Claude worker another-name/);
  setTask(project, 'T522', { state: 'blocked', blocker: 'resource:Claude session' }, now);

  // Lynx T491 (2026-12-29): the worker ended with a question, and its task was not on the board. Job state as the supervisor wrote it.
  const lynx = 'lynx-view', jobs = path.join(home, '.claude/jobs'), question = 'decide whether to push f3208da7df9 on f/t491-record-music-start';
  const launch = (thread = uuid(900)) => ['--permission-mode', 'bypassPermissions', '-n', 'worker', '--settings', JSON.stringify({ remoteControlAtStartup: false,
    hooks: { Stop: [{ hooks: [{ type: 'command', command: `exec '/node' '/kit/scripts/hooks/claude-worker-process.mjs' '${thread}' '${uuid(901)}' '/shared'` }] }] } })];
  const jobState = async (row, fields) => {
    await fs.mkdir(path.join(jobs, row.id), { recursive: true });
    await fs.writeFile(path.join(jobs, row.id, 'state.json'), JSON.stringify({ state: 'done', tempo: 'idle', respawnFlags: launch(), ...fields }));
  };
  const blocked = (text, extra) => ({ state: 'blocked', tempo: 'blocked', needs: text, needsAsk: { id: 'ask', text }, ...extra });
  const worker = async (id, name, fields, job, cwd = `${dataRoot}/${lynx}/tasks/${name}`) => {
    const row = session(cwd, { id, name, pid: undefined, status: undefined, state: 'done', ...fields });
    await transcript(row, [said('claude-opus-5-6', now - 10 * minute)]);
    await jobState(row, job);
    return row;
  };
  const publishRows = async (rows, at = now) => {
    const value = await addClaudeWorkers({ threads: [], unresolved: [], byAccount: {} }, { shared, home, now: at, list: async () => JSON.stringify(rows) });
    const text = JSON.stringify({ version: 1, blocks: { claudeWorkers: { stale: false, updatedAt: iso(at), data: parseClaudeWorkers(value, aliases) } } });
    await fs.writeFile(file2, text);
    return text;
  };
  const claudeLines = async (rows, slug = lynx, at = now) => {
    await publishRows(rows, at);
    return (await nudgeContinuation(slug, at)).split('\n').filter(line => line.includes('Claude worker '));
  };
  const add = id => ` | not on the board; add it: board.mjs set ${id} --project ${lynx} --state review --next "<next step>"`;
  const t491 = await worker('c43df6c4', 'T491', { state: 'blocked' }, blocked(question));
  assert.doesNotMatch(await publishRows([t491]), /f3208da7df9/, 'the board snapshot does not hold the question');
  assert.deepEqual(await claudeLines([t491]), [`- T491 — Claude worker T491 (session c43df6c4) waits for your answer: ${question}${add('T491')}`]);
  assert.deepEqual(await claudeLines([t491]), [], 'one question is reported once');
  await jobState(t491, { state: 'stopped', needsAsk: { id: 'ask', text: question } });
  assert.deepEqual(await claudeLines([{ ...t491, state: 'stopped' }]), [], 'the stop of a reported worker is not another finish');

  // On the board: no suggestion. One line, at most 200 characters. A worker whose own background job runs is not waiting yet.
  setTask(lynx, 'T492', { state: 'running', next: 'go on' }, now);
  const t492 = await worker('t4920000', 'T492', { state: 'blocked' }, { ...blocked(`first\nsecond ${'x'.repeat(300)}`), tempo: 'active' });
  assert.deepEqual(await claudeLines([t492]), []);
  await jobState(t492, blocked(`first\nsecond ${'x'.repeat(300)}`));
  assert.deepEqual(await claudeLines([t492]), [`- T492 — Claude worker T492 (session t4920000) waits for your answer: first second ${'x'.repeat(187)}`]);

  // Lynx T509 and T510 (2026-12-29): the job state asks for an approval while a permission check runs. Most checks end by
  // themselves within two minutes. The supervisor writes the state once, at the start, without needsAsk.
  const second = 1000, checking = { pid: 9, status: 'busy', state: 'blocked' };
  const approval = (since, command = 'npm test') => ({ state: 'blocked', tempo: 'blocked', needs: `approve Bash: ${command}`, updatedAt: iso(since) });
  const active = { state: 'working', tempo: 'active' };
  const pageState = async (row, at) => {
    const [shownRow] = JSON.parse(await publishRows([row], at)).blocks.claudeWorkers.data, { state, stateReason } = taskStatus(shownRow, {}, at);
    return `${state} ${stateReason}`;
  };
  for (const id of ['T531', 'T532', 'T533', 'T534']) setTask(lynx, id, { state: 'running', next: 'go on' }, now);
  // Short: silent, and the board page shows a running worker.
  const t531 = await worker('eeee0001', 'T531', checking, approval(now));
  for (const at of [now, now + 2 * minute, now + 5 * minute - second]) assert.deepEqual(await claudeLines([t531], lynx, at), [], 'a running permission check is no question');
  assert.match(await pageState(t531, now + 2 * minute), /^running /);
  assert.equal((await census([t531], { now: now + 2 * minute })).threads[0].attention, undefined, 'the quota CLI and task status read this field');
  // Still open after five minutes: the held reminder goes out once and names the approval.
  const approvalLine = (id, short, command = 'npm test') => `- ${id} — Claude worker ${id} (session ${short}) waits for a permission approval, not for an answer: approve Bash: ${command}`;
  assert.match(await pageState(t531, now + 5 * minute), /^needs-attention 等待权限批准/);
  assert.doesNotMatch(await publishRows([t531], now + 5 * minute), /npm test/, 'the board snapshot does not hold the command');
  assert.deepEqual(await claudeLines([t531], lynx, now + 5 * minute), [approvalLine('T531', 'eeee0001')]);
  assert.deepEqual(await claudeLines([t531], lynx, now + 9 * minute), [], 'one approval is reported once');
  // It ends and another check starts. A subagent's check does not move the main transcript, so only the job state shows it.
  await jobState(t531, active);
  assert.deepEqual(await claudeLines([{ ...t531, state: 'working' }], lynx, now + 10 * minute), []);
  await jobState(t531, approval(now + 11 * minute, 'npm run lint'));
  assert.deepEqual(await claudeLines([t531], lynx, now + 15 * minute), [], 'a new check has its own five minutes');
  assert.deepEqual(await claudeLines([t531], lynx, now + 16 * minute), [approvalLine('T531', 'eeee0001', 'npm run lint')]);
  await jobState(t531, { state: 'stopped' });
  assert.deepEqual(await claudeLines([{ ...t531, pid: undefined, status: undefined, state: 'stopped' }], lynx, now + 17 * minute), [], 'nor is its stop a finish');
  // The check that the census saw has ended, and a new one runs when the reminder is written: held, not recorded.
  const t532 = await worker('eeee0002', 'T532', checking, approval(now));
  await publishRows([t532], now + 6 * minute);
  await jobState(t532, approval(now + 5 * minute + second));
  assert.doesNotMatch(await nudgeContinuation(lynx, now + 6 * minute), /T532 — Claude worker/);
  assert.deepEqual(await claudeLines([t532], lynx, now + 11 * minute), [approvalLine('T532', 'eeee0002')]);
  // Real questions go out at once: one that begins with the same word, a plan, and new MCP servers.
  const t533 = await worker('eeee0003', 'T533', checking, { ...blocked('approve steps 1-3, or choose the other plan'), updatedAt: iso(now) });
  assert.deepEqual(await claudeLines([t533]), ['- T533 — Claude worker T533 (session eeee0003) waits for your answer: approve steps 1-3, or choose the other plan']);
  for (const [index, needs] of ['approve plan', 'approve 2 new project MCP servers (a, b) — attach to respond'].entries()) {
    const row = await worker(`eeee001${index}`, 'T534', checking, { ...approval(now), needs });
    assert.deepEqual(await claudeLines([row]), [`- T534 — Claude worker T534 (session eeee001${index}) waits for your answer: ${needs}`]);
  }

  // Never a session that the user started, nor an orchestrator, whatever its directory and state.
  const own = { respawnFlags: ['--remote-control', '--permission-mode', 'bypassPermissions'] };
  const never = [await worker('aaaa0001', 'T493', { state: 'blocked' }, blocked('mine?', own)), await worker('aaaa0002', 'T494', {}, own),
    await worker('aaaa0003', 'my-session', { pid: 7, status: 'idle' }, own, `${dataRoot}/${lynx}/tasks/T492`),
    await worker('aaaa0004', 'Lynx Game 主对话', { state: 'blocked' }, blocked('main?'), `${dataRoot}/${lynx}/tasks/T495`),
    await worker('aaaa0005', 'T496', { state: 'blocked' }, blocked('elsewhere?'), `${home}/code/repo`)];
  assert.deepEqual(await claudeLines(never), []);

  // A finish without a board task, and a worker outside every task directory, found through its launch record.
  const thread = uuid(902);
  await fs.mkdir(path.join(shared, 'worker-context/claude'), { recursive: true });
  await fs.writeFile(path.join(shared, 'worker-context/claude', `${thread}.json`), JSON.stringify({ account: 'claude', thread, owner: 'lynx-owner', project: lynx, name: 'T497' }));
  assert.deepEqual(await claudeLines([await worker('bbbb0001', 'T498', {}, {}), await worker('bbbb0002', 'T497', {}, { respawnFlags: launch(thread) }, `${home}/code/repo`)]),
    [['T498', 'bbbb0001'], ['T497', 'bbbb0002']].map(([id, short]) => `- ${id} — Claude worker ${id} (session ${short}) finished; its result needs handling${add(id)}`));

  // A closed task, in the board or its archive, whose session is still open. A stopped or exited one is already closed.
  for (const id of ['T501', 'T502', 'T503', 'T504']) setTask(lynx, id, { state: 'done' }, now);
  await fs.appendFile(path.join(root, lynx, 'board-archive.jsonl'), `${JSON.stringify({ archivedAt: iso(now - minute), project: lynx, task: { id: 'T505', state: 'done' } })}\n`);
  const idleProcess = { pid: process.pid, status: 'idle' };
  const left = [await worker('cccc0001', 'T501', idleProcess, {}), await worker('cccc0002', 'T502', {}, {}),
    await worker('cccc0003', 'T503', { state: 'blocked' }, { state: 'stopped' }), await worker('cccc0004', 'T504', { pid: 9, status: 'busy', state: 'working' }, { state: 'working', tempo: 'active' }),
    await worker('cccc0005', 'T505', { state: 'blocked' }, blocked('keep the branch?'))];
  const closing = (id, short, tail = '') => `- ${id} — closed on the board, but Claude worker ${id} (session ${short}) is still open and idle${tail} | if nothing is left for it, run: claude stop ${short}`;
  assert.deepEqual((await claudeLines(left)).sort(), [closing('T501', 'cccc0001'), closing('T505', 'cccc0005', '; it waits for an answer: keep the branch?')]);
  assert.deepEqual(await claudeLines(left), []);

  // Stopped after the list was made (2026-12-30): the job of a stopped finished session still reads `done`.
  for (const id of ['T506', 'T507']) setTask(lynx, id, { state: 'done' }, now);
  const exitedPid = spawnSync(process.execPath, ['-e', '']).pid;
  const stopped = await worker('cccc0006', 'T506', { pid: exitedPid, status: 'idle' }, {});
  assert.deepEqual(await claudeLines([stopped]), [], 'a stopped session is not still open');
  // Nothing was recorded: the same turn with a process again is still reported, once.
  const resumed = { ...stopped, pid: process.pid };
  assert.deepEqual(await claudeLines([resumed]), [closing('T506', 'cccc0006')]);
  assert.deepEqual(await claudeLines([resumed]), []);
  // An unreadable job state decides nothing.
  const unreadable = await worker('cccc0007', 'T507', { pid: exitedPid, status: 'idle' }, {});
  await publishRows([unreadable]);
  await fs.writeFile(path.join(jobs, unreadable.id, 'state.json'), '{');
  assert.match(await nudgeContinuation(lynx, now), /T507 — closed on the board, but Claude worker T507 \(session cccc0007\) is still open/);

  // Two hours idle in an unfinished task: one reminder with what the worker said last.
  const noon = Date.parse('2026-12-29T20:00:00Z'), night = Date.parse('2026-12-30T08:00:00Z');
  const quietWorker = async (id, task, quiet, { at = noon, job, ...fields } = {}) => {
    const row = session(`${dataRoot}/${lynx}/tasks/${task}`, { id, status: 'idle', startedAt: noon - day, ...fields });
    await transcript(row, [said('claude-opus-5-6', at - quiet)]);
    await jobState(row, { state: 'working', tempo: 'idle', detail: `${task} waits`, ...job });
    return row;
  };
  const idleLines = async (rows, at = noon) => {
    const value = await addClaudeWorkers({ threads: [], unresolved: [], byAccount: {} }, { shared, home, now: at, list: async () => JSON.stringify(rows) });
    const text = JSON.stringify({ version: 1, blocks: { claudeWorkers: { stale: false, updatedAt: iso(at), data: parseClaudeWorkers(value, aliases) } } });
    assert.doesNotMatch(text, /waits for the go file/, 'the board snapshot does not hold what the worker said');
    await fs.writeFile(file2, text);
    return (await nudgeContinuation(lynx, at)).split('\n').filter(line => line.includes('Claude worker '));
  };
  const advice = ' | resume it, or set the task to blocked or parked with the reason';
  for (const [id, state, blocker] of [['T510', 'running'], ['T511', 'blocked', 'external:nightly result'], ['T512', 'parked', 'dep:T510'], ['T513', 'done'], ['T515', 'running'], ['T517', 'running']])
    setTask(lynx, id, { state, next: 'go on', note: 'fixture', ...(blocker && { blocker }) }, noon - day);
  const forgotten = await quietWorker('dddd0001', 'T510', 2 * hour - 1, { job: { detail: `waits for the go file\n${'y'.repeat(300)}` } });
  assert.deepEqual(await idleLines([forgotten]), [], 'not before two hours');
  await transcript(forgotten, [said('claude-opus-5-6', noon - 2 * hour - 5 * minute)]);
  const idleLine = time => `- T510 — Claude worker T510 (session dddd0001) has been idle for ${time} in an unfinished task; it last said: waits for the go file ${'y'.repeat(178)}${advice}`;
  assert.deepEqual(await idleLines([forgotten]), [idleLine('2 h 5 min')]);
  assert.deepEqual(await idleLines([forgotten], noon + hour), [], 'one idle period is reported once');
  await transcript(forgotten, [said('claude-opus-5-6', noon + minute)]);
  assert.deepEqual(await idleLines([forgotten], noon + 2 * hour), [], 'another turn starts a new period');
  assert.deepEqual(await idleLines([forgotten], noon + 2 * hour + minute), [idleLine('2 h 0 min')]);
  // Silent: the board explains the wait, the task is closed, a background job runs, another session works on the task,
  // the worker moved on since the census, or the user started the session.
  const helper = await quietWorker('dddd0007', 'T515', minute, { status: 'busy' });
  const silent = [await quietWorker('dddd0002', 'T511', 3 * hour), await quietWorker('dddd0003', 'T512', 3 * hour), await quietWorker('dddd0004', 'T513', 3 * hour),
    await quietWorker('dddd0005', 'T514', 3 * hour, { status: 'busy' }), await quietWorker('dddd0006', 'T515', 3 * hour), helper,
    await quietWorker('dddd0008', 'T516', 3 * hour, { job: { tempo: 'active' } }), await quietWorker('dddd0009', 'T517', 3 * hour, { job: own })];
  assert.deepEqual(await idleLines(silent), []);
  // Those were held, not consumed: they are reported when the reason ends.
  setTask(lynx, 'T511', { state: 'running', blocker: '' }, noon);
  assert.deepEqual((await idleLines(silent.filter(row => row !== helper))).map(line => line.split(' ')[1]), ['T511', 'T515']);
  // Night mode stops cards, not work: the reminder goes out then too, once, and is not repeated in the morning.
  assert.equal(isNightMode(night), true);
  const overnight = await quietWorker('dddd0010', 'T518', 3 * hour, { at: night });
  assert.deepEqual(await idleLines([overnight], night), [`- T518 — Claude worker T518 (session dddd0010) has been idle for 3 h 0 min in an unfinished task; it last said: T518 waits${advice}`
    + ` | not on the board; add it: board.mjs set T518 --project ${lynx} --state running --next "<next step>"`]);
  assert.deepEqual(await idleLines([overnight], night + 7 * hour), []);

  // The owner's real Stop hook prints it once.
  const preload = path.join(scratch, 'relax-deadline.mjs');
  await fs.writeFile(preload, `process.env.HOOK_DEADLINE_MS = '10000';
const abortTimeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = ms => abortTimeout(ms === 40 ? 1000 : ms);`);
  const stop = () => spawnSync(process.execPath, [`--import=${preload}`, fileURLToPath(new URL('../worker-inbox-hook.mjs', import.meta.url))],
    { encoding: 'utf8', timeout: 15_000, input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'claude-finish-owner', session_title: `${project} 主对话` }) });
  await publish(Date.now());
  const firstStop = stop(), secondStop = stop();
  assert.equal(firstStop.status, 2, firstStop.stderr);
  assert.match(firstStop.stderr, /T522 — Claude worker another-name \(session abcdef12\) finished; its result needs handling/);
  assert.doesNotMatch(secondStop.stderr, /Claude worker another-name/);

  // Task numbers repeat between projects: `link` checks the session's directory, and `unlink` undoes a wrong link.
  {
    const webview = 'webview-followup', lynxDir = `${dataRoot}/lynx-view/tasks/T527`;
    await fs.writeFile(path.join(shared, 'project-aliases.json'), JSON.stringify({ 'vesdk-mainline': webview }));
    const lynxWorker = session(lynxDir, { id: '444fc9d7', status: 'idle', state: 'done' });
    lynxWorker.sessionId = `444fc9d7${lynxWorker.sessionId.slice(8)}`;
    const ownWorker = session(`${dataRoot}/vesdk-mainline/tasks/T600`, { id: 'eeee0600' });
    const outside = session(`${home}/code/repo`, { id: 'eeee0601' });
    const listed = [lynxWorker, ownWorker, outside];
    const listing = path.join(scratch, 'link-agents.json');
    await fs.writeFile(listing, JSON.stringify(listed));
    const board = async (args, body = `cat '${listing}'`) => {
      await fs.writeFile(path.join(bin, 'claude'), `#!/bin/sh\n[ "$*" = "agents --json --all" ] || exit 1\n${body}\n`, { mode: 0o755 });
      return spawnSync(process.execPath, [fileURLToPath(new URL('../board.mjs', import.meta.url)), ...args, '--project', webview],
        { encoding: 'utf8', timeout: 20_000, env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } });
    };
    const linksOf = id => readBoard(webview).tasks.find(row => row.id === id)?.links ?? [];
    const ok = result => { assert.equal(result.status, 0, result.stderr); return result.stdout; };
    const snapshotNow = async () => {
      const value = await addClaudeWorkers({ threads: [], unresolved: [], byAccount: {} }, { shared, home, now, list: async () => JSON.stringify(listed) });
      return { version: 1, blocks: { claudeWorkers: { stale: false, updatedAt: iso(now), data: parseClaudeWorkers(value, readBoardAliases()) } } };
    };
    const notices = (snapshot, project) => publishedClaudeFinishes(snapshot, readBoard(project), readBoardAliases(), now)
      .filter(row => row.session === '444fc9d7').map(row => [row.kind, row.task]);
    await transcript(lynxWorker, [said('claude-opus-5-6', now - 10 * minute)]);
    const cases = {
      'unlink one of two links': async () => {
        setTask(webview, 'T527', { state: 'done' }, now - 3600_000);
        linkTask(webview, 'T527', lynxWorker.sessionId);
        linkTask(webview, 'T527', 'eeee0602');
        const wrong = await snapshotNow();
        assert.deepEqual(notices(wrong, webview), [['open', 'T527']], 'the wrong link asks the wrong owner to stop the worker');
        assert.match(ok(await board(['unlink', 'T527', '--thread', '444fc9d7'])), new RegExp(`unlinked T527 from ${lynxWorker.sessionId}`));
        assert.deepEqual(linksOf('T527'), [{ thread: 'eeee0602' }]);
        assert.equal(readBoard(webview).tasks.find(row => row.id === 'T527').state, 'done');
        assert.deepEqual(notices(wrong, webview), [], 'a snapshot from before the unlink reminds no more');
        const fresh = await snapshotNow();
        assert.deepEqual(notices(fresh, webview), []);
        assert.deepEqual(fresh.blocks.claudeWorkers.data.filter(row => row.sessionShortId === '444fc9d7').map(row => row.project), ['lynx-view']);
      },
      'unknown link': async () => {
        setTask(webview, 'T610', { state: 'running', next: 'x' }, now);
        linkTask(webview, 'T610', 'eeee0610');
        const file = path.join(root, webview, 'board.json'), before = await fs.readFile(file, 'utf8');
        for (const [task, thread] of [['T610', 'eeee0699'], ['T699', 'eeee0610']]) {
          const result = await board(['unlink', task, '--thread', thread]);
          assert.equal(result.status, 1);
          assert.match(result.stderr, /no link from .*nothing changed/);
        }
        assert.equal(await fs.readFile(file, 'utf8'), before);
      },
      'wrong project refused': async () => {
        const result = await board(['link', 'T620', '--thread', '444fc9d7']);
        assert.equal(result.status, 1, result.stdout);
        assert.match(result.stderr, /works on task T527 of project lynx-view .*not linked.*--force --reason/);
        assert.deepEqual(linksOf('T620'), []);
      },
      'alias accepted': async () => {
        const table = path.join(shared, 'project-aliases.json'), aliased = await fs.readFile(table, 'utf8');
        await fs.writeFile(table, '{}');
        const unaliased = await board(['link', 'T600', '--thread', ownWorker.sessionId]);
        await fs.writeFile(table, aliased);
        assert.match(unaliased.stderr, /works on task T600 of project vesdk-mainline/, 'only the alias makes them one project');
        assert.equal(ok(await board(['link', 'T600', '--thread', ownWorker.sessionId])), `linked T600 to ${ownWorker.sessionId}\n`);
      },
      'force with a reason': async () => {
        const args = ['link', 'T630', '--thread', lynxWorker.sessionId, '--force'];
        assert.match((await board(args)).stderr, /needs --reason/);
        assert.deepEqual(linksOf('T630'), []);
        assert.match(ok(await board([...args, '--reason', 'shared fix'])), /forced: the session works on task T527 of project lynx-view/);
        const [{ forced: { at, ...forced } }] = linksOf('T630');
        assert.deepEqual(forced, { reason: 'shared fix', project: 'lynx-view', task: 'T527' });
        ok(await board(['unlink', 'T630', '--thread', lynxWorker.sessionId]));
      },
      'unknown directory': async () => {
        assert.match(ok(await board(['link', 'T640', '--thread', 'eeee0640'])), /working directory unknown, project not checked/);
        assert.match(ok(await board(['link', 'T641', '--thread', 'eeee0601'])), /no task directory, project not checked/);
        assert.match(ok(await board(['link', 'T642', '--thread', '444fc9d7'], 'exit 3')), /working directory unknown/);
        assert.equal(linksOf('T642').length, 1);
        ok(await board(['unlink', 'T642', '--thread', '444fc9d7']));
      },
      'an imported board keeps no link alive': async () => {
        const write = async (slug, value) => {
          await fs.mkdir(path.join(root, slug), { recursive: true });
          await fs.writeFile(path.join(root, slug, 'board.json'), JSON.stringify(value));
        };
        await write('routing', { tasks: [{ id: 'T1', links: [{ thread: 'eeee0650' }] }] });
        await write('orchestrator', { tasks: [], importedBoardSlugs: ['routing'] });
        assert.equal((await claudeLinks(shared)).has('eeee0650'), false);
      },
    };
    const failures = [];
    for (const [name, run] of Object.entries(cases)) try { await run(); } catch (error) { failures.push(`${name}: ${error.message.split('\n')[0]}`); }
    assert.deepEqual(failures, []);
  }
  console.log('PASS claude workers');
} finally { await fs.rm(scratch, { recursive: true, force: true }); }
