#!/usr/bin/env node
// Private storage helper for `res device-app`.  The public interface and lease
// check live in res; keeping JSON I/O here makes updates atomic and testable.
import path from 'node:path';
import { readProjectAliases } from '../lib/project-aliases.mjs';
import { registeredAppNameMatches } from './device-app-names.mjs';
import { normalizeUrlScheme } from './device-url.mjs';
import { logDeviceAppVersion, logDeviceAppLoanSettlement, logDeviceAppLoanRefresh } from './device-app-history.mjs';
import { appProjectView, deviceAppState, loanWindowInstant, defaultLoanDurationMs, outstandingLoanMessage, returnedInstallProof } from './device-app-state.mjs';

const [action, root, ...args] = process.argv.slice(2);
const fail = (message, code = 1) => { console.error(`res: ${message}`); process.exit(code); };
if (!root) fail('device-app registry root required');
const { resolve } = readProjectAliases(root);
const view = row => appProjectView(row, resolve);
const { readState, withLock, writeState } = deviceAppState(root, fail);
const text = (value, label) => {
  if (typeof value !== 'string' || !value || value.length > 240 || /[\n\r\0]/.test(value)) fail(`invalid ${label}`);
  return value;
};
const deviceId = value => /^[A-Za-z0-9._-]{1,120}$/.test(value ?? '') ? value : fail('invalid device id');
const digest = value => /^[a-f0-9]{64}$/.test(value ?? '');
const ipaPath = value => typeof value === 'string' && path.isAbsolute(value) && path.extname(value) === '.ipa' && !/[\r\n\0]/.test(value);
const project = value => /^[A-Za-z0-9._-]{1,120}$/.test(value ?? '') ? resolve(value) : fail('invalid project');
const bundle = value => /^[A-Za-z0-9._-]{1,255}$/.test(value ?? '') && value.includes('.') ? value : fail('invalid bundle id');
function record(state, device, id) {
  const byDevice = state.devices[device];
  const value = byDevice?.[id];
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !project(value.project) || !text(value.name, 'stored app name') || !text(value.version, 'stored app version') || !text(value.task, 'stored task') || !Number.isFinite(value.at)) fail('device-app registry is invalid; refusing to use it');
  if (Object.hasOwn(value, 'urlSchemes') && (!Array.isArray(value.urlSchemes)
    || value.urlSchemes.some(scheme => normalizeUrlScheme(scheme) !== scheme || scheme === null))) {
    fail('device-app registry has invalid URL schemes; refusing to use it');
  }
  return view(value);
}
function outputCheck(device, id, value, caller, expected) {
  if (!value) { console.log('UNREGISTERED'); process.exitCode = 5; return; }
  if (value.project === caller && (!expected || registeredAppNameMatches(device, id, caller, value, expected))) { console.log('OWNED-BY-YOU'); return; }
  console.log(`OWNED-BY-OTHER ${value.project} (${value.name} ${value.version})`);
  process.exitCode = 4;
}

