import { readCardLog } from './card-log.mjs';

const rulesOwner = '9850afbb-edd7-492b-b885-913ccbf40020';
const scopeChange = 'scope change needs a new user card or the rules owner';
const idPattern = /^[A-Za-z0-9._-]{1,120}$/;
const bundlePattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,253}\.[A-Za-z0-9_-]+$/;
const shaPattern = /^[a-f0-9]{64}$/;
const textLine = value => typeof value === 'string' && value.length > 0 && !/[\r\n\0\t]/.test(value);
const matches = pattern => value => typeof value === 'string' && pattern.test(value);
const list = value => Array.isArray(value) ? value : [value];

function scopeFields(row) {
  const scope = {};
  for (const [field, names, valid] of [
    ['devices', ['devices'], value => Array.isArray(value) && value.length && value.every(matches(idPattern))],
    ['bundle', ['deviceTestPackage'], matches(bundlePattern)],
    ['urls', ['deviceTestReadOnlyUrl'], value => list(value).every(textLine)],
    ['keys', ['deviceTestKeys'], value => Array.isArray(value) && value.every(key => ['HOME', 'POWER', 'BACK'].includes(key))],
    ['testShas', ['testArtifactSha256', 'testApkSha256'], value => list(value).every(matches(shaPattern))],
    ['restoreShas', ['restoreArtifactSha256', 'restoreApkSha256'], value => list(value).every(matches(shaPattern))],
  ]) {
    const present = names.filter(name => Object.hasOwn(row, name));
    if (!present.length) continue;
    if (present.length > 1 || !valid(row[present[0]])) return null;
    const value = row[present[0]];
    scope[field] = field === 'bundle' ? value : list(value);
  }
  return scope;
}

function mergeScope(base, change) {
  const { bundle = base.bundle, devices = base.devices } = change;
  const expandsTarget = base.bundle && bundle !== base.bundle
    || base.devices && devices.some(device => !base.devices.includes(device));
  // A newly named target does not inherit pins, URLs or keys from another target.
  return { ...(expandsTarget ? {} : base), devices, bundle, ...change };
}

// Board display and reminder readers can fold the raw log. Authorization callers
// get only checked decisions; no raw scope event is a grant on its own.
export async function readCardApproval(data, { cardId, project, device, bundle }) {
  const { cards } = await readCardLog(data);
  const card = cards.get(cardId);
  const asked = card?.asked?.row, answer = card?.latest?.row;
  if (!asked || answer?.event !== 'answered' || answer.approved === false || asked.project !== project
    || (answer.project !== undefined && answer.project !== project) || card.asked.index >= card.latest.index) {
    return { error: 'approval card must be answered and belong to the lease project' };
  }
  const askScope = scopeFields(asked), answerScope = scopeFields(answer);
  if (!askScope || !answerScope) return { error: 'approval card contains invalid device test scope' };
  const base = mergeScope(askScope, answerScope);
  const trusted = [base], ignored = [];
  for (const row of card.scopes ?? []) {
    if (row.project !== project || !textLine(asked.title) || row.scopeSource !== asked.title) continue;
    const change = scopeFields(row);
    if (!change) continue;
    (row.by === rulesOwner ? trusted : ignored).push(mergeScope(base, change));
  }
  const target = scope => scope.bundle === bundle && scope.devices?.includes(device);
  const targets = trusted.filter(target), ignoredTargets = ignored.filter(target);
  const isPinned = scope => scope.testShas !== undefined || scope.restoreShas !== undefined;
  const requiresInstalledSha = targets.some(isPinned);
  return {
    requiresInstalledSha,
    refusal(request = {}) {
      const { url, key, testSha256, restoreSha256, installedSha256, allowInstalledRestore } = request;
      const matchesUrl = scope => url === undefined || scope.urls?.includes(url);
      const matchesKey = scope => key === undefined || scope.keys?.includes(key);
      const hasSha = (shas, sha) => shaPattern.test(sha ?? '') && shas?.includes(sha);
      const matchesShas = (scope, pinned) =>
        (!Object.hasOwn(request, 'testSha256') || hasSha(scope.testShas, testSha256))
        && (!Object.hasOwn(request, 'restoreSha256') || hasSha(scope.restoreShas, restoreSha256))
        && (!Object.hasOwn(request, 'installedSha256') || !pinned || hasSha(scope.testShas, installedSha256)
          || allowInstalledRestore && hasSha(scope.restoreShas, installedSha256));
      const withUrl = targets.filter(matchesUrl), withKey = withUrl.filter(matchesKey);
      if (withKey.some(scope => matchesShas(scope, requiresInstalledSha))) return null;
      if (ignoredTargets.some(scope => matchesUrl(scope) && matchesKey(scope)
        && matchesShas(scope, requiresInstalledSha || isPinned(scope)))) return scopeChange;
      if (!targets.length) return 'approval card must identify the exact device and package';
      if (!withUrl.length) return 'URL must match the read-only navigation URL recorded on the approval card';
      if (!withKey.length) return 'keyevent requires HOME, POWER or BACK explicitly listed on the approval card';
      return 'artifact SHA-256 is not approved or could not be verified for this device and package';
    },
  };
}
