#!/usr/bin/env node
// Private storage helper for `res device-app`.  The public interface and lease
// check live in res; keeping JSON I/O here makes updates atomic and testable.
import fs from 'node:fs';
import path from 'node:path';
import { normalizeUrlScheme } from './device-url.mjs';
import { matchesInstallProof } from './device-install-proof.mjs';
import { logDeviceAppVersion } from './device-app-history.mjs';

const [action, root, ...args] = process.argv.slice(2);
const fail = (message, code = 1) => { console.error(`res: ${message}`); process.exit(code); };
const text = (value, label) => {
  if (typeof value !== 'string' || !value || value.length > 240 || /[\n\r\0]/.test(value)) fail(`invalid ${label}`);
  return value;
};
const deviceId = value => /^[A-Za-z0-9._-]{1,120}$/.test(value ?? '') ? value : fail('invalid device id');
const project = value => /^[A-Za-z0-9._-]{1,120}$/.test(value ?? '') ? value : fail('invalid project');
const bundle = value => /^[A-Za-z0-9._-]{1,255}$/.test(value ?? '') && value.includes('.') ? value : fail('invalid bundle id');
const statePath = path.join(path.resolve(root), 'device-apps.json');
const lockPath = `${statePath}.lock`;

function readState() {
  try {
    const value = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (value?.schema !== 1 || typeof value.devices !== 'object' || !value.devices || Array.isArray(value.devices)) throw Error('schema');
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return { schema: 1, devices: {} };
    fail('device-app registry is invalid; refusing to use it');
  }
}
function record(state, device, id) {
  const byDevice = state.devices[device];
  const value = byDevice?.[id];
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !project(value.project) || !text(value.name, 'stored app name') || !text(value.version, 'stored app version') || !text(value.task, 'stored task') || !Number.isFinite(value.at)) fail('device-app registry is invalid; refusing to use it');
  if (Object.hasOwn(value, 'urlSchemes') && (!Array.isArray(value.urlSchemes)
    || value.urlSchemes.some(scheme => normalizeUrlScheme(scheme) !== scheme || scheme === null))) {
    fail('device-app registry has invalid URL schemes; refusing to use it');
  }
  return value;
}
function withLock(fn) {
  const until = Date.now() + 3000;
  for (;;) {
    try { fs.mkdirSync(lockPath, { mode: 0o700 }); break; }
    catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= until) fail('device-app registry is busy; retry', 2);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  const release = () => fs.rmdirSync(lockPath);
  // Validation may exit the process directly; in that case `finally` does not run.
  process.once('exit', release);
  try { return fn(); } finally {
    process.removeListener('exit', release);
    release();
  }
}
function outputCheck(value, caller, expected) {
  if (!value) { console.log('UNREGISTERED'); process.exitCode = 5; return; }
  if (value.project === caller && (!expected || value.name === expected)) { console.log('OWNED-BY-YOU'); return; }
  console.log(`OWNED-BY-OTHER ${value.project} (${value.name} ${value.version})`);
  process.exitCode = 4;
}

