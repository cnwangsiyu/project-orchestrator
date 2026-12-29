#!/usr/bin/env node
import { boardTaskId, nightlyReviewTask, readBoardAliases } from '../lib/board-projects.mjs';
import { isMain } from '../lib/is-main.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { defaultBoardData, makeQuotaSource, makeSources, pools, projects, sanitize, ticket } from './sources.mjs';
import { archiveSnapshot, atomic, pruneHistory } from './history.mjs';
import { makeRouteFeed } from './route-feed.mjs';
import { makeCpuSource } from '../lib/cpu-use.mjs';
import { completionAfterActivity, finishedNotExited } from '../lib/finished-not-exited.mjs';
import { projectForTitle } from '../lib/continuation-context.mjs';
import { isNightMode } from '../lib/night-mode.mjs';
import { readyCapacity } from '../lib/task-readiness.mjs';
import { timeOf } from '../lib/task-storage.mjs';
import { CLAUDE_SOURCE } from '../lib/claude-workers.mjs';
import { ownerBoardBlocker, typedBlocker } from '../lib/board-blocker.mjs';
import { QUEUE_NO_WORK_DEADLINE_MIN } from '../lib/pipeline/policy.mjs';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const HALF_HOUR = 30 * 60_000;
const hostMap = new URL('./hosts.json', import.meta.url);
const emptySource = (id) => id === 'notes' ? { latest: {}, notes: {}, notices: {}, rerouted: {}, failed: [] }
  : id === 'devboxLeases' ? { holds: [], load: {} }
    : id === 'reconciliation' ? { changed: 0, unverified: [] }
    : id === 'cards' ? { open: [], recent: [], timeline: [], malformed: 0 }
      : id === 'releases' ? { ppe: {}, production: {}, lastCycle: null, nightly: null, productionToday: null,
        productionMalformed: 0, releaseEvents: [] }
        : id.startsWith('tasks:') || ['routes', 'unclaimedLoad', 'cpuUse'].includes(id) ? {} : id === 'quota' ? { items: [], hubs: [] } : [];

function clean(value, field = '', scope = '') {
  if (typeof value === 'string') {
    const text = scope === 'releases' && field === 'version' && /^\d+(?:\.\d+){2,3}(?:[-+][\w.-]+)?$/.test(value) ? value : sanitize(value);
    return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 600);
  }
  if (Array.isArray(value)) return value.map((item) => clean(item, '', scope));
  // All object keys are schema fields, configured labels, or opaque join keys.
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, k, scope)]));
  return value;
}

async function readPrevious(data) {
  try {
    const value = JSON.parse(await fs.readFile(path.join(data, 'snapshot.json'), 'utf8'));
    return value.version === 1 ? value : {};
  } catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return {}; throw error; }
}

function errorMessage(error, signal, timeout) {
  if (signal.aborted || error?.name === 'TimeoutError' || error?.cause?.name === 'TimeoutError'
    || error?.killed || error?.code === 'ETIMEDOUT') return `读取超时（${timeout / 1000} 秒）`;
  if (error?.boardMessage) return error.boardMessage;
  if (error?.code === 'ENOENT') return '找不到数据来源';
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return '无法读取数据来源';
  if (error instanceof SyntaxError) return '数据格式无法识别';
  return '数据来源读取失败';
}

async function block(id, read, before, now, timeout, workers) {
  const controller = new AbortController();
  const signal = controller.signal;
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new DOMException('Source deadline exceeded', 'TimeoutError'));
        reject(signal.reason);
      }, timeout);
    });
    const data = await Promise.race([Promise.resolve().then(() => read(signal, workers)), deadline]);
    return { data: clean(data, '', id), updatedAt: now, stale: false };
  } catch (error) {
    return { data: before?.data ?? emptySource(id), updatedAt: before?.updatedAt ?? null, stale: true,
      since: before?.since ?? now, error: errorMessage(error, signal, timeout) };
  } finally { clearTimeout(timer); }
}

