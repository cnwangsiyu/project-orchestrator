import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { classifyBoardHealth, collect } from '../board/collect.mjs';
import { archiveSnapshot } from '../board/history.mjs';
import { makeRouteFeed } from '../board/route-feed.mjs';
import { createBoardServer } from '../board/serve.mjs';
import { makeQuotaSource, makeSources, parseQuota, parseWorkerOutput } from '../board/sources.mjs';
import { QUEUE_NO_WORK_DEADLINE_MIN } from '../lib/pipeline/policy.mjs';
import { recordWorkerItem } from '../lib/worker-disposition.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'duty-board-'));
const data = path.join(root, 'data');
const shared = path.join(root, 'shared');
const project = 'video-agent';
const fakeHost = '10.32.45.67';
const fakeToken = 'fixture-not-a-real-credential-4C7Mx';
const fakeSerial = 'RS89J612345';
const now = Date.parse('2026-11-23T20:00:00Z');
const halfHour = 30 * 60_000;
const firstOverdueAt = offset => new Date(now - halfHour - offset).toISOString();
const verdict = ({ level, reasons }) => ({ level, reasons });
const healthy = { title: 'VAK 主对话', project, overdue: 0 };
for (const [fields, level, reason] of [
  [{}, 'ok'],
  [{ hooksDead: true, hooksDeadSince: firstOverdueAt(0) }, 'bad', /收件箱 Hook 超过 30 分钟未运行（自 .+）/],
  [{ hookIdentityReason: 'identity-timeout' }, 'warn', /收件箱 Hook 运行了但身份校验超时/],
  [{ hookIdentityReason: 'history-unavailable' }, 'warn', /收件箱 Hook 运行了但无法校验身份/],
  [{ needsAttention: true, unresolvedSince: firstOverdueAt(1), overdue: 1, overdueResults: 0 }, 'bad', /超过 30 分钟未解决/],
  [{ needsAttention: true, unresolvedSince: firstOverdueAt(0), recoveryPending: true }, 'warn', /等待重启/],
  [{ overdueResults: 2, oldestOverdueResultAt: firstOverdueAt(1) }, 'bad', /2 个结果逾期.*超过 30 分钟/],
  [{ overdueResults: 2, oldestOverdueResultAt: firstOverdueAt(0) }, 'warn', /2 个结果逾期未处理/],
  [{ overdue: 2, overdueResults: 0 }, 'ok'],
  [{ overdue: 1 }, 'warn', /1 个结果逾期未处理/],
  [{ recoveryPending: true }, 'warn', /等待重启/],
]) {
  const { sessionHealth: [row], health } = classifyBoardHealth({ sessionHealth: [{ ...healthy, ...fields }] }, now);
  assert.equal(row.health.level, level);
  assert.equal(health.level, level);
  if (reason) {
    assert.match(row.health.reasons.join(' · '), reason);
    assert.match(health.reasons.join(' · '), reason);
  } else assert.deepEqual(row.health.reasons, []);
}
{
  const title = '主目录主对话';
  const id = '00000030';
  const reason = `主目录工作区未受信任，需手动执行 claude respawn ${id}`;
  const result = classifyBoardHealth({ sessionHealth: [{
    title, id, needsAttention: true, recoveryPending: true, unresolvedSince: new Date(now).toISOString(),
    manualRespawnReason: `needs manual \`claude respawn ${id}\` (home cwd not trusted)`,
  }] }, now);
  assert.deepEqual(verdict(result.sessionHealth[0].health), { level: 'bad', reasons: [reason] });
  assert.deepEqual(verdict(result.health), { level: 'bad', reasons: [`${title}（${reason}）`] });
}
for (const [field, reason] of [
  ['readyNotStarted', '2 个就绪任务未启动'],
  ['resultsUnprocessed', '2 个结果未处理'],
  ['waitingUserUncarded', '2 个待用户确认事项未发卡'],
  ['nudgedWithoutProgress', '2 次提醒后未推进'],
]) {
  const result = classifyBoardHealth({
    sessionHealth: [{ title: healthy.title }, { title: '其他主对话', project: 'other' }],
    continuation: [{ project, [field]: 2 }],
  }, now);
  assert.deepEqual(result.sessionHealth.map(row => verdict(row.health)), [{ level: 'warn', reasons: [reason] }, { level: 'ok', reasons: [] }]);
  assert.equal(result.health.level, 'warn');
}
for (const [input, level, reasons] of [
  [{}, 'ok', []],
  [{ tasks: [{ state: 'failed' }], machines: [{ faults: ['link-down'] }] }, 'ok', []],
  [{ blocks: { quotaHistory: { stale: true } } }, 'ok', []],
  [{ releases: { nightly: { failed: true } } }, 'warn', ['夜间回归有失败']],
  [{ cards: [{}] }, 'warn', ['1 件事等你确认']],
  [{ machines: [{ name: '测试机', faults: ['res-failed'] }], cards: [{}] }, 'bad',
    ['资源状态读取失败（测试机）', '1 件事等你确认']],
  [{ sessionHealth: [{ ...healthy, recoveryPending: true }, { title: '测试主对话', hooksDead: true }] }, 'bad',
    ['测试主对话（对话仍有活动，收件箱 Hook 超过 30 分钟未运行）', 'VAK 主对话（等待重启后的对话轮次完成）']],
]) assert.deepEqual(verdict(classifyBoardHealth(input, now).health), { level, reasons });

const reset = now + 2 * 3600_000;
const w = { account: 'trae', model: 'gpt-6.2-sol', effort: 'high', project, task: 'W746-check', name: 'W746-check', owner: 'VAK 主对话',
  thread: 'board-thread', turn: 'board-turn', runId: 'board-run',
  startedAt: now - 400_000, lastActivityAt: now - 1000, queueStalled: true,
  queue: { state: 'waiting', since: now - 390_000, at: now - 1000, position: 3, drainPerMin: 0, workedMinutesBefore: 4 } };
const old = { ...w, task: 'W749', name: 'W749-old', thread: 'old-thread', runId: 'old-run' };
const quotaQueued = { ...w, account: 'ttadk', model: 'kimi-k3', task: 'W752-quota', name: 'W752-quota',
  startedAt: now - 40 * 60_000, queueStalled: false, queue: { state: 'queued', since: now - 39 * 60_000, position: 700 } };
const inactive = { ...w, task: 'W753-inactive', name: 'W753-inactive', startedAt: now - 30 * 60_000,
  lastActivityAt: now - 21 * 60_000, queueStalled: false, queue: {} };
const tooling = { ...w, task: 'W754-tool', name: 'W754-tool', startedAt: now - 35 * 60_000,
  lastActivityAt: now - 30 * 60_000, queueStalled: false, queue: { runningTools: 1 } };
const flatQueued = { ...w, task: 'W754-flat', name: 'W754-flat', thread: 'flat-thread', runId: 'flat-run', startedAt: now - 3 * 60_000,
  lastActivityAt: now - 1000, queueStalled: true, queue: { state: 'queued', since: now - 2 * 60_000, at: now - 1000, position: 5, drainPerMin: 0 } };
const reroutedNew = { ...w, task: 'W755-retry', name: 'W755-new', startedAt: now - 5 * 60_000,
  lastActivityAt: now - 1000, queueStalled: false, queue: {} };
const queueCase = (name, waited, observation) => ({
  ...w, task: name, name, thread: name, runId: name,
  startedAt: now - (waited + 1) * 60_000,
  queue: { state: 'waiting', position: 50, at: now - 1000, since: now - waited * 60_000, ...observation },
});
const moving = queueCase('W756-moving', 6, { lastAdvanceAt: now - 30_000 });
const boundary = queueCase('W757-boundary', QUEUE_NO_WORK_DEADLINE_MIN, { drainPerMin: 4 });
const expired = queueCase('W758-expired', QUEUE_NO_WORK_DEADLINE_MIN + 1, { drainPerMin: 4 });
const staleSample = queueCase('W759-stale', 8, { at: now - 3 * 60_000, drainPerMin: 0 });
const observedFlat = queueCase('W760-observed-flat', 6, { at: now + 1000, lastAdvanceAt: now - 3 * 60_000 });
const queueCases = [moving, boundary, expired, staleSample, observedFlat];
const lockHeader = 'ID KIND POLICY LINK HOLDER SINCE → UNTIL / PURPOSE\n';
const status = `${lockHeader}iphone11 device open connected W746-rehearsal (${project}/W746-rehearsal) 2026-11-23 11:00 → +120m · ${fakeSerial}\n`
  + 'iphone8 device open not seen FREE\ns21 device open connected FREE\niphone15pm device ask-user connected FREE\n'
  + `heavy-build-4 slot open - W746-check (${project}/W746) 2026-11-23 12:00 → ? · test\n`
  + 'heavy-lane-1 slot open - HELD\n'
  + `mini2-exec-1 remote open - W746-check (${project}/W746) 2026-11-23 12:00 → ? · test\n`;
const heldRemote = `${lockHeader}devbox-cn-66 remote open - W746-check (${project}/W746) 2026-11-23 12:00 → ? · test\n`
  + `devbox-cn-67 remote open - W7460 (${project}/W7460) 2026-11-23 12:00 → ? · test\n`
  + `Host ${fakeHost} heldSlots=2 cores=64\n  heavy admitted=2 load5=12.5 reserved_cores=3\n`;
const registry = [{ slot: 'devbox-cn-66', host: fakeHost, kind: 'remote', policy: 'open' },
  { slot: 'devbox-cn-67', host: fakeHost, kind: 'remote', policy: 'open' },
  { slot: 'heavy-build-4', host: 'main.local', kind: 'slot', policy: 'open' },
  { slot: 'mini2-exec-1', host: 'mini2.local', kind: 'remote', policy: 'open' }];
