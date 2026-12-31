import { publicKitPath } from '../lib/is-main.mjs';
import { boardProjectsConfig as projectSettings, boardTaskId, readBoardAliases } from '../lib/board-projects.mjs';
import { readBoardSnapshotAsync } from '../lib/board-state.mjs';
import { accountRegistryPath, configuredPersonalAccounts } from '../lib/personal-accounts.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { defaultBoardData, readCardLog, summarizeCards } from './card-log.mjs';
import { activeModelCooldowns, MODEL_NOT_FOUND } from '../lib/model-availability.mjs';
import { makeRouteFeed } from './route-feed.mjs';
import { readQuotaSnapshots } from './quota-history.mjs';
import { companyLoginBanner } from '../lib/company-login.mjs';
import { iso, ndjson } from './read-data.mjs';
import { pendingNightItems } from '../lib/night-queue.mjs';
import { readContinuation, continuationCounts } from '../lib/continuation.mjs';
import { timeOf } from '../lib/task-storage.mjs';
import { pendingWorkerItems, readWorkerItems } from '../lib/worker-disposition.mjs';
import { readEvents, readInboxAsync, validOwner } from '../lib/worker-events.mjs';
import { readHookHeartbeat, lastHookAttempt, lastSuccessfulHeartbeat } from '../lib/hook-heartbeat.mjs';
import { reconcileBoard, workerStatus } from '../lib/board-reconcile.mjs';
import { CLAUDE_SOURCE, claudeModelLabel } from '../lib/claude-workers.mjs';
import { maskLogText } from '../lib/nightly-audit.mjs';
import { freshLoadWatch, publicOffender, readLoadWatch } from '../lib/unclaimed-load.mjs';

export { defaultBoardData, iso };

export const projects = Object.fromEntries(Object.entries(projectSettings).filter(([, row]) => !row.retired).map(([id, row]) => [id, row.label]));
const deviceNames = { iphone11: 'iPhone 11', iphone8: 'iPhone 8', s21: 'S21' };
const bundledRes = fileURLToPath(new URL('../res/res', import.meta.url));
const quotaScript = fileURLToPath(new URL('../quota.mjs', import.meta.url));
const exec = promisify(execFile);
const sharedDirectory = () => process.env.RULES_SHARED || path.join(os.homedir(), '.claude/orchestrator/_shared');
const personalFor = shared => configuredPersonalAccounts(accountRegistryPath({ ...process.env, RULES_SHARED: shared }));
const QUOTA_REFRESH_TIMEOUT = 5 * 60_000;
export const pools = ['devbox-cn', 'devbox-cn-light', 'local', 'local-light', 'local-build', 'mini2'];
export const key = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
const boardError = (message) => Object.assign(new Error(message), { boardMessage: message });
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const number = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;
const string = (value) => typeof value === 'string' ? value : '';
const projectKey = (project, name, aliases) => key(aliases.resolve(project), aliases.hasAlias(project) ? aliases.bareTask(project, name) : name);
const taskKey = ({ project, task }, aliases) => projectKey(project, boardTaskId(project, task, aliases), aliases);
const nameKey = ({ project, name }, aliases) => projectKey(project, name, aliases);
const episodeRef = (row, since) => row.account && row.thread && row.turn && Number.isFinite(since)
  ? key(row.owner, row.account, row.thread, row.turn, since) : null;
export const ticket = (value) => /^([WT]\d+[a-z]?)(?=$|[-_\s])/.exec(value ?? '')?.[1];
const rows = (value, label) => { if (!Array.isArray(value)) throw boardError(`${label} 格式无法识别`); return value; };
const record = (value, label) => { if (!object(value)) throw boardError(`${label} 格式无法识别`); return value; };