if (action === 'loan-settle') {
  const [deviceValue, idValue, callerValue, reasonValue] = args;
  if (args.length !== 4) fail('device-app loan settlement arguments invalid');
  const device = deviceId(deviceValue), id = bundle(idValue), caller = project(callerValue);
  const reason = text(reasonValue, 'settlement reason');
  if (reason.trim().length < 12) fail('loan settlement needs a reason of at least 12 characters');
  withLock(() => {
    const state = readState(), old = record(state, device, id), loan = old?.replacement?.borrowedLoan ?? old?.replacement;
    if (!loan && old?.returnedLoan?.expiresAt && old.project === old.returnedLoan.owner
      && [old.project, old.returnedLoan.borrower].includes(caller)) return;
    if (loan?.phase !== 'active' || !loan.owner || loan.owner === old.project) {
      fail('loan settlement requires an active cross-project loan');
    }
    if (caller !== old.project && caller !== loan.owner) {
      fail(`loan settlement requires current borrower ${old.project} or original owner ${loan.owner}`);
    }
    // Ownership returns; the installed name/version remain true. Never restore an app or carry its approval to the owner.
    const { replacement, reclaim, installProof, unattendedInstallProof, ...installed } = old;
    state.devices[device][id] = { ...installed, project: loan.owner, task: loan.task,
      at: Math.floor(Date.now() / 1000), returnedLoan: { owner: loan.owner, borrower: old.project,
        borrowerTask: old.task, task: loan.task, settledBy: caller, reason, returnedAt: new Date().toISOString(),
        ...(loan.original && { original: loan.original }), ...returnedInstallProof(old, loan) } };
    writeState(state);
    try { logDeviceAppLoanSettlement(root, device, id, caller, { ...old, replacement: loan }, reason); }
    catch { console.error('res: loan settled, but loan history could not be recorded'); }
  });
  console.log(`SETTLED ${device} ${id} (metadata only; no app actions)`);
} else if (action === 'check') {
  const [deviceValue, idValue, caller, expected = ''] = args;
  if (args.length < 3 || args.length > 4) fail('device-app check internal arguments invalid');
  const device = deviceId(deviceValue), id = bundle(idValue);
  outputCheck(device, id, record(readState(), device, id), project(caller), expected && text(expected, 'expected app name'));
} else if (action === 'list') {
  const [device] = args;
  if (args.length !== 1) fail('device-app list internal arguments invalid');
  const state = readState();
  const rows = Object.keys(state.devices[deviceId(device)] ?? {}).map(id => ({ bundle: bundle(id), ...record(state, device, id) }));
  console.log(JSON.stringify(rows.sort((a, b) => a.bundle.localeCompare(b.bundle))));
} else if (action === 'check-finish') {
  const [device, id, leaseProject, leaseTask] = args;
  const old = record(readState(), deviceId(device), bundle(id));
  const loan = old?.replacement;
  const current = loan?.phase === 'pending' ? loan : old;
  if (!loan || !(current.project === resolve(leaseProject) && current.task === leaseTask
    || old.reclaim?.project === resolve(leaseProject) && old.reclaim.task === leaseTask && loan.owner === resolve(leaseProject))) {
    fail('replacement does not belong to the lease project/task');
  }
} else if (action === 'prepare-self') {
  const [deviceValue, idValue, expectedValue, loanValue] = args;
  if (args.length !== 4) fail('device-app preparation arguments invalid');
  const device = deviceId(deviceValue), id = bundle(idValue);
  const expected = view(JSON.parse(expectedValue)), loan = view(JSON.parse(loanValue));
  withLock(() => {
    const state = readState(), old = record(state, device, id);
    const borrowed = old?.replacement?.phase === 'active' && old.replacement.owner !== old.project;
    if (!old || old.reclaim || old.replacement && !borrowed || JSON.stringify(old) !== JSON.stringify(view(expected))
      || old.project !== loan.owner || old.project !== loan.project || loan.approvedBy !== old.project || !loan.approvedCard
      || (borrowed ? JSON.stringify(loan.borrowedLoan) !== JSON.stringify(old.replacement) : old.task !== loan.task)) {
      fail('same-project replacement requires the unchanged owner project and task');
    }
    state.devices[device][id] = { ...old, replacement: loan };
    writeState(state);
  });
} else if (action === 'cancel-self' || action === 'restore-pending-self') {
  const restoring = action === 'restore-pending-self';
  const [deviceValue, idValue, expectedValue, name, version] = args;
  if (args.length !== (restoring ? 5 : 3)) fail('device-app pending replacement arguments invalid');
  const device = deviceId(deviceValue), id = bundle(idValue);
  const expected = view(JSON.parse(expectedValue));
  withLock(() => {
    const state = readState(), old = record(state, device, id);
    const loan = old?.replacement;
    if (loan?.phase !== 'pending' || !loan.approvedCard || !loan.original
      || loan.owner !== old.project || loan.project !== old.project || loan.approvedBy !== old.project
      || !loan.borrowedLoan && loan.task !== old.task || JSON.stringify(old) !== JSON.stringify(view(expected))) {
      fail('completion requires the unchanged same-project pending replacement');
    }
    if (restoring) {
      if (name !== loan.original.name || version !== loan.original.version) {
        fail('restore readback does not match the recorded original APK');
      }
      old.name = name;
      old.version = version;
      old.at = Math.floor(Date.now() / 1000);
    }
    if (loan.borrowedLoan) old.replacement = loan.borrowedLoan;
    else delete old.replacement;
    state.devices[device][id] = old;
    writeState(state);
  });
} else if (action === 'claim') {
  const [deviceValue, idValue, projectValue, nameValue, versionValue, taskValue, transferValue = '', reasonValue = '', prepareHash = '', finishValue = '', windowEnd = '', loanArtifact = '', swapPins = '', ...schemes] = args;
  if (args.length < 6 || schemes.length > 16) fail('device-app claim internal arguments invalid');
  const device = deviceId(deviceValue), id = bundle(idValue), caller = project(projectValue);
  const name = text(nameValue, 'app name'), version = text(versionValue, 'app version'), task = text(taskValue, 'task');
  const transfer = transferValue && project(text(transferValue, 'transfer approver'));
  const reason = reasonValue && text(reasonValue, 'transfer reason');
  if ((transfer && !reason) || (!transfer && reason)) fail('transfer needs approver and reason');
  if (windowEnd && (!prepareHash || !Number.isFinite(loanWindowInstant(windowEnd)))) fail('invalid prepared loan window end');
  const swaps = swapPins ? swapPins.split(',') : [];
  if (loanArtifact && (!prepareHash || !ipaPath(loanArtifact))
    || swaps.length && (!prepareHash || swaps.length > 16 || swaps.some(value => !digest(value)))) {
    fail('loan artifact must be an absolute IPA path and swap pins must be SHA-256 digests');
  }
  const urlSchemes = [...new Set(schemes.map(normalizeUrlScheme))];
  if (urlSchemes.includes(null) || (urlSchemes.length && (transfer || prepareHash || finishValue))) {
    fail('URL schemes must be valid and registered on an ordinary claim');
  }
  let conflict = null;
  withLock(() => {
    const state = readState(), old = record(state, device, id);
    let replacement;
    if (old?.s21FreshInstall) fail('remove the card-pinned S21 test install before changing its claim');
    if (prepareHash) {
      const outstanding = outstandingLoanMessage(device, id, old, { task, name, version, sha256: prepareHash });
      if (outstanding) fail(outstanding);
      if (!old) fail('replacement preparation requires a registered installed owner');
      if (old.project !== transfer) fail('replacement preparation approver does not match the registered owner');
      if (old.project === caller) fail('cross-project replacement preparation requires a different recipient project');
      if (!digest(prepareHash)) fail('replacement preparation needs a SHA-256 digest');
      if (old.reclaim) fail('replacement preparation cannot supersede a prepared reclaim');
      const pending = old.replacement;
      if (pending && pending.phase !== 'pending') fail('replacement preparation cannot supersede an active loan');
      if (pending && (pending.project !== caller || pending.task !== task || pending.approvedBy !== transfer)) {
        fail('pending replacement refresh requires the recorded recipient project/task and owner approver');
      }
      const proof = old.installProof ?? old.returnedLoan?.installProof;
      const original = pending?.original ?? (proof?.schema === 1 && digest(proof.sha256)
        && proof.identity?.bundle === id && proof.identity.name === old.name && proof.identity.version === old.version
        ? { name: old.name, version: old.version, sha256: proof.sha256, identity: proof.identity } : undefined);
      const loanWindowEndsAt = windowEnd ? new Date(windowEnd).toISOString() : pending?.loanWindowEndsAt;
      const loanExpiresAt = loanWindowEndsAt ?? pending?.loanExpiresAt ?? new Date(Date.now() + defaultLoanDurationMs).toISOString();
      replacement = { phase: 'pending', project: caller, task, name, version, sha256: prepareHash,
        approvedBy: transfer, reason, ...(loanArtifact && { artifact: loanArtifact }),
        ...(original && { original }),
        ...(swaps.length && { swapShas: [...new Set([prepareHash, ...swaps])] }),
        loanStartedAt: pending?.loanStartedAt ?? new Date().toISOString(), loanExpiresAt,
        ...(loanWindowEndsAt && { loanWindowEndsAt }) };
    } else if (finishValue) {
      const { expected, previousName, reclaiming, approvedCard, sha256, original, apkSigners, artifact, swapping } = JSON.parse(finishValue);
      if (!old?.replacement || old.replacement.launchOnly || JSON.stringify(old) !== JSON.stringify(view(expected))) {
        fail('replacement registry changed before readback could be committed');
      }
      const loan = old.replacement;
      if (artifact !== undefined && !ipaPath(artifact)) fail('invalid installed IPA path');
      if (reclaiming) {
        if (loan.phase !== 'active' || loan.owner !== caller || old.reclaim?.project !== caller || old.reclaim.task !== task
          || old.reclaim.name !== name || old.reclaim.version !== version || old.reclaim.sha256 !== sha256
          || old.reclaim.approvedCard !== approvedCard) fail('owner reclaim readback does not match preparation');
      } else if (loan.phase === 'pending' && loan.project === caller && loan.task === task
        && loan.name === name && loan.version === version) {
        if (loan.approvedCard && (approvedCard !== loan.approvedCard || sha256 !== loan.sha256)) {
          fail('replacement readback does not match the prepared card and artifact pin');
        }
        if ((artifact || loan.artifact || loan.swapShas) && (sha256 !== loan.sha256 || loan.artifact && artifact !== loan.artifact)) {
          fail('replacement readback does not match the prepared artifact pin');
        }
        replacement = { phase: 'active', owner: old.project, task: old.task, name: text(previousName, 'previous display name'),
          approvedBy: loan.approvedBy, reason: loan.reason,
          ...(loan.loanStartedAt && { loanStartedAt: loan.loanStartedAt }),
          ...(loan.loanExpiresAt && { loanExpiresAt: loan.loanExpiresAt }),
          ...(loan.loanWindowEndsAt && { loanWindowEndsAt: loan.loanWindowEndsAt }),
          ...(sha256 === loan.sha256 && Array.isArray(apkSigners) && apkSigners.length
            && apkSigners.every(signer => /^[a-f0-9]{64}$/.test(signer)) && { apkSigners }),
          ...(original && { original: loan.original ?? original }), ...(sha256 && { sha256 }),
          ...(loan.approvedCard && { approvedCard: loan.approvedCard, original: loan.original, sha256: loan.sha256 }),
          ...(approvedCard && { approvedCard, original: loan.original ?? original, sha256 }),
          ...(artifact && { artifact }), ...(!approvedCard && loan.swapShas && { swapShas: loan.swapShas }) };
        if (loan.borrowedLoan) {
          replacement = { ...loan.borrowedLoan, sha256: loan.sha256, approvedCard: loan.approvedCard,
            borrowerReplacedAt: new Date().toISOString(), ...(apkSigners && { apkSigners }),
            loanStartedAt: loan.borrowedLoan.loanStartedAt ?? new Date(old.at * 1000).toISOString(),
            loanExpiresAt: loan.borrowedLoan.loanExpiresAt ?? loan.borrowedLoan.loanWindowEndsAt
              ?? new Date(old.at * 1000 + defaultLoanDurationMs).toISOString() };
          if (artifact) replacement.artifact = artifact;
          else delete replacement.artifact;
          delete replacement.swapShas;
        }
      } else if (swapping) {
        if (loan.phase !== 'active' || old.project !== caller || old.task !== task || old.reclaim
          || loan.approvedCard || approvedCard || !loan.original || !digest(sha256) || !Array.isArray(loan.swapShas) || !loan.swapShas.includes(sha256)) {
          fail('swap readback does not match the recorded loan and pin');
        }
        replacement = { ...loan, sha256 };
        if (artifact) replacement.artifact = artifact;
        else delete replacement.artifact;
      } else if (!(loan.phase === 'active' && loan.owner === caller && loan.task === task && loan.name === name
        && (!loan.approvedCard || loan.original.version === version))) {
        fail('replacement readback does not match the recorded transfer');
      }
    } else if (old?.replacement || (old && old.project !== caller && !transfer)) {
      const outstanding = outstandingLoanMessage(device, id, old, { task, name, version });
      if (outstanding) fail(outstanding, 4);
      conflict = old;
      return;
    }
    state.devices[device] ??= {};
    state.devices[device][id] = prepareHash ? { ...old, replacement }
      : { project: caller, name, version, task, at: Math.floor(Date.now() / 1000),
        ...(!finishValue && !transfer && old?.project === caller && old.task === task && old.name === name
          && old.version === version && old.installProof && { installProof: old.installProof }),
        ...(urlSchemes.length && { urlSchemes }),
        ...(transfer ? { transferApprovedBy: transfer, transferReason: reason } : {}),
        ...(replacement && { replacement }) };
    writeState(state);
    if (prepareHash && old.replacement) {
      try { logDeviceAppLoanRefresh(root, device, id, old.replacement, replacement); }
      catch { console.error('res: replacement refreshed, but loan history could not be recorded'); }
    } else if (!prepareHash) {
      try { logDeviceAppVersion(root, device, id, caller, version); }
      catch { console.error('res: app claim saved, but version history could not be recorded'); }
    }
  });
  if (conflict) {
    console.error(`OWNED-BY-OTHER ${conflict.project} (${conflict.name} ${conflict.version})`);
    process.exit(4);
  }
  console.log(`${prepareHash ? 'PREPARED' : 'CLAIMED'} ${device} ${id}`);
} else {
  fail('unknown device-app action');
}
