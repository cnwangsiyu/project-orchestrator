// Finds what is untidy in each orchestrator's memory, board and ledger. Reads live state and never edits it.
// Findings carry names, line numbers and a short reason, never the text of a note, task or ledger.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkMemoryIndex, nearestDay } from '../memory-lint.mjs';
import { typedBlocker } from './board-blocker.mjs';
import { boardTaskId, readBoardAliases } from './board-projects.mjs';
import { RUNNING_GRACE_MS, workerStatus } from './board-reconcile.mjs';
import { boardFile, readBoardSnapshot } from './board-state.mjs';
import { isNightMode, readNightMode } from './night-mode.mjs';
import { deliverNightly } from './nightly-delivery.mjs';
import { atomicJson, oneLine, orchRoot, readJson, sharedDir, timeOf, withLock } from './task-storage.mjs';

const DAY = 86_400_000;
// Lower is more harmful: wrong instructions, then forgotten work, then size.
export const HARM = Object.freeze({
  'missing-file': 10, 'entry-conflict': 11, 'index-body-drift': 12, 'superseded-entry': 13, 'index-truncated': 14,
  'missing-link': 15, 'stale-description': 16,
  'running-no-worker': 20, 'blocker-passed': 21, 'deadline-passed': 21, untouched: 23, 'ledger-silent': 24,
  'untouched-parked': 26, 'unindexed-file': 27,
  'ledger-size': 30, 'near-title': 31, 'old-board-copy': 32,
});
const closed = new Set(['done', 'cancelled']);
export const expand = (file, home) => file.replace(/^~(?=\/)/, home);
export const day = at => new Intl.DateTimeFormat('en-CA', { timeZone: readNightMode().tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
const days = ms => Math.floor(ms / DAY);
export const hygieneDir = shared => path.join(shared, 'state-hygiene');
export const readHygieneConfig = () =>
  JSON.parse(fs.readFileSync(new URL('../../references/state-hygiene.json', import.meta.url), 'utf8'));

// In a shared directory the first clue that names exactly one owner decides: file name, then description, then body.
// A body has to name its owner three times; one mention in passing is not a clue.
// No clue, or clues for two owners, means no clear owner.
export function memoryEntryOwner(entry, file, dir) {
  if (entry.owner) return entry.owner;
  let text = ''; try { text = fs.readFileSync(path.join(dir, file), 'utf8'); } catch {}
  const [, head = '', body = text] = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text) ?? [];
  const description = /^description:(.*)$/m.exec(head)?.[1] ?? '';
  for (const [clue, value, needed] of [['file', file, 1], ['text', description, 1], ['text', body, 3]]) {
    const hits = Object.keys(entry.shared).map(owner => [owner, [...value.matchAll(new RegExp(entry.shared[owner][clue], 'g'))].length]).filter(([, n]) => n);
    if (hits.length > 1) return null;
    if (hits[0]?.[1] >= needed) return hits[0][0];
  }
  return null;
}

function memoryFindings(entry, { config, home, now }) {
  const dir = expand(entry.dir, home), orphans = new Map(), rows = [];
  const ownerOf = file => memoryEntryOwner(entry, file, dir) ?? config.fallbackOwner;
  for (const found of checkMemoryIndex(dir, { now })) {
    const { code, line, file, message, otherFile } = found;
    let owner = ownerOf(file);
    // The index belongs to everybody who loads it, and a clash between two owners to neither.
    if (code === 'index-truncated' && entry.shared || otherFile && ownerOf(otherFile) !== owner) owner = config.fallbackOwner;
    if (code === 'unindexed-file') { orphans.set(owner, [...(orphans.get(owner) ?? []), file]); continue; }
    rows.push({ owner, code, subject: file, where: `${dir}/${line ? 'MEMORY.md' : file}${line ? `:${line}` : found.bodyLine ? `:${found.bodyLine}` : ''}`,
      reason: line && file !== 'MEMORY.md' ? `${file} — ${message}` : message,
      // Line numbers and counts move with unrelated edits; they do not make an item new.
      facts: code === 'index-truncated' ? '' : message.replace(/^line \d+/, '') });
  }
  for (const [owner, files] of orphans) rows.push({ owner, code: 'unindexed-file', subject: 'unindexed-files', where: path.join(dir, 'MEMORY.md'), members: files,
    text: names => `${names.length} notes are not linked from MEMORY.md, so sessions start without them: ${sample(names)}` });
  return rows;
}
const sample = names => names.slice(0, 3).join(', ') + (names.length > 3 ? ', …' : '');

// Only a wait condition can pass. A worker's failure text or a decision date is history.
export function passedBlockerDate(blocker, now) {
  if (!['external', 'resource', 'night-deferred', 'time'].includes(blocker?.type) || /^\s*(?:worker|thread)\b/i.test(blocker.target ?? '')) return null;
  const found = [...(blocker.target ?? '').matchAll(/(?<![\w:./-])(?:(20\d\d)-)?(\d\d?)-(\d\d?)(?![\w:/-]|\.\d)/g)]
    .filter(match => !/\b(?:since|decided|failed|merged|retired|from|on)\s+$/i.test(blocker.target.slice(0, match.index)))
    .map(match => nearestDay(match[1], match[2], match[3], now)).filter(Boolean).sort((a, b) => b.at - a.at)[0];
  // The day ends in the westernmost zone in use, eight hours after UTC midnight.
  return found && found.at + DAY + 8 * 3_600_000 <= now ? found.date : null;
}

function boardFindings(project, { shared, root, home, now, config, census, unverified }) {
  const { untouchedDays } = config.limits, file = boardFile(project, { shared, root });
  if (!fs.existsSync(file)) return [];
  const { board, archive } = readBoardSnapshot(project, { shared, root, withArchive: true });
  const aliases = readBoardAliases(shared), states = new Map(archive.map(row => [row.task?.id, 'archived']));
  for (const task of board.tasks) states.set(task.id, task.state);
  const rows = [], parked = [];
  for (const task of board.tasks) {
    if (task.aliasOf || closed.has(task.state)) continue;
    const touched = Math.max(timeOf(task.updatedAt), timeOf(task.orchestratorUpdatedAt), ...(task.auto?.workers ?? []).map(worker => timeOf(worker.eventAt)));
    const blocker = typedBlocker(task.blocker, { legacy: true });
    const add = (code, reason, facts) => rows.push({ owner: project, code, subject: task.id, where: file, reason: `${task.id} (${task.state}) — ${reason}`,
      facts: JSON.stringify([task.state, task.updatedAt, facts]) });
    if (task.state === 'running' && now - touched > RUNNING_GRACE_MS) {
      const status = workerStatus(census, task, project, aliases);
      if (status === 'absent') { add('running-no-worker', `no live worker; last change ${day(touched)}`); continue; }
      if (status === 'unknown') unverified.push(`${project}/${task.id}`);
      if (status === 'live') continue;
    }
    if (task.deadline && timeOf(task.deadline) < now) { add('deadline-passed', `deadline ${day(timeOf(task.deadline))} has passed`, task.deadline); continue; }
    const dep = blocker?.type === 'dep' && blocker.target !== 'owner-verify' ? boardTaskId(project, blocker.target, aliases) : null;
    const ended = dep && (states.has(dep) ? ['archived', ...closed].includes(states.get(dep)) && states.get(dep) : 'not on the board');
    if (ended) { add('blocker-passed', `waits for ${oneLine(dep, 60)}, which is ${ended}`, ended); continue; }
    const passed = passedBlockerDate(blocker, now);
    if (passed) { add('blocker-passed', `its blocker names ${passed}, which has passed`, passed); continue; }
    if (now - touched <= untouchedDays * DAY) continue;
    if (task.state === 'parked') parked.push({ id: task.id, touched });
    else add('untouched', `no change for ${days(now - touched)} days${blocker ? `; blocker type ${blocker.type}` : ''}`);
  }
  // Parked work waits on purpose: one line to look through, not one line each.
  if (parked.length) rows.push({ owner: project, code: 'untouched-parked', subject: 'parked-tasks', where: file,
    members: parked.sort((a, b) => a.touched - b.touched).map(row => row.id),
    text: ids => `${ids.length} parked tasks unchanged for over ${untouchedDays} days; oldest: ${sample(ids)}` });
  // Boards moved to one root. A copy left beside a ledger still looks current to whoever opens it.
  for (const ledger of config.owners[project].ledgers) {
    const copy = path.join(path.dirname(expand(ledger, home)), 'board.json');
    if (fs.existsSync(copy) && fs.realpathSync(copy) !== fs.realpathSync(file)) rows.push({ owner: project, code: 'old-board-copy', subject: 'old-board-copy',
      where: copy, reason: `old copy from ${day(fs.statSync(copy).mtimeMs)}; not the live board`, facts: '' });
  }
  return Object.assign(rows, { activity: board.tasks.map(task => timeOf(task.orchestratorUpdatedAt)) });
}

function ledgerFindings(project, activity, { config, home }) {
  const { ledgerMaxBytes, ledgerSilentDays } = config.limits;
  return config.owners[project].ledgers.flatMap((entry, i) => {
    const file = expand(entry, home), stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return [{ owner: project, code: 'ledger-silent', subject: path.basename(file), where: file, reason: 'configured ledger is missing', facts: 'missing' }];
    const rows = [], base = { owner: project, subject: path.basename(file), where: file };
    if (stat.size > ledgerMaxBytes) rows.push({ ...base, code: 'ledger-size', facts: 'size',
      reason: `${Math.round(stat.size / 1024)} KB, limit ${Math.round(ledgerMaxBytes / 1024)} KB; move old parts with ledger-archive.mjs` });
    // The first ledger is the project's own; later ones are reference lists without a daily rhythm.
    const later = activity.filter(at => at > stat.mtimeMs + ledgerSilentDays * DAY);
    if (i === 0 && later.length) rows.push({ ...base, code: 'ledger-silent', facts: String(stat.mtimeMs),
      reason: `last written ${day(stat.mtimeMs)}, but ${later.length} board tasks changed more than ${ledgerSilentDays} days later` });
    return rows;
  });
}

// Local evidence only: no hub probe and no reconciliation record.
async function passiveCensus(shared) {
  const [{ runningWorkers }, { addClaudeWorkers }] = await Promise.all([import('./running-workers.mjs'), import('./claude-workers.mjs')]);
  const profiles = readJson(process.env.CODEX_ACCOUNTS || path.join(shared, 'codex-accounts.json'), {});
  return addClaudeWorkers(await runningWorkers({ profiles, knownThread: async () => { throw Error('passive check: no hub probe'); } }));
}

const fingerprint = value => createHash('sha256').update(value).digest('hex').slice(0, 16);
const keyOf = row => `${row.code} ${path.dirname(row.where)}/${row.subject}`;

export async function scanState({ shared = sharedDir(), root = orchRoot(), home = os.homedir(), now = Date.now(), config = readHygieneConfig(), census } = {}) {
  const unverified = [], failed = [], rows = [];
  const attempt = (name, read) => { try { return read(); } catch (error) { failed.push(`${name}: ${error.code ?? 'unreadable'}`); return []; } };
  census ??= await passiveCensus(shared).catch(() => null);
  const options = { shared, root, home, now, config, census, unverified };
  for (const entry of config.memory) rows.push(...attempt(entry.dir, () => memoryFindings(entry, options)));
  for (const project of Object.keys(config.owners)) {
    const board = attempt(`${project} board`, () => boardFindings(project, options));
    rows.push(...board, ...attempt(`${project} ledger`, () => ledgerFindings(project, board.activity ?? [], options)));
  }
  const keeps = readJson(path.join(hygieneDir(shared), 'keep.json'), []).filter(row => Date.parse(row.until) > now);
  const shown = readJson(path.join(hygieneDir(shared), 'shown.json'), {});
  const owners = {};
  for (const project of Object.keys(config.owners)) {
    const kept = new Set(keeps.filter(row => row.project === project).map(row => row.item));
    const own = rows.filter(row => row.owner === project && !kept.has(row.subject)).flatMap(row => {
      if (!row.members) return [row];
      const members = row.members.filter(name => !kept.has(name));
      // The group repeats weekly. One more member does not make it a new item.
      return members.length ? [{ ...row, reason: row.text(members), facts: '' }] : [];
    }).map(({ text, members, facts, owner, ...row }) => ({ ...row, reason: oneLine(row.reason, 180), print: fingerprint(facts) }))
      .sort((a, b) => HARM[a.code] - HARM[b.code] || a.subject.localeCompare(b.subject));
    const due = own.filter(row => {
      const last = shown[project]?.[keyOf(row)];
      return !last || last.print !== row.print || now - last.at >= config.limits.repeatDays * DAY;
    });
    owners[project] = { found: own.length, waiting: due.length, items: due.slice(0, config.limits.itemsPerOwner) };
  }
  return { at: now, owners, unverified, failed };
}

export function hygieneMessage(project, { items, waiting }, { day: date, home = os.homedir(), notRead } = {}) {
  const files = [...new Set(items.map(row => path.dirname(row.where)))];
  const lines = items.map((row, i) => `${i + 1}) ${row.code} ${path.basename(row.where)}${files.length > 1 ? ` [${files.indexOf(path.dirname(row.where)) + 1}]` : ''}: ${row.reason}`);
  const unread = notRead ? `No worker read the state last night: ${oneLine(notRead, 160)}.` : '';
  if (unread && !items.length) return `${unread} The script found nothing for ${project}. The next night tries again; no reply.`;
  return `${unread ? `${unread} This is the script's list.\n` : ''}`
    + `State check ${date}, ${project}: ${items.length} of ${waiting} items, worst first. Fix them in your own state when it suits; no reply. `
    + `To silence one: scripts/state-hygiene.mjs keep FILE-OR-TASK --project ${project} --until DATE --reason "…"\n`
    + `${lines.join('\n')}\nDirectories: ${files.map((dir, i) => `[${i + 1}] ${dir.replace(home, '~')}`).join(' ')}`;
}

// Called on the session-health tick. The first tick after night mode with a live owner session queues one message: the
// list of the nightly reading, or the script's list when there is no reading. An owner never gets both.
export async function deliverStateHygiene({ sessions = [], now = Date.now(), shared = sharedDir(), config = readHygieneConfig(), deliver = deliverNightly, review, ...options } = {}) {
  if (isNightMode(now)) return [];
  const date = day(now), dir = hygieneDir(shared), dayFile = path.join(dir, `${date}.json`);
  const done = readJson(dayFile, { owners: {} });
  const todo = Object.entries(config.owners).flatMap(([project, { session }]) => {
    const live = sessions.filter(row => row.title === session);
    // Two sessions under one title: the owner is unknown, so wait for the next tick.
    return !done.owners[project] && live.length === 1 ? [{ project, session, owner: live[0].sessionId }] : [];
  });
  if (!todo.length) return [];
  if (!review) {
    // state-review.mjs imports this file.
    const { reviewForDelivery } = await import('./state-review.mjs');
    review = reviewForDelivery({ shared, now, config, home: options.home });
  }
  const sent = [];
  if (review.owners) {
    const { reviewMessage } = await import('./state-review.mjs');
    for (const { project, session, owner } of todo) {
      const items = review.owners[project] ?? [], outFile = review.file(project);
      if (items.length) {
        const receipt = await deliver({ messages: [{ owner, recipient: session, type: 'state-hygiene', text: reviewMessage(project, items, { date, file: outFile }) }], unresolved: [] }, { day: date, outFile });
        if (receipt.delivery !== 'sent') continue;
        sent.push(project);
      }
      done.owners[project] = { at: new Date(now).toISOString(), items: items.length, source: 'review' };
      atomicJson(dayFile, done);
    }
    return sent;
  }
  const report = await scanState({ shared, now, config, ...options });
  for (const { project, session, owner } of todo) {
    const own = report.owners[project];
    // An empty list needs no message, but the rules owner has to know that the reading failed.
    if (own.items.length || project === config.fallbackOwner) {
      const outFile = path.join(dir, `${date}.${project}.json`);
      atomicJson(outFile, own);
      const receipt = await deliver({ messages: [{ owner, recipient: session, type: 'state-hygiene', text: hygieneMessage(project, own, { day: date, home: options.home, notRead: review.reason }) }], unresolved: [] },
        { day: date, outFile });
      if (receipt.delivery !== 'sent') continue;
      const file = path.join(dir, 'shown.json'), shown = readJson(file, {});
      const recent = Object.entries(shown[project] ?? {}).filter(([, row]) => now - row.at < 30 * DAY);
      atomicJson(file, { ...shown, [project]: { ...Object.fromEntries(recent), ...Object.fromEntries(own.items.map(row => [keyOf(row), { print: row.print, at: now }])) } });
      sent.push(project);
    }
    done.owners[project] = { at: new Date(now).toISOString(), items: own.items.length, waiting: own.waiting, source: 'script', reason: review.reason };
    atomicJson(dayFile, { ...done, unverified: report.unverified, failed: report.failed });
  }
  return sent;
}

export function keepItem({ project, item, until, reason }, { shared = sharedDir(), now = Date.now(), config = readHygieneConfig() } = {}) {
  if (!config.owners[project]) throw Error(`unknown project; use one of ${Object.keys(config.owners).join(', ')}`);
  if (!item || !reason?.trim()) throw Error('keep needs an item and a reason');
  if (/^\d+\)?$/.test(item)) throw Error('keep needs the file name or task id, not the number in the list');
  if (!/^\d{4}-\d\d-\d\d$/.test(until ?? '') || !(Date.parse(until) > now)) throw Error('--until needs a future YYYY-MM-DD date');
  const file = path.join(hygieneDir(shared), 'keep.json'), row = { project, item, until, reason: oneLine(reason, 300), at: new Date(now).toISOString() };
  return withLock(file, () => {
    atomicJson(file, [...readJson(file, []).filter(old => Date.parse(old.until) > now && !(old.project === project && old.item === item)), row]);
    return row;
  }, { ownerPid: true });
}