export function sanitize(text) {
  return maskLogText(text).text
    .replace(/\b(?:https?|ssh|sftp):\/\/[^\s<>"']+/gi, '[链接已隐藏]')
    .replace(/\b(?:[\w.%+\-]+)@[\w.-]+/g, '[已隐藏]')
    .replace(/[\da-f:.]*:[\da-f:.]+(?:%[\w.-]+)?/gi, (part) => isIP(part) === 6 ? '[已隐藏]' : part)
    .replace(/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g, '[已隐藏]')
    .replace(/\b[\w-]+(?:\.[\w-]+)*\.(?:local|internal|corp|lan)\b/gi, '[已隐藏]')
    .replace(/\b(?:udid|serial(?:\s+number)?|imei|device[-_ ]?id)["']?\s*[:=]?\s*["']?[\w-]+/gi, '[设备标识已隐藏]')
    .replace(/\b(?:[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}|[a-f\d]{8}-[a-f\d]{16}|[a-f\d]{32,}|\d{15,16})\b/gi, '[已隐藏]')
    .replace(/\b[\dA-Z]{10,20}\b/g, (part) => /\d/.test(part) && /[A-Z]/.test(part) ? '[已隐藏]' : part)
    .replace(/\b(?:iphone\s*15\s*(?:pm|pro\s*max)|ask[-_ ]user)\b/gi, '不可用');
}

// Run only fixed read commands. Capture stderr without publishing it; many
// status diagnostics contain machine addresses or local filesystem paths.
async function run(command, args, signal, timeout = 10_000) {
  const { stdout } = await exec(command, args, { signal, timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}
async function jsonFile(file, signal, { optional = false } = {}) {
  try { return JSON.parse(await fs.readFile(file, { encoding: 'utf8', signal })); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
}
function worker(row, state, startedAt = row.startedAt, aliases = readBoardAliases()) {
  const project = aliases.resolve(string(row.project) || 'general');
  const rawTask = string(row.task) || string(row.name) || '未命名任务';
  const task = boardTaskId(project, rawTask, aliases);
  const name = string(row.name) || rawTask;
  const account = string(row.account);
  const queue = row.queue ?? {};
  return {
    id: key(account, row.runId ?? row.thread ?? name), taskRef: taskKey({ project, task }, aliases), routeRef: nameKey({ project, name }, aliases),
    project, task, name, owner: !string(row.owner) ? null : /^[\w-]{30,}$/.test(row.owner) ?
      (aliases.setting(projects, project) !== undefined ? `${aliases.setting(projects, project)} 主对话` : '负责会话') : row.owner,
    account, model: claudeModelLabel(string(row.actualModel) || string(row.model)), effort: string(row.effort), state,
    startedAt: iso(startedAt), lastActivityAt: iso(row.lastActivityAt), queueSince: iso(queue.since ?? queue.queuedAt ?? queue.at),
    queuePosition: number(queue.position), queueState: string(queue.state),
    queueObservedAt: iso(queue.at), queueLastAdvanceAt: iso(queue.lastAdvanceAt),
    queueEpisodeRef: ['queued', 'waiting'].includes(queue.state) ? episodeRef(row, queue.since) : null,
    queueDrainPerMinute: number(queue.drainPerMin), queueWorkedMinutes: number(queue.workedMinutesBefore),
    runningTools: number(queue.runningTools ?? row.runningTools) ?? 0,
    taskDir: string(row.taskDir) || null, outFile: string(row.outFile) || null,
    finishedNotExited: object(row.finishedNotExited) ? row.finishedNotExited : null,
    ...(row.basis === CLAUDE_SOURCE && { basis: row.basis, attention: string(row.attention) || null, approvalSince: iso(row.approvalSince), sessionShortId: string(row.sessionShortId) || null,
      placedByLink: string(row.placedByLink) || null, assigned: row.assigned === true, open: Number.isSafeInteger(row.pid), pid: number(row.pid) }),
  };
}
const claudeRow = row => row.basis === CLAUDE_SOURCE;
export function parseClaudeWorkers(data, aliases = readBoardAliases()) {
  const { state, reason } = record(data?.claudeWorkers, 'Claude worker');
  if (state !== 'ok') throw boardError(`无法读取 Claude 会话（${reason ?? '原因未知'}）`);
  return [...rows(data.threads, 'worker'), ...rows(data.unresolved, 'worker'), ...rows(data.claudeWorkers.finished ?? [], 'worker')]
    .filter(row => claudeRow(row) && !aliases.isRetired(row.project)).map(row => worker(row, row.state, undefined, aliases));
}
export function parseWorkers(data, aliases = readBoardAliases()) {
  return rows(data?.threads, 'worker').filter(row => !claudeRow(row) && !aliases.isRetired(row.project)).map((row) => worker(row,
    ['queued', 'waiting'].includes(row.queue?.state) ? 'queued' : 'running', undefined, aliases));
}

// Older producers can mix status diagnostics into their one-line JSON output.
// Accept only a worker envelope; invalid/partial output must keep the previous
// block and its original timestamp rather than become a fresh empty sample.
export function parseWorkerOutput(text) {
  try {
    const data = JSON.parse(text);
    if (Array.isArray(data?.threads)) return data;
  } catch { /* Try complete JSON lines around the diagnostics. */ }
  for (const line of text.split('\n').reverse()) {
    try {
      const data = JSON.parse(line);
      if (Array.isArray(data?.threads)) return data;
    } catch { /* Skip non-JSON diagnostic lines. */ }
  }
  throw new SyntaxError('Invalid worker JSON output');
}

export function parseQuota(data, fallback = false, now = Date.now(), personal = configuredPersonalAccounts()) {
  record(data, '额度');
  const account = (name) => data.codexAccounts?.find((a) => a.name === name);
  const trae = fallback ? account('trae') : data.trae;
  const ttadk = fallback ? account('ttadk') : data.ttadk;
  const weekly = (list) => (list ?? []).filter((w) => !w.scoped && w.windowMins >= 7 * 24 * 60)
    .sort((a, b) => b.windowMins - a.windowMins)[0];
  const fiveHour = (list) => list?.find((w) => !w.scoped && w.windowMins === 300);
  const meter = (id, label, row, extra = {}) => {
    const resetsAt = iso(row?.resetsAt);
    const expired = resetsAt && Date.parse(resetsAt) <= now;
    const percent = number(row?.percent);
    return { id, label, percent, resetsAt, expired: Boolean(expired),
      exhausted: !expired && (row?.depleted === true || percent >= 100), ...extra };
  };
  const t = ttadk?.usage;
  const items = [meter('ttadk', 'TTADK 今日', { ...t, percent: t?.limit > 0 ? 100 * t.used / t.limit : t?.utilization,
    resetsAt: t?.resetsAt ?? ttadk?.quotaOut?.resetsAt, depleted: !!ttadk?.quotaOut })];
  for (const [model, bucket] of Object.entries(trae?.quota?.daily ?? {})) {
    const label = model === 'gpt_6_2' ? 'gpt-6.2-sol' : model;
    items.push(meter(`trae-${label}`, `TRAE ${label} 今日高优先级`, { ...bucket,
      percent: number(bucket.used) !== null && bucket.limit > 0 ? 100 * bucket.used / bucket.limit : null }));
  }
  const windowMeter = (id, label, window, extra) => meter(id, label, { ...window, percent: window?.used }, extra);
  for (const name of personal) {
    const row = fallback ? account(name) : data.codex?.find((a) => a.name === name);
    const cards = { resetCards: number(row?.resets?.count) };
    items.push(windowMeter(`${name}-5h`, `个人 ${name} 5小时`, fiveHour(row?.windows), cards),
      windowMeter(name, `个人 ${name} 本周`, fallback ? weekly(row?.windows) : row?.week, cards));
  }
  const claudeWindows = fallback ? data.claude : data.claude?.windows;
  const claude5h = fiveHour(claudeWindows);
  if (claude5h) items.push(windowMeter('claude-5h', 'Claude 5小时', claude5h));
  items.push(windowMeter('claude', 'Claude 本周', fallback ? weekly(claudeWindows) : data.claude?.week));
  const hubs = ['ttadk', 'trae', ...personal].map((name) => {
    const cached = account(name);
    const state = fallback ? cached?.live === true ? (cached.hubBroken ? 'degraded' : 'up') : cached?.live === false ? 'down' : null
      : data.hubs?.find((h) => h.account === name)?.state;
    if (state === 'slow-probe') return { name, state: 'degraded' };
    return { name, state: ['up', 'down', 'degraded'].includes(state) ? state : 'unknown' };
  });
  if (items.every((row) => row.percent === null && !row.resetsAt) && hubs.every((hub) => hub.state === 'unknown'))
    throw boardError('没有可读的额度数据');
  return { items, hubs, checkedAt: iso(data.checkedAt), fallback };
}

export function makeQuotaSource({ shared = sharedDirectory(), command = run, waitMs = 1_000 } = {}) {
  let pending, lastLive, lastFailed = false;
  return async (signal, now) => {
    const personal = personalFor(shared);
    // A cold read can run through multiple provider timeouts. The collector
    // only waits briefly for the warm path and never cancels the refresh.
    const refresh = pending ??= Promise.resolve()
      .then(() => command(process.execPath, [quotaScript, '--json'], AbortSignal.timeout(QUOTA_REFRESH_TIMEOUT), QUOTA_REFRESH_TIMEOUT))
      .then(JSON.parse)
      .then((raw) => {
        parseQuota(raw, false, now, personal);
        lastFailed = false;
        return (lastLive = raw);
      })
      .catch(() => { lastFailed = true; return null; })
      .finally(() => { pending = null; });
    const wait = new AbortController();
    const live = await Promise.race([refresh, sleep(waitMs, null, { signal: AbortSignal.any([signal, wait.signal]) })])
      .finally(() => wait.abort());
    if (live) return parseQuota(live, false, now, personal);

    let cached;
    try { cached = parseQuota(await jsonFile(path.join(shared, 'quota.json'), signal), true, now, personal); }
    catch (error) { if (!lastLive || signal.aborted) throw error; }
    if (lastLive) {
      const recent = parseQuota(lastLive, false, now, personal);
      const sampled = (value) => Date.parse(value.checkedAt) || -Infinity;
      if (!cached || sampled(recent) >= sampled(cached)) return { ...recent, fallback: lastFailed };
    }
    return cached;
  };
}

function lease(id, row) {
  const held = row.held ?? ['held', 'pending', 'stale'].includes(row.state);
  const since = iso(row.since);
  const relative = /^\+(\d+)m$/.exec(row.until ?? '');
  const until = relative && since ? iso(Date.parse(since) + Number(relative[1]) * 60_000) : iso(row.until);
  return { id, held, holder: held ? string(row.holder) : '', project: held ? string(row.project) : '',
    task: held ? string(row.task) : '', since: held ? since : null, until: held ? until : null,
    state: ['pending', 'stale'].includes(row.state) ? row.state : held ? 'held' : 'free',
    ...(held && row.remoteCleanupRequired === true ? { remoteCleanupRequired: true } : {}) };
}

export function parseStatus(text) {
  const cleanLink = (link) => ['connected', 'not seen', 'offline', 'unauthorized', 'unknown', '-'].includes(link) ? link : 'unknown';
  if (/^\s*[\[{]/.test(text)) {
    const json = JSON.parse(text);
    return rows(json.rows ?? json.resources ?? json, '资源状态').map((row) => ({ ...lease(row.id, row),
      kind: row.kind, policy: row.policy, link: cleanLink(row.link) }));
  }
  const result = [];
  if (!/^ID\s+KIND\s+POLICY\s+LINK\s+HOLDER\b/m.test(text)) throw boardError('资源状态格式无法识别');
  for (const line of text.split('\n')) {
    const m = /^(\S+)\s+(device|slot|remote)\s+(\S+)\s+(not seen|\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const [, id, kind, policy, link, detail] = m;
    if (kind === 'device' && !Object.hasOwn(deviceNames, id)) continue;
    let item = {};
    if (detail.startsWith('CLEANUP PENDING')) item.state = 'pending';
    else if (!detail.startsWith('FREE')) {
      const hold = /^(?:(STALE\S*(?: \([^)]*\))?|PENDING)\s+)?(.*?)\s+\(([^\s/)]+)(?:\/([^\s)]+))?\)\s+(.+?)\s+→\s+(.+?)(?:\s+·\s+|$)/.exec(detail);
      item = hold ? { state: hold[1]?.startsWith('STALE') ? 'stale' : hold[1] ? 'pending' : 'held',
        holder: hold[2], project: hold[3], task: hold[4], since: hold[5], until: hold[6],
        remoteCleanupRequired: / · remote cleanup required(?: · |$)/.test(detail) } : { state: 'held' };
    }
    const claim = / · profile=(heavy|medium|light) cores=([\d.]+) mem_gib=([\d.]+)(?:\s|$)/.exec(detail);
    result.push({ ...lease(id, item), kind, policy, link: cleanLink(link),
      ...(claim ? { profile: claim[1], cores: Number(claim[2]), memGiB: Number(claim[3]) } : {}) });
  }
  return result;
}

function hostAliases(registry, labels) {
  const hosts = new Map();
  for (const row of registry) {
    if (row.host && Object.hasOwn(labels, row.slot)) hosts.set(row.host, row.slot);
    if (row.host && row.kind === 'slot' && /^heavy-/.test(row.slot)) hosts.set(row.host, 'local');
  }
  // Unregistered addresses are never copied into the snapshot (not even as keys).
  return (host) => labels[hosts.get(host)] ?? '未命名开发机';
}
function poolItems(pool, value, name) {
  const local = pool.startsWith('local');
  return Object.entries(record(value, '容量')).map(([host, row]) => {
    record(row, '容量行');
    const c = row.capacity ?? row;
    return { host: local ? name.local : pool === 'mini2' ? name.mini2 : name.remote(host),
      claims: number(row.claims), held: number(row.held), gate: string(row.gate), link: row.link === 'UP' ? 'up' : row.link ? 'down' : null,
      cores: number(c.cores), memGiB: number(c.memGiB), load5: number(c.load5), availableGiB: number(c.availableGiB),
      freeGiB: number(c.freeGiB), pressure: number(c.pressure) };
  });
}

function metricSample(value) {
  record(value, '机器样本');
  const sampledAt = iso(value.at);
  const cores = number(value.cores);
  const load5 = number(value.load5);
  const availableGiB = number(value.memAvailableGiB ?? value.availableGiB);
  const freeGiB = number(value.freeGiB);
  if (!sampledAt || cores === null || load5 === null || availableGiB === null || freeGiB === null) {
    throw boardError('机器样本格式无法识别');
  }
  return { sampledAt, cores, load5, availableGiB, freeGiB };
}

function sharedSample(value) {
  record(value, '共享机器样本');
  const sampledAt = iso(value.at);
  const errorClass = ['auth', 'timeout', 'refused', 'other'].includes(value.errorClass) ? value.errorClass : null;
  if (value.ok !== true) return { state: 'failed', sampledAt, errorClass };
  const sample = metricSample(value);
  return { ...sample, state: 'ok', errorClass };
}

async function readMetric(file, signal) {
  try {
    const value = await jsonFile(file, signal);
    const sampleFailedAt = iso(value?.sampleFailedAt);
    if (sampleFailedAt && value.at === undefined) return { state: 'failed', sampleFailedAt };
    return { state: 'ok', ...metricSample(value), ...(sampleFailedAt ? { sampleFailedAt } : {}) };
  }
  catch (error) {
    if (signal.aborted) throw error;
    if (error.code === 'ENOENT') return { state: 'missing' };
    if (error instanceof SyntaxError || error.boardMessage) return { state: 'invalid' };
    throw error;
  }
}

async function latestCycle(file, signal) {
  let latest = null, outdated = false;
  await ndjson(file, signal, (row) => {
    outdated = !iso(row.at);
    if (!outdated && (!latest || Date.parse(row.at) > Date.parse(latest.at))) latest = row;
  }, { optional: true, invalid: () => { outdated = true; } });
  if (!latest) return null;
  const result = latest.rollback ? '已回滚' : latest.release ? '已发布' : latest.code && latest.code !== 0 || latest.selfCheckFailed ? '失败'
    : latest.skip ? `跳过：${string(latest.reason) || '没有满足发布条件'}` : '完成，无发布';
  return { at: iso(latest.at), result, failed: result === '失败', ...(outdated && { outdated }) };
}

async function nightlySidecar(file, signal) {
  try { return await jsonFile(file, signal, { optional: true }); }
  catch (error) {
    if (error instanceof SyntaxError || ['EACCES', 'EPERM', 'EISDIR', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

async function expectedNightlyJobs(report, runDir, rowCount, signal) {
  const validCount = value => Number.isSafeInteger(value) && value >= rowCount;
  const expected = report.summary?.suites?.expected;
  if (validCount(expected)) return expected;
  const outputs = report.gateOutputs;
  if (!Array.isArray(outputs) || !outputs.length) return expected == null ? rowCount : null;
  // An INFRA run can have rows from the gate receipt but no report summary.
  // Read only the receipt name inside this run, not the reported path.
  const dir = path.basename(string(outputs.at(-1)));
  if (!/^gate-output-[1-9]\d*$/.test(dir)) return null;
  const result = await nightlySidecar(path.join(runDir, dir, 'result.json'), signal);
  const planned = result?.suites?.expected;
  return report.sha && result?.commit === report.sha && result.profile === 'nightly' && validCount(planned) ? planned : null;
}

async function nightlyTriage(runDir, signal) {
  const marker = await nightlySidecar(path.join(runDir, 'triage.json'), signal);
  const { jobs, verdict, ref, by, at } = marker ?? {};
  if (!Array.isArray(jobs) || !jobs.length || !jobs.every(job => string(job).trim())
    || !['fixed', 'accepted'].includes(verdict) || !string(ref).trim() || !string(by).trim()
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(string(at)) || !iso(at)) return null;
  return { jobs: new Set(jobs), verdict, ref, by, at: iso(at) };
}

async function latestNightly(root, signal) {
  let entries;
  try { entries = await fs.readdir(path.join(root, 'runs'), { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let newerWithoutResult = 0; // A run without a report can still be running. One with an empty report has ended.
  for (const entry of entries.filter((row) => row.isDirectory()).sort((a, b) => b.name.localeCompare(a.name))) {
    const runDir = path.join(root, 'runs', entry.name);
    const report = await jsonFile(path.join(runDir, 'report.json'), signal, { optional: true });
    if (!Array.isArray(report?.rows)) { if (report) newerWithoutResult++; continue; }
    const rows = report.rows.filter((row) => object(row) && typeof row.status === 'string');
    const expected = await expectedNightlyJobs(report, runDir, rows.length, signal);
    if (!rows.length && !expected) { newerWithoutResult++; continue; }
    const total = expected ?? rows.length;
    const nonPass = rows.filter((row) => row.status !== 'PASS');
    const missing = total > rows.length ? `missing:${total - rows.length}` : null;
    const marker = nonPass.length || missing ? await nightlyTriage(runDir, signal) : null;
    const failures = nonPass.map(row => string(row.job).trim() ? row.job : '')
      .filter(job => !job || !marker?.jobs.has(job)).map(job => job || '未命名单元');
    if (!marker) failures.splice(5);
    if (missing && !marker?.jobs.has(missing)) failures.push(missing);
    if (expected === null) failures.push('无法核对缺失单元');
    const triage = marker && !failures.length ? { verdict: marker.verdict, ref: marker.ref, by: marker.by, at: marker.at } : null;
    return { at: iso(report.end ?? report.start), passed: rows.length - nonPass.length, total,
      failed: failures.length > 0, failures, ...(triage ? { triage } : {}), ...(newerWithoutResult && { newerWithoutResult }) };
  }
  return null;
}

const ptDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });

// "YYYY-MM-DD about HH:MM" is an estimate; "YYYY-MM-DD HH:MM[:SS] PST|PDT" is the exact time.
function releaseTime(value) {
  if (value === 'unknown') return { at: null, atPt: 'unknown', date: null };
  const [, date, about, time, seconds = ':00', zone] =
    /^(\d{4}-\d{2}-\d{2}) (about )?((?:[01]\d|2[0-3]):[0-5]\d)(:[0-5]\d)?(?: (PST|PDT))?$/.exec(value) ?? [];
  if (!date || !about && !zone || iso(`${date}T00:00:00Z`)?.slice(0, 10) !== date) return null;
  return { at: zone && !about ? iso(`${date}T${time}${seconds}${zone === 'PDT' ? '-07:00' : '-08:00'}`) : null, atPt: `${date} ${time}`, date };
}

async function productionReleases(file, signal, now) {
  let input;
  try { input = createReadStream(file, { signal, encoding: 'utf8' }); }
  catch (error) { if (error.code === 'ENOENT') return { latest: null, today: null, malformed: 0 }; throw error; }
  const lines = createInterface({ input, crlfDelay: Infinity });
  // The file is append-only: an unreadable row after the last readable one means that the current release is unknown.
  let latest = null, malformed = 0, today = 0, found = false, outdated = false;
  const currentDate = ptDate.format(new Date(now));
  try {
    for await (const raw of lines) {
      if (!raw.trim() || raw.startsWith('#')) continue;
      found = true;
      const fields = raw.split('\t');
      const released = releaseTime(fields[0]);
      if (fields.length !== 7 || !released || fields.some((field) => !field.trim())) { malformed += 1; outdated = true; continue; }
      outdated = false;
      const [releasedAtPt, version, build, commit, ticket, evidence, note] = fields.map((field) => field.trim());
      latest = { version, build, commit: commit === 'unknown' ? commit : commit.slice(0, 7), at: released.at,
        atPt: released.atPt, ticket, evidence, note, fallback: false };
      if (released.date === currentDate) today += 1;
    }
  } catch (error) {
    if (error.code === 'ENOENT') return { latest: null, today: null, malformed: 0 };
    throw error;
  } finally { lines.close(); input.destroy(); }
  return { latest, today: found && !outdated ? today : null, malformed, outdated };
}

async function releaseState(vakRoot, nightlyRoot, productionFile, signal, now) {
  const state = await jsonFile(path.join(vakRoot, 'ppe-state.json'), signal, { optional: true });
  const main = object(state?.mainPpe) ? state.mainPpe : {};
  const transaction = object(state?.autoRelease?.lastTransaction) ? state.autoRelease.lastTransaction : {};
  const [lastCycle, nightly, recorded] = await Promise.all([
    latestCycle(path.join(nightlyRoot, 'vak-ppe-release/cycle-events.jsonl'), signal),
    latestNightly(path.join(nightlyRoot, 'vak-web'), signal),
    productionReleases(productionFile, signal, now),
  ]);
  const releaseEvents = Array.isArray(state?.autoRelease?.history) ? state.autoRelease.history.filter((row) => {
    const at = iso(row.deployedAt ?? row.at);
    return at && now - Date.parse(at) <= 12 * 3600_000;
  }).map((row) => ({ at: iso(row.deployedAt ?? row.at), project: 'video-agent', text: 'VAK PPE 已发布' })) : [];
  const fallback = { version: string(transaction.prodVersion), build: '', commit: '', at: iso(transaction.updatedAt ?? transaction.startedAt),
    atPt: '', fallback: true };
  return { ppe: { version: string(main.version), build: main.scm == null ? '' : String(main.scm), at: iso(main.deployedAt) },
    production: { ...(recorded.latest ?? fallback), ...(recorded.outdated && { outdated: true }) }, lastCycle, nightly, productionToday: recorded.latest ? recorded.today : null,
    productionMalformed: recorded.malformed, releaseEvents };
}

async function quotaHistory(data, signal, now) {
  const root = path.join(data, 'history');
  const cutoff = now - 12 * 3600_000;
  const days = [...new Set([new Date(cutoff).toISOString().slice(0, 10), new Date(now).toISOString().slice(0, 10)])];
  const samples = [];
  const add = snapshot => {
    const at = iso(snapshot?.at);
    if (!at || Date.parse(at) > now || !Array.isArray(snapshot.quota?.items) || snapshot.blocks?.quota?.stale) return;
    const items = snapshot.quota.items.filter(row => typeof row?.id === 'string').map((row) => ({
      id: row.id, label: string(row.label), exhausted: row.exhausted === true,
    })).sort((a, b) => a.id.localeCompare(b.id));
    if (items.length) samples.push({ at, items });
  };
  for (const day of days) await readQuotaSnapshots(path.join(root, `${day}.compact.ndjson`), signal, add);
  const first = samples[0]?.at;
  // Only bridge the upgrade while the compact log has not covered the window.
  // Each legacy partition is a bounded tail read, never a full-day replay.
  if (!first || Date.parse(first) > cutoff) {
    for (const day of days) await readQuotaSnapshots(path.join(root, `${day}.ndjson`), signal, snapshot => {
      if (!first || String(snapshot?.at) < first) add(snapshot);
    });
  }
  const changes = [];
  let signature;
  for (const sample of samples.sort((a, b) => a.at.localeCompare(b.at))) {
    const next = JSON.stringify(sample.items);
    if (next === signature) continue;
    signature = next;
    if (Date.parse(sample.at) < cutoff) changes.length = 0; // Retain one baseline before the window.
    changes.push(sample);
  }
  return changes.slice(-1500);
}

async function activityState(shared, rulesFile, signal, now, readRoutes) {
  const aliases = readBoardAliases(shared), { resolve } = aliases;
  const personal = personalFor(shared);
  const laneLabel = id => id === 'ttadk' || id === 'trae' ? id.toUpperCase() : personal.includes(id) ? `个人 ${id}` : string(id) || '其他通道';
  const cutoff = now - 12 * 3600_000;
  const events = [];
  const rerouted = new Set();
  await ndjson(path.join(shared, 'worker-events.jsonl'), signal, (row) => {
    const at = iso(row.t);
    if (!at || Date.parse(at) < cutoff || !row.project || aliases.isRetired(row.project) || !(row.task || row.name)) return;
    const task = boardTaskId(row.project, string(row.task) || string(row.name), aliases);
    if (row.event === 'finished') events.push({ at, project: resolve(string(row.project)), text: `${task} 已完成`, tone: 'ok' });
    else if (row.event === 'incomplete-report') events.push({ at, project: resolve(string(row.project)), text: `${task} 报告不完整（INCOMPLETE-REPORT）`, tone: 'warn' });
    else if (row.event === 'failed') events.push({ at, project: resolve(string(row.project)),
      text: row.status === 'interrupted' ? `${task} 已中断` : `${task} 失败`, tone: row.status === 'interrupted' ? 'warn' : 'bad' });
    else if (row.event === 're-routed') {
      const lane = laneLabel(row.account);
      events.push({ at, project: resolve(string(row.project)), text: `${task} 已改派到 ${lane}`, tone: 'warn' });
      rerouted.add(`${resolve(row.project)}\0${task}`);
    }
  }, { optional: true });
  const route = new Map();
  for (const row of (await readRoutes()).events) {
    const at = iso(row.t);
    if (!at || Date.parse(at) < cutoff) continue;
    if (row.kind === MODEL_NOT_FOUND) {
      events.push({ at, project: resolve(string(row.project)) || 'general',
        text: `${laneLabel(row.account)} / ${string(row.model)}：供应商不支持此模型，已暂停路由`, tone: 'warn' });
      continue;
    }
    if (row.kind !== 'launch-model' || !row.project || !row.name) continue;
    const id = `${resolve(row.project)}\0${row.name}`;
    const before = route.get(id);
    if (row.state === 'running' && before?.account && before.account !== row.account && before.state !== 'completed') {
      const lane = laneLabel(row.account);
      if (!rerouted.has(id)) events.push({ at, project: resolve(string(row.project)), text: `${string(row.name)} 已改派到 ${lane}`, tone: 'warn' });
    }
    if (row.actualStatus === 'KNOWN' || row.state !== 'running') route.set(id, { account: string(row.account), state: string(row.state) });
  }
  try {
    const [text, stat] = await Promise.all([fs.readFile(rulesFile, { encoding: 'utf8', signal }), fs.stat(rulesFile)]);
    const version = /^version:\s*(\S+)/m.exec(text)?.[1];
    if (version && stat.mtimeMs >= cutoff) events.push({ at: stat.mtime.toISOString(), project: 'orchestrator', text: `规则升到 ${version}`, tone: 'ok' });
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return events;
}

function followUpItems(project, issues, tasks, results, nudges, aliases, now) {
  const byTask = new Map(tasks.map(task => [task.id, task]));
  const since = (...values) => values.map(timeOf).find(at => at > 0 && at <= now) ?? null;
  const taskItems = issues.map(issue => {
    const { task } = issue;
    const row = byTask.get(task);
    const kind = issue.items.length ? 'needs-card'
      : issue.invalidBlocker || issue.parkedReasonMissing ? 'unclear-blocker'
        : issue.reconcileRunning ? 'running-without-worker' : issue.ownerActionSince ? 'review'
          : issue.ready ? 'ready-not-started' : 'unclear-next';
    const nudge = nudges[task];
    const at = since(issue.readySince, issue.ownerActionSince, kind === 'needs-card' ? row?.queueWait?.since ?? row?.userWaitSince : null,
      row?.stateUpdatedAt, nudge?.revision === issue.revision ? nudge?.firstAt : null, row?.orchestratorUpdatedAt, row?.updatedAt);
    return { task, title: row?.title, kind, at, ...(issue.unverified && { unverified: true }) };
  });
  const resultItems = results.map(row => {
    const task = boardTaskId(project, row.task, aliases);
    const kind = ['needs-user', 'failed', 'finished', 'question', 'incomplete-report', 'truncated'].includes(row.event)
      ? row.event : 'result-pending';
    return { task, title: byTask.get(task)?.title, kind, at: since(row.at), result: true };
  });
  return [...taskItems, ...resultItems];
}

export function makeSources({ data, shared = sharedDirectory(), home = os.homedir(), command = run, labels, now,
  sampleFile = path.join(shared, 'host-samples/latest.json'), sourcePaths = {}, quotaSource = makeQuotaSource({ shared, command }), routeFeed = makeRouteFeed(),
  cpuSource = null }) {
  const aliases = readBoardAliases(shared);
  const idsForTabs = [...new Set(Object.keys(projects).map(aliases.resolve))];
  const root = path.join(home, '.claude/orchestrator');
  const activeProjectRow = row => !aliases.isRetired(row.project);
  const projectRow = row => row.project ? { ...row, project: aliases.resolve(row.project) } : row;
  const resourceTool = publicKitPath(bundledRes) === bundledRes ? path.join(shared, 'res') : bundledRes;
  const res = (...args) => command(resourceTool, args.slice(1), args[0]);
  // Share these subprocesses across sources; each consumer still has its own stale block.
  let registry, status, routes, census, reconciliation, items, events;
  // A slow worker/repair probe must not hold back verified pending results.
  const advisory = async promise => {
    let timer;
    try { return await Promise.race([promise.catch(() => null), new Promise(resolve => { timer = setTimeout(resolve, 3000, null); })]); }
    finally { clearTimeout(timer); }
  };
  const workerCensus = signal => census ??= command(process.execPath, [quotaScript, '--running', '--json'], signal).then(parseWorkerOutput);
  const dispositions = signal => items ??= readWorkerItems({ shared, signal, includeDisposed: true });
  const reconcile = signal => reconciliation ??= reconcileBoard({ shared, home, root, now, signal,
    census: workerCensus(signal), workerItems: dispositions(signal), repo: sourcePaths.kitRepo });
  const readRoutes = () => routes ??= routeFeed(path.join(shared, 'route-log.jsonl'), now, AbortSignal.timeout(9000));
  const getRegistry = () => registry ??= res(AbortSignal.timeout(10_000), 'devbox-registry').then(JSON.parse).then((v) => rows(v, '资源目录'));
  const names = async () => ({ local: labels.local, mini2: labels['mini2-exec-1'], remote: hostAliases(await getRegistry(), labels) });
  // Devices and local leases start together with the same budget. Use the
  // first caller's deadline for both commands, including the legacy retry.
  const getStatus = (signal) => status ??= (async () => {
    try { return parseStatus(await res(signal, 'status', '--json')).map(projectRow); }
    catch (error) {
      signal.throwIfAborted();
      if (!/unknown resource|unrecognized arguments|unsupported|usage/i.test(string(error.stderr))) throw error;
      return parseStatus(await res(signal, 'status')).map(projectRow);
    }
  })();
  const sources = {
    modelCooldowns: () => activeModelCooldowns(shared, now),
    reconciliation: reconcile,
    continuation: async (signal) => {
      const entries = await fs.readdir(root, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const ids = new Set([...idsForTabs, ...entries.filter(entry => entry.isDirectory() &&
        /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/.test(entry.name)).map(entry => aliases.resolve(entry.name))]);
      const [census, allItems] = await Promise.all([advisory(workerCensus(signal)), dispositions(signal), advisory(reconcile(signal))]);
      const workerItems = pendingWorkerItems(allItems).filter(activeProjectRow);
      for (const item of workerItems) if (item.project) ids.add(aliases.resolve(item.project));
      let cardLog;
      const resultRow = (project, results) => ({ project,
        resultsUnprocessed: results.length, items: followUpItems(project, [], [], results, {}, aliases, now) });
      const rows = await Promise.all([...ids].filter(project => !aliases.isRetired(project)).map(async project => {
        const results = workerItems.filter(item => aliases.same(item.project, project));
        try {
          const snapshot = await readBoardSnapshotAsync(project, { shared, root, withArchive: true, signal });
          if (!results.length && !snapshot.exists) return idsForTabs.includes(project) ? { project, unavailable: true } : null;
          cardLog ??= readCardLog(data, now, signal);
          const continuation = await readContinuation(project, { shared, now, signal, cardLog, workerItems: results, snapshot, capacity: {},
            workerStateOf: task => workerStatus(census, task, project, aliases) });
          const { issues, nudges } = continuation;
          return { project, ...continuationCounts(continuation),
            items: followUpItems(project, issues, snapshot.board.tasks, results, nudges, aliases, now) };
        } catch (error) {
          return error.code === 'ENOENT' && !idsForTabs.includes(project) && !results.length ? null
            : { ...resultRow(project, results), unavailable: true };
        }
      }));
      const unassigned = workerItems.filter(item => !item.project);
      if (unassigned.length) rows.push(resultRow(null, unassigned));
      return rows.filter(Boolean);
    },
    sessionHealth: async (signal) => {
      const file = path.join(data, 'session-health.json');
      let raw;
      try { raw = await fs.readFile(file, { encoding: 'utf8', signal }); }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
      const { at, sessions } = record(JSON.parse(raw), '主对话健康');
      const age = now - Date.parse(at);
      if (!Number.isFinite(age) || age < 0 || age > 12 * 60_000) throw boardError('健康检查超过 12 分钟未更新');
      return Promise.all(rows(sessions, '主对话健康').filter(activeProjectRow).map(projectRow).map(async row => {
        const session = row.sessionId;
        const observed = { ...row, observedAt: at };
        if (!validOwner(session)) return { ...observed, inboxUnverified: true };
        const heartbeat = await readHookHeartbeat(session, shared).catch(() => undefined);
        const attempt = timeOf(lastHookAttempt(heartbeat, session));
        const stop = (heartbeat?.event === 'Stop' || heartbeat?.lastSuccessEvent === 'Stop') && timeOf(lastSuccessfulHeartbeat(heartbeat, session));
        if (attempt > Date.parse(at) && attempt <= now) {
          observed.hooksDead = now - attempt > 30 * 60_000 && row.hooksDead;
          observed.hookIdentityReason = heartbeat.event === 'identityUnknown' ? heartbeat.identityReason ?? 'identity-unavailable' : null;
          observed.lastHookAttempt = iso(attempt);
        }
        if (stop > 0 && stop <= now && stop >= timeOf(row.lastRespawnAttempt)) {
          observed.recoveryPending = false;
          observed.manualRespawnReason = null;
          observed.recoveryWorkers = [];
        }
        if (heartbeat === undefined) observed.hookUnverified = true;
        try {
          // Same owner inbox and disposition state as `codex-worker mine`.
          events ??= readEvents(path.join(shared, 'worker-events.jsonl'));
          const [inbox, items] = await Promise.all([readInboxAsync(session, { rows: events, shared, now }), dispositions(signal)]);
          const disposed = new Set(items.filter(item => item.disposition).map(item => item.id));
          const pending = inbox.pending.filter(item => !disposed.has(item.dispositionId) && now - item.t > 15 * 60_000 &&
            (['finished', 'failed', 'needs-user', 'incomplete-report'].includes(item.event) ||
              item.event === 'question' && (item.expiresAt == null || item.expiresAt > now) ||
              item.event === 'message' && ['risk', 'scope'].includes(item.kind)));
          const results = pending.filter(item => !['message', 'question'].includes(item.event));
          const oldest = pending.reduce((min, item) => Math.min(min, item.t), Infinity);
          if (!pending.length && !observed.hooksDead && observed.manualRespawnReason) {
            observed.manualRespawnReason = null;
            observed.recoveryPending = false;
          }
          return { ...observed, overdue: pending.length, oldestOverdueAt: iso(oldest), overdueResults: results.length,
            oldestOverdueResultAt: iso(results.reduce((min, item) => Math.min(min, item.t), Infinity)),
            overdueWorkers: [...new Set(pending.map(item => item.name).filter(Boolean))] };
        } catch { return { ...observed, inboxUnverified: true }; }
      }));
    },
    workers: (signal) => workerCensus(signal).then(data => parseWorkers(data, aliases)),
    claudeWorkers: (signal) => workerCensus(signal).then(data => parseClaudeWorkers(data, aliases)),
    quota: (signal) => quotaSource(signal, now),
    companyLogins: () => companyLoginBanner(shared, now),
    unclaimedLoad: () => {
      const sample = readLoadWatch(shared);
      if (!sample) return { host: labels.local, state: 'unconfigured', offenders: [] };
      if (!freshLoadWatch(sample, now)) throw boardError('未登记进程采样已过期');
      return { host: labels.local, at: iso(sample.at), state: 'ok', offenders: sample.offenders.map(publicOffender).map(projectRow) };
    },
    // Only the collector loop keeps a sampler: a difference needs its previous sample.
    cpuUse: async (signal) => {
      if (!cpuSource) return { state: 'unconfigured' };
      const sessions = workerCensus(signal).then(data => data.claudeWorkers?.processes).catch(() => null);
      const resolveTask = row => {
        const project = aliases.resolve(string(row.project) || 'general');
        return { project, task: boardTaskId(project, string(row.task), aliases) };
      };
      try { return await cpuSource({ now, sessions, resolveTask }); }
      catch { throw boardError('读取进程列表失败'); }
    },
    devices: async (signal) => (await getStatus(signal)).filter((row) => row.kind === 'device' && Object.hasOwn(deviceNames, row.id))
      .map((row) => row.policy === 'open' ? { ...row, label: deviceNames[row.id] } : { label: '不可用', state: 'unavailable' }),
    audit: async (signal) => {
      const [raw, name] = await Promise.all([res(signal, 'audit', '--json').then(JSON.parse), names()]);
      return Object.entries(record(raw?.hosts, '开发机审计')).map(([host, row]) => ({ host: name.remote(host),
        cores: number(row.cores), spareCores: number(row.spareCores), freeGiB: number(row.freeGiB), held: number(row.heldSlots),
        factsStale: row.probeStale === true || row.metricsFresh === false }));
    },
    hostMetrics: async (signal) => {
      const [registry, name] = await Promise.all([getRegistry(), names()]);
      const hosts = [...new Set(registry.filter((row) => row.policy === 'open' && row.kind === 'remote' && /^devbox-cn-/.test(row.slot))
        .map((row) => string(row.host)).filter((host) => host && path.basename(host) === host))];
      const devboxes = await Promise.all(hosts.map(async (host) => ({ host: name.remote(host), kind: 'devbox',
        ...await readMetric(path.join(shared, 'devbox-metrics', `${host}.json`), signal) })));
      return [...devboxes, { host: labels['mini2-exec-1'], kind: 'mini2',
        ...await readMetric(path.join(shared, 'mini2-metrics.json'), signal) }];
    },
    hostSamples: async (signal) => {
      const value = await jsonFile(sampleFile, signal, { optional: true });
      if (value === null) return [];
      if (value.schema !== 1) throw boardError('共享机器样本格式无法识别');
      const hosts = record(value.hosts, '共享机器样本');
      const [registry, name] = await Promise.all([getRegistry(), names()]);
      const rows = [];
      for (const host of [...new Set(registry.filter((row) => row.policy === 'open' && row.kind === 'remote' && /^devbox-cn-/.test(row.slot))
        .map((row) => string(row.host)).filter(Boolean))]) {
        if (object(hosts[host])) rows.push({ host: name.remote(host), kind: 'devbox', ...sharedSample(hosts[host]) });
      }
      const miniRegistry = registry.find((row) => row.slot === 'mini2-exec-1');
      let miniHost = string(miniRegistry?.host);
      if (!miniHost) {
        try { miniHost = string(JSON.parse(await res(signal, 'slot-host', 'mini2-exec-1')).host); }
        catch { /* An absent mini2 row only removes the optional shared sample. */ }
      }
      if (miniHost && object(hosts[miniHost])) rows.push({ host: labels['mini2-exec-1'], kind: 'mini2', ...sharedSample(hosts[miniHost]) });
      return rows;
    },
    devboxLeases: async (signal) => {
      const observed = jsonFile(path.join(shared, 'session-health', 'devbox-dead-holders.json'), signal, { optional: true });
      const [raw, registry, name, sweep] = await Promise.all([res(signal, 'status', 'devbox-cn'), getRegistry(), names(), observed]);
      const hosts = new Map(registry.filter((row) => row.kind === 'remote' && /^devbox-cn-/.test(row.slot)).map((row) => [row.slot, row.host]));
      const holds = parseStatus(raw).filter((row) => row.held && hosts.has(row.id)).map(({ id, ...row }) => {
        const evidence = sweep?.holders?.[id];
        const holderGoneSince = row.state === 'stale' && evidence?.holder === row.holder && iso(evidence.since) === row.since
          ? iso(evidence.observedAt) : null;
        return { ...row, id: key(id), holderGoneSince, host: name.remote(hosts.get(id)), label: '租约' };
      });
      // Text status supplies measured load, not the audit's projected spare
      // cores (which already subtract reservations and an additional claim).
      const load = {};
      let host;
      for (const line of raw.split('\n')) {
        if (line.startsWith('Host ')) host = line.split(/\s+/)[1];
        const m = /^\s+heavy .*\bload5=([\d.]+)\b/.exec(line);
        if (m && host) load[name.remote(host)] = Number(m[1]);
      }
      return { holds, load };
    },
    localLeases: async (signal) => {
      return (await getStatus(signal)).filter((row) => row.held && /^(?:heavy-(?:build(?:-\d+)?|lane-\d+)|mini2-exec-\d+)$/.test(row.id))
        .map((row) => ({ ...row, host: row.id.startsWith('mini2') ? labels['mini2-exec-1'] : labels.local,
          label: row.id.startsWith('mini2') ? '租约' : row.id.startsWith('heavy-build') ? '构建租约' : '计算租约' }));
    },
    cards: async (signal) => {
      const state = await readCardLog(data, now, signal), queue = [];
      await ndjson(path.join(data, 'night-queue.ndjson'), signal, row => queue.push(row), { optional: true, invalid: () => state.malformed++ });
      const { open, recent, timeline, ...rest } = summarizeCards(state, now);
      const nightDeferred = pendingNightItems(queue, state.cards, now).filter(activeProjectRow).map(({ project, task, title, readyAt, id }) =>
        ({ project: sanitize(aliases.resolve(project)), task: task ? sanitize(task) : null, title: sanitize(title), readyAt: iso(readyAt), id: sanitize(id), blocker: 'night-deferred' }));
      return { ...rest, nightDeferred, open: open.filter(activeProjectRow).map(projectRow), recent: recent.filter(activeProjectRow).map(projectRow), timeline: timeline.filter(activeProjectRow).map(projectRow) };
    },
    notes: async (signal, workers) => {
      const notes = new Map(), lifecycle = new Map(), notices = new Map(), rerouted = new Map();
      const episodes = new Set(workers.map(row => row.queueEpisodeRef).filter(Boolean));
      let malformed = 0;
      await ndjson(path.join(shared, 'worker-events.jsonl'), signal, (row) => {
        if (!row.project || aliases.isRetired(row.project) || !(row.task || row.name)) return;
        if (row.event === 'message' && typeof row.text === 'string') {
          const id = taskKey({ ...row, task: row.task || row.name }, aliases);
          if (['queue-stalled','queue-waiting'].includes(row.kind)) {
            const episode = episodeRef(row, row.queueSince);
            if (!episodes.has(episode) || !row.id) return;
            const before = notices.get(episode);
            if (!before || row.t >= before.t) notices.set(episode, {
              ref: key('queue-notice', row.id), t: row.t, at: iso(row.t), open: !row.ackAt,
              text: string(row.summary) || row.text,
            });
          } else {
            const list = notes.get(id) ?? [];
            list.push({ text: row.text, t: row.t }); notes.set(id, list);
          }
        }
        if (row.event === 're-routed' && iso(row.t)) {
          const id = taskKey({ ...row, task: row.task || row.name }, aliases);
          if (!rerouted.has(id) || row.t > rerouted.get(id)) rerouted.set(id, row.t);
        }
        if (['failed', 'running', 'finished', 'retired'].includes(row.event) && row.name && iso(row.t)) {
          if (now - Date.parse(iso(row.t)) > 30 * 60_000) return;
          const id = nameKey(row, aliases);
          if (!lifecycle.has(id) || row.t >= lifecycle.get(id).t) lifecycle.set(id, row);
        }
      }, { invalid: () => malformed++ });
      const failed = [...lifecycle.values()].filter((row) => row.event === 'failed')
        .map((row) => worker(row, row.status === 'interrupted' ? 'interrupted' : 'failed', row.startedAt ?? row.t, aliases));
      const wanted = new Set([...workers, ...failed].map((row) => row.taskRef));
      const last = Object.fromEntries([...notes].filter(([k]) => wanted.has(k)).map(([k, list]) => [k,
        list.sort((a, b) => b.t - a.t).slice(0, 3).map((row) => row.text)]));
      return { latest: Object.fromEntries(Object.entries(last).map(([k, list]) => [k, list[0]])), notes: last,
        notices: Object.fromEntries(notices),
        rerouted: Object.fromEntries([...rerouted].map(([id, at]) => [id, iso(at)])), failed, malformed };
    },
    routes: async (signal, workers) => {
      const latest = new Map(), wanted = new Set(workers.map((w) => w.routeRef));
      const feed = await readRoutes();
      signal.throwIfAborted();
      if (!feed.present) throw Object.assign(Error('routing log not found'), { code: 'ENOENT' });
      for (const row of feed.routes) {
        const id = nameKey(row, aliases);
        if (wanted.has(id) && (!latest.has(id) || row.t >= latest.get(id).t)) latest.set(id, { text: row.why.join('；'), t: row.t });
      }
      return Object.fromEntries([...latest].map(([k, v]) => [k, v.text]));
    },
    releases: (signal) => releaseState(sourcePaths.vakRoot ?? path.join(home, 'code/.claude-data/orchestrator/video-agent'),
      sourcePaths.nightlyRoot ?? path.join(shared, 'nightly'), sourcePaths.productionReleases ?? projectSettings['video-agent'].productionReleases,
      signal, now),
    activity: (signal) => activityState(shared,
      sourcePaths.rulesFile ?? fileURLToPath(new URL('../../references/global-rules.md', import.meta.url)), signal, now, readRoutes),
    quotaHistory: (signal) => quotaHistory(data, signal, now),
  };
  for (const pool of pools) sources[`pool:${pool}`] = async (signal) => {
    const [raw, name] = await Promise.all([res(signal, 'pool-capacity', pool).then(JSON.parse),
      pool.startsWith('devbox-cn') ? names() : { local: labels.local, mini2: labels['mini2-exec-1'] }]);
    return poolItems(pool, raw, name);
  };
  // Each project's board/brief lookup is independent of the other projects.
  for (const project of idsForTabs) sources[`tasks:${project}`] = async (signal, workers) => {
    const target = workers.filter((w) => w.project === project);
    if (!target.length) return {};
    signal?.throwIfAborted();
    const dir = aliases.directory(project, slug => path.join(root, slug));
    const { board } = await readBoardSnapshotAsync(project, { shared, root, signal });
    const entries = new Map(board.tasks.map(r => [r.id, r]));
    const briefRoot = path.join(aliases.directory(project, slug => path.join(home, 'code/.claude-data/orchestrator', slug)), 'tasks');
    return Object.fromEntries(await Promise.all(target.map(async ({ task, taskRef, basis }) => {
      const item = entries.get(task) ?? entries.get(ticket(task));
      let title = string(item?.title);
      // A worker-supplied task id is never allowed to name an arbitrary file.
      if (!title && basis !== CLAUDE_SOURCE && /^[\w-]{1,130}$/.test(task)) {
        for (const root of [briefRoot, path.join(dir, 'tasks'), ...(project === 'orchestrator' ? [path.join(shared, 'tasks')] : [])]) {
          try {
            const file = await fs.open(path.join(root, task, 'brief.md'), 'r');
            try {
              const buffer = Buffer.alloc(8192);
              const { bytesRead } = await file.read(buffer);
              title = /^#{1,3}\s+(.+)$/m.exec(buffer.subarray(0, bytesRead).toString('utf8'))?.[1] ?? '';
            } finally { await file.close(); }
            if (title) break;
          } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
        }
      }
      return [taskRef, { title, summary: string(item?.next), ...(item && { board: { state: string(item.state), blocker: string(item.blocker) } }) }];
    })));
  };
  return sources;
}
