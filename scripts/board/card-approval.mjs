import path from 'node:path';
import { readProjectAliases } from '../lib/project-aliases.mjs';
import { readCardLog } from './card-log.mjs';

const rulesOwner = '9850afbb-edd7-492b-b885-913ccbf40020';
const scopeChange = 'scope change needs a new user card or the rules owner';
const shaRefusal = 'artifact SHA-256 is not approved or could not be verified for this device and package';
const idPattern = /^[A-Za-z0-9._-]{1,120}$/;
const bundlePattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,253}\.[A-Za-z0-9_-]+$/;
const shaPattern = /^[a-f0-9]{64}$/;
const textLine = value => typeof value === 'string' && value.length > 0 && !/[\r\n\0\t]/.test(value);
const matches = pattern => value => typeof value === 'string' && pattern.test(value);
const alertKinds = new Set(['microphone', 'camera', 'photos', 'photos-full-access', 'local-network', 'notifications',
  'tracking', 'contacts', 'location', 'open-in', 'paste']);
const list = value => Array.isArray(value) ? value : [value];
export const parseUiSelector = value => {
  if (!textLine(value)) return false;
  const [selector, row, ...extra] = value.split('@row:');
  const match = /^(text|desc|id):(.+)$/u.exec(selector);
  return match && row !== '' && !extra.length ? [match[1], match[2], row ?? null] : null;
};

function scopeFields(row) {
  const scope = {};
  for (const [field, names, valid] of [
    ['devices', ['devices'], value => Array.isArray(value) && value.length && value.every(matches(idPattern))],
    ['bundle', ['deviceTestPackage'], matches(bundlePattern)],
    ['transport', ['deviceTestTransport'], value => value === 'dora-resign'],
    ['urls', ['deviceTestReadOnlyUrl'], value => list(value).every(textLine)],
    ['keys', ['deviceTestKeys'], value => Array.isArray(value) && value.every(key => ['HOME', 'POWER', 'BACK'].includes(key))],
    ['uiTargets', ['deviceTestUiTargets'], value => Array.isArray(value) && value.every(parseUiSelector)],
    ['textValues', ['deviceTestText'], value => Array.isArray(value) && value.every(item => textLine(item) && [...item].length <= 64)],
    ['textField', ['deviceTestTextField'], value => parseUiSelector(value)?.[0] === 'id'],
    ['uninstall', ['deviceUninstall'], value => typeof value === 'boolean'],
    ['submit', ['deviceTestSubmit'], value => typeof value === 'boolean'],
    ['doraRenew', ['deviceTestDoraRenew'], value => typeof value === 'boolean'],
    ['screenRecord', ['deviceTestScreenRecord'], value => typeof value === 'boolean'],
    ['screenRecordMaxSeconds', ['deviceTestScreenRecordMaxSeconds'], value => Number.isInteger(value) && value >= 1 && value <= 180],
    ['screenRecordKeepOnForegroundLost', ['deviceTestScreenRecordKeepOnForegroundLost'], value => typeof value === 'boolean'],
    ['testShas', ['testArtifactSha256', 'testApkSha256'], value => list(value).every(matches(shaPattern))],
    ['restoreShas', ['restoreArtifactSha256', 'restoreApkSha256'], value => list(value).every(matches(shaPattern))],
  ]) {
    const present = names.filter(name => Object.hasOwn(row, name));
    if (!present.length) continue;
    if (present.length > 1 || !valid(row[present[0]])) return null;
    const value = row[present[0]];
    scope[field] = ['bundle', 'transport', 'textField', 'uninstall', 'submit', 'doraRenew', 'screenRecord', 'screenRecordMaxSeconds', 'screenRecordKeepOnForegroundLost'].includes(field) ? value : list(value);
  }
  // Older cards used this field as an annotation. An unrecognized value
  // must not grant alerts (or inherit a grant), but must not invalidate pins
  // or other independently checked permissions on the same card.
  if (Object.hasOwn(row, 'deviceTestAlerts')) {
    const value = row.deviceTestAlerts;
    const valid = typeof value === 'boolean' || Array.isArray(value) && value.length > 0
      && value.every(kind => alertKinds.has(kind))
      && (!value.includes('photos-full-access') || value.includes('photos'));
    scope.alerts = valid ? value : false;
  }
  return scope;
}

