import { readProjectAliases } from './project-aliases.mjs';
import { modelId } from './pipeline/common.mjs';
// Shared policy constants and classification. No quota or host-state reads.
export const REVIEW_CLASSES = ['A', 'B', 'C', 'D'];
export const REVIEW_CATEGORIES = ['review', 'review-high', 'second-opinion'];
export const mandatoryReview = t => REVIEW_CLASSES.includes(t.reviewClass ?? t.flags?.['review-class']);
export const requestedReview = t => t.userRequestedReview ?? t.flags?.['user-requested-review'];
export const reviewScope = t => t.reviewScope ?? t.flags?.['review-scope'];
export const validReviewScope = scope => typeof scope === 'string' && /^[a-z0-9][a-z0-9._/-]{0,127}$/i.test(scope) && !scope.includes('..');
export const validReviewRequest = ref => typeof ref === 'string' && /^[a-z0-9][^\s\u0000-\u001f\u007f]{0,255}$/i.test(ref);

export const projectReviewPolicy = (project, profiles = {}) => {
  const aliases = readProjectAliases();
  const entry = aliases.setting(profiles, project) ?? {}, base = profiles.default ?? { profile: 'standard', externalRelease: !aliases.same(project, 'video-agent') };
  const named = profiles.profiles?.[entry.profile ?? base.profile] ?? {};
  return { ...base, ...named, ...entry };
};

export function reviewEligibility(t) {
  if (!(mandatoryReview(t) && (t.reviewReason ?? t.flags?.['review-reason'])?.trim()) && !validReviewRequest(requestedReview(t)))
    return { code: 'REVIEW_INTENT_REQUIRED', text: 'Independent review requires --review-class A–D with --review-reason, or --user-requested-review REF citing an explicit request.' };
  if (!validReviewScope(reviewScope(t)))
    return { code: 'REVIEW_SCOPE_REQUIRED', text: 'Independent review requires --review-scope with the stable feature key, shared by fixes and renamed tasks.' };
  return null;
}

export function featureReviewPasses(rows, t, at = Infinity) {
  const aliases = readProjectAliases(), scope = reviewScope(t);
  if (!validReviewScope(scope)) return [];
  return rows.filter(row => row.t <= at && !row.blocked && !row.reviewResume && row.role !== 'second' && (row.reviewRun || REVIEW_CATEGORIES.includes(row.category))
    && typeof row.project === 'string' && aliases.same(row.project, t.project) && reviewScope(row)?.toLowerCase() === scope.toLowerCase());
}

export function reviewLaunchHistory(records) {
  const rejected = new Set(records.filter(row => row.kind === 'model-not-found' && row.routeId)
    .map(row => JSON.stringify([row.routeId, row.role ?? 'primary', row.account])));
  const routes = new Map(records.filter(row => row.kind === 'route' && row.routeId).map(row => [row.routeId, row]));
  return records.flatMap(row => {
    if (row.kind !== 'launch' || row.blocked || rejected.has(JSON.stringify([row.routeId, row.role ?? 'primary', row.account]))) return [];
    if (row.reviewRun) return [row];
    const routed = routes.get(row.routeId);
    if (routed?.reviewScope && REVIEW_CATEGORIES.includes(routed.category)) return [{ ...routed, ...row }];
    return [];
  });
}

// Only a checked scheduler cancellation/terminal handoff may keep a pass.
// A manual re-review (even under the same task name) still needs a new pass.
export function reviewRetrySource(t, history) {
  if (!t.autoRerouteDepth || !t.briefHash || t.briefHash === 'UNKNOWN') return null;
  const source = t.previousAttempts?.findLast(attempt => attempt.cancellationEvidenceId && (attempt.terminalHandoff ||
    attempt.rerouteReason === 'queue-too-slow' && attempt.state === 'cancelled-no-work' && attempt.usefulWork === false));
  const scope = reviewScope(t), aliases = readProjectAliases();
  if (!source?.actual || !validReviewScope(scope)) return null;
  return history.findLast(row => row.auditId && row.role === 'primary' && row.reviewRun && aliases.same(row.project, t.project)
    && row.reviewScope?.toLowerCase() === scope.toLowerCase() && row.name === (t.flags?.name ?? t.taskId)
    && row.reviewBriefHash === t.briefHash && row.account === source.actual.accountId && modelId(row.model) === modelId(source.actual.modelId)
    && row.effort === source.actual.effort) ?? null;
}

export function reviewRoundProblem(t, history, at) {
  if (reviewRetrySource(t, history)) return null;
  const passes = featureReviewPasses(history, t, at);
  if (passes.length < 2) return null;
  const ref = requestedReview(t);
  // A separately cited explicit user instruction permits one additional pass.
  if (validReviewRequest(ref) && !passes.some(row => requestedReview(row) === ref)) return null;
  return { code: 'REVIEW_ROUND_CAP', text: `Feature ${reviewScope(t)} has ${passes.length} review passes. Land or cut scope; only a fresh explicit user review request permits another pass.` };
}
export function reviewYield(values) {
  const flat=values.flatMap(v=>Array.isArray(v)?v.map(x=>typeof x==='string'?x:`${x?.severity??''} ${x?.priority??''}`):typeof v==='string'?[v]:[]);
  const explicit=flat.find(v=>v==='blocking'||v==='none');if(explicit)return explicit==='blocking'?'found-p0-p1':'none';
  if(flat.some(v=>/review:\s*blocking found/i.test(v))) return 'found-p0-p1';
  if(flat.some(v=>v==='none'||/review:\s*none/i.test(v))) return 'none';
  const text=flat.join('\n');
  if(/\b(?:no|zero|0)\s+(?:new\s+)?p0(?:\s*\/\s*|\s+(?:or|and)\s+)p1\b|\bno\s+(?:blocking|p0\s*\/\s*p1)\s+findings?\b/i.test(text))return 'none';
  return /\bP[01]\b/i.test(text)?'found-p0-p1':'UNKNOWN';
}
