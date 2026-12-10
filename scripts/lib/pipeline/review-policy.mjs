import { isReview, reason } from './common.mjs';
import { mandatoryReview, reviewEligibility, reviewRoundProblem } from '../review-policy-data.mjs';

export function reviewDecision(t, s) {
  if (!isReview(t)) return null;
  const problem = reviewEligibility(t) ?? reviewRoundProblem(t, s.reviewHistory ?? [], s.decisionAt);
  return problem ? reason('pReviewerSet', problem.code, problem.text, [t.project]) : null;
}
export function reviewAfterWrite(t) { return t.writes && !isReview(t) && mandatoryReview(t); }