let fault, remote = heldRemote, auditHeld = 2, devboxLink, ttadkUsed = 1000;
const quotaWindow = (windowMins, used, resetsAt, scoped = false) => ({ windowMins, used, resetsAt, scoped });
function liveQuota(checkedAt = now) {
  return { checkedAt, trae: { quota: { daily: { gpt_6_2: { used: 1, limit: 100, resetsAt: reset } } } },
    ttadk: { usage: { used: ttadkUsed, limit: 1000, resetsAt: reset } },
    claude: { week: { used: 66, resetsAt: reset }, windows: [quotaWindow(300, 31, reset - 2000)] },
    codex: [
      { name: 'main', email: 'private@example.invalid', week: { used: 40, resetsAt: reset }, resets: { count: 3 },
        windows: [quotaWindow(300, 99, reset, true), quotaWindow(300, 16, reset - 1000)] },
      { name: 'b', week: { used: 43, resetsAt: reset + 2000 }, resets: { count: 0 }, windows: [quotaWindow(300, 24, reset + 1000)] },
    ], hubs: [{ account: 'trae', state: 'up' }, { account: 'b', state: 'slow-probe' }] };
}
async function command(bin, args, signal) {
  assert.ok(signal instanceof AbortSignal);
  if (bin === process.execPath) {
    if (args.includes('--running')) {
      const body = JSON.stringify({ claudeWorkers: { state: 'ok' }, unresolved: [], threads: [w, quotaQueued, inactive, tooling, flatQueued, reroutedNew, ...queueCases] });
      if (fault === 'workers-noise') return `UNKNOWN claude/fixture: follower gone\n${body}\nquota-warning fixture: unavailable\n`;
      if (fault === 'workers-invalid') return `UNKNOWN claude/fixture: follower gone\n${body.slice(0, -100)}\n`;
      if (fault === 'workers-shape') return '{"threads":null}\n';
      return body;
    }
    if (fault === 'quota') throw Error('fixture: quota unavailable');
    return JSON.stringify(liveQuota());
  }
  switch (args.join(' ')) {
    case 'status --json': throw Object.assign(new Error('unsupported'), { stderr: "res: unknown resource '--json'" });
    case 'status': return status;
    case 'status devbox-cn': return remote;
    case 'devbox-registry': return JSON.stringify(registry);
    case 'holder heavy-build-4': return JSON.stringify({ state: 'held', holder: 'W746-check', task: 'W746', project });
    case 'holder mini2-exec-1': return JSON.stringify({ by: 'W746-check', task: 'W746', project });
    case 'audit --json':
      if (fault === 'audit') throw Error('fixture: audit unavailable');
      return JSON.stringify({ hosts: { [fakeHost]: { cores: 64, heldSlots: auditHeld, spareCores: 48, metricsFresh: true } } });
    case 'pool-capacity devbox-cn': return JSON.stringify({ [fakeHost]: { claims: 3, gate: 'headroom', link: devboxLink } });
    case 'pool-capacity devbox-cn-light':
      if (fault === 'pool') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      return JSON.stringify({ [fakeHost]: { claims: 6, gate: 'headroom' } });
    case 'pool-capacity mini2': return JSON.stringify({ 'mini2.local': { held: 1, claims: 0,
      gate: 'metrics-stale-or-foreign', capacity: { cores: 10, load5: 1.2 } } });
    default:
      assert.match(args.join(' '), /^pool-capacity local(?:-light|-build)?$/);
      return JSON.stringify({ 'main.local': { cores: 14, claims: fault === 'pool' ? 1 : 2, load5: 4, pressure: 1, gate: 'headroom' } });
  }
}
const putLines = (file, items) => fs.writeFile(file, items.map((row) => JSON.stringify(row)).join('\n') + '\n');

async function checkBoundedFeeds() {
  const dir = path.join(root, 'bounded');
  const start = Date.parse('2026-11-23T18:00:00Z');
  const sample = (minute, state) => {
    const at = new Date(start + minute * 60_000).toISOString();
    return { at, version: 1, health: { level: state }, blocks: { quotaHistory: { updatedAt: at, stale: false, data: ['x'.repeat(10_000)] } } };
  };
  const limit = 640;
  const archive = (snapshot, previous) => archiveSnapshot(dir, snapshot, previous, { limit });
  let mark = await archive(sample(0, 'ok'), null);
  assert.deepEqual(await archive(sample(1, 'ok'), mark), mark, 'freshness-only changes are deduplicated');
  mark = await archive(sample(5, 'ok'), mark);
  assert.equal(mark.at, sample(5, 'ok').at, 'stable health has a periodic checkpoint');
  for (let i = 6; i < 20; i++) mark = await archive(sample(i, String(i)), mark);
  const text = await fs.readFile(path.join(dir, '2026-11-23.compact.ndjson'), 'utf8');
  const saved = text.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(Buffer.byteLength(text) <= limit);
  assert.ok(saved.length > 1);
  assert.equal(saved.at(-1).at, mark.at);
  assert.ok(saved.every(row => row.blocks.quotaHistory.data === undefined));

  const file = path.join(dir, 'route-log.jsonl');
  const event = { t: start, kind: 'launch-model', project: 'test', name: 'one', state: 'running' };
  const decision = { t: start, kind: 'route', project: 'test', name: 'one', why: ['first'] };
  await putLines(file, [{ padding: 'x'.repeat(1024) }, event, decision]);
  const feed = makeRouteFeed({ limit: 512 });
  const read = () => feed(file, start + 1000, AbortSignal.timeout(2000));
  const cold = await read();
  assert.equal(cold.events[0].name, 'one');
  assert.deepEqual(cold.routes[0].why, ['first']);
  const changed = JSON.stringify({ ...decision, why: ['更新'], t: start + 1 });
  await fs.appendFile(file, changed.slice(0, -2));
  assert.deepEqual((await read()).routes, cold.routes, 'in-progress appends are not consumed');
  await fs.appendFile(file, changed.slice(-2) + '\n');
  assert.deepEqual((await read()).routes[0].why, ['更新']);
  const replacement = `${file}.next`;
  await putLines(replacement, [{ ...event, name: 'new file' }]);
  await fs.rename(replacement, file);
  assert.deepEqual((await read()).routes, []);
  assert.equal((await read()).events[0].name, 'new file');
}

async function checkLargeQuotaHistory() {
  const fixtureData = path.join(root, 'large-history');
  const directory = path.join(fixtureData, 'history');
  await fs.mkdir(directory, { recursive: true });
  const oldDay = path.join(directory, '2026-11-22.ndjson');
  await fs.writeFile(oldDay, '');
  await fs.truncate(oldDay, 8 * 1024 ** 3); // Sparse, outside the window.
  const instant = Date.parse('2026-11-24T04:00:00Z');
  const cutoff = instant - 12 * 3600_000;
  const item = { id: 'test', label: 'Fixture', exhausted: false, resetsAt: null, percent: 12 };
  const row = (time, value = item) => ({ at: new Date(time).toISOString(), quota: { items: [value] } });
  const payload = 'x'.repeat(1024 ** 2);
  const boundary = row(cutoff);
  const collectorRow = JSON.stringify({ at: boundary.at, version: 1, tasks: [], quota: boundary.quota,
    cards: [], blocks: { quotaHistory: { data: [payload] } } }) + '\n';
  const previous = await fs.open(path.join(directory, '2026-11-23.ndjson'), 'w');
  try {
    await previous.writeFile(JSON.stringify(row(cutoff - 1)) + '\n');
    for (let i = 0; i < 256; i++) await previous.writeFile(collectorRow);
  } finally { await previous.close(); }
  const afterMidnight = row(instant - 1, { ...item, exhausted: true, percent: 100 });
  await fs.writeFile(path.join(directory, '2026-11-24.ndjson'), '{broken}\n' + JSON.stringify(afterMidnight));

  const read = makeSources({ data: fixtureData, shared, now: instant }).quotaHistory;
  const started = performance.now();
  const result = await read(AbortSignal.timeout(10_000));
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 3000, `large quota history took ${Math.round(elapsed)} ms`);
  assert.deepEqual(result, [boundary, afterMidnight].map(({ at, quota }) => ({ at,
    items: quota.items.map(({ id, label, exhausted }) => ({ id, label, exhausted })) })));
  console.log(`PASS large quota history fixture in ${Math.round(elapsed)} ms`);
}