function matchStrength(task, lease) {
  const sameProject = lease.project === task.project;
  if (!sameProject && lease.project && lease.project !== '?') return 0;
  if (lease.holder === task.name) return 4;
  if (lease.task === task.task || lease.task === task.name) return 3;
  // Match a full id in the holder (never T25 inside T253).
  const exactInHolder = [task.task, task.name].filter(Boolean).some((id) => {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matches = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, 'u');
    return matches.test(lease.holder) && (!lease.task || lease.task === '?' || matches.test(lease.task));
  });
  if (exactInHolder) return 2;
  // Project boards and the lease/worker launchers can use different suffixes
  // for the same ticket. Never use that weaker match across projects.
  const id = ticket(lease.task) ?? ticket(lease.holder);
  return sameProject && id && id === ticket(task.task) ? 1 : 0;
}

function assignHolds(tasks, leases) {
  const result = new Map();
  for (const lease of leases) {
    const scores = tasks.map((task) => matchStrength(task, lease));
    const best = Math.max(0, ...scores);
    if (!best) continue;
    const matches = tasks.filter((_, i) => scores[i] === best);
    if (new Set(matches.map((row) => row.taskRef)).size > 1) continue;
    for (const row of matches) {
      const held = result.get(row.id) ?? [];
      held.push({ host: lease.host, label: lease.label, until: lease.until });
      result.set(row.id, held);
    }
  }
  return result;
}

const minutes = (ms) => Math.max(0, Math.floor(ms / 60_000));
const elapsed = (ms) => minutes(ms) < 1 ? '不到 1 分钟' : `${minutes(ms)} 分钟`;

// Claude sessions stay open for days, which is unreadable in minutes.
function span(ms) {
  const total = minutes(ms), days = Math.floor(total / 1440), hours = Math.floor(total / 60) % 24;
  if (total < 60) return elapsed(ms);
  return (days ? [`${days} 天`, hours && `${hours} 小时`] : [`${hours} 小时`, total % 60 && `${total % 60} 分钟`]).filter(Boolean).join(' ');
}

const boardWaits = { dep: '等任务', external: '等外部条件', user: '等你决定', resource: '等资源', device: '等设备', time: '等到', 'night-deferred': '夜间暂缓' };
function boardWait({ state, blocker } = {}) {
  if (!['blocked', 'parked'].includes(state)) return '';
  const typed = typedBlocker(blocker, { legacy: true });
  const reason = ownerBoardBlocker(typed) ? '等主对话处理' : typed ? [boardWaits[typed.type], typed.target].filter(Boolean).join('：') : blocker?.trim();
  return [state === 'parked' ? '任务板已搁置' : '任务板标为受阻', reason].filter(Boolean).join('，');
}

function exhaustedQuota(task, quota) {
  const normalized = task.model?.toLowerCase().replaceAll('_', '-');
  const ids = task.account === 'trae' ? [`trae-${normalized}`] : [task.account];
  return quota.items?.find((row) => ids.includes(row.id) && row.exhausted);
}

// A current queue position must confirm a flat interval; missing or stale
// samples alone do not show a stall.
const QUEUE_OBSERVATION_WINDOW_MS = 2 * 60_000;
const QUEUE_COLLECTION_SKEW_MS = 10_000;
function queueNotAdvancing(task, since, now) {
  const observed = Date.parse(task.queueObservedAt), advanced = Date.parse(task.queueLastAdvanceAt);
  // The worker read can return a sample taken just after collection began.
  const age = now - observed;
  if (!(task.queuePosition > 0 && observed >= since && age >= -QUEUE_COLLECTION_SKEW_MS && age <= QUEUE_OBSERVATION_WINDOW_MS)) return false;
  return task.queueDrainPerMinute === 0 || task.queueDrainPerMinute == null
    && advanced >= since && observed - advanced >= QUEUE_OBSERVATION_WINDOW_MS;
}

const claudeWaits = { 'permission prompt': '等待权限批准', 'input needed': '等待回答问题', 'sandbox request': '等待沙箱授权',
  'worker request': '等待处理 worker 请求', 'dialog open': '有对话框等待处理', 'reply needed': '等待你回复' };