if (action === 'check') {
  const [device, id, caller, expected = ''] = args;
  if (args.length < 3 || args.length > 4) fail('device-app check internal arguments invalid');
  outputCheck(record(readState(), deviceId(device), bundle(id)), project(caller), expected && text(expected, 'expected app name'));
} else if (action === 'list') {
  const [device] = args;
  if (args.length !== 1) fail('device-app list internal arguments invalid');
  const entries = readState().devices[deviceId(device)] ?? {};
  const rows = Object.entries(entries).map(([id, value]) => ({ bundle: bundle(id), ...record(readState(), device, id) }));
  console.log(JSON.stringify(rows.sort((a, b) => a.bundle.localeCompare(b.bundle))));
} else if (action === 'check-finish') {
  const [device, id, leaseProject, leaseTask] = args;
  const old = record(readState(), deviceId(device), bundle(id));
  const loan = old?.replacement;
  const current = loan?.phase === 'pending' ? loan : old;
  if (!loan || !(current.project === leaseProject && current.task === leaseTask
    || old.reclaim?.project === leaseProject && old.reclaim.task === leaseTask && loan.owner === leaseProject)) {
    fail('replacement does not belong to the lease project/task');
  }
} else if (action === 'bind-install-proof' || action === 'prepare-reclaim') {
  const [deviceValue, idValue, expectedValue, detailValue] = args;
  if (args.length !== 4) fail('device-app proof/reclaim arguments invalid');
  const device = deviceId(deviceValue), id = bundle(idValue);
  const expected = JSON.parse(expectedValue), detail = JSON.parse(detailValue);
  withLock(() => {
    const state = readState(), old = record(state, device, id);
    if (!old || JSON.stringify(old) !== JSON.stringify(expected)) fail('device-app registry changed before proof/reclaim binding');
    if (action === 'bind-install-proof') {
      if (detail.project !== old.project || detail.task !== old.task || detail.identity?.bundle !== id
        || detail.identity.name !== old.name || detail.identity.version !== old.version
        || !matchesInstallProof(detail, detail.identity)) fail('invalid install proof');
      old.installProof = detail;
    } else {
      if (old.replacement?.phase !== 'active' || old.replacement.owner !== detail.project
        || old.project !== detail.borrower || old.task !== detail.borrowerTask || old.reclaim) fail('invalid owner reclaim');
      old.reclaim = detail;
    }
    writeState(state);
  });
} else if (action === 'prepare-self') {
  const [deviceValue, idValue, expectedValue, loanValue] = args;
  if (args.length !== 4) fail('device-app preparation arguments invalid');
  const device = deviceId(deviceValue), id = bundle(idValue);
  const expected = JSON.parse(expectedValue), loan = JSON.parse(loanValue);
  withLock(() => {
    const state = readState(), old = record(state, device, id);
    if (!old || old.replacement || JSON.stringify(old) !== JSON.stringify(expected)
      || old.project !== loan.owner || old.project !== loan.project || old.task !== loan.task) {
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
  const expected = JSON.parse(expectedValue);
  withLock(() => {
    const state = readState(), old = record(state, device, id);
    const loan = old?.replacement;
    if (loan?.phase !== 'pending' || !loan.approvedCard || !loan.original
      || loan.owner !== old.project || loan.project !== old.project || loan.approvedBy !== old.project
      || loan.task !== old.task || JSON.stringify(old) !== JSON.stringify(expected)) {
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
    delete old.replacement;
    writeState(state);
  });
} else if (action === 'claim') {
  const [deviceValue, idValue, projectValue, nameValue, versionValue, taskValue, transferValue = '', reasonValue = '', prepareHash = '', finishValue = '', ...schemes] = args;
  if (args.length < 6 || schemes.length > 16) fail('device-app claim internal arguments invalid');
  const device = deviceId(deviceValue), id = bundle(idValue), caller = project(projectValue);
  const name = text(nameValue, 'app name'), version = text(versionValue, 'app version'), task = text(taskValue, 'task');
  const transfer = transferValue && text(transferValue, 'transfer approver');
  const reason = reasonValue && text(reasonValue, 'transfer reason');
  if ((transfer && !reason) || (!transfer && reason)) fail('transfer needs approver and reason');
  const urlSchemes = [...new Set(schemes.map(normalizeUrlScheme))];
  if (urlSchemes.includes(null) || (urlSchemes.length && (transfer || prepareHash || finishValue))) {
    fail('URL schemes must be valid and registered on an ordinary claim');
  }
  let conflict = null;
  withLock(() => {
    const state = readState(), old = record(state, device, id);
    let replacement;
    if (prepareHash) {
      if (!old || old.replacement || old.project !== transfer || old.project === caller
        || !/^[a-f0-9]{64}$/.test(prepareHash) || !reason) {
        fail('replacement preparation requires the current owner, recipient, reason and SHA-256');
      }
      replacement = { phase: 'pending', project: caller, task, name, version, sha256: prepareHash,
        approvedBy: transfer, reason };
    } else if (finishValue) {
      const { expected, previousName, reclaiming, approvedCard, sha256, original } = JSON.parse(finishValue);
      if (!old?.replacement || JSON.stringify(old) !== JSON.stringify(expected)) {
        fail('replacement registry changed before readback could be committed');
      }
      const loan = old.replacement;
      if (reclaiming) {
        if (loan.phase !== 'active' || loan.owner !== caller || old.reclaim?.project !== caller || old.reclaim.task !== task
          || old.reclaim.name !== name || old.reclaim.version !== version || old.reclaim.sha256 !== sha256
          || old.reclaim.approvedCard !== approvedCard) fail('owner reclaim readback does not match preparation');
      } else if (loan.phase === 'pending' && loan.project === caller && loan.task === task
        && loan.name === name && loan.version === version) {
        replacement = { phase: 'active', owner: old.project, task: old.task, name: text(previousName, 'previous display name'),
          approvedBy: loan.approvedBy, reason: loan.reason,
          ...(original && { original: loan.original ?? original }), ...(sha256 && { sha256 }),
          ...(loan.approvedCard && { approvedCard: loan.approvedCard, original: loan.original, sha256: loan.sha256 }),
          ...(approvedCard && { approvedCard, original: loan.original ?? original, sha256 }) };
      } else if (!(loan.phase === 'active' && loan.owner === caller && loan.task === task && loan.name === name
        && (!loan.approvedCard || loan.original.version === version))) {
        fail('replacement readback does not match the recorded transfer');
      }
    } else if (old?.replacement || (old && old.project !== caller && !transfer)) {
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
    if (!prepareHash) {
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

function writeState(state) {
  const temporary = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, statePath);
}
