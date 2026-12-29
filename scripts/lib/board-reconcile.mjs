import fs from 'node:fs/promises';
import { statSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { publicKitPath } from './is-main.mjs';
import { boardTaskId, readBoardAliases } from './board-projects.mjs';
import { boardFile, normalizeBoardStates } from './task-board.mjs';
import { OWNER_VERIFY_BLOCKER, typedBlocker, workerBlocker } from './board-blocker.mjs';
import { iso, jsonLines, oneLine, orchRoot, sharedDir, timeOf, withLock } from './task-storage.mjs';
import { readWorkerItems } from './worker-disposition.mjs';
import { hubTerminalStatus, workerKey, workerRunStates } from './worker-events.mjs';
import { foldQueue, queueOpen, reconcileQueueChecks } from './user-queue.mjs';
import { claudeWorkerMatches } from './claude-workers.mjs';
import { kerberosTicketExpiry, queueCheck } from './queue-check.mjs';

const exec = promisify(execFile);
const sha = value => typeof value === 'string' && /^[a-f0-9]{7,64}$/i.test(value) ? value.toLowerCase() : null;
const publicId = /^[a-z0-9][a-z0-9_.:-]{0,199}$/i;
const kitRepo = publicKitPath(fileURLToPath(new URL('../..', import.meta.url)));
export const RUNNING_GRACE_MS = 30 * 60_000;
let batchCache;
const closed = new Set(['done', 'cancelled', 'parked', 'waiting-user']);
const resultEvents = ['finished', 'needs-user'];
const exactTerminal = row => row.mayRun !== true &&
  (!row.durableItem || row.mayRun === false || resultEvents.includes(row.event)) &&
  ([...resultEvents, 'failed', 'incomplete-report', 'cancelled'].includes(row.event) || row.event === 'observed' && hubTerminalStatus(row.status));
const stateTime = task => timeOf(task.stateUpdatedAt ?? task.updatedAt);
const resultTime = row => timeOf(row.t ?? row.at);
const identityMatches = (a, b) => a.account && a.account === b.account && (
  a.runId && a.runId === b.runId || a.thread && b.thread && workerKey(a) === workerKey(b));
const sameTurn = (event, item) => event.account === item.account && (event.thread && event.turn
  ? event.thread === item.thread && event.turn === item.turn
  : event.runId && event.runId === item.runId && !item.turn);

export function workerMatches(row, task, project, aliases) {
  return Boolean(row.project && aliases.same(row.project, project) && boardTaskId(project, row.task ?? row.name, aliases) === task.id
    || claudeWorkerMatches(row, task, project, aliases)
    || (task.auto?.workers ?? []).some(worker => identityMatches(worker, row))
    || row.thread && task.links?.some(link => link.thread === row.thread && (!link.account || link.account === row.account)));
}

export function workerStatus(census, task, project, aliases) {
  const matches = row => workerMatches(row, task, project, aliases);
  if (census?.threads?.some(matches)) return 'live';
  return !Array.isArray(census?.unresolved) || census.claudeWorkers?.state === 'unknown' || census.unresolved.some(matches) ? 'unknown' : 'absent';
}

export function runningChange(task, events, items, now) {
  const latest = events.at(-1);
  if (!latest || !exactTerminal(latest)) return null;
  const at = resultTime(latest), since = stateTime(task);
  if (!since || at < since || now - at <= RUNNING_GRACE_MS ||
      (task.auto?.workers ?? []).some(worker => worker.state === 'running' && timeOf(worker.eventAt) > at)) return null;
  const item = items.find(item => item.owner === latest.owner && sameTurn(latest, item) && item.event !== 'question');
  const ended = item?.disposition;
  if (ended?.as === 'superseded') return null;
  const evidence = { event: latest.event, at: iso(at), account: latest.account, runId: latest.runId, turn: latest.turn ?? null,
    ...(item && { item: item.id }) };
  if (['landed', 'handed-off'].includes(ended?.as) && resultTime(ended) >= at && resultTime(ended) <= now)
    return { state: 'done', blocker: '', reason: `worker-${ended.as}`, source: 'codex-worker mine', evidence };
  const hasResult = resultEvents.includes(latest.event) ||
    latest.event === 'observed' && latest.status === 'completed' && resultEvents.includes(item?.event);
  const state = hasResult ? 'review' : 'blocked';
  const report = ['DONE', 'BLOCKED'].includes(latest.reportStatus) ? latest.reportFile : item?.resultFile;
  const line = hasResult && typeof report === 'string' && path.isAbsolute(report) ? `Worker result: ${oneLine(report, 1000)}` : '';
  const note = line && !String(task.note ?? '').split('\n').includes(line) ? [task.note, line].filter(Boolean).join('\n') : undefined;
  return { state, blocker: hasResult ? OWNER_VERIFY_BLOCKER : workerBlocker(state), note,
    reason: 'worker-terminal-without-live-turn', source: latest.durableItem ? 'codex-worker mine' : 'worker-events.jsonl', evidence };
}

const optional = async (file, signal) => {
  try { return await fs.readFile(file, { encoding: 'utf8', signal }); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
};
const dirEntries = async dir => {
  try { return await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
};
const revision = file => {
  const s = statSync(file, { throwIfNoEntry: false, bigint: true });
  return s && `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
};
const gitRun = async (repo, args, signal) => {
  try { return (await exec('git', ['-C', repo, ...args], { signal, timeout: 2000,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' } })).stdout.trim(); }
  catch { signal?.throwIfAborted(); return null; }
};

async function landingReader({ shared, repo, home, root, signal, aliases }) {
  const ledger = 'rules-owner-ledger.md';
  const [main, text] = await Promise.all([
    gitRun(repo, ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], signal),
    optional(path.join(shared, ledger), signal),
  ]);
  const commits = new Map(), publications = new Map();
  const reached = commit => {
    if (!main || !sha(commit)) return false;
    if (!commits.has(commit)) commits.set(commit, (async () => {
      const full = await gitRun(repo, ['rev-parse', '--verify', '--end-of-options', `${commit}^{commit}`], signal);
      return full?.startsWith(commit) && await gitRun(repo, ['merge-base', '--is-ancestor', full, main], signal) !== null;
    })());
    return commits.get(commit);
  };
  const key = (project, task) => `${aliases.resolve(project)}/${task}`;
  const add = (project, task, row) => {
    if (!(row.at > 0)) return;
    const id = key(project, task), rows = publications.get(id) ?? [];
    rows.push(row); publications.set(id, rows);
  };
  for (const line of text.split('\n')) {
    const match = /^- (\S+) published ([a-f0-9]{40,64}) \(([\w.:-]+)\/([\w.:-]+)\) from ([a-f0-9]{40,64})\.$/.exec(line);
    if (match) add(match[3], match[4], { at: timeOf(match[1]), commit: match[2], from: match[5], source: ledger });
  }
  let batch;
  const readBatch = async () => {
    const dir = path.join(shared, 'kit-landings', 'ready');
    // The publication ledger is the normal path; use exact terminal batch
    // receipts as a recovery source. The similarly named suite receipts are not landings.
    const version = revision(dir);
    if (batchCache?.dir !== dir || batchCache.version !== version) {
      const receipts = [];
      const entries = (await dirEntries(dir)).filter(entry => entry.isFile() && /^[a-f0-9-]+\.json$/.test(entry.name));
      for (let i = 0; i < entries.length; i += 32) await Promise.all(entries.slice(i, i + 32).map(async ({ name }) => {
        let row;
        try { row = JSON.parse(await optional(path.join(dir, name), signal)); }
        catch (error) { if (error instanceof SyntaxError) return; throw error; }
        if (row?.status === 'done' && !row.error && publicId.test(row.project ?? '') && publicId.test(row.taskId ?? '') && sha(row.revision))
          receipts.push([row.project, row.taskId, { at: timeOf(row.finishedAt), commit: sha(row.revision), from: sha(row.sha), source: `kit-landings/ready/${name}` }]);
      }));
      if (version !== revision(dir)) return; // A publication changed during the scan; retry next refresh.
      batchCache = { dir, version, receipts };
    }
    for (const row of batchCache.receipts) add(...row);
  };
  const projectReceipt = async (project, task, shadow, since, commit, now) => {
    const roots = [root, path.join(home, 'code/.claude-data/orchestrator')];
    for (const base of new Set(roots.map(base => aliases.directory(project, slug => path.join(base, slug))))) {
      for (const name of ['landing-receipt.json', 'landing-receipt.md', 'landing-report.md']) {
        const file = path.join(base, 'tasks', task, name);
        const handle = await fs.open(file, 'r').catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (!handle) continue;
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size > 64 * 1024) continue;
          const text = await handle.readFile({ encoding: 'utf8', signal });
          let row;
          if (name.endsWith('.json')) {
            try { row = JSON.parse(text); } catch { continue; }
            if (!row || (row.status ?? row.result ?? row.landing) !== 'LANDED' && !(row.landing === 'plain fast-forward' && row.remoteMainVerified === true) || row.task && row.task !== task || row.project && !aliases.same(row.project, project)) continue;
          } else {
            if (text.trimStart().split(/\r?\n/, 1)[0].trim() !== 'LANDED') continue;
            row = { landedAt: /^Landed-At:\s*(\S+)\s*$/mi.exec(text)?.[1], sha: /^SHA:\s*([a-f0-9]+)\s*$/mi.exec(text)?.[1] };
          }
          const pinned = sha(row.sha ?? row.commit ?? row.revision), at = timeOf(row.landedAt ?? row.at);
          if (commit && pinned && !sameSha(pinned, commit)) continue;
          if (shadow ? !(at > since && at <= now) : at > now || !(commit && pinned && sameSha(commit, pinned)) && (at || stat.mtimeMs) < since) continue;
          return { reason: 'landing-receipt', source: name, evidence: { task, ...(pinned && { commit: pinned }), ...(at && { at: iso(at) }) } };
        } finally { await handle.close(); }
      }
    }
    return null;
  };
  const sameSha = (a, b) => a.startsWith(b) || b.startsWith(a);
  return async (project, task, now) => {
    const shadow = task.id.endsWith('-landing-failed'), id = shadow ? task.id.slice(0, -'-landing-failed'.length) : task.id;
    if (!publicId.test(id)) return null;
    const kit = aliases.same(project, 'orchestrator') || aliases.same(project, 'rules');
    const since = stateTime(task);
    const result = (task.auto?.workers ?? []).filter(worker => worker.state === 'finished' && timeOf(worker.eventAt) >= since)
      .sort((a, b) => timeOf(b.eventAt) - timeOf(a.eventAt))[0]?.result;
    const declared = /(?:^|\n)\s*[-*]?\s*(?:Candidate |Implementation )?Commit:\s*`?([a-f0-9]{7,64})\b/i.exec(result?.summary ?? '')?.[1];
    const explicit = sha(task.commit) ?? sha(task.sha) ?? sha(declared);
    if (!since) return null;
    // An explicit row pin is stronger than historical worker results. Do not
    // treat an arbitrary SHA mentioned in a report as the task's pinned commit.
    if (!shadow && kit && explicit && await reached(explicit))
      return { reason: 'commit-on-origin-main', source: 'git origin/main', evidence: { commit: explicit, main } };
    const checkRows = async () => {
      for (const row of [...(publications.get(key(project, id)) ?? [])].sort((a, b) => b.at - a.at)) {
        if (row.at > now || (shadow ? row.at <= since : explicit
          ? ![row.from, row.commit].some(pin => pin && sameSha(pin, explicit)) : row.at < since)) continue;
        if (await reached(row.commit)) return { reason: shadow ? 'later-successful-landing' : 'published-landing', source: row.source,
          evidence: { task: id, commit: row.commit, at: iso(row.at) } };
      }
    };
    const published = await checkRows();
    if (published) return published;
    if (kit && main) {
      await (batch ??= readBatch());
      const recovered = await checkRows();
      if (recovered) return recovered;
    }
    return projectReceipt(project, id, shadow, since, shadow ? null : explicit, now);
  };
}

export async function readWorkerCensus(shared, signal) {
  const quota = fileURLToPath(new URL('../quota.mjs', import.meta.url));
  const { stdout } = await exec(process.execPath, [quota, '--running', '--json'], { signal, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, RULES_SHARED: shared } });
  const value = JSON.parse(stdout);
  if (!Array.isArray(value.threads) || !Array.isArray(value.unresolved)) throw Error('incomplete worker census');
  return value;
}

export async function reconcileBoard({ shared = sharedDir(), home = os.homedir(), root = orchRoot(), repo = kitRepo,
  now = Date.now(), signal = AbortSignal.timeout(10_000), census = readWorkerCensus(shared, signal), workerItems,
  readKlist = async () => (await exec('/usr/bin/klist', [], { signal, timeout: 2000, env: { ...process.env, LC_ALL: 'C' } })).stdout } = {}) {
  const liveRead = Promise.resolve(census).catch(() => null);
  const itemsRead = Promise.resolve(workerItems ?? readWorkerItems({ shared, signal, includeDisposed: true }));
  itemsRead.catch(() => {}); // A queue probe may still be in flight when this read fails.
  const aliases = readBoardAliases(shared);
  const auditFile = path.join(shared, 'board', 'reconciliation.jsonl');
  const changes = [], unverified = [];
  const audit = rows => {
    signal.throwIfAborted();
    // Write ahead under the target lock: if auditing fails, leave state intact.
    // The journal records normalization attempts, including any interrupted write.
    const mask = ({ blocker, ...row }) => ({ ...row, ...(blocker !== undefined && {
      blocker: typeof blocker === 'string' && /password|passwd|secret|token|api_?key|credential|auth/i.test(blocker) ? '[MASKED LINE: blocker]' : blocker,
    }) });
    withLock(auditFile, () => appendFileSync(auditFile, rows.map(({ before, after, note, ...row }) =>
      JSON.stringify({ at: iso(now), event: 'normalize-intent', ...row, before: mask(before), after: mask(after) }) + '\n').join(''),
      { mode: 0o600, flush: true }), { timeoutMs: 0, ownerPid: true });
  };
  const queueText = await optional(path.join(shared, 'user-queue.jsonl'), signal);
  if (foldQueue(jsonLines(queueText)).some(item => item.status === 'open' && queueOpen(item) && queueCheck(item))) {
    const output = await readKlist().catch(() => null);
    signal.throwIfAborted();
    if (output === null) unverified.push('klist');
    else {
      try { changes.push(...reconcileQueueChecks({ shared, root, now, expiresAt: kerberosTicketExpiry(output, now, 'BYTEDANCE.COM'), audit })); }
      catch { signal.throwIfAborted(); unverified.push('user-queue'); }
    }
  }
  const live = await liveRead;
  if (!Array.isArray(live?.unresolved)) unverified.push('worker-census');
  signal.throwIfAborted();
  const eventFile = path.join(shared, 'worker-events.jsonl'), before = revision(eventFile);
  const [rawEvents, items, landing, entries] = await Promise.all([
    optional(eventFile, signal), itemsRead,
    landingReader({ shared, repo, home, root, signal, aliases }), dirEntries(root),
  ]);
  let events = [];
  const stableEvents = before === revision(eventFile);
  if (stableEvents) {
    // Acknowledged results can rotate out of the hot log. Fold durable items
    // together with live lifecycle records so later attempts still take precedence.
    const durable = items.filter(item => item.event !== 'question')
      .map(item => ({ ...item, t: resultTime(item), durableItem: true }));
    const byTime = (a, b) => a.t - b.t || (a.seq ?? 0) - (b.seq ?? 0);
    events = [...workerRunStates([...durable, ...jsonLines(rawEvents)]
      .filter(row => row.runId && row.account && row.event !== 'retired' && resultTime(row) > 0)
      .sort(byTime)).values()].map(({ row }) => row).sort(byTime);
  }
  if (!stableEvents) unverified.push('worker-events');
  const projects = [...new Set(entries.filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && publicId.test(entry.name)).map(entry => aliases.resolve(entry.name)))];
  for (const project of projects.filter(project => !aliases.isRetired(project))) {
    signal.throwIfAborted();
    try {
      const file = boardFile(project, { shared, root });
      const text = await optional(file, signal);
      if (!text) continue;
      const board = JSON.parse(text), planned = new Map();
      for (const task of board.tasks) {
        signal.throwIfAborted();
        if (task.aliasOf || closed.has(task.state) || typedBlocker(task.blocker, { legacy: true })?.type === 'user') continue;
        const status = workerStatus(live, task, project, aliases);
        if (status !== 'absent' || !stableEvents) continue;
        const taskEvents = events.filter(row => workerMatches(row, task, project, aliases));
        if (taskEvents.some(row => resultTime(row) > now)) continue;
        let answer;
        if (task.id.endsWith('-landing-failed') || ['review', 'blocked'].includes(task.state)) {
          const proof = await landing(project, task, now);
          if (proof) answer = { state: 'done', blocker: '', ...proof };
        }
        if (!answer && task.state === 'running' && status === 'absent') {
          // Include task identity or an explicit link, never a project-wide match.
          answer = runningChange(task, taskEvents, items, now);
        }
        if (answer) {
          const { state, blocker, note, ...evidence } = answer;
          planned.set(task.id, { row: JSON.stringify(task), change: { project, task: task.id,
            before: { state: task.state, blocker: task.blocker ?? '' }, after: { state, blocker }, note, ...evidence } });
        }
      }
      if (!planned.size) continue;
      const applied = normalizeBoardStates(project, { shared, root, now }, current => current.tasks.flatMap(task => {
        const plan = planned.get(task.id);
        return plan && JSON.stringify(task) === plan.row && revision(eventFile) === before ? [plan.change] : [];
      }), audit);
      if (applied) changes.push(...applied);
      if (!applied || applied.length !== planned.size) unverified.push(project);
    } catch (error) {
      signal.throwIfAborted();
      unverified.push(project);
    }
  }
  return { changed: changes.length, unverified };
}