export function taskStatus(task, quota, now) {
  if (task.state === 'failed') return { state: 'failed', stateReason: '任务失败', stateRank: 0 };
  if (task.state === 'interrupted') return { state: 'interrupted', stateReason: '任务中断，尚未重新发起', stateRank: 0 };
  if (task.basis === CLAUDE_SOURCE) {
    // Claude reports the state of the turn itself; the log-based checks below are for hub workers.
    const quiet = now - Date.parse(task.lastActivityAt ?? task.startedAt);
    if (task.state === 'idle') return { state: 'idle', stateReason: [`空闲 ${span(quiet)}`, boardWait(task.board)].filter(Boolean).join(' · '), stateRank: 3 };
    if (task.state === 'needs-attention') return { state: task.state, stateReason: `${claudeWaits[task.attention] ?? claudeWaits['reply needed']}（${elapsed(quiet)}）`, stateRank: 0 };
    if (task.state !== 'running') return { state: 'unknown', stateReason: '会话状态无法识别', stateRank: 0 };
    // startedAt is the start of the session, which can hold many turns and long waits. It is not the time of one job.
    return { state: 'running', stateReason: task.startedAt ? `会话已开 ${span(now - Date.parse(task.startedAt))}，最近活动 ${span(quiet)}前` : '运行中', stateRank: 2 };
  }
  const finished = task.finishedNotExited && completionAfterActivity(task, task.finishedNotExited.completedAt)
    ? task.finishedNotExited : finishedNotExited(task, { now });
  if (finished) return { state: 'finished-not-exited', stateReason: `已完成，会话未退出（${elapsed(finished.inactiveMs)}）`, stateRank: 1 };
  const queued = ['queued', 'waiting'].includes(task.queueState) || task.state === 'queued';
  if (queued) {
    const since = Date.parse(task.queueSince ?? task.startedAt);
    const waited = Number.isFinite(since) ? Math.max(0, now - since) : 0;
    const duration = elapsed(waited);
    const quotaRow = exhaustedQuota(task, quota);
    const noProgress = queueNotAdvancing(task, since, now);
    const stuck = noProgress || waited > QUEUE_NO_WORK_DEADLINE_MIN * 60_000;
    const daily = quotaRow && (quotaRow.id === 'ttadk' || quotaRow.id.startsWith('trae-'));
    const suffix = quotaRow ? daily ? '，该模型今日额度已用完' : '，该通道额度已用完'
      : noProgress ? '，队列没有前进' : '';
    return { state: stuck ? 'stalled' : 'queued', queueStalled: stuck,
      stateReason: `排队 ${duration}${stuck ? suffix : ''}`, stateRank: stuck ? 0 : 3 };
  }
  const lastActivity = Math.max(...[task.lastActivityAt, task.startedAt].map(value => Date.parse(value)).filter(Number.isFinite));
  const inactive = Number.isFinite(lastActivity) ? now - lastActivity : 0;
  if (inactive > 20 * 60_000 && !(task.runningTools > 0)) {
    return { state: 'stalled', stateReason: `${elapsed(inactive)}没有 worker 活动，也没有长时间运行的工具`, stateRank: 0 };
  }
  return { state: 'running', stateReason: task.startedAt ? `运行 ${elapsed(now - Date.parse(task.startedAt))}` : '运行中', stateRank: 2 };
}

function quotaEvents(history, current, now) {
  const snapshots = [...history, { at: new Date(now).toISOString(), items: current.items ?? [] }]
    .filter((row) => row.at && Array.isArray(row.items)).sort((a, b) => a.at.localeCompare(b.at));
  const result = [];
  let before = new Map();
  for (const snapshot of snapshots) {
    const items = new Map(snapshot.items.map((row) => [row.id, row]));
    for (const [id, row] of items) {
      const previous = before.get(id);
      if (!previous) continue;
      if (!previous.exhausted && row.exhausted) result.push({ at: snapshot.at, project: 'general', text: `${row.label || id} 额度用完`, tone: 'warn' });
      else if (previous.exhausted && !row.exhausted) result.push({ at: snapshot.at, project: 'general', text: `${row.label || id} 额度已重置`, tone: 'ok' });
    }
    before = items;
  }
  return result;
}

