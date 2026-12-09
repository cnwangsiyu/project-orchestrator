import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { cardProject } from './continuation-context.mjs';
import { readProjectAliases } from './project-aliases.mjs';
import { appendLogLocked, iso, jsonLines, oneLine, publicId, readText, sharedDir, timeOf, withLock } from './task-storage.mjs';
import { isNightMode, nightEndsAt } from './night-mode.mjs';

export const nightQueueFile = (shared = sharedDir()) => path.join(shared, 'board', 'night-queue.ndjson');
export const mustAskKinds = ['user-action', 'credentials', 'spend', 'irreversible-data', 'product-privacy', 'scope', 'prod-capability', 'physical-presence'];
const text = (value, field) => {
  const safe = oneLine(value, 500);
  if (!safe) throw Error(`${field} is required`);
  return safe;
};
function writeNightItem(project, task, fields, now, shared) {
  if (!isNightMode(now)) throw Error('night queue recording is only for decisions and deferrals made during night mode');
  publicId(project, 'project');
  if (task) publicId(task, 'task');
  const row = { id: randomUUID(), project: cardProject(project, readProjectAliases(shared)), task: task ?? null,
    at: iso(now), readyAt: iso(nightEndsAt(now)), ...fields };
  const file = nightQueueFile(shared);
  return withLock(file, () => {
    const prior = jsonLines(readText(file)).find(item => item.event === row.event && item.project === row.project && item.task === row.task
      && item.readyAt === row.readyAt && (row.event === 'night-deferred' ? item.kind === row.kind && item.title === row.title
        : item.what === row.what && item.why === row.why && item.undo === row.undo));
    if (prior) return prior;
    appendLogLocked(file, [row]);
    return row;
  });
}
export function deferNightItem({ project, task, kind, question }, now = Date.now(), shared = sharedDir()) {
  if (!mustAskKinds.includes(kind)) throw Error(`--kind must be one of ${mustAskKinds.join(', ')}`);
  const title = text(question, 'question');
  return writeNightItem(project, task, { event: 'night-deferred', kind, title, blocker: `night-deferred:${title}` }, now, shared);
}
export function recordNightDecision({ project, task, what, why, undo }, now = Date.now(), shared = sharedDir()) {
  return writeNightItem(project, task, { event: 'night-decision', what: text(what, 'what'), why: text(why, 'why'), undo: text(undo, 'undo') }, now, shared);
}
export function pendingNightItems(rows, cards, now) {
  const sent = new Set([...cards.values()].flatMap(state => state.sends.flatMap(send => send.row.nightItemIds ?? [])));
  return rows.filter(row => row.event === 'night-deferred' && timeOf(row.at) <= now && !sent.has(row.id));
}
export function morningBatch(project, rows, cards, now = Date.now(), aliases = readProjectAliases()) {
  if (isNightMode(now)) return null;
  const items = pendingNightItems(rows, cards, now).filter(row => aliases.same(row.project, cardProject(project, aliases)) && timeOf(row.readyAt) <= now);
  if (!items.length) return null;
  const id = createHash('sha256').update(items.map(row => row.id).sort().join('\n')).digest('hex').slice(0, 24);
  return { id, marker: `night-batch:${id}`, items };
}
export const nightBatchMarker = questions => questions?.flatMap(q => q.question?.match(/\bnight-batch:[a-f0-9]{24}\b/g) ?? [])[0];
export const readNightQueue = (shared = sharedDir()) => jsonLines(readText(nightQueueFile(shared)));
export const recentNightDecisions = (project, rows, now, aliases = readProjectAliases()) => rows.filter(row => row.event === 'night-decision'
  && aliases.same(row.project, cardProject(project, aliases)) && timeOf(row.at) <= now && timeOf(row.readyAt) > now - 24 * 3_600_000);
