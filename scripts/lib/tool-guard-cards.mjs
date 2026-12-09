import path from 'node:path';
import { rulesShared } from './global-rules.mjs';
import { orchestrator } from './hook-context.mjs';
import { validRulesSession, readSeen } from './rules-delivery.mjs';
import { continuationProject, cardProject } from './continuation-context.mjs';
import { validProjectSlug } from './project-aliases.mjs';
import { withLock, jsonLines, readText, appendLogLocked } from './task-storage.mjs';
import { foldCardLog } from '../board/card-log.mjs';
import { morningBatch, nightBatchMarker, readNightQueue } from './night-queue.mjs';

export { nightBatchMarker };
const cardFile = () => path.join(rulesShared(), 'board/cards.ndjson');
const batchFor = (project, rows, now) => morningBatch(project, readNightQueue(), foldCardLog(rows, +now), +now);
export function checkMorningCard(questions, project, now) {
  const batch = batchFor(project, jsonLines(readText(cardFile())), now);
  if (batch?.marker !== nightBatchMarker(questions)) return { action: 'block', rule: 'night-mode', kind: 'stale-batch',
    message: 'This morning card batch has changed or was already sent. Refresh it with user-queue.mjs morning; send only the pending combined batch.' };
}

export async function cardOwner(input) {
  if (!validRulesSession(input.session_id) || input.agent_id) return null;
  const seen = await readSeen().catch(() => ({}));
  if (!await orchestrator(input, seen)) return null;
  return { project: () => {
    const name = continuationProject(input, seen);
    if (!validProjectSlug(name)) throw Error('unknown card project');
    // Board display names (e.g. VAK) and renamed state directories are distinct.
    return cardProject(name);
  } };
}
export function recordCard(input, project, now = new Date()) {
  const questions = input.tool_input.questions, id = input.tool_use_id;
  const answers = input.tool_response?.answers ?? input.tool_input.answers, marker = nightBatchMarker(questions);
  if (typeof id !== 'string' || !/^[\w.-]{1,200}$/.test(id)) return false;
  const selected = answers && typeof answers === 'object' ? questions.map(q => answers[q.question]) : [];
  const answered = selected.length > 0 && selected.every(a => typeof a === 'string' && a.trim()
    || Array.isArray(a) && a.length && a.every(v => typeof v === 'string' && v.trim()));
  // The morning send is logged even when the card returned no answer.
  if (!answered && (!marker || !input.tool_response)) return false;
  // Record selected labels, not free-form Other text (which may be private).
  const labels = answered ? selected.flatMap((answer, i) => {
    const choices = questions[i].options.map(o => o.label);
    const values = Array.isArray(answer) ? answer : choices.includes(answer) ? [answer] : questions[i].multiSelect ? answer.split(/,\s*/) : [answer];
    return values.map(v => choices.includes(v) ? v : 'Other');
  }) : [];
  const file = cardFile(), at = now.toISOString();
  const short = { 'video-agent': 'vak', 'webview-followup': 'webview', 'vesdk-mainline': 'webview', 'lynx-view': 'lynx', orchestrator: 'rules' }[project] ?? project;
  const prefix = `C-${at.slice(0, 10).replaceAll('-', '')}-${short}-`;
  return withLock(file, () => {
    const rows = jsonLines(readText(file));
    if (rows.some(r => r.toolUseId === id && (r.event === 'answered' || r.nightBatch))) return false;
    const batch = marker && batchFor(project, rows, now);
    if (marker && batch?.marker !== marker) return false;
    let n = 0;
    for (const row of rows) if (typeof row.id === 'string' && row.id.startsWith(prefix)) {
      const serial = Number(row.id.slice(prefix.length)); if (Number.isSafeInteger(serial)) n = Math.max(n, serial);
    }
    const common = { at, project, id: prefix + (n + 1), toolUseId: id };
    const first = questions[0], defaultAt = first.question.match(/\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)\b/)?.[0];
    appendLogLocked(file, [{ ...common, event: 'asked', title: batch ? '夜间暂缓事项汇总' : first.question, default: first.options[0].label,
      ...(batch && { nightBatch: batch.id, nightItemIds: batch.items.map(item => item.id) }),
      ...(defaultAt && Number.isFinite(Date.parse(defaultAt)) && { defaultAt: new Date(defaultAt).toISOString() }) },
    ...(answered ? [{ ...common, event: 'answered', answer: labels.join('; ') }] : [])]);
    return true;
  }, { timeoutMs: 200, retryMs: 5 });
}