const sourceLabels = {
  workers: '任务状态', claudeWorkers: 'Claude 任务状态', notes: '进展', routes: '路由', cards: '待确认事项', continuation: '项目跟进',
  reconciliation: '状态自动核对', sessionHealth: '主对话健康', releases: '发布与回归', activity: '最近事件', quotaHistory: '额度历史',
  audit: '开发机审计', hostMetrics: '调度器机器样本', hostSamples: '共享机器样本',
  devboxLeases: '开发机租约', localLeases: 'mini 租约', devices: '设备', quota: '额度',
  modelCooldowns: '模型可用性', cpuUse: 'CPU 占用',
};
const poolLabels = { 'devbox-cn': '重型', 'devbox-cn-light': '轻型', local: '本机计算',
  'local-light': '轻型', 'local-build': '完整构建', mini2: 'mini2' };
function sourceLabel(id) {
  if (id.startsWith('pool:')) return `${poolLabels[id.slice(5)] ?? id.slice(5)}容量`;
  if (id.startsWith('tasks:')) return `${projects[id.slice(6)] ?? id.slice(6)}任务说明`;
  return sourceLabels[id] ?? id;
}

function classify(issues) {
  const verified = issues.filter(issue => issue.verified);
  const ordered = [...verified.filter(issue => issue.level === 'bad'), ...verified.filter(issue => issue.level === 'warn')];
  return { level: ordered[0]?.level ?? 'ok', reasons: ordered.map(issue => issue.reason),
    issues: [...ordered, ...issues.filter(issue => !issue.verified)] };
}

const continuationReasons = {
  readyIdleWithCapacity: [count => `${count} 个任务就绪超过 10 分钟且有空闲容量`, 'ready-not-started', '项目任务板 + 实时容量'],
  readyNotStarted: [count => `${count} 个就绪任务未启动`, 'ready-not-started', '项目任务板 + Worker 状态'],
  resultsUnprocessed: [count => `${count} 个结果未处理`, null, 'codex-worker mine'],
  waitingUserUncarded: [count => `${count} 个待用户确认事项未发卡`, 'needs-card', '任务板 + 卡片/队列日志'],
  nudgedWithoutProgress: [count => `${count} 次提醒后未推进`, null, '项目跟进日志'],
};
const healthDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
const cooldownEnd = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

