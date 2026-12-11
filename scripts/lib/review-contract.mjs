import path from 'node:path';
import { createHash } from 'node:crypto';
import { readRegularFile } from './shared-file.mjs';
import { REVIEW_CATEGORIES, reviewEligibility, reviewScope } from './review-policy-data.mjs';
import { shellQuote } from './pipeline/presentation.mjs';

const lineText = line => line.trim().replace(/^(?:#{1,6}\s+|[-*]\s+)/, '').replaceAll('**', '').replaceAll('`', '');
const lines = text => (text ?? '').split(/\r?\n/).map(lineText);
const useful = value => value && !/^(?:\[|<|TBD\b|TODO\b|none\b|n\/a\b|not (?:run|applicable|available)\b)/i.test(value);
export const reviewField = (text, label) => {
  const prefix = `${label.toLowerCase()}:`;
  const found = lines(text).filter(line => line.toLowerCase().startsWith(prefix));
  return found.length === 1 ? found[0].slice(prefix.length).trim() : null;
};

// Recognize deliberate review instructions, not incidental mentions of reviewing
// code, a review policy, a prior review, or an implementation following one.
export function reviewBrief(text) {
  if (/^\s*<!-- brief-kind: review -->\s*$/m.test(text ?? '')) return true;
  const type = reviewField(text, 'Task type');
  if (/^(?:independent )?(?:code )?(?:review(?:-high)?|re-review|second[- ]opinion)$/i.test(type ?? '')) return true;
  return (text ?? '').split(/\r?\n/).some(raw => {
    const line = lineText(raw);
    return /^#\s/.test(raw) && !/\b(?:nightly|weekly|policy|retro|metrics)\b/i.test(line) && /(?:\b(?:independent|code|diff|branch|class [A-D]) review\b|\b(?:review|re-review|second opinion)(?:\s+(?:only|round\s+\d+|r\d+))?\s*$)/i.test(line)
      || /^(?:you are (?:the|an?) (?:independent )?reviewer\b|(?:act|work) as (?:the|an?) (?:independent )?(?:\w+ )?reviewer\b|(?:(?:please )?(?:independently )?(?:review|re-review)|perform (?:an? )?(?:independent |code )?review (?:of|on)) (?:only |the |this )?(?:(?:frozen |pinned )?(?:diff|patch|branch|commit|checkout|change|artifact|code|implementation)\b|[a-f\d]{7,40}\b))/i.test(line)
      || /^REVIEW-RESULT:\s*(?:blocking|none)$/i.test(line);
  });
}

export const readReviewReport = (taskDir, name = 'report.md') => {
  if (!taskDir) return '';
  try { return readRegularFile(path.join(taskDir, name)).toString('utf8'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
};

export function reviewTaskDirProblem(category, { cwd, taskDir, brief } = {}) {
  if (!REVIEW_CATEGORIES.includes(category) || cwd && taskDir && typeof brief === 'string') return null;
  const command = ['node', 'scripts/route.mjs', category, '--cwd', cwd || '<worktree>',
    '--task-dir', taskDir || '<task-directory>'].map(shellQuote).join(' ');
  return { code: 'REVIEW_TASK_DIR_REQUIRED', text: `Review routing requires --cwd and --task-dir, with brief.md in the task directory. Re-route with: ${command} [original review options]` };
}

export function reviewLaunchProblem(t, brief, report = '', { priorPasses = 0 } = {}) {
  const category = REVIEW_CATEGORIES.includes(t.category);
  if (!category && !(reviewBrief(brief) || parseReviewVerdict(report).declared)) return null;
  if (!category) return { code: 'REVIEW_CATEGORY_REQUIRED', text: 'Brief or report identifies independent review work; route it as review, review-high or second-opinion.' };
  if (typeof brief !== 'string') return reviewTaskDirProblem(t.category, { cwd: t.cwd, taskDir: t.taskDir, brief });
  const eligibility = reviewEligibility(t);
  if (eligibility) return eligibility;
  const statedScope = reviewField(brief, 'Review scope');
  if (statedScope && statedScope.toLowerCase() !== reviewScope(t).toLowerCase())
    return { code: 'REVIEW_SCOPE_MISMATCH', text: 'Review scope in brief.md must match the routed feature key.' };
  const artifact = t.artifactRevision ?? t.flags?.['artifact-ref'];
  if (!artifact || reviewField(brief, 'Accepted artifact') !== artifact || reviewField(brief, 'Acceptance') !== 'PASS'
    || !['Acceptance target', 'Acceptance steps', 'Acceptance evidence', 'Shipped path', 'Load path'].every(label => useful(reviewField(brief, label))))
    return { code: 'REVIEW_ACCEPTANCE_REQUIRED', text: 'Review only the build that passed on the real target: supply --artifact-ref and matching Accepted artifact, Acceptance: PASS, Acceptance target, Acceptance steps, Acceptance evidence, Shipped path and Load path in brief.md.' };
  if (priorPasses === 1 && !useful(reviewField(brief, 'Blocking findings to re-check')))
    return { code: 'REVIEW_RECHECK_SCOPE_REQUIRED', text: 'Second pass: name only the earlier blocking findings in Blocking findings to re-check.' };
  return null;
}

export const reviewBriefHash = text => createHash('sha256').update(text ?? '').digest('hex');

export function parseReviewVerdict(text = '') {
  const report = lines(text);
  const verdict = report.find((line, i) => (i === 0 || /^Verdict:/i.test(line)) && /^(?:Verdict:\s*)?(?:MERGE-WITH-NOTES|MERGE|BLOCK)$/i.test(line))
    ?.replace(/^Verdict:\s*/i, '').toUpperCase();
  const marker = report.includes('REVIEW-RESULT: blocking');
  const declared = Boolean(verdict || marker || report.includes('REVIEW-RESULT: none'));
  if (verdict !== 'BLOCK' && !marker) return { declared, verdict };
  const sections = [];
  let section;
  for (const raw of text.split(/\r?\n/)) {
    const line = lineText(raw);
    const finding = /^(?:\[)?(P[0-3]|SHOULD|NOTE|NIT)(?:\])?(?=[\s:.)–-]|$)/i.exec(line);
    if (finding || /^#{1,6}\s/.test(raw) || /^REVIEW-RESULT:/i.test(line)) {
      section = finding && /^P[01]$/i.test(finding[1]) ? [] : null;
      if (section) sections.push(section);
    } else section?.push(line);
  }
  const blocking = sections.some(section => ['Scenario', 'Evidence'].every(label => useful(reviewField(section.join('\n'), label))));
  return blocking ? { declared, verdict: 'BLOCK', blocking: true }
    : { declared, verdict: 'MERGE-WITH-NOTES', blocking: false, notice: 'Review BLOCK downgraded to MERGE-WITH-NOTES: no P0/P1 named both a shipped business scenario and evidence. Backlog the notes; do not re-review them.' };
}