function mergeScope(base, change) {
  const { bundle = base.bundle, devices = base.devices, transport = base.transport } = change;
  const expandsTarget = base.bundle && bundle !== base.bundle
    || transport !== base.transport
    || base.devices && devices.some(device => !base.devices.includes(device));
  // A newly named target does not inherit pins, URLs or keys from another target.
  return { ...(expandsTarget ? {} : base), devices, bundle, ...change };
}

// Board display and reminder readers can fold the raw log. Authorization callers
// get only checked decisions; no raw scope event is a grant on its own.
export async function readCardApproval(data, { cardId, project, device, bundle, ios = false }) {
  const { same } = readProjectAliases(data ? path.dirname(data) : undefined);
  const { cards } = await readCardLog(data);
  const card = cards.get(cardId);
  const asked = card?.asked?.row, answer = card?.latest?.row;
  if (!asked || answer?.event !== 'answered' || answer.approved !== true || !same(asked.project, project)
    || (answer.project !== undefined && !same(answer.project, project)) || card.asked.index >= card.latest.index) {
    return { error: 'approval card must be answered with approved:true and belong to the lease project' };
  }
  const askScope = scopeFields(asked), answerScope = scopeFields(answer);
  if (!askScope || !answerScope) return { error: 'approval card contains invalid device test scope' };
  const base = mergeScope(askScope, answerScope);
  const trusted = [base], ignored = [];
  const scopeSource = asked.title ?? asked.question ?? cardId;
  for (const row of card.scopes ?? []) {
    if (!same(row.project, project) || !textLine(scopeSource) || row.scopeSource !== scopeSource) continue;
    const change = scopeFields(row);
    if (!change) continue;
    (row.by === rulesOwner ? trusted : ignored).push(mergeScope(base, change));
  }
  const target = scope => scope.bundle === bundle && scope.devices?.includes(device);
  const targets = trusted.filter(target), ignoredTargets = ignored.filter(target);
  const isPinned = scope => scope.testShas !== undefined || scope.restoreShas !== undefined;
  const requiresInstalledSha = targets.some(isPinned);
  const supplements = new Map();
  if (ios) for (const row of card.artifactPinSupplements ?? []) {
    const appSha256 = row.appSha256 ?? row.appDigest, { ipaSha256, evidence } = row;
    if ((row.project !== undefined && !same(row.project, project)) || !textLine(evidence)
      || !matches(shaPattern)(ipaSha256) || !matches(shaPattern)(appSha256)
      || (row.appSha256 !== undefined && row.appSha256 !== appSha256)
      || (row.appDigest !== undefined && row.appDigest !== appSha256)
      || !targets.some(scope => scope.testShas?.includes(appSha256) || scope.restoreShas?.includes(appSha256))) continue;
    const prior = supplements.get(ipaSha256);
    if (!supplements.has(ipaSha256)) supplements.set(ipaSha256, { ipaSha256, appSha256, source: 'card-log', evidence });
    else if (prior?.appSha256 !== appSha256) supplements.set(ipaSha256, null);
  }

  function evaluate(request = {}, { field, appSha256 } = {}) {
      const matchesTransport = scope => scope.transport === request.transport;
      const { url, key, selector, text, submit, allowInstalledRestore, requireTestPin } = request;
      const matchesUrl = scope => url === undefined || scope.urls?.includes(url);
      const matchesKey = scope => key === undefined || scope.keys?.includes(key);
      const matchesSelector = scope => selector === undefined || scope.uiTargets?.includes(selector);
      const matchesField = scope => text === undefined || scope.textField !== undefined;
      const matchesSubmit = scope => !submit || scope.submit === true;
      const matchesRecording = scope => request.screenRecordSeconds === undefined || scope.screenRecord === true
        && Number.isInteger(request.screenRecordSeconds) && request.screenRecordSeconds >= 1
        && request.screenRecordSeconds <= Math.min(180, scope.screenRecordMaxSeconds ?? 180) && isPinned(scope);
      const matchesText = scope => text === undefined || scope.textValues?.includes(text);
      const hasSha = (shas, name, allowAlternates) => {
        const sha = request[name];
        if (!matches(shaPattern)(sha)) return false;
        if (shas?.includes(sha)) return true;
        if (!ios || !allowAlternates) return false;
        const installedAppSha = name === 'installedSha256' ? request.installedAppSha256
          : name === 'restoreSha256' ? request.restoreInstalledAppSha256 : undefined;
        const alternate = field === name
          ? { ipaSha256: sha, appSha256, source: 'verified-ipa' }
          : matches(shaPattern)(installedAppSha)
            ? { ipaSha256: sha, appSha256: installedAppSha, source: 'verified-install' }
            : supplements.get(sha);
        return !!alternate && !!shas?.includes(alternate.appSha256) && { field: name, ...alternate };
      };
      const matchShas = (scope, pinned, allowAlternates = true) => {
        if (requireTestPin && !scope.testShas?.length) return null;
        const checked = [
          !Object.hasOwn(request, 'testSha256') || hasSha(scope.testShas, 'testSha256', allowAlternates),
          !Object.hasOwn(request, 'restoreSha256') || hasSha(scope.restoreShas, 'restoreSha256', allowAlternates),
          !Object.hasOwn(request, 'installedSha256') || !pinned || hasSha(scope.testShas, 'installedSha256', allowAlternates)
            || allowInstalledRestore && hasSha(scope.restoreShas, 'installedSha256', allowAlternates),
        ];
        return checked.every(Boolean) ? checked.filter(match => match !== true) : null;
      };
      const withTransport = targets.filter(matchesTransport);
      const withUrl = withTransport.filter(matchesUrl), withKey = withUrl.filter(matchesKey);
      const withSelector = withKey.filter(matchesSelector), withText = withSelector.filter(matchesText);
      const withField = withText.filter(matchesField), permitted = withField.filter(matchesSubmit);
      const recording = permitted.filter(matchesRecording);
      for (const scope of recording) {
        if (request.uninstall && scope.uninstall !== true) continue;
        const artifactEquivalence = matchShas(scope, requiresInstalledSha);
        if (!artifactEquivalence) continue;
        const evidence = targets.filter(scope => !Object.hasOwn(request, 'installedSha256') || !requiresInstalledSha
          || hasSha(scope.testShas, 'installedSha256', true));
        const selectors = evidence.flatMap(scope => [...(scope.uiTargets ?? []), ...(scope.textField ? [scope.textField] : [])]);
        return { scope, selectors: [...new Set(selectors)], ...(artifactEquivalence.length && { artifactEquivalence }) };
      }
      if (ignoredTargets.some(scope => matchesTransport(scope) && matchesUrl(scope) && matchesKey(scope) && matchesSelector(scope) && matchesText(scope)
        && matchesField(scope) && matchesSubmit(scope) && matchesRecording(scope) && (!request.uninstall || scope.uninstall === true)
        && matchShas(scope, requiresInstalledSha || isPinned(scope), false))) return { error: scopeChange };
      if (!targets.length) return { error: 'approval card must identify the exact device and package' };
      if (request.uninstall && !recording.some(scope => scope.uninstall === true)) return { error: 'explicit deviceUninstall:true approval required' };
      if (!withTransport.length) return { error: 'approval card must name the exact device test transport' };
      if (!withUrl.length) return { error: 'URL must match the read-only navigation URL recorded on the approval card' };
      if (!withKey.length) return { error: 'keyevent requires HOME, POWER or BACK explicitly listed on the approval card' };
      if (!withSelector.length) return { error: 'UI selector must be explicitly listed on the approval card' };
      if (!withText.length) return { error: 'text value must be explicitly listed on the approval card' };
      if (!withField.length) return { error: 'text requires a field selector explicitly listed on the approval card' };
      if (!permitted.length) return { error: 'submit must be explicitly enabled on the approval card' };
      if (!recording.length) return { error: 'screenrecord requires deviceTestScreenRecord:true, an artifact SHA pin and seconds within the card cap (hard maximum 180)' };
      if (requireTestPin && !recording.some(scope => scope.testShas?.length)) {
        return { error: 'iOS tap and alert handling require a test artifact SHA-256 pin in the same card scope' };
      }
      return { error: shaRefusal };
  }

  return {
    requiresInstalledSha,
    evaluate(request, { nonIpaField } = {}) { return evaluate(request, { field: nonIpaField }); },
    async evaluateIPA(request, field, verify) {
      // When a file is available, an unverified log row cannot override its measured digest.
      const decision = evaluate(request, { field });
      if (!ios || ![shaRefusal, scopeChange].includes(decision.error) || !['testSha256', 'restoreSha256'].includes(field)
        || !matches(shaPattern)(request[field])) return decision;
      const appSha256 = await verify();
      return matches(shaPattern)(appSha256) ? evaluate(request, { field, appSha256 }) : decision;
    },
    refusal(request) { return this.evaluate(request).error ?? null; },
  };
}