export function classifyBoardHealth({ sessionHealth = [], continuation = [], machines = [], releases = {},
  cards = [], blocks = {}, modelCooldowns = [] }, now, aliases = readBoardAliases()) {
  const headerIssues = [], night = isNightMode(now);
  const fresh = id => blocks[id]?.stale !== true;
  const issue = (level, reason, source, at, verified = true) => {
    const since = timeOf(at);
    return { level, reason, source, since: since > 0 && since <= now ? new Date(since).toISOString() : null, verified };
  };
  const oldest = (rows, get = row => row.at) => Math.min(...rows.map(row => timeOf(get(row))).filter(at => at > 0 && at <= now));
  const byProject = new Map(continuation.map(row => [row.project, row]));
  const projectIds = [...byProject.keys()], represented = new Set();
  const followUpIssues = row => Object.entries(continuationReasons).flatMap(([field, [format, kind, source]]) => {
    if (!row || !(row[field] > 0) || night && field === 'waitingUserUncarded') return [];
    const items = row.items ?? [];
    const relevant = items.filter(item => field === 'resultsUnprocessed' ? item.result : kind ? item.kind === kind : !item.result);
    return [issue('warn', format(row[field]), source, oldest(relevant), fresh('continuation') && (field === 'resultsUnprocessed' || !row.unavailable))];
  });
  const sessions = sessionHealth.map(row => {
    const issues = [], verified = fresh('sessionHealth');
    const project = row.project ?? projectForTitle(row.title, projectIds);
    const hooks = verified && !row.hookUnverified, inbox = verified && !row.inboxUnverified;
    if (row.hooksDead) {
      const since = Date.parse(row.hooksDeadSince);
      issues.push(issue('bad', `对话仍有活动，收件箱 Hook 超过 30 分钟未运行${Number.isFinite(since) ? `（自 ${healthDate.format(since)}）` : ''}`, '主对话健康监测 / Hook 心跳', since, hooks));
    } else if (row.hookIdentityReason) {
      issues.push(issue('warn', row.hookIdentityReason === 'identity-timeout'
        ? '收件箱 Hook 运行了但身份校验超时' : '收件箱 Hook 运行了但无法校验身份', 'Hook 心跳', row.lastHookAttempt, hooks));
    }
    const unresolved = Date.parse(row.unresolvedSince);
    if (row.manualRespawnReason) {
      issues.push(issue('bad', `主目录工作区未受信任，需手动执行 claude respawn ${row.id}`, '主对话健康监测 / Hook 心跳', row.lastRespawnAttempt, hooks));
    } else if (row.needsAttention && (!Number.isFinite(unresolved) || now - unresolved > HALF_HOUR)) {
      const stillOpen = row.hooksDead && hooks || row.overdue > 0 && inbox || row.recoveryPending && hooks;
      if (stillOpen || !verified || row.hookUnverified || row.inboxUnverified)
        issues.push(issue('bad', '问题超过 30 分钟未解决', '主对话健康监测 + 收件箱', unresolved, verified && stillOpen));
    }
    const overdue = row.overdueResults ?? row.overdue;
    if (overdue > 0) {
      const old = now - Date.parse(row.oldestOverdueResultAt) > HALF_HOUR;
      issues.push(issue(old ? 'bad' : 'warn', old ? `${overdue} 个结果逾期，最早的已等待超过 30 分钟` : `${overdue} 个结果逾期未处理`,
        'Worker 收件箱 / codex-worker mine', row.oldestOverdueResultAt, inbox));
    }
    if (row.recoveryPending && !row.manualRespawnReason)
      issues.push(issue('warn', '等待重启后的对话轮次完成', '主对话健康监测 / Hook 心跳', row.lastRespawnAttempt, hooks));
    if (!represented.has(project)) issues.push(...followUpIssues(byProject.get(project)));
    represented.add(project);
    const health = classify(issues);
    headerIssues.push(...health.issues.map(item => ({ ...item, reason: `${row.title}（${item.reason}）` })));
    return { ...row, health };
  });
  const unverifiedRunning = new Map();
  for (const row of continuation) {
    if (!represented.has(row.project)) headerIssues.push(...followUpIssues(row).map(item => ({ ...item,
      reason: `${projects[row.project] ?? row.project ?? '未归属主对话'}（${item.reason}）` })));
    const project = aliases.resolve(row.project);
    for (const item of row.items ?? []) {
      if (!item.unverified || item.kind !== 'running-without-worker') continue;
      const tasks = unverifiedRunning.get(project) ?? new Map();
      const task = boardTaskId(project, item.task, aliases);
      const at = oldest([item, tasks.get(task) ?? {}]);
      tasks.set(task, { at });
      unverifiedRunning.set(project, tasks);
    }
  }
  for (const [project, tasks] of unverifiedRunning) {
    const label = aliases.names(project).map(id => projects[id]).find(Boolean) ?? project ?? '未归属主对话';
    headerIssues.push(issue('warn', `${label}：${tasks.size} 个进行中任务缺少本轮 worker 终态证据`,
      '项目任务板 + Worker 状态', oldest([...tasks.values()]), false));
  }
  const failed = machines.filter(row => row.faults?.includes('res-failed'));
  if (failed.length) headerIssues.push(issue('bad', `资源状态读取失败（${failed.map(row => row.name).join('、')}）`, 'res status', blocks.audit?.since ?? blocks.devboxLeases?.since));
  for (const [id, block] of Object.entries(blocks)) {
    if (block.stale) headerIssues.push(issue('warn', `${sourceLabel(id)}数据未更新`, sourceLabel(id), block.since, false));
  }
  if (fresh('reconciliation') && blocks.reconciliation?.data?.unverified?.length)
    headerIssues.push(issue('warn', '部分状态缺少核对证据', sourceLabel('reconciliation'), null, false));
  if (releases.production?.outdated) headerIssues.push(issue('warn', '最新的生产发布记录读不出来，当前生产版本未知', '生产发布台账', null, fresh('releases')));
  if (releases.nightly?.failed === true) headerIssues.push(issue('warn', '夜间回归有失败', '夜间回归报告', releases.nightly.at, fresh('releases')));
  if (!night && cards.length) headerIssues.push(issue('warn', `${cards.length} 件事等你确认`, 'cards.ndjson', oldest(cards), fresh('cards')));
  for (const { accountId, modelId, at, until } of modelCooldowns) if (until > now)
    headerIssues.push(issue('warn', `${accountId} / ${modelId}：供应商不支持此模型，暂停路由至 ${cooldownEnd.format(until)}`,
      '路由冷却记录', at, fresh('modelCooldowns')));
  return { sessionHealth: sessions, health: classify(headerIssues) };
}

