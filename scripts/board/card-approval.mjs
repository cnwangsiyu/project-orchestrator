import path from 'node:path';
import { readProjectAliases } from '../lib/project-aliases.mjs';
import { readCardLog } from './card-log.mjs';

const rulesOwner = '9850afbb-edd7-492b-b885-913ccbf40020';
const scopeChange = 'scope change needs a new user card or the rules owner';
const shaRefusal = 'SHA-256 is not approved or could not be verified for this device and package in a matching card scope';
const shaLabels = { testSha256: 'test artifact', installedSha256: 'installed artifact', restoreSha256: 'restore artifact' };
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

// The Dora-only marker waiver must be pinned in the actual rules-owner ask.
// Later scope events and generic artifact/restore pins cannot add this grant.
export async function readDoraAndroidMarkerCard(data, { cardId, project, task, device, bundle, sha256 }) {
  if (device !== 'dora-android' || !matches(idPattern)(cardId) || !matches(shaPattern)(sha256)) return false;
  const { same } = readProjectAliases(data ? path.dirname(data) : undefined);
  const { cards } = await readCardLog(data);
  const card = cards.get(cardId);
  const asked = card?.asked?.row, answer = card?.latest?.row;
  if (asked?.by !== rulesOwner || answer?.event !== 'answered' || answer.approved !== true
    || card.asked.index >= card.latest.index || !same(asked.project, project)
    || (asked.task !== undefined && asked.task !== task)
    || (answer.project !== undefined && !same(answer.project, project))) return false;
  const original = scopeFields(asked), changes = scopeFields(answer);
  if (!original?.devices?.includes(device) || original.bundle !== bundle || !list(asked.testApkSha256).includes(sha256) || !changes) return false;
  const effective = mergeScope(original, changes);
  return effective.devices?.includes(device) === true && effective.bundle === bundle && effective.testShas?.includes(sha256) === true;
}

