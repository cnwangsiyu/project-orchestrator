import { REVIEW_CATEGORIES } from '../../lib/review-policy-data.mjs';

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

export function reviewArgs(args) {
  if (!args.some(arg => REVIEW_CATEGORIES.includes(arg))) return args;
  return [...args,
    ...(!args.includes('--review-class') && !args.includes('--user-requested-review') ? ['--user-requested-review', 'fixture:user-review'] : []),
    ...(!args.includes('--review-scope') ? ['--review-scope', fixtureScope] : []),
    ...(!args.includes('--artifact-ref') ? ['--artifact-ref', fixtureArtifact] : [])];
}

export const reviewFlags = (category, flags = {}) => REVIEW_CATEGORIES.includes(category)
  ? { 'review-scope': fixtureScope, ...(flags['review-class'] ? {} : { 'user-requested-review': 'fixture:user-review' }), ...flags }
  : flags;