function derive(blocks, now, aliases, local) {
  const get = (id) => blocks[id]?.data ?? emptySource(id);
  const audit = get('audit');
  const metrics = get('hostMetrics');
  const sharedMetrics = get('hostSamples');
  const devbox = get('devboxLeases');
  // Prefer a fresh command when overlapping status views disagree. A failed
  // source can still show its last good values, explicitly marked below.
  const devices = get('devices');
  const holds = [...devbox.holds, ...get('localLeases')];
  const machineNames = new Set([...audit.map((r) => r.host), ...metrics.map((r) => r.host), ...sharedMetrics.map((r) => r.host), ...holds.map((r) => r.host),
    ...pools.flatMap((p) => get(`pool:${p}`).map((r) => r.host))]);
  const loadWatch = get('unclaimedLoad');
  if (loadWatch.host && loadWatch.state === 'ok') machineNames.add(loadWatch.host);
  const cpuFailed = blocks.cpuUse?.stale === true;
  const cpuUse = !cpuFailed && !['ok', 'warming'].includes(get('cpuUse').state) ? null
    : { ...get('cpuUse'), ...(cpuFailed && { state: 'stale', failedSince: blocks.cpuUse.since }) };
  if (cpuUse) machineNames.add(local);
  const machines = [...machineNames].map((name) => {
    const fact = audit.find((r) => r.host === name);
    const schedulerMetric = metrics.find((r) => r.host === name);
    const sharedMetric = sharedMetrics.find((r) => r.host === name);
    const sharedAge = now - Date.parse(sharedMetric?.sampledAt);
    const useShared = sharedMetric?.state === 'ok' && sharedAge >= 0 && sharedAge < 3 * 60_000;
    const metric = useShared ? sharedMetric : schedulerMetric;
    const capacity = Object.fromEntries(pools.flatMap((p) => get(`pool:${p}`).filter((r) => r.host === name).map((r) => [p, r])));
    const sample = capacity.local ?? capacity['local-light'] ?? capacity['local-build'] ?? capacity.mini2;
    const holders = holds.filter((row) => row.host === name);
    const held = Math.max(holders.length, fact?.held ?? sample?.held ?? 0);
    const metricOk = metric?.state === 'ok';
    const related = Object.keys(capacity).map((pool) => `pool:${pool}`);
    if ((schedulerMetric ?? sharedMetric)?.kind === 'devbox') related.push('audit', 'devboxLeases');
    else if ((schedulerMetric ?? sharedMetric)?.kind === 'mini2' || Object.hasOwn(capacity, 'local')) related.push('localLeases');
    const faults = [];
    if (schedulerMetric?.state === 'missing') faults.push('metrics-missing');
    if (schedulerMetric?.state === 'invalid') faults.push('metrics-invalid');
    if (sharedMetric?.errorClass === 'auth') faults.push('sampler-auth');
    if (devbox.holds.some((row) => row.host === name && row.state === 'stale')) faults.push('dead-holder');
    else if (metricOk && held > 0 && now - Date.parse(metric.sampledAt) > 6 * HOUR) faults.push('metrics-old-with-lease');
    if (schedulerMetric?.sampleFailedAt && !useShared) faults.push('sample-failed');
    if (Object.values(capacity).some((row) => row.link === 'down')) faults.push('link-down');
    if ((schedulerMetric && blocks.hostMetrics?.stale) || related.some((id) => blocks[id]?.stale)) faults.push('res-failed');
    return { name, cores: metricOk ? metric.cores : sample?.cores ?? fact?.cores, memGiB: sample?.memGiB,
      load5: metricOk ? metric.load5 : metric ? null : sample?.load5 ?? devbox.load[name],
      sampledAt: metricOk ? metric.sampledAt : null, sampleSource: useShared ? 'shared' : metricOk ? 'scheduler' : null,
      sampleOnDemand: Boolean(metric), sampleState: metric?.state ?? null, samplerError: sharedMetric?.errorClass ?? null,
      sampleFailedAt: schedulerMetric?.sampleFailedAt ?? null,
      availableGiB: metricOk ? metric.availableGiB : metric ? null : sample?.availableGiB,
      freeGiB: metricOk ? metric.freeGiB : metric ? null : sample?.freeGiB ?? fact?.freeGiB, pressure: sample?.pressure,
      spareCores: fact?.spareCores, link: Object.values(capacity).find((row) => row.link)?.link ?? sample?.link,
      held, holders, faults: [...new Set(faults)], fault: faults.length > 0,
      ...(name === loadWatch.host ? { unclaimedLoad: { at: loadWatch.at, offenders: loadWatch.offenders,
        state: blocks.unclaimedLoad?.stale ? 'stale' : loadWatch.state } } : {}),
      ...(name === local && cpuUse && { cpuUse }),
      claims: Object.fromEntries(Object.entries(capacity).map(([p, r]) => [p, { count: r.claims, gate: r.gate }])) };
  });
  const notes = get('notes');
  // Finished Claude sessions are in the block only for the owner's reminder.
  const running = [...get('workers'), ...get('claudeWorkers').filter(row => row.state !== 'finished')];
  // One row per task, the newest attempt. An idle session must not hide another one that works on the same task or waits for an answer.
  const occupied = new Set(running.filter(row => row.state !== 'idle' && row.state !== 'interrupted').map(row => row.taskRef));
  const attempts = [...running.filter(row => row.state !== 'idle' || !occupied.has(row.taskRef)), ...notes.failed]
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  const rows = [...new Map(attempts.map((row) => [row.taskRef, row])).values()];
  const assigned = assignHolds(running, [...holds, ...devices.filter((r) => r.held)]);
  const quota = get('quota');
  const tasks = rows.map((row) => {
    const { id, taskRef, routeRef, queueEpisodeRef, ...worker } = row;
    const details = get(`tasks:${worker.project}`)[taskRef];
    const latestNote = notes.latest[taskRef];
    const title = details?.title;
    const ownerNotice = notes.notices[queueEpisodeRef] ?? null;
    const task = { id, ...worker, title: title || (nightlyReviewTask(worker.project, worker.task) ?? worker.name), summary: details?.summary || (title ? title : latestNote) || worker.task,
      latestNote, lastNotes: notes.notes[taskRef] ?? [], ownerNotice, ownerNoticeOpen: ownerNotice?.open === true,
      queueWaitMinutes: worker.queueSince ? Math.max(0, (now - Date.parse(worker.queueSince)) / 60_000) : null,
      reroutedAt: notes.rerouted?.[taskRef] ?? null, routeWhy: get('routes')[routeRef], resources: assigned.get(id) ?? [] };
    return { ...task, ...taskStatus({ ...task, board: details?.board }, quota, now) };
  });
  const cardData = get('cards');
  const cards = Array.isArray(cardData) ? cardData : cardData.open ?? [];
  const releases = get('releases');
  const events = [...get('activity'), ...(cardData.timeline ?? []), ...(releases.releaseEvents ?? []),
    ...quotaEvents(get('quotaHistory'), blocks.quota?.stale ? {} : quota, now)].filter((row) => row.at && now - Date.parse(row.at) <= 12 * HOUR)
    .sort((a, b) => b.at.localeCompare(a.at)).filter((row, index, all) => index === all.findIndex((other) =>
      other.at === row.at && other.project === row.project && other.text === row.text)).slice(0, 40);
  const continuation = get('continuation').map(row => {
    if (blocks.continuation?.stale || !row.readyTasks) return row;
    const readyTasks = row.readyTasks.map(task => ({ ...task, capacityFree: readyCapacity({ version: 1, blocks }, task.readyPool, now) }));
    return { ...row, readyTasks, readyIdleWithCapacity: readyTasks.filter(task => task.capacityFree && task.readyIdleMs > 10 * 60_000).length };
  });
  const health = classifyBoardHealth({ sessionHealth: get('sessionHealth'), continuation, machines, releases, cards, blocks,
    modelCooldowns: get('modelCooldowns') }, now, aliases);
  return { tasks, machines, devices, quota, companyLogins: get('companyLogins'), cards, nightDeferredCards: cardData.nightDeferred ?? [], nightMode: isNightMode(now), recentCards: cardData.recent ?? [], cardMalformed: cardData.malformed ?? 0, noteMalformed: notes.malformed ?? 0,
    continuation, ...health, releases, events };
}