// Board display and reminder readers can fold the raw log. Authorization callers
// get only checked decisions; no raw scope event is a grant on its own.
export async function readCardApproval(data, { cardId, project, device, bundle, ios = false, existingUninstallTask }) {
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
  const target = scope => scope.bundle === bundle && scope.devices?.includes(device);
  const firstAsked = card.sends[0].row;
  const scopeSource = firstAsked.title ?? firstAsked.question ?? cardId;
  const linked = row => textLine(scopeSource) && row.scopeSource === scopeSource;
  // The entire removal-only grant must be in one linked rules-owner row.
  const existingScopes = device === 's21' && !ios ? (card.scopes ?? []).filter(row => {
    if (row.by !== rulesOwner || !linked(row) || !same(row.project, project) || row.deviceUninstallExisting !== true
      || row.deviceUninstallUser !== 0 || row.deviceInstall !== false) return false;
    const scope = scopeFields(row);
    return scope && target(scope) && scope.transport === undefined && scope.uninstall === true;
  }) : [];
  if (existingUninstallTask !== undefined) {
    const inTask = row => row.task === undefined || row.task === existingUninstallTask;
    if (inTask(asked) && inTask(answer) && existingScopes.some(inTask)) return { existingUninstall: true };
    return { error: 'existing S21 removal requires a linked rules-owner scope with deviceUninstall:true, deviceUninstallUser:0, deviceUninstallExisting:true and deviceInstall:false for this package and lease task' };
  }
  if (existingScopes.length) return { error: 'this S21 card authorizes existing-package uninstall only' };
  const base = mergeScope(askScope, answerScope);
  const trusted = [base], ignored = [];
  let sourceMismatches = 0;
  for (const row of card.scopes ?? []) {
    // Removal-only rows must not grant launch, observation or install through
    // the general evaluator, even when they are otherwise valid target scopes.
    if (!same(row.project, project) || Object.hasOwn(row, 'deviceUninstallExisting') || row.deviceInstall === false) continue;
    const change = scopeFields(row);
    if (!change) continue;
    const scope = mergeScope(base, change);
    if (!linked(row)) {
      if (target(scope)) sourceMismatches++;
      continue;
    }
    (row.by === rulesOwner ? trusted : ignored).push(scope);
  }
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
      const withTransport = targets.filter(matchesTransport);
      // The installed build is evidence for a swap, not a grant of the new
      // build's permissions. Only the installed check can cross trusted rows.
      const replacement = Object.hasOwn(request, 'testSha256') && Object.hasOwn(request, 'installedSha256');
      const pinnedInstalled = (scope, allowRestore, allowAlternates) => hasSha(scope.testShas, 'installedSha256', allowAlternates)
        || allowRestore && hasSha(scope.restoreShas, 'installedSha256', allowAlternates);
      const replacementInstalled = allowAlternates => {
        // Prefer exact pins over IPA-to-app equivalence across rows.
        for (const alternates of allowAlternates ? [false, true] : [false]) {
          for (const scope of withTransport) {
            const evidence = pinnedInstalled(scope, true, alternates);
            if (evidence) return evidence;
          }
        }
        return false;
      };
      const installedEvidence = replacement && replacementInstalled(true);
      const matchShas = (scope, pinned, allowAlternates = true) => ({
        testSha256: !Object.hasOwn(request, 'testSha256') || hasSha(scope.testShas, 'testSha256', allowAlternates),
        restoreSha256: !Object.hasOwn(request, 'restoreSha256') || hasSha(scope.restoreShas, 'restoreSha256', allowAlternates),
        installedSha256: !Object.hasOwn(request, 'installedSha256') || (replacement
          ? allowAlternates ? installedEvidence : replacementInstalled(false)
          : !pinned || pinnedInstalled(scope, allowInstalledRestore, allowAlternates)),
      });
      const isAllowed = checked => Object.values(checked).every(Boolean);
      const withUrl = withTransport.filter(matchesUrl), withKey = withUrl.filter(matchesKey);
      const withSelector = withKey.filter(matchesSelector), withText = withSelector.filter(matchesText);
      const withField = withText.filter(matchesField), permitted = withField.filter(matchesSubmit);
      const recording = permitted.filter(matchesRecording);
      const eligible = recording.filter(scope => (!request.uninstall || scope.uninstall === true) && (!requireTestPin || scope.testShas?.length));
      const checkedScopes = eligible.map(scope => [scope, matchShas(scope, requiresInstalledSha)]);
      for (const [scope, checked] of checkedScopes) {
        if (!isAllowed(checked)) continue;
        const artifactEquivalence = Object.values(checked).filter(match => match !== true);
        const evidence = targets.filter(scope => !Object.hasOwn(request, 'installedSha256') || !requiresInstalledSha
          || hasSha(scope.testShas, 'installedSha256', true));
        const selectors = evidence.flatMap(scope => [...(scope.uiTargets ?? []), ...(scope.textField ? [scope.textField] : [])]);
        return { scope, selectors: [...new Set(selectors)], ...(artifactEquivalence.length && { artifactEquivalence }) };
      }
      if (ignoredTargets.some(scope => matchesTransport(scope) && matchesUrl(scope) && matchesKey(scope) && matchesSelector(scope) && matchesText(scope)
        && matchesField(scope) && matchesSubmit(scope) && matchesRecording(scope) && (!request.uninstall || scope.uninstall === true)
        && (!requireTestPin || scope.testShas?.length) && isAllowed(matchShas(scope, requiresInstalledSha || isPinned(scope), false)))) {
        return { error: scopeChange };
      }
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
      // Report the failed field(s) among the rows that got furthest, without
      // treating the fields that matched different rows as a valid grant.
      const failures = checkedScopes.map(([, checked]) => Object.keys(shaLabels).filter(name => !checked[name]));
      const fewest = Math.min(...failures.map(fields => fields.length));
      const failed = Object.keys(shaLabels).filter(name => failures.some(fields => fields.length === fewest && fields.includes(name)));
      const labels = failed.map(name => shaLabels[name]);
      return { error: `${labels.join(' and/or ')} ${shaRefusal}`, shaFailure: true };
  }

  function result({ shaFailure, ...decision }) {
    if (decision.error && sourceMismatches) {
      decision.error += `; ignored ${sourceMismatches} scope row(s) whose scopeSource does not exactly match the card's first asked title (or its fallback)`;
    }
    return decision;
  }

  return {
    requiresInstalledSha,
    s21FreshRequested: device === 's21' && (asked.deviceUninstall === true || answer.deviceUninstall === true
      || targets.some(scope => scope.uninstall === true)),
    s21FreshApkRefusal({ task, sha256 }) {
      // Later scope rows and generic/restore pins cannot add this grant.
      if (ios || device !== 's21' || asked.by !== rulesOwner || (asked.task !== undefined && asked.task !== task)
        || (answer.task !== undefined && answer.task !== task) || !target(askScope) || !target(base)
        || askScope.uninstall !== true || base.uninstall !== true || base.transport !== undefined) {
        return 'S21 fresh install and removal require an answered rules-owner card for this device, package and task with deviceUninstall:true';
      }
      if (!matches(shaPattern)(sha256) || !list(asked.testApkSha256).includes(sha256)
        || !base.testShas?.includes(sha256) || Object.hasOwn(answer, 'testArtifactSha256')) return shaRefusal;
      return null;
    },
    evaluate(request, { nonIpaField } = {}) { return result(evaluate(request, { field: nonIpaField })); },
    async evaluateIPA(request, field, verify) {
      // When a file is available, an unverified log row cannot override its measured digest.
      const decision = evaluate(request, { field });
      if (!ios || !(decision.shaFailure || decision.error === scopeChange) || !['testSha256', 'restoreSha256'].includes(field)
        || !matches(shaPattern)(request[field])) return result(decision);
      const appSha256 = await verify();
      return result(matches(shaPattern)(appSha256) ? evaluate(request, { field, appSha256 }) : decision);
    },
    refusal(request) { return this.evaluate(request).error ?? null; },
  };
}
