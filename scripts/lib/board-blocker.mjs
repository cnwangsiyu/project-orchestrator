const id = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const requiresBlocker = state => ['blocked', 'review', 'parked'].includes(state);
export const BLOCKER_FORMS = 'dep:<task-id>, external:<reason>, user:<decision>, resource:<resource or wait condition>, night-deferred:<must-ask item>';

export function typedBlocker(value, { legacy = false } = {}) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (legacy && text === 'user') return { type: 'user' };
  const [, type, raw] = /^(dep|external|user|resource|night-deferred|device|time):(.+)$/.exec(text) ?? [];
  const target = raw?.trim();
  if (!target || !legacy && ['time', 'device'].includes(type)) return null;
  if (type === 'time' && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(target) || !Number.isFinite(Date.parse(target)))) return null;
  if (['device', 'dep'].includes(type) && !id.test(target)) return null;
  return { type, target };
}

export const invalidBoardBlocker = task => requiresBlocker(task.state) && !typedBlocker(task.blocker);
export function validateBoardBlocker(project, task) {
  if (invalidBoardBlocker(task)) throw Error(`${task.id} (${task.state}) requires a typed blocker: ${BLOCKER_FORMS}. Run board.mjs set ${task.id} --project ${project} --state ${task.state} --blocker "external:<reason>" (replace with the applicable form).`);
}

export const OWNER_VERIFY_BLOCKER = 'dep:owner-verify';
export const ownerVerifyBlocker = blocker => blocker?.type === 'dep' && blocker.target === 'owner-verify';

// Only explicit owner wording qualifies; e.g. "QA review" is an external wait.
export const ownerBoardBlocker = blocker => ownerVerifyBlocker(blocker) || blocker?.type === 'external' &&
  /^(?:(?:the\s+)?(?:owner|orchestrator)\b|(?:review(?: and disposition)?|disposition|landing)\s+(?:by\s+(?:the\s+)?(?:owner|orchestrator)|owner)\b)/i.test(blocker.target);

export const REVIEW_BLOCKER = 'external:owner review and disposition';
export const workerBlocker = state => state === 'review' ? REVIEW_BLOCKER : 'external:owner triage of worker result';