let server;
try {
  await checkBoundedFeeds();
  await checkLargeQuotaHistory();
  const boardRoot = path.join(root, '.claude/orchestrator', project);
  const briefRoot = path.join(root, 'code/.claude-data/orchestrator', project, 'tasks', old.task);
  const vakRoot = path.join(root, 'vak-state');
  const productionReleases = path.join(root, 'prod-releases.tsv');
  const nightlyRoot = path.join(root, 'nightly');
  const rulesFile = path.join(root, 'global-rules.md');
  await Promise.all([shared, path.join(shared, 'devbox-metrics'), boardRoot, briefRoot, path.join(data, 'history'),
    vakRoot, path.join(nightlyRoot, 'vak-ppe-release'), path.join(nightlyRoot, 'vak-web/runs/2026-11-23T19-00-00Z'),
    path.join(nightlyRoot, 'vak-web/runs/2026-11-23T20-00-00Z')]
    .map((dir) => fs.mkdir(dir, { recursive: true })));
  const freshMetric = (at = now - 5 * 60_000) => ({ at: at / 1000, cores: 64, load5: 3.1, memAvailableGiB: 40, freeGiB: 300 });
  await fs.writeFile(path.join(shared, 'devbox-metrics', `${fakeHost}.json`), JSON.stringify(freshMetric()));
  await fs.writeFile(path.join(shared, 'mini2-metrics.json'), JSON.stringify({ at: (now - 4 * 60_000) / 1000,
    cores: 10, load5: 1.1, availableGiB: 12, freeGiB: 100 }));
  await fs.writeFile(path.join(boardRoot, 'board.json'), JSON.stringify({ project, schemaVersion: 1, tasks: [
    { id: 'W746', title: '编辑后画面检查', state: 'running', next: '检查第 3 组', auto: { workers: [{ state: 'running' }] } },
    { id: 'ready', title: `检查导出画面 ${fakeHost}`, state: 'queued', readySince: new Date(now - 3 * 3600_000).toISOString(), next: 'dispatch' },
    { id: 'decision', title: '选择导出方案'.repeat(10), state: 'waiting-user' },
    { id: 'not-linked', title: '尚未接手', state: 'running', next: 'verify/attach' },
    { id: 'open-card', state: 'waiting-user' },
    { id: 'legacy-answer', state: 'waiting-user' },
    { id: 'legacy-withdrawal', state: 'waiting-user' },
    { id: 'review', state: 'review', auto: { workers: [{ state: 'finished', finishedAt: new Date(now - 500).toISOString() }] } },
  ] }));
  for (const [slug, tasks] of Object.entries({
    orchestrator: [{ id: 'rule-work', title: 'Real task', state: 'queued', next: 'dispatch', stateSource: 'orchestrator' }],
    'project-orchestrator': [{ id: 'old-probe', state: 'queued', auto: { workers: [{ state: 'unknown', eventAt: now - 8 * 86400000 }] } }],
    routing: [1, 2].map(i => ({ id: `routing-nightly-review-2026-12-08-attempt-${i}`, state: 'queued', next: 'dispatch', auto: { workers: [] } })),
    secretary: [{ id: 'ignored', state: 'queued', next: 'must not show' }],
    'lynx-view': [], 'vesdk-mainline': [], 'empty-stray': [],
  })) {
    const dir = path.join(root, '.claude/orchestrator', slug);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'board.json'), JSON.stringify({ project: slug, schemaVersion: 1, tasks }));
  }
  await fs.writeFile(path.join(briefRoot, 'brief.md'), '# 旧任务标题\n\n正文不可见\n');
  await fs.writeFile(path.join(vakRoot, 'ppe-state.json'), JSON.stringify({
    mainPpe: { version: '1.0.0.201', scm: 176799342, deployedAt: new Date(now - 30 * 60_000).toISOString() },
    autoRelease: {
      lastTransaction: { prodVersion: '1.0.0.105', updatedAt: new Date(now - 3 * 3600_000).toISOString() },
      history: [{ version: '1.0.0.201', deployedAt: new Date(now - 30 * 60_000).toISOString() }],
    },
  }));
  await fs.writeFile(productionReleases, [
    '# released_at_pt\tversion\tscm_build\tcommit\ttce_ticket\tevidence\tnote',
    '2026-11-22 about 10:15\t1.0.0.180\t176700001\t1234567890abcdef\tTCE-1\treceipt\tolder',
    'malformed\trow',
    '2026-11-23 about 11:45\t1.0.0.196\t176785077\tabcdef1234567890\tTCE-2\treceipt\tcurrent',
  ].join('\n') + '\n');
  await putLines(path.join(nightlyRoot, 'vak-ppe-release/cycle-events.jsonl'), [
    { at: new Date(now - 45 * 60_000).toISOString(), release: true },
  ]);
  await fs.writeFile(path.join(nightlyRoot, 'vak-web/runs/2026-11-23T19-00-00Z/report.json'), JSON.stringify({
    start: new Date(now - 70 * 60_000).toISOString(), end: new Date(now - 60 * 60_000).toISOString(),
    rows: [{ job: 'render-basic', status: 'PASS' }, ...Array.from({ length: 6 }, (_, i) => ({ job: `failed-${i + 1}`, status: 'FAIL' }))],
  }));
  await fs.writeFile(path.join(nightlyRoot, 'vak-web/runs/2026-11-23T20-00-00Z/report.json'), JSON.stringify({ rows: [] }));
  await fs.writeFile(rulesFile, '# Rules\nversion: 2026-11-23.2\n');
  await fs.utimes(rulesFile, (now - 20 * 60_000) / 1000, (now - 20 * 60_000) / 1000);
  await putLines(path.join(shared, 'worker-events.jsonl'), [
    { ...w, t: now - 6_000, event: 'message', text: '最早的进展' },
    { ...w, t: now - 2, event: 'message', text: `token=${fakeToken} run ${fakeHost} fd12::1234 test.user@example.invalid serial=${fakeSerial}` },
    { ...w, t: now - 4_000, event: 'message', text: '第三条进展' },
    { ...w, t: now - 3_000, event: 'message', text: '最新进展' },
    { ...w, id: 'event-1', t: now - 2_000, event: 'message', kind: 'queue-stalled', queueSince: w.queue.since,
      noticeId: 'notice-1', ackAt: null, text: '队列等待需要处理' },
    { ...flatQueued, id: 'event-stale', t: now - 1_000, event: 'message', kind: 'queue-stalled',
      queueSince: flatQueued.queue.since - 60_000, noticeId: 'notice-stale', ackAt: null, text: '上一段队列的通知' },
    ...queueCases.map(row => ({ ...row, id: `event-${row.task}`, t: now - 1000, event: 'message', kind: 'queue-stalled',
      queueSince: row.queue.since, text: '负责会话已收到通知', ackAt: now })),
    { ...old, t: now - 2_500, event: 'message', kind: 'queue-stalled', noticeId: 'notice-closed',
      ackAt: new Date(now - 2_000).toISOString(), text: '已处理的队列通知' },
    { ...w, t: now - 14_000, event: 're-routed', account: 'trae' },
    { ...reroutedNew, name: 'W755-old', startedAt: now - 40 * 60_000, t: now - 13_000, event: 'failed' },
    { ...reroutedNew, t: now - 12_500, event: 're-routed', account: 'trae' },
    { ...w, name: 'W750-finished', task: 'W750-finished', t: now - 12_000, event: 'finished' },
    { ...w, name: 'W751-interrupted', task: 'W751-interrupted', t: now - 11_000, event: 'failed', status: 'interrupted' },
    { ...old, t: now - 1_000, event: 'failed' },
  ]);
  await putLines(path.join(shared, 'route-log.jsonl'), [
    { ...w, t: now - 3, kind: 'route', why: ['旧理由'] }, { ...w, t: now - 2, kind: 'route', contextRequested: 'large',
      pick: { contextWindow: 600000 }, why: ['Context: large (600,000 raw tokens, TRAE client budget).', '公司通道优先'] },
    { ...w, t: now - 1, kind: 'launch', why: ['不是路由理由'] },
    { ...w, t: now - 15_000, kind: 'launch-model', state: 'queued', actualStatus: 'KNOWN', account: 'ttadk' },
    { ...w, t: now - 14_000, kind: 'launch-model', state: 'running', account: 'trae' },
  ]);
  const asked = { event: 'asked', at: new Date(now - 40 * 60_000).toISOString(), title: '确认出包', project };
  const futureCardAt = '2099-01-01T00:00:00.000Z';
  await putLines(path.join(data, 'cards.ndjson'), [
    { ...asked, task: 'open-card', id: 'open', default: '继续走公司通道', defaultAt: new Date(now - 10 * 60_000).toISOString() },
    { id: 'open', event: 'answered', at: new Date(now - 45 * 60_000).toISOString() },
    { id: 'open', event: 'answered', at: futureCardAt },
    { ...asked, id: 'future', at: futureCardAt },
    { ...asked, id: 'closed' },
    { id: 'closed', event: 'answered', at: asked.at, answer: '旧回答' },
    { id: 'closed', event: 'answered', at: asked.at, answer: '先不出包' },
    { ...asked, id: 'closed' },
    { ...asked, task: 'legacy-answer', id: 'legacy' }, { id: 'legacy', event: 'answered', answer: '已经确认' },
    { id: 'orphan', event: 'answered' },
    { ...asked, id: 'withdrawn' }, { id: 'withdrawn', event: 'withdrawn', at: asked.at },
    { ...asked, task: 'legacy-withdrawal', id: 'legacy-withdrawn' }, { id: 'legacy-withdrawn', event: 'withdrawn' },
  ]);
  await fs.appendFile(path.join(data, 'cards.ndjson'), '{malformed\n');
  const history = path.join(data, 'history');
  await putLines(path.join(history, '2026-11-20.ndjson'), [{ at: '2026-11-20T15:00:00.000Z' }]);
  await putLines(path.join(history, '2026-11-21.ndjson'), [{ at: '2026-11-21T19:59:00.000Z' }, { at: '2026-11-21T20:01:00.000Z' }]);
  await putLines(path.join(history, '2026-11-23.ndjson'), [{ at: new Date(now - 2 * 3600_000).toISOString(),
    quota: { items: [{ id: 'ttadk', label: 'TTADK 今日', exhausted: false, percent: 80, resetsAt: new Date(reset).toISOString() }] } }]);
  const sampleFile = path.join(root, 'latest.json');
  const sourcePaths = { vakRoot, nightlyRoot, rulesFile, productionReleases };
  const options = { data, home: root, shared, sampleFile, sourcePaths, command, now };
  const healthFile = path.join(data, 'session-health.json');
  const healthRows = [{ title: 'Fixture 主对话', hooksDead: true, hooksDeadSince: new Date(now - 1800_000).toISOString(),
    overdue: 1, overdueWorkers: ['Fixture worker'], recoveryWorkers: [], needsAttention: true }];
  await fs.writeFile(healthFile, JSON.stringify({ at: new Date(now).toISOString(), sessions: healthRows }));
  const aged = now - 3 * 3600_000;
  const itemOwner = 'board-owner-fixture';
  process.env.RULES_SHARED = shared;
  recordWorkerItem({ owner: itemOwner, event: 'finished', account: 'fixture', runId: 'newer', name: 'newer', project, t: now - 1000 });
  recordWorkerItem({ owner: itemOwner, event: 'finished', account: 'fixture', runId: 'oldest', name: 'oldest', project, t: aged });
  recordWorkerItem({ owner: itemOwner, event: 'needs-user', account: 'fixture', runId: 'decision', task: 'decision',
    project: 'vak', t: now - 60_000 });
  recordWorkerItem({ owner: itemOwner, event: 'failed', account: 'fixture', runId: 'rule-work', task: 'rule-work',
    project: 'project-orchestrator', t: now - 40 * 60_000 });
  const watchFile = path.join(shared, 'unclaimed-load.json');
  const offender = { pid: 8765, name: 'llvm-nm', project, task: 'W746', cpu: 52, elapsedMinutes: 31, reason: 'cpu' };
  const idleOffender = { pid: 8766, name: 'perl', project, task: 'W746', cpu: 0, elapsedMinutes: 9120, reason: 'idle' };
  const orphanOffender = { pid: 8767, name: 'zsh', project, task: 'W746', cpu: 0, elapsedMinutes: 15, reason: 'orphan' };
  const offenders = [idleOffender, offender, orphanOffender];
  await fs.writeFile(watchFile, JSON.stringify({ schema: 1, at: now, tracks: {},
    offenders: offenders.map(row => ({ ...row, owner: 'not-for-board', cwd: '/not-for-board' })) }));
  const first = await collect(options);
  assert.deepEqual(first.blocks.sessionHealth.data,
    [{ ...healthRows[0], observedAt: first.at, inboxUnverified: true }]);
  const mainMini = first.machines.find(m => m.name === '主 mini');
  assert.deepEqual(mainMini.unclaimedLoad, { at: new Date(now).toISOString(), state: 'ok', offenders });
  assert.equal(mainMini.load5, 4);
  assert.deepEqual(mainMini.faults, []);
  assert.ok(first.machines.filter(m => m.name !== '主 mini').every(m => !m.unclaimedLoad));
  assert.doesNotMatch(JSON.stringify(first.blocks.unclaimedLoad), /not-for-board/);
  await fs.writeFile(watchFile, JSON.stringify({ schema: 1, at: now - 13 * 60_000, tracks: {}, offenders: [] }));
  const staleLoad = await collect({ ...options, prune: false });
  assert.equal(staleLoad.machines.find(m => m.name === '主 mini').unclaimedLoad.state, 'stale');
  assert.deepEqual(staleLoad.machines.find(m => m.name === '主 mini').unclaimedLoad.offenders, offenders);
  // The CPU sample belongs to the main mini's card. A failure keeps the last result and says since when.
  assert.ok(first.machines.every(m => !m.cpuUse), 'a one-shot collection without a sampler shows no empty section');
  const cpuSample = { state: 'ok', at: new Date(now).toISOString(), cores: 14, load1: 28.2, load5: 27, windowSec: 30, busyCores: 13,
    missing: null, sessionsKnown: 'current', top: [{ kind: 'worker', project, task: 'W746', cores: 3.3, exitedCores: 1, names: ['Chrome', 'node'] }],
    rest: { count: 9, cores: 1.2 }, unattributedCores: 0.4 };
  const cpuOf = board => board.machines.find(m => m.name === '主 mini').cpuUse;
  let resolved;
  const sampled = await collect({ ...options, prune: false, cpuSource: async ({ sessions, resolveTask }) => {
    await sessions;
    resolved = resolveTask({ project: 'vak', task: 'W746' });
    return cpuSample;
  } });
  assert.deepEqual(cpuOf(sampled), cpuSample);
  assert.deepEqual(resolved, { project, task: 'W746' }, 'a renamed project joins the same row');
  assert.equal(sampled.machines.filter(m => m.cpuUse).length, 1);
  const cpuFailed = await collect({ ...options, now: now + 30_000, prune: false, cpuSource: () => Promise.reject(Error('private detail')) });
  assert.deepEqual(cpuOf(cpuFailed), { ...cpuSample, state: 'stale', failedSince: cpuFailed.at });
  assert.equal(cpuFailed.blocks.cpuUse.error, '读取进程列表失败');
  await collect({ ...options, prune: false });
  await fs.unlink(watchFile);
  assert.equal(first.sessionHealth[0].health.level, 'bad');
  assert.equal(first.health.level, 'bad');
  assert.ok(first.health.reasons.includes('夜间回归有失败'));
  assert.deepEqual(Object.values(first.blocks).filter((b) => b.stale), []);
  const task = first.tasks.find((row) => row.task === w.task);
  assert.equal(task.model, 'gpt-6.2-sol'); assert.equal(task.state, 'stalled'); assert.equal(task.queuePosition, 3);
  assert.equal(task.stateReason, '排队 6 分钟，队列没有前进');
  assert.equal(Math.round(task.queueWaitMinutes * 10) / 10, 6.5); assert.equal(task.queueWorkedMinutes, 4);
  assert.equal(task.ownerNoticeOpen, true); assert.equal(task.lastNotes.length, 3);
  assert.match(task.ownerNotice.ref, /^[a-f0-9]{24}$/);
  assert.equal(task.ownerNotice.text, '队列等待需要处理');
  assert.equal(task.title, '编辑后画面检查'); assert.equal(task.summary, '检查第 3 组');
  assert.equal(task.routeWhy, 'Context: large (600,000 raw tokens, TRAE client budget).；公司通道优先');
  assert.match(task.latestNote, /MASKED|隐藏/);
  assert.equal(first.tasks.find((row) => row.task === old.task).title, '旧任务标题');
  assert.equal(first.tasks.find((row) => row.task === old.task).ownerNoticeOpen, false);
  assert.equal(first.tasks.find((row) => row.task === quotaQueued.task).stateReason, '排队 39 分钟，该模型今日额度已用完');
  assert.match(first.tasks.find((row) => row.task === inactive.task).stateReason, /21 分钟没有 worker 活动/);
  assert.equal(first.tasks.find((row) => row.task === tooling.task).state, 'running');
  assert.equal(first.tasks.find((row) => row.task === flatQueued.task).stateReason, '排队 2 分钟，队列没有前进');
  assert.equal(first.tasks.find((row) => row.task === flatQueued.task).state, 'stalled');
  assert.equal(first.tasks.find((row) => row.task === flatQueued.task).ownerNotice, null, 'do not link an earlier episode of the same turn');
  for (const [raw, state] of [[moving, 'queued'], [boundary, 'queued'], [expired, 'stalled'], [staleSample, 'queued'], [observedFlat, 'stalled']]) {
    const parsed = first.tasks.find(row => row.task === raw.task);
    assert.equal(parsed.state, state, raw.task);
    assert.equal(parsed.ownerNotice.text, '负责会话已收到通知', raw.task);
  }
  assert.equal(first.tasks.filter((row) => row.task === reroutedNew.task).length, 1);
  assert.equal(first.tasks.find((row) => row.task === reroutedNew.task).name, reroutedNew.name);
  assert.equal(first.tasks.find((row) => row.task === reroutedNew.task).reroutedAt, new Date(now - 12_500).toISOString());
  assert.equal(first.tasks.find((row) => row.task === old.task).stateReason, '任务失败');
  assert.equal(first.tasks.find((row) => row.task === 'W751-interrupted').stateReason, '任务中断，尚未重新发起');
  assert.equal(first.machines.find((m) => m.name === '开发机 9').load5, 3.1);
  assert.equal(first.machines.find((m) => m.name === '开发机 9').sampleOnDemand, true);
  assert.equal(first.machines.find((m) => m.name === '开发机 9').fault, false);
  assert.equal(first.machines.find((m) => m.name === '开发机 9').holders.length, 2);
  assert.equal(first.machines.find((m) => m.name === '主 mini').holders[0].task, 'W746');
  assert.equal(first.machines.find((m) => m.name === '主 mini').holders[1].holder, '');
  assert.equal(first.machines.find((m) => m.name === 'mini2').claims.mini2.gate, 'metrics-stale-or-foreign');
  assert.deepEqual(task.resources.map((r) => r.host ?? r.label), ['开发机 9', '主 mini', 'mini2', 'iPhone 11']);
  assert.equal(Date.parse(first.devices[0].until) - Date.parse(first.devices[0].since), 120 * 60_000);
  assert.equal(first.devices.length, 3); assert.deepEqual(first.cards.map(card => card.id), ['open']);
  assert.equal(first.cards[0].title, '确认出包');
  assert.equal(first.cards[0].default, '继续走公司通道'); assert.ok(Date.parse(first.cards[0].defaultAt) < now);
  assert.deepEqual(first.recentCards.map(({ id, answer, answeredAt }) => [id, answer, answeredAt]), [
    ['closed', '先不出包', asked.at],
    ['legacy', '已经确认', asked.at],
    ['orphan', '', null],
  ]);
  const { items: followUpItems, ...counts } = first.continuation.find(row => row.project === project);
  assert.deepEqual(counts, {
    project, readyNotStarted: 1, readyIdleWithCapacity: 0,
    readyTasks: [{ task: 'ready', readySince: new Date(aged).toISOString(), readyIdleMs: now - aged, capacityFree: false }],
    resultsUnprocessed: 3, waitingUserUncarded: 2, nudgedWithoutProgress: 0, nudged: [],
  });
  assert.deepEqual(followUpItems.filter(row => row.result).map(({ task, kind, at }) => [task, kind, at]), [
    ['oldest', 'finished', aged], ['decision', 'needs-user', now - 60_000], ['newer', 'finished', now - 1000],
  ]);
  assert.equal(followUpItems.find(row => row.task === 'review')?.kind, 'unclear-blocker',
    'the board shows the missing blocker even when the review is not due for a reminder');
  assert.ok(!first.continuation.some(row => ['project-orchestrator', 'routing', 'secretary', 'vak'].includes(row.project)));
  const rulesFollowUp = first.continuation.find(row => row.project === 'orchestrator');
  assert.deepEqual(rulesFollowUp.readyTasks.map(row => row.task), ['rule-work', 'nightly-review-2026-12-08']);
  assert.deepEqual(rulesFollowUp.items.find(row => row.result),
    { task: 'rule-work', title: 'Real task', kind: 'failed', at: now - 40 * 60_000, result: true });
  assert.doesNotMatch(JSON.stringify(first.continuation), /board-owner-fixture|account=|start it now|verify\/attach|typed blocker/);
  assert.equal(first.cardMalformed, 1);
  const cardsCli = fileURLToPath(new URL('../board/cards.mjs', import.meta.url));
  const listed = JSON.parse(execFileSync(process.execPath, [cardsCli, '--data', data], { encoding: 'utf8' }));
  assert.deepEqual(listed.open.map(card => card.id), first.cards.map(card => card.id));
  assert.equal(listed.malformed, first.cardMalformed);
  assert.deepEqual(first.releases.ppe, { version: '1.0.0.201', build: '176799342', at: new Date(now - 30 * 60_000).toISOString() });
  assert.deepEqual(first.releases.production, { version: '1.0.0.196', build: '176785077', commit: 'abcdef1', at: null,
    atPt: '2026-11-23 11:45', ticket: 'TCE-2', evidence: 'receipt', note: 'current', fallback: false });
  assert.equal(first.releases.lastCycle.result, '已发布');
  assert.deepEqual(first.releases.nightly, { at: new Date(now - 60 * 60_000).toISOString(), passed: 1, total: 7,
    failed: true, failures: ['failed-1', 'failed-2', 'failed-3', 'failed-4', 'failed-5'], newerWithoutResult: 1 });
  // 2026-12-29: rows with an exact Pacific time were counted as malformed, and the last older row was shown as current.
  const releaseCases = {}, ledger = path.join(root, 'ledger-releases.tsv');
  const releaseRow = (time, version) => [time, version, '183553574', '4a189ef0000', 'TCE-3', 'receipt', 'note'].join('\t');
  for (const [name, rows, expected] of [
    ['pst', [releaseRow('2026-11-22 about 11:45', '1.0.0.196'), releaseRow('2026-11-23 11:12:42 PST', '1.0.0.472')],
      { version: '1.0.0.472', at: '2026-11-23T19:12:42.000Z', atPt: '2026-11-23 11:12', today: 1, malformed: 0 }],
    ['pdt', [releaseRow('2026-07-04 09:30 PDT', '1.0.0.90')], { version: '1.0.0.90', at: '2026-07-04T16:30:00.000Z', atPt: '2026-07-04 09:30', today: 0, malformed: 0 }],
    ['newest unreadable', [releaseRow('2026-11-23 about 11:45', '1.0.0.196'), releaseRow('Nov 23 11:50', '1.0.0.472')],
      { version: '1.0.0.196', at: null, atPt: '2026-11-23 11:45', outdated: true, today: null, malformed: 1 }],
    ['impossible date', [releaseRow('2026-11-23 about 11:45', '1.0.0.196'), releaseRow('2026-11-31 11:50 PST', '1.0.0.472')],
      { version: '1.0.0.196', at: null, atPt: '2026-11-23 11:45', outdated: true, today: null, malformed: 1 }],
    ['nothing readable', [releaseRow('2026-11-23 11:50', '1.0.0.472')],
      { version: '1.0.0.105', at: new Date(now - 3 * 3600_000).toISOString(), atPt: '', outdated: true, today: null, malformed: 1 }],
  ]) {
    await fs.writeFile(ledger, `${rows.join('\n')}\n# a comment is not a release\n`);
    const releases = await makeSources({ ...options, sourcePaths: { ...sourcePaths, productionReleases: ledger } }).releases(new AbortController().signal);
    const { version, at, atPt, outdated } = releases.production;
    assert.deepEqual({ version, at, atPt, ...(outdated && { outdated }), today: releases.productionToday, malformed: releases.productionMalformed }, expected, name);
    assert.deepEqual(verdict(classifyBoardHealth({ releases: { production: releases.production } }, now).health),
      outdated ? { level: 'warn', reasons: ['最新的生产发布记录读不出来，当前生产版本未知'] } : { level: 'ok', reasons: [] }, name);
    releaseCases[name] = releases;
  }
  // The same rule for the PPE cycle log: an unreadable newest line is marked, and a later good line clears the mark.
  const cycleRoot = path.join(root, 'cycle-log'), cycleFile = path.join(cycleRoot, 'vak-ppe-release/cycle-events.jsonl');
  await fs.mkdir(path.dirname(cycleFile), { recursive: true });
  const cycle = async text => {
    await fs.appendFile(cycleFile, `${text}\n`);
    return (await makeSources({ ...options, sourcePaths: { ...sourcePaths, nightlyRoot: cycleRoot } }).releases(new AbortController().signal)).lastCycle;
  };
  const cycleAt = offset => new Date(now - offset).toISOString();
  assert.equal((await cycle(JSON.stringify({ at: cycleAt(3000), release: true }))).outdated, undefined);
  for (const bad of ['{torn', JSON.stringify({ at: 'later', rollback: true })])
    assert.deepEqual(await cycle(bad), { at: cycleAt(3000), result: '已发布', failed: false, outdated: true });
  assert.deepEqual(await cycle(JSON.stringify({ at: cycleAt(1000), rollback: true })), { at: cycleAt(1000), result: '已回滚', failed: false });
  // Progress notes: skipped lines are counted, since an older note is then shown as the latest.
  const tornShared = path.join(root, 'torn-shared');
  await fs.mkdir(tornShared);
  await fs.writeFile(path.join(tornShared, 'worker-events.jsonl'), '{torn\n');
  assert.equal((await makeSources({ ...options, shared: tornShared }).notes(new AbortController().signal, [])).malformed, 1);
  const triageRoot = path.join(root, 'nightly-triage');
  const triageRun = path.join(triageRoot, 'vak-web/runs/20261218T010006-triage');
  const gateDir = path.join(triageRun, 'gate-output-2');
  const reportFile = path.join(triageRun, 'report.json'), markerFile = path.join(triageRun, 'triage.json');
  const gateFile = path.join(gateDir, 'result.json');
  await fs.mkdir(gateDir, { recursive: true });
  const reportAt = new Date(now - 60_000).toISOString(), markerAt = new Date(now).toISOString();
  const report = { end: reportAt, sha: 'abc1234', summary: null,
    gateOutputs: ['/original-run/gate-output-1', '/original-run/gate-output-2'],
    rows: [{ job: 'passed-job', status: 'PASS' }, { job: 'failed-job', status: 'RED' }] };
  const receipt = { commit: report.sha, profile: 'nightly', suites: { expected: 7 } };
  const reportText = JSON.stringify(report);
  await fs.writeFile(reportFile, reportText);
  await fs.writeFile(gateFile, JSON.stringify(receipt));
  const readReleases = makeSources({ ...options, sourcePaths: { ...sourcePaths, nightlyRoot: triageRoot } }).releases;
  const readNightly = async () => (await readReleases(new AbortController().signal)).nightly;
  const rawNightly = { at: reportAt, passed: 1, total: 7, failed: true, failures: ['failed-job', 'missing:5'] };
  const nightlyHealth = nightly => verdict(classifyBoardHealth({ releases: { nightly } }, now).health);
  assert.deepEqual(await readNightly(), rawNightly);
  const triage = { verdict: 'fixed', ref: 'abc2345 / W1234', by: project, at: markerAt };
  const marker = { jobs: ['failed-job', 'missing:5'], ...triage };
  const writeMarker = value => fs.writeFile(markerFile, JSON.stringify(value));
  await fs.writeFile(markerFile, '{');
  assert.deepEqual(await readNightly(), rawNightly);
  for (const bad of [{ verdict: 'pending' }, { at: 42 }, { at: '2026-11-23' }, { by: '' }, { ref: ' ' }, { jobs: ['failed-job', 'missing:5', 1] }]) {
    await writeMarker({ ...marker, ...bad });
    assert.deepEqual(await readNightly(), rawNightly);
  }
  await writeMarker({ ...marker, jobs: ['failed-job', 'missing:4'] });
  const partialNightly = await readNightly();
  assert.deepEqual(partialNightly, { ...rawNightly, failures: ['missing:5'] });
  assert.deepEqual(nightlyHealth(partialNightly), { level: 'warn', reasons: ['夜间回归有失败'] });
  await writeMarker({ ...marker, jobs: ['missing:5'] });
  assert.deepEqual(await readNightly(), { ...rawNightly, failures: ['failed-job'] });
  await writeMarker(marker);
  const fixedNightly = await readNightly();
  assert.deepEqual(fixedNightly, { ...rawNightly, failed: false, failures: [], triage });
  assert.deepEqual(nightlyHealth(fixedNightly), { level: 'ok', reasons: [] });
  await writeMarker({ ...marker, verdict: 'accepted' });
  const acceptedNightly = await readNightly();
  assert.deepEqual(acceptedNightly, { ...fixedNightly, triage: { ...triage, verdict: 'accepted' } });
  assert.equal(await fs.readFile(reportFile, 'utf8'), reportText, 'triage never rewrites the run report');
  await fs.writeFile(gateFile, JSON.stringify({ ...receipt, commit: 'unrelated' }));
  assert.deepEqual(await readNightly(), { ...rawNightly, total: 2, failures: ['无法核对缺失单元'] });
  const newerRun = path.join(triageRoot, 'vak-web/runs/20261219T010006-triage');
  await fs.mkdir(newerRun);
  const newerReport = { end: markerAt, rows: report.rows, summary: { suites: { expected: 7 } } };
  const newerFile = path.join(newerRun, 'report.json');
  await fs.writeFile(newerFile, JSON.stringify(newerReport));
  assert.deepEqual(await readNightly(), { ...rawNightly, at: markerAt }, 'triage does not carry to a newer run');
  await fs.writeFile(newerFile, JSON.stringify({ ...newerReport, rows: [] }));
  assert.deepEqual(await readNightly(), { ...rawNightly, at: markerAt, passed: 0, failures: ['missing:7'] });

  assert.equal(first.releases.productionToday, 1); assert.equal(first.releases.productionMalformed, 1);
  assert.ok(first.events.some((row) => row.text === 'W749 失败'));
  assert.ok(first.events.some((row) => row.text === 'W750-finished 已完成'));
  assert.ok(first.events.some((row) => row.text === 'W751-interrupted 已中断'));
  assert.equal(first.tasks.find((row) => row.task === 'W751-interrupted').state, 'interrupted');
  assert.equal(first.events.filter((row) => row.text === 'W746-check 已改派到 TRAE').length, 1);
  assert.ok(first.events.some((row) => row.text === '规则升到 2026-11-23.2'));
  assert.ok(first.events.some((row) => row.text === '提出待确认事项：确认出包'));
  assert.ok(first.events.some((row) => row.text === 'TTADK 今日 额度用完'));
  assert.equal(first.quota.items.find((q) => q.id === 'ttadk').exhausted, true);
  const quotaRows = (quota) => quota.items.slice(2).map((q) => [q.id, q.label, q.percent, q.resetsAt, q.resetCards]);
  const at = (ms) => new Date(ms).toISOString();
  assert.deepEqual(first.quota.items.slice(0, 2).map((q) => q.id), ['ttadk', 'trae-gpt-6.2-sol']);
  assert.deepEqual(quotaRows(first.quota), [
    ['main-5h', '个人 main 5小时', 16, at(reset - 1000), 3], ['main', '个人 main 本周', 40, at(reset), 3],
    ['b-5h', '个人 b 5小时', 24, at(reset + 1000), 0], ['b', '个人 b 本周', 43, at(reset + 2000), 0],
    ['claude-5h', 'Claude 5小时', 31, at(reset - 2000), undefined], ['claude', 'Claude 本周', 66, at(reset), undefined],
  ]);
  assert.equal(first.quota.hubs.find((hub) => hub.name === 'b').state, 'degraded');

  // A loop-mode collector calls collect() repeatedly in one process. Capacity
  // results and host aliases must be rebuilt for every call, not merged with a
  // prior cycle or retained through makeSources() promise caches.
  const cycleData = path.join(root, 'cycle-data');
  const cycleHosts = ['cycle-a', 'cycle-b', 'cycle-c'];
  const cycleLabels = { local: 'cycle-local', 'mini2-exec-1': 'cycle-mini2',
    'devbox-cn-1': 'cycle-1', 'devbox-cn-37': 'cycle-37', 'devbox-cn-66': 'cycle-66' };
  const cycleRegistry = cycleHosts.map((host, index) => ({ slot: ['devbox-cn-1', 'devbox-cn-37', 'devbox-cn-66'][index],
    host, kind: 'remote', policy: 'open' }));
  let cycleCapacity = Object.fromEntries(cycleHosts.map((host) => [host,
    { claims: 0, gate: 'closed-stale-or-missing-metrics' }]));
  let cycleCapacityReads = 0;
  const cycleCommand = async (bin, args, signal) => {
    if (args.join(' ') === 'devbox-registry') return JSON.stringify(cycleRegistry);
    if (args.join(' ') === 'pool-capacity devbox-cn') {
      cycleCapacityReads += 1;
      return JSON.stringify(cycleCapacity);
    }
    return command(bin, args, signal);
  };
  const staleCycle = await collect({ ...options, data: cycleData, labels: cycleLabels, command: cycleCommand, prune: false });
  assert.equal(cycleCapacityReads, 1);
  assert.deepEqual(staleCycle.blocks['pool:devbox-cn'].data.map(({ host, claims, gate }) => ({ host, claims, gate })), [
    { host: 'cycle-1', claims: 0, gate: 'closed-stale-or-missing-metrics' },
    { host: 'cycle-37', claims: 0, gate: 'closed-stale-or-missing-metrics' },
    { host: 'cycle-66', claims: 0, gate: 'closed-stale-or-missing-metrics' },
  ]);
  cycleCapacity = Object.fromEntries(cycleHosts.map((host, index) => [host,
    { claims: index + 2, gate: 'headroom' }]));
  const freshCycle = await collect({ ...options, data: cycleData, labels: cycleLabels, command: cycleCommand,
    now: now + 250, prune: false });
  assert.equal(cycleCapacityReads, 2);
  assert.equal(freshCycle.blocks['pool:devbox-cn'].stale, false);
  assert.equal(freshCycle.blocks['pool:devbox-cn'].updatedAt, freshCycle.at);
  assert.deepEqual(freshCycle.blocks['pool:devbox-cn'].data.map(({ host, claims, gate }) => ({ host, claims, gate })), [
    { host: 'cycle-1', claims: 2, gate: 'headroom' },
    { host: 'cycle-37', claims: 3, gate: 'headroom' },
    { host: 'cycle-66', claims: 4, gate: 'headroom' },
  ]);
  const missingRelease = await collect({ ...options, now: now + 500, sourcePaths: {
    ...sourcePaths, productionReleases: path.join(root, 'missing-prod-releases.tsv') } });
  assert.equal(missingRelease.releases.production.version, '1.0.0.105');
  assert.equal(missingRelease.releases.production.fallback, true);
  assert.equal(missingRelease.releases.productionToday, null);
  const emptyReleaseFile = path.join(root, 'empty-prod-releases.tsv');
  await fs.writeFile(emptyReleaseFile, '# no data yet\n');
  const emptyRelease = await collect({ ...options, now: now + 600, sourcePaths: {
    ...sourcePaths, productionReleases: emptyReleaseFile } });
  assert.equal(emptyRelease.releases.production.version, '1.0.0.105');
  assert.equal(emptyRelease.releases.production.fallback, true);
  const daily = await fs.readFile(path.join(history, '2026-11-23.compact.ndjson'), 'utf8');
  const snapshot = await fs.readFile(path.join(data, 'snapshot.json'), 'utf8');
  for (const raw of [daily, snapshot]) {
    for (const hidden of [fakeToken, fakeHost, fakeSerial, 'fd12::1234', 'example.invalid', 'main.local', 'mini2.local', 'iphone15pm', '正文不可见']) assert.ok(!raw.includes(hidden), `unexpected ${hidden}`);
  }
  assert.ok(daily.length < snapshot.length * daily.trim().split('\n').length);
  assert.ok(daily.trim().split('\n').every(line => JSON.parse(line).blocks.quotaHistory.data === undefined));
  assert.deepEqual((await fs.readdir(history)).sort(), ['2026-11-21.ndjson', '2026-11-23.compact.ndjson', '2026-11-23.ndjson']);
  assert.match(await fs.readFile(path.join(history, '2026-11-21.ndjson'), 'utf8'), /19:59:00/, 'legacy boundary file is not rewritten');

  await fs.writeFile(sampleFile, JSON.stringify({ schema: 1, hosts: {
    [fakeHost]: { at: (now - 60_000) / 1000, ok: true, cores: 64, load1: 8, load5: 7.7, load15: 6,
      memAvailableGiB: 38, freeGiB: 290 },
    'mini2.local': { at: (now - 50_000) / 1000, ok: true, cores: 10, load1: 2, load5: 1.8, load15: 1,
      memAvailableGiB: 11, freeGiB: 99 },
  } }));
  ttadkUsed = 100;
  const sharedFresh = await collect({ ...options, now: now + 1_000 });
  assert.equal(sharedFresh.machines.find((m) => m.name === '开发机 9').load5, 7.7);
  assert.equal(sharedFresh.machines.find((m) => m.name === '开发机 9').sampleSource, 'shared');
  assert.ok(sharedFresh.events.some((row) => row.text === 'TTADK 今日 额度已重置'));
  ttadkUsed = 1000;
  await fs.writeFile(sampleFile, JSON.stringify({ schema: 1, hosts: {
    [fakeHost]: { at: now / 1000, ok: false, errorClass: 'auth' },
  } }));
  const sharedAuth = await collect({ ...options, now: now + 2_000 });
  assert.equal(sharedAuth.machines.find((m) => m.name === '开发机 9').sampleSource, 'scheduler');
  assert.ok(sharedAuth.machines.find((m) => m.name === '开发机 9').faults.includes('sampler-auth'));
  await fs.writeFile(sampleFile, JSON.stringify({ schema: 1, hosts: {
    [fakeHost]: { at: (now - 4 * 60_000) / 1000, ok: true, cores: 64, load1: 8, load5: 9.9, load15: 6,
      memAvailableGiB: 38, freeGiB: 290 },
  } }));
  const sharedOld = await collect({ ...options, now: now + 3_000 });
  assert.equal(sharedOld.machines.find((m) => m.name === '开发机 9').load5, 3.1);
  assert.equal(sharedOld.machines.find((m) => m.name === '开发机 9').sampleSource, 'scheduler');
  await fs.rm(sampleFile);

  const metricFile = path.join(shared, 'devbox-metrics', `${fakeHost}.json`);
  await fs.rm(metricFile);
  const missingMetric = await collect({ ...options, now: now + 10_000 });
  assert.deepEqual(missingMetric.machines.find((m) => m.name === '开发机 9').faults, ['metrics-missing']);
  await fs.writeFile(metricFile, '{');
  const invalidMetric = await collect({ ...options, now: now + 20_000 });
  assert.deepEqual(invalidMetric.machines.find((m) => m.name === '开发机 9').faults, ['metrics-invalid']);
  await fs.writeFile(metricFile, JSON.stringify(freshMetric(now - 7 * 3600_000)));
  remote = `${lockHeader}Host ${fakeHost} heldSlots=0 cores=64\n  heavy admitted=0 load5=3.1 reserved_cores=0\n`;
  auditHeld = 0;
  const oldIdleMetric = await collect({ ...options, now: now + 30_000 });
  assert.equal(oldIdleMetric.machines.find((m) => m.name === '开发机 9').fault, false);
  remote = heldRemote; auditHeld = 2;
  const oldHeldMetric = await collect({ ...options, now: now + 40_000 });
  assert.ok(oldHeldMetric.machines.find((m) => m.name === '开发机 9').faults.includes('metrics-old-with-lease'));
  const sweepFile = path.join(shared, 'session-health', 'devbox-dead-holders.json');
  await fs.mkdir(path.dirname(sweepFile), { recursive: true });
  const observedAt = new Date(now - 120_000).toISOString();
  await fs.writeFile(sweepFile, JSON.stringify({ holders: {
    'devbox-cn-66': { holder: 'W746-check', since: '2026-11-23 12:00', observedAt },
  } }));
  remote = heldRemote.replace('- W746-check', '- STALE W746-check').replace(' · test\n', ' · test · remote cleanup required\n');
  await fs.writeFile(metricFile, JSON.stringify({ ...freshMetric(now - 7 * 3600_000), sampleFailedAt: now - 60_000 }));
  const sweepResult = await collect({ ...options, now: now + 45_000 });
  const sweptHost = sweepResult.machines.find((m) => m.name === '开发机 9');
  assert.deepEqual(sweptHost.faults, ['dead-holder', 'sample-failed']);
  assert.equal(sweptHost.sampledAt, new Date(now - 7 * 3600_000).toISOString());
  assert.equal(sweptHost.sampleFailedAt, new Date(now - 60_000).toISOString());
  assert.equal(sweptHost.holders[0].state, 'stale');
  assert.equal(sweptHost.holders[0].holderGoneSince, observedAt);
  assert.equal(sweptHost.holders[0].remoteCleanupRequired, true);
  assert.equal(sweptHost.holders[1].holderGoneSince, null);
  remote = heldRemote;
  await fs.rm(sweepFile);
  await fs.writeFile(metricFile, JSON.stringify(freshMetric()));
  devboxLink = 'DOWN';
  const linkDown = await collect({ ...options, now: now + 50_000 });
  assert.ok(linkDown.machines.find((m) => m.name === '开发机 9').faults.includes('link-down'));
  devboxLink = undefined; fault = 'audit';
  const resFailure = await collect({ ...options, now: now + 60_000 });
  assert.ok(resFailure.machines.find((m) => m.name === '开发机 9').faults.includes('res-failed'));
  assert.ok(resFailure.health.reasons.some(reason => reason.includes('资源状态读取失败')));
  fault = undefined;

  const statusCache = path.join(root, 'status-cache');
  const statusBlocks = ['devices', 'localLeases', 'devboxLeases'];
  const statusReads = [];
  let statusMode = 'fresh';
  const statusCommand = (bin, args, signal, timeout) => {
    if (bin === process.execPath || args[0] !== 'status') return command(bin, args, signal, timeout);
    const view = args[1] ?? 'legacy';
    statusReads.push({ view, signal });
    if (statusMode === 'recovered') {
      if (view === '--json') return JSON.stringify({ rows: [{ id: 'iphone11', kind: 'device', policy: 'open', link: 'connected' }] });
      assert.equal(view, 'devbox-cn');
      return lockHeader;
    }
    if (statusMode === view || (statusMode !== 'fresh' && view === 'devbox-cn')) {
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    return command(bin, args, signal, timeout);
  };
  const statusOptions = { ...options, data: statusCache, command: statusCommand, prune: false };
  const goodStatus = await collect(statusOptions);
  assert.equal(goodStatus.devices.find(d => d.label === 'iPhone 11').held, true);
  assert.ok(goodStatus.machines.find(m => m.name === '主 mini').holders.length > 0);
  assert.ok(goodStatus.machines.find(m => m.name === '开发机 9').holders.length > 0);
  const [staleStatus, olderStatus, coldStatus] = await (async () => {
    const result = [];
    for (const [view, age, target] of [
      ['--json', 12_000, statusCache], ['legacy', 130_000, statusCache], ['legacy', 130_000, path.join(root, 'status-cold')],
    ]) {
      statusMode = view;
      statusReads.length = 0;
      const sample = await collect({ ...statusOptions, data: target, now: now + age, timeout: 180 });
      assert.deepEqual(statusReads.map(r => r.view).sort(), view === '--json' ? ['--json', 'devbox-cn'] : ['--json', 'devbox-cn', 'legacy'],
        'both consumers share the status read and fallback; a timeout never triggers a retry');
      assert.ok(statusReads.every(r => r.signal.aborted), 'the collector aborts timed-out status commands');
      for (const id of statusBlocks) assert.deepEqual(sample.blocks[id], {
        data: target === statusCache ? goodStatus.blocks[id].data : id === 'devboxLeases' ? { holds: [], load: {} } : [],
        updatedAt: target === statusCache ? goodStatus.at : null,
        stale: true, since: target === statusCache ? new Date(now + 12_000).toISOString() : sample.at,
        error: '读取超时（0.18 秒）',
      });
      assert.equal(sample.blocks['pool:local'].updatedAt, sample.at, 'unrelated sources still update');
      if (target === statusCache) {
        assert.deepEqual(sample.devices, goodStatus.devices);
        for (const name of ['主 mini', '开发机 9']) {
          const machine = sample.machines.find(m => m.name === name);
          assert.deepEqual(machine.holders, goodStatus.machines.find(m => m.name === name).holders);
          assert.ok(machine.faults.includes('res-failed'));
        }
      } else assert.deepEqual(sample.devices, []);
      result.push(sample);
    }
    return result;
  })();
  statusMode = 'recovered';
  const recoveredStatus = await collect({ ...statusOptions, now: now + 140_000 });
  for (const id of statusBlocks) {
    assert.equal(recoveredStatus.blocks[id].stale, false);
    assert.equal(recoveredStatus.blocks[id].updatedAt, recoveredStatus.at);
    assert.equal(recoveredStatus.blocks[id].error, undefined);
  }
  assert.equal(recoveredStatus.devices.find(d => d.label === 'iPhone 11').held, false);
  assert.ok(recoveredStatus.machines.every(m => !m.holders.length && !m.faults.includes('res-failed')));

  fault = 'pool';
  const second = await collect({ ...options, now: now + 70_000, timeout: 180 });
  const pool = 'pool:devbox-cn-light';
  assert.deepEqual(second.blocks[pool].data, first.blocks[pool].data);
  assert.equal(second.blocks[pool].since, second.at);
  assert.equal(second.blocks[pool].updatedAt, resFailure.at);
  assert.match(second.blocks[pool].error, /超时/);
  assert.equal(second.blocks['pool:local'].data[0].claims, 1);
  assert.equal(Object.values(second.blocks).filter((b) => b.stale).length, 1);
  const third = await collect({ ...options, now: now + 100_000, timeout: 180 });
  assert.equal(third.blocks[pool].since, second.at);
  const workerData = path.join(root, 'worker-fallback-data');
  fault = 'workers-noise';
  const noisyWorkers = await collect({ ...options, data: workerData, now: now + 120_000 });
  assert.equal(noisyWorkers.blocks.workers.stale, false);
  assert.deepEqual(noisyWorkers.blocks.workers.data, first.blocks.workers.data);
  assert.deepEqual(parseWorkerOutput('warning\n{"threads":[]}\n' + JSON.stringify({ threads: [w] }) + '\nwarning'), { threads: [w] });
  assert.deepEqual(parseWorkerOutput(JSON.stringify({ threads: [w] }, null, 2)), { threads: [w] });
  for (const [failure, instant] of [['workers-invalid', now + 180_000], ['workers-shape', now + 240_000]]) {
    fault = failure;
    const staleWorkers = await collect({ ...options, data: workerData, now: instant });
    assert.equal(staleWorkers.blocks.workers.stale, true);
    assert.equal(staleWorkers.blocks.workers.updatedAt, noisyWorkers.at, 'failed reads preserve the age of the last good sample');
    assert.equal(staleWorkers.blocks.workers.since, new Date(now + 180_000).toISOString());
    assert.deepEqual(staleWorkers.blocks.workers.data, noisyWorkers.blocks.workers.data);
    assert.equal(staleWorkers.blocks.workers.error, '数据格式无法识别');
    assert.ok(staleWorkers.tasks.some(row => row.task === tooling.task && row.state === 'running'));
  }
  fault = undefined;
  const recoveredWorkers = await collect({ ...options, data: workerData, now: now + 250_000 });
  assert.equal(recoveredWorkers.blocks.workers.stale, false);
  assert.equal(recoveredWorkers.blocks.workers.updatedAt, recoveredWorkers.at);
  fault = 'workers-invalid';
  const missingWorkers = await collect({ ...options, data: path.join(root, 'worker-cold-data'), now: now + 260_000 });
  assert.equal(missingWorkers.blocks.workers.updatedAt, null);
  assert.equal(missingWorkers.blocks.workers.stale, true);
  assert.deepEqual(missingWorkers.blocks.workers.data, []);
  console.log('PASS noisy worker output, malformed/cold samples, retained sample age and recovery');
  fault = 'quota';
  const quotaFile = path.join(shared, 'quota.json');
  const diskQuota = { checkedAt: now, codexAccounts: [
    { name: 'ttadk', live: true, usage: { used: 4, limit: 1000, resetsAt: reset } },
    { name: 'trae', live: true, healthState: 'UNKNOWN', quota: liveQuota().trae.quota },
    { name: 'main', live: true, windows: [quotaWindow(10080, 21, reset), quotaWindow(300, 11, reset - 1000)], resets: { count: 2 } },
    { name: 'b', live: false, windows: [quotaWindow(10080, 22, reset + 4000), quotaWindow(300, 12, reset + 3000)], resets: { count: 4 } },
  ], claude: [quotaWindow(300, 13, reset - 3000), quotaWindow(10080, 33, reset), quotaWindow(10080, 99, reset, true)] };
  await fs.writeFile(quotaFile, JSON.stringify(diskQuota));
  const fallback = await collect({ ...options, now: now + 130_000 });
  assert.equal(fallback.quota.fallback, true);
  assert.equal(fallback.quota.checkedAt, at(now));
  assert.deepEqual(fallback.quota.hubs.map(({ name, state }) => [name, state]), [['ttadk', 'up'], ['trae', 'up'], ['main', 'up'], ['b', 'down']]);
  assert.deepEqual(quotaRows(fallback.quota), [
    ['main-5h', '个人 main 5小时', 11, at(reset - 1000), 2], ['main', '个人 main 本周', 21, at(reset), 2],
    ['b-5h', '个人 b 5小时', 12, at(reset + 3000), 4], ['b', '个人 b 本周', 22, at(reset + 4000), 4],
    ['claude-5h', 'Claude 5小时', 13, at(reset - 3000), undefined], ['claude', 'Claude 本周', 33, at(reset), undefined],
  ]);
  assert.ok(!parseQuota({ ...diskQuota, claude: diskQuota.claude.slice(1) }, true, now).items.some((q) => q.id === 'claude-5h'));
  assert.equal(fallback.blocks[pool].stale, false);

  await fs.writeFile(healthFile, JSON.stringify({ at: at(now - 13 * 60_000), sessions: [] }));
  const staleHealth = await collect(options);
  assert.equal(staleHealth.blocks.sessionHealth.stale, true);
  assert.deepEqual(staleHealth.blocks.sessionHealth.data, first.blocks.sessionHealth.data, 'stale scans retain last observed facts');
  assert.ok(staleHealth.sessionHealth[0].health.issues.some(issue => !issue.verified && issue.reason.includes('Hook')));
  assert.ok(staleHealth.health.issues.some(issue => !issue.verified && issue.reason === '主对话健康数据未更新'));
  await fs.writeFile(healthFile, JSON.stringify({ at: new Date(now).toISOString(), sessions: healthRows }));

  // Keep a slow read pending across several snapshots without using wall-clock sleep for the child.
  let calls = 0, refreshSignal, finishRefresh, failRefresh;
  const quotaSource = makeQuotaSource({ shared, waitMs: 5, command: (_bin, _args, signal) => {
    refreshSignal = signal;
    if (++calls === 1) return new Promise((resolve) => { finishRefresh = resolve; });
    if (calls === 2) return new Promise((_, reject) => { failRefresh = reject; });
    throw Error('fixture: later refresh failed');
  } });
  const cancelled = new AbortController();
  const waiting = quotaSource(cancelled.signal, now);
  cancelled.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  const during = await collect({ ...options, quotaSource, now: now + 140_000 });
  const stillDuring = await collect({ ...options, quotaSource, now: now + 150_000 });
  assert.deepEqual(during.quota, fallback.quota);
  assert.deepEqual(stillDuring.quota, fallback.quota);
  assert.equal(calls, 1);
  assert.equal(refreshSignal.aborted, false, 'neither cancellation nor fallback aborts the live read');
  finishRefresh(JSON.stringify(liveQuota(now + 155_000)));
  const completed = await collect({ ...options, quotaSource, now: now + 160_000 });
  assert.equal(calls, 2);
  assert.equal(completed.quota.fallback, false);
  assert.equal(completed.quota.checkedAt, at(now + 155_000));
  failRefresh(Error('fixture: second refresh failed'));
  const held = await collect({ ...options, quotaSource, now: now + 170_000 });
  assert.deepEqual(held.quota, { ...completed.quota, fallback: true });
  await fs.writeFile(quotaFile, JSON.stringify({ ...diskQuota, checkedAt: now + 171_000 }));
  const newerDisk = await collect({ ...options, quotaSource, now: now + 175_000 });
  assert.deepEqual(newerDisk.quota, { ...fallback.quota, checkedAt: at(now + 171_000) });
  await fs.writeFile(quotaFile, JSON.stringify(diskQuota));
  const latest = await collect({ ...options, now: now + 176_000 });

  const tokenFile = path.join(root, 'fixture-access');
  const access = randomBytes(16).toString('hex');
  await fs.writeFile(tokenFile, `${access}\n`, { mode: 0o600 });
  server = await createBoardServer({ data, tokenFile });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = (url, { cookie, method = 'GET' } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: url, method,
      headers: cookie ? { Cookie: cookie } : {} }, (res) => {
      let body = ''; res.setEncoding('utf8'); res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject); req.end();
  });
  for (const url of ['/', '/snapshot.json', '/healthz', '/history?at=2026-11-23']) assert.equal((await request(url)).status, 401);
  assert.equal((await request('/?k=wrong')).status, 401);
  const initial = await request(`/?k=${access}`);
  assert.equal(initial.status, 303); assert.equal(initial.headers.location, '/');
  const setCookie = initial.headers['set-cookie'][0];
  assert.match(setCookie, /HttpOnly; SameSite=Lax/);
  assert.ok(!setCookie.includes(access));
  const cookie = setCookie.split(';')[0];
  assert.equal((await request('/?k=wrong', { cookie })).status, 401);
  assert.equal((await request('/healthz', { cookie })).status, 200);
  assert.equal((await request('/history?at=2026-11-23', { cookie })).status, 400);
  const historical = await request(`/history?at=${encodeURIComponent(first.at)}`, { cookie });
  assert.equal(historical.status, 200); assert.equal(JSON.parse(historical.body).at, first.at);
  assert.equal(historical.headers['cache-control'], 'no-store');
  const appendedAt = new Date(now + 4 * 60_000).toISOString();
  const legacy = { ...first, at: appendedAt, marker: 'incremental-index', sessionHealth: healthRows };
  delete legacy.health;
  await fs.appendFile(path.join(history, '2026-11-23.compact.ndjson'), `${JSON.stringify(legacy)}\n`);
  const appended = await request(`/history?at=${encodeURIComponent(appendedAt)}`, { cookie });
  assert.equal(appended.status, 200); assert.equal(JSON.parse(appended.body).marker, 'incremental-index');
  assert.equal(JSON.parse(appended.body).health.level, first.health.level);
  assert.ok(JSON.parse(appended.body).sessionHealth[0].health.issues.some(issue => issue.reason.includes('Hook')));
  assert.equal((await request(`/history?at=${encodeURIComponent(new Date(now - 11 * 60_000).toISOString())}`, { cookie })).status, 404);
  assert.equal((await request(`/history?at=${encodeURIComponent(first.at)}&at=${encodeURIComponent(first.at)}`, { cookie })).status, 400);
  assert.equal((await request('/snapshot.json', { cookie, method: 'POST' })).status, 405);
  for (const url of ['/x/../snapshot.json', '/%2e%2e/snapshot.json', '//snapshot.json', '/fixture-access', '/history/2026-11-23.ndjson']) {
    assert.equal((await request(url, { cookie })).status, 404);
  }
  const result = await request('/snapshot.json', { cookie });
  assert.deepEqual(JSON.parse(result.body), JSON.parse(JSON.stringify(latest)));
  const head = await request('/snapshot.json', { cookie, method: 'HEAD' });
  assert.equal(head.body, ''); assert.equal(head.headers['content-length'], result.headers['content-length']);
  const page = await request('/', { cookie });
  assert.equal(page.status, 200); assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['cache-control'], 'no-store'); assert.equal(page.headers['referrer-policy'], 'no-referrer');
  const csp = page.headers['content-security-policy'];
  assert.match(csp, /default-src 'none';/); assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  for (const tag of ['style', 'script']) {
    const [, text] = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(page.body);
    assert.ok(csp.includes(`sha256-${createHash('sha256').update(text).digest('base64')}`));
    if (tag === 'script') new vm.Script(text);
  }
  assert.doesNotMatch(page.body, /(?:https?:\/\/|\b(?:src|href)=["']\/\/|url\s*\()/i);
  assert.match(page.body, /fetch\('\/snapshot\.json'/);
  assert.match(page.body, /最近发生的事/);
  assert.match(page.body, /发布与回归/);
  assert.match(page.body, /回到现在/);
  assert.match(page.body, /\/history\?at=/);
  assert.match(page.body, /已改派 \$\{time\(rerouted\)\}/);
  assert.match(page.body, /@media\(max-width:480px\)[^{]*\{[^}]*\.row\{grid-template-columns:auto minmax\(0,1fr\)/);
  assert.match(page.body, /\.time-controls button:focus-visible/);
  assert.match(page.body, /复制状态查询/);
  assert.match(page.body, /每分钟共享采样 · 调度和板面共用/);
  assert.match(page.body, /申请时计算/);
  assert.match(page.body, /持有者未知/);
  assert.match(page.body, /需要登录（Kerberos 票据过期）/);
  const [, script] = /<script>([\s\S]*?)<\/script>/.exec(page.body);
  const noticeNodes = new Map();
  const document = {
    getElementById(id) {
      if (!noticeNodes.has(id)) noticeNodes.set(id, { replaceChildren(...children) { this.children = children; } });
      return noticeNodes.get(id);
    },
    createElement: tag => ({ tag, dataset: {}, children: [], setAttribute() {}, append(...children) { this.children.push(...children); },
      get textContent() { return this.children.map(child => child.textContent ?? child).join(''); } }),
  };
  const context = vm.createContext({ checkedAt: fallback.quota.checkedAt, document, now, followUpRows: first.continuation });
  vm.runInContext(script.split("$('tabs').addEventListener")[0], context);
  for (const [nightly, expected] of [
    [fixedNightly, /已处理（fixed, abc2345 \/ W1234） · 1\/7 通过/],
    [acceptedNightly, /已处理（accepted, abc2345 \/ W1234） · 1\/7 通过/],
    [partialNightly, /待处理单元missing:5/],
  ]) {
    context.fixtureReleases = { nightly };
    const text = vm.runInContext('releaseDetails(fixtureReleases).textContent', context);
    assert.match(text, expected);
    if (nightly.failed) assert.doesNotMatch(text, /已处理|failed-job/);
  }
  const productionTexts = name => {
    context.fixtureReleases = releaseCases[name];
    return [vm.runInContext('productionVersion(fixtureReleases.production)', context), vm.runInContext('releaseDetails(fixtureReleases).textContent', context)];
  };
  assert.equal(productionTexts('pst')[0], '1.0.0.472');
  assert.match(productionTexts('pst')[1], /生产1\.0\.0\.472 .* · 2026-11-23 11:12 PT/);
  assert.equal(productionTexts('newest unreadable')[0], '版本未知（最新记录读不出来，上次已知 1.0.0.196）');
  assert.match(productionTexts('newest unreadable')[1], /上次已知生产（最新记录读不出来）1\.0\.0\.196 .* · 约 2026-11-23 11:45 PT/);
  assert.equal(productionTexts('nothing readable')[0], '版本未知（最新记录读不出来，上次已知 1.0.0.105）');
  context.fixtureReleases = { production: { version: '1.0.0.105', fallback: true } };
  assert.equal(vm.runInContext('productionVersion(fixtureReleases.production)', context), '1.0.0.105（可能过期）');
  context.fixtureReleases = { lastCycle: { at: cycleAt(3000), result: '已发布', outdated: true }, nightly: first.releases.nightly };
  assert.match(vm.runInContext('releaseDetails(fixtureReleases).textContent', context), /已发布 · .+ · 之后的记录读不出来.*1\/7 通过 · .+ · 之后有 1 次没有结果/);
  context.fixtureMachine = { name: '主 mini', claims: {}, holders: [], faults: [], unclaimedLoad: { state: 'ok', offenders } };
  const [hostCard] = vm.runInContext('renderMachines([fixtureMachine])', context);
  const [heavy, idle, other] = hostCard.children.at(-1).children;
  assert.match(heavy.textContent, /^未登记的重负载进程.*PID 8765 · llvm-nm.*CPU 52%/);
  assert.doesNotMatch(heavy.textContent, /PID 876[67]|空闲/);
  assert.match(idle.textContent, /^长时间未退出的残留进程.*PID 8766 · perl.*空闲 · CPU 0%/);
  assert.doesNotMatch(idle.textContent, /PID 876[57]/);
  assert.match(other.textContent, /^其他未登记的进程.*PID 8767 · zsh.*工作轮次已结束/);
  assert.doesNotMatch(other.textContent, /空闲/);
  context.fixtureMachine.unclaimedLoad.offenders = [idleOffender];
  assert.match(vm.runInContext('renderMachines([fixtureMachine])[0].textContent', context),
    /未登记的重负载进程未发现长时间未退出的残留进程.*PID 8766/);
  const cpuCard = (cpuUse, extra = {}) => {
    context.fixtureMachine = { name: '主 mini', cores: 14, load5: 28.2, claims: {}, holders: [], faults: [],
      unclaimedLoad: { state: 'ok', offenders: [] }, cpuUse, ...extra };
    return vm.runInContext('renderMachines([fixtureMachine])[0].textContent', context);
  };
  const busyCard = cpuCard(cpuSample);
  assert.match(busyCard, /CPU 占用 13\/14 核CPU 确实繁忙.*W746 · 3\.3 核 · Chrome、node、已退出进程 1 核其余 9 项共 1\.2 核 · 内核和无法归属的进程 0\.4 核 · 30 秒平均/);
  assert.match(busyCard, /没有单个进程连续 30 分钟占用半核以上。当前负载来自哪里见上方「CPU 占用」/);
  assert.doesNotMatch(busyCard, /未发现/, 'high load is never answered with a bare "none found"');
  assert.match(cpuCard({ ...cpuSample, busyCores: 2 }), /CPU 还空闲 12 核：负载高不是因为 CPU 不够，可能在等磁盘或锁/);
  assert.match(cpuCard({ ...cpuSample, busyCores: 2, load1: 5 }), /负载正在回落（近 1 分钟 5）/);
  assert.match(cpuCard({ ...cpuSample, state: 'stale', failedSince: cpuSample.at }), /采样失败（自 .+），以下是 .+ 的结果.*W746/);
  const noSample = cpuCard({ state: 'stale', failedSince: cpuSample.at });
  assert.match(noSample, /采样失败（自 .+），暂时不知道是谁在占用 CPU.*当前负载来源未知/);
  assert.doesNotMatch(noSample, /未发现/);
  assert.match(cpuCard({ ...cpuSample, missing: 'exited', sessionsKnown: 'unknown' }), /数字偏低.*没读到 Claude 会话列表/);
  const calm = cpuCard({ ...cpuSample, load1: 3, load5: 4, busyCores: 4, top: [...cpuSample.top, { ...cpuSample.top[0], task: 'W999' }] }, { load5: 4 });
  assert.match(calm, /CPU 占用 4\/14 核最多 · .*W746 · 3\.3 核.*未登记的重负载进程未发现/);
  assert.doesNotMatch(calm, /W999|其余/, 'a normal load needs one line');
  for (const [board, expected] of [
    [staleStatus, '显示上次成功数据 · 12 秒前'], [olderStatus, '显示上次成功数据 · 2 分前'],
    [coldStatus, '暂无数据'], [recoveredStatus, null],
  ]) {
    context.fixtureStatus = board;
    vm.runInContext(`snapshot = fixtureStatus; historyTarget = snapshot.at;
      notices('machinesNotice', ['devboxLeases', 'localLeases']); notices('devicesNotice', ['devices'])`, context);
    for (const id of ['machinesNotice', 'devicesNotice']) {
      const messages = noticeNodes.get(id).children;
      assert.equal(messages.length, expected ? id === 'machinesNotice' ? 2 : 1 : 0);
      for (const message of messages) assert.ok(message.textContent.endsWith(`${expected}（读取超时（0.18 秒））`));
    }
  }
  const [vakFollowUp, globalFollowUp, quiet] = vm.runInContext('renderContinuation(followUpRows, now)', context);
  assert.equal(quiet.textContent, 'Webview、Lynx：一切正常');
  assert.match(globalFollowUp.children[0].textContent, /^全局规则：2 件就绪未开工 · 1 个结果待处理（等了 40 分钟）/);
  assert.match(globalFollowUp.textContent, /worker 失败，等主对话处理/);
  const [vakHeader, vakList, more] = vakFollowUp.children;
  assert.match(vakHeader.textContent, /^VAK：1 件需要你决定 · 1 件就绪未开工（最久 3 小时）/);
  assert.equal(vakList.children.length, 5);
  assert.equal(more.tag, 'details');
  assert.equal(more.open, false);
  assert.match(more.children[0].textContent, /^还有 \d+ 项$/);
  const [urgent, ...rest] = vakList.children;
  assert.equal(urgent.className, 'needs-user');
  assert.equal(urgent.children.find(child => child.tag === 'strong').textContent, '需要你决定');
  assert.match(urgent.textContent, /^decision 选择导出.*… · 需要你决定 · 1 分钟 · 来源：Worker 处置记录$/);
  assert.match(rest[0].textContent, /3 小时 · 来源：/);
  assert.match(rest[1].textContent, /3 小时 · 来源：/);
  assert.match(vakFollowUp.textContent, /结果已出，等主对话处理.*待核实：缺少本轮 Worker 终态证据.*卡住原因没写清/);
  assert.ok(!vakFollowUp.textContent.includes(fakeHost));
  assert.match(vakFollowUp.textContent, /检查导出画面 \[已隐藏\]/);
  assert.doesNotMatch([vakFollowUp, globalFollowUp, quiet].map(node => node.textContent).join(' '),
    /codex-worker|account=|thread=|board-owner-fixture|start it now|typed blocker|verify\/attach|secretary|empty-stray|待发卡 0/);
  const legacyFollowUp = { project: 'orchestrator', resultsUnprocessed: 1, nudgedWithoutProgress: 2,
    actions: [{ action: 'record a typed blocker' }], workerItems: [{ label: 'account=fixture; owner [已隐藏]' }] };
  context.legacyFollowUp = legacyFollowUp;
  const oldFollowUp = vm.runInContext('renderContinuation([legacyFollowUp], now)[0].textContent', context);
  assert.match(oldFollowUp, /全局规则：1 个结果待处理.*历史快照/);
  assert.doesNotMatch(oldFollowUp, /account=|typed blocker|已提醒/);
  legacyFollowUp.nudgedWithoutProgress = 3;
  assert.match(vm.runInContext('renderContinuation([legacyFollowUp], now)[0].textContent', context), /已提醒 3 次仍未处理/);
  assert.equal(vm.runInContext(`selected = 'lynx-view'; renderContinuation(followUpRows, now)[0].textContent`, context), 'Lynx：一切正常');
  context.fixtureTasks = first.tasks;
  assert.equal(vm.runInContext('queueStallCount(fixtureTasks)', context), 3, 'header counts only rows labeled as queue stalls');
  const label = task => {
    context.fixtureTask = first.tasks.find(row => row.task === task.task);
    return vm.runInContext('status(fixtureTask)[1]', context);
  };
  assert.equal(label(moving), '排队中 · 已提醒');
  assert.equal(label(boundary), '排队中 · 已提醒');
  assert.equal(label(expired), '卡住');
  assert.equal(label(flatQueued), '排队异常');
  const sampleAt = (elapsed, cached = true) => {
    context.at = at(now + elapsed);
    context.cached = cached;
    return vm.runInContext('snapshot = { at }; historyTarget = at; quotaSample({ checkedAt, fallback: cached })', context);
  };
  assert.match(sampleAt(40_000).text, /^本地额度缓存 · .+ · 40 秒前$/);
  assert.equal(sampleAt(3 * 60_000).warn, false);
  assert.equal(sampleAt(3 * 60_000 + 1).warn, true);
  assert.match(sampleAt(25 * 60_000).text, /^实时额度未更新，显示本地缓存 · .+ · 25 分前$/);
  assert.equal(sampleAt(25 * 60_000, false).warn, false);
  execFileSync('python3', ['-c', `
from html.parser import HTMLParser
import sys
class Page(HTMLParser):
 def __init__(self): super().__init__(); self.stack=[]; self.tags=set(); self.ids=set()
 def handle_starttag(self, tag, attrs):
  self.tags.add(tag)
  v=dict(attrs).get('id')
  if v: assert v not in self.ids; self.ids.add(v)
  if tag not in ['meta','link','input','img','br','hr']: self.stack.append(tag)
 def handle_endtag(self, tag): assert self.stack.pop() == tag
p=Page(); p.feed(sys.stdin.read()); p.close()
assert not p.stack and {'html','main','nav','section','script','style'} <= p.tags
`], { input: page.body });
  console.log('PASS board: independent snapshots, masking, retention, joins, access gates, strict CSP and self-contained HTML');
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
}