export async function collect({ data = defaultBoardData, now = Date.now(), timeout = 10_000, command, shared, home,
  labels, sampleFile, sourcePaths, quotaSource, routeFeed, cpuSource, prune = true } = {}) {
  const at = new Date(now).toISOString();
  labels ??= JSON.parse(await fs.readFile(hostMap, 'utf8'));
  const before = await readPrevious(data);
  const sources = makeSources({ data, shared, home, command, labels, now, sampleFile, sourcePaths, quotaSource, routeFeed, cpuSource });
  const fetch = (id, workers) => block(id, sources[id], before.blocks?.[id], at, timeout, workers);
  const independent = Object.keys(sources).filter((id) => !['routes', 'notes'].includes(id) && !id.startsWith('tasks:'));
  const pending = Object.fromEntries(independent.map((id) => [id, fetch(id)]));
  const active = [...(await pending.workers).data, ...(await pending.claudeWorkers).data.filter(row => row.state !== 'finished')];
  pending.notes = fetch('notes', active);
  const routeWorkers = [...active, ...(await pending.notes).data.failed];
  const aliases = readBoardAliases(shared);
  const projectTabs = Object.fromEntries(Object.keys(projects).map(project => [project, aliases.resolve(project)]));
  for (const id of ['routes', ...new Set(Object.values(projectTabs).map(p => `tasks:${p}`))]) pending[id] = fetch(id, routeWorkers);
  const blocks = Object.fromEntries(await Promise.all(Object.entries(pending).map(async ([id, value]) => [id, await value])));
  const snapshot = { at, version: 1, projectTabs, ...derive(blocks, now, aliases, labels.local), blocks };
  await fs.mkdir(data, { mode: 0o700, recursive: true });
  const history = path.join(data, 'history');
  snapshot.archived = await archiveSnapshot(history, snapshot, before.archived);
  await atomic(path.join(data, 'snapshot.json'), `${JSON.stringify(snapshot)}\n`);
  if (prune) await pruneHistory(history, now);
  return snapshot;
}

async function main() {
  const { values } = parseArgs({ options: { data: { type: 'string' }, loop: { type: 'string' } } });
  const interval = values.loop === undefined ? 0 : Number(values.loop) * 1000;
  if (values.loop !== undefined && (!Number.isFinite(interval) || interval < 1000)) throw new Error('invalid interval');
  const quotaSource = makeQuotaSource(), routeFeed = makeRouteFeed(), cpuSource = makeCpuSource();
  let prunedAt = -Infinity;
  do {
    const started = Date.now();
    const prune = started - prunedAt >= HOUR;
    try {
      await collect({ data: values.data, now: started, prune, quotaSource, routeFeed, cpuSource });
      if (prune) prunedAt = started;
    } catch {
      console.error('board collector: could not publish snapshot or maintain history');
      if (!interval) process.exitCode = 1;
    }
    if (interval) await sleep(Math.max(0, interval - (Date.now() - started)));
  } while (interval);
}

if (isMain(import.meta.url)) main().catch(() => {
  console.error('usage: collect.mjs [--data DIR] [--loop SECONDS]');
  process.exitCode = 1;
});
