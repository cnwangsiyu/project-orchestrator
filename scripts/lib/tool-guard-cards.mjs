import path from 'node:path';
import { rulesShared } from './global-rules.mjs';
import { orchestrator } from './hook-context.mjs';
import { validRulesSession, readSeen } from './rules-delivery.mjs';
import { continuationProject, projectForTitle } from './continuation-context.mjs';
import { canonicalProject, validProjectSlug } from './project-aliases.mjs';
import { withLock, jsonLines, readText, appendLogLocked } from './task-storage.mjs';

export async function cardOwner(input) {
  if (!validRulesSession(input.session_id) || input.agent_id) return null;
  const seen = await readSeen();
  if (!await orchestrator(input, seen)) return null;
  return { project: () => {
    const name = continuationProject(input, seen);
    if (!validProjectSlug(name)) throw Error('unknown card project');
    // Board display names (e.g. VAK) and renamed state directories are distinct.
    return canonicalProject(projectForTitle(`${name} 主对话`, []) ?? name);
  } };
}
export function recordCard(input, project, now = new Date()) {
  const questions = input.tool_input.questions, id = input.tool_use_id;
  const answers = input.tool_response?.answers ?? input.tool_input.answers;
  if (typeof id !== 'string' || !/^[\w.-]{1,200}$/.test(id) || !answers || typeof answers !== 'object') return false;
  const selected = questions.map(q => answers[q.question]);
  if (selected.some(a => !(typeof a === 'string' && a.trim() || Array.isArray(a) && a.length && a.every(v => typeof v === 'string' && v.trim())))) return false;
  // Record selected labels, not free-form Other text (which may be private).
  const labels = selected.flatMap((answer, i) => {
    const choices = questions[i].options.map(o => o.label);
    const values = Array.isArray(answer) ? answer : choices.includes(answer) ? [answer] : questions[i].multiSelect ? answer.split(/,\s*/) : [answer];
    return values.map(v => choices.includes(v) ? v : 'Other');
  });
  const file = path.join(rulesShared(), 'board/cards.ndjson'), at = now.toISOString();
  const short = { 'video-agent': 'vak', 'webview-followup': 'webview', 'vesdk-mainline': 'webview', 'lynx-view': 'lynx', orchestrator: 'rules' }[project] ?? project;
  const prefix = `C-${at.slice(0, 10).replaceAll('-', '')}-${short}-`;
  return withLock(file, () => {
    const rows = jsonLines(readText(file));
    if (rows.some(r => r.toolUseId === id && r.event === 'answered')) return false;
    let n = 0;
    for (const row of rows) if (typeof row.id === 'string' && row.id.startsWith(prefix)) {
      const serial = Number(row.id.slice(prefix.length)); if (Number.isSafeInteger(serial)) n = Math.max(n, serial);
    }
    const common = { at, project, id: prefix + (n + 1), toolUseId: id };
    const first = questions[0], defaultAt = first.question.match(/\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)\b/)?.[0];
    appendLogLocked(file, [{ ...common, event: 'asked', title: first.question, default: first.options[0].label,
      ...(defaultAt && Number.isFinite(Date.parse(defaultAt)) && { defaultAt: new Date(defaultAt).toISOString() }) },
    { ...common, event: 'answered', answer: labels.join('; ') }]);
    return true;
  }, { timeoutMs: 200, retryMs: 5 });
}
