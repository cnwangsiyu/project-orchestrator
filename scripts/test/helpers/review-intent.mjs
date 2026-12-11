import { REVIEW_CATEGORIES } from '../../lib/review-policy-data.mjs';
import fs from 'node:fs';
import path from 'node:path';

export const fixtureScope = 'fixture-feature';
export const fixtureArtifact = 'fixture-accepted-build';
export const fixtureReviewBrief = [
  `Review scope: ${fixtureScope}`,
  `Accepted artifact: ${fixtureArtifact}`,
  'Acceptance: PASS',
  'Acceptance target: fixture test runner',
  'Acceptance steps: Open checkout; verify the order total',
  'Acceptance evidence: fixture-test-result.json',
  'Shipped path: cart/checkout.ts',
  'Load path: fixture host loads checkout.ts',
  'Blocking findings to re-check: P1 total on reopening checkout',
].join('\n');

export function reviewArgs(args, directory) {
  if (!args.some(arg => REVIEW_CATEGORIES.includes(arg))) return args;
  // CLI ranking fixtures need a real brief; admission fixtures call the CLI
  // directly so omitted paths remain observable errors.
  if (directory) {
    const at = args.indexOf('--task-dir'), taskDir = at < 0 ? directory : args[at + 1];
    fs.mkdirSync(taskDir, { recursive: true });
    const brief = path.join(taskDir, 'brief.md');
    if (!fs.existsSync(brief)) fs.writeFileSync(brief, fixtureReviewBrief);
    args = [...args, ...(!args.includes('--cwd') ? ['--cwd', directory] : []),
      ...(at < 0 ? ['--task-dir', taskDir] : [])];
  }
  return [...args,
    ...(!args.includes('--review-class') && !args.includes('--user-requested-review') ? ['--user-requested-review', 'fixture:user-review'] : []),
    ...(!args.includes('--review-scope') ? ['--review-scope', fixtureScope] : []),
    ...(!args.includes('--artifact-ref') ? ['--artifact-ref', fixtureArtifact] : [])];
}

export const reviewFlags = (category, flags = {}) => REVIEW_CATEGORIES.includes(category)
  ? { 'review-scope': fixtureScope, ...(flags['review-class'] ? {} : { 'user-requested-review': 'fixture:user-review' }), ...flags }
  : flags;
