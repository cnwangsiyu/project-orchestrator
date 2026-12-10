import fs from 'node:fs';
import path from 'node:path';
import { logDeviceAppLoanReturn } from './device-app-history.mjs';
import { readProjectAliases } from '../lib/project-aliases.mjs';

export const defaultLoanDurationMs = 24 * 60 * 60 * 1000;

export const loanWindowInstant = value => typeof value === 'string'
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;

export function outstandingLoanMessage(device, bundle, row, request = {}) {
  const loan = row?.replacement?.borrowedLoan ?? row?.replacement;
  if (loan?.phase !== 'active' || !loan.owner || loan.owner === row.project) return null;
  const quote = value => /^[A-Za-z0-9._:/-]+$/.test(String(value)) ? String(value) : `'${String(value).replaceAll("'", "'\\''")}'`;
  const command = values => values.map(quote).join(' ');
  const borrower = command(['res', 'device-app', 'claim', '--device', device, '--bundle', bundle,
    '--by', request.by ?? '<lease-holder>', '--project', row.project, '--task', request.task ?? row.task,
    '--name', request.name ?? '<replacement-name>', '--version', request.version ?? '<version/build>',
    '--prepare-replacement', request.sha256 ?? '<SHA-256>', '--approved-card', '<approved-card>']);
  const reclaim = command(['res', 'device-app', 'claim', '--device', device, '--bundle', bundle,
    '--by', request.by ?? '<lease-holder>', '--project', loan.owner, '--task', '<reclaim-task>',
    '--name', loan.original?.name ?? loan.name, '--version', loan.original?.version ?? '<owner-version/build>',
    '--prepare-reclaim', loan.original?.sha256 ?? '<owner-SHA-256>', '--approved-card', '<owner-approved-card>',
    '--reason', 'Original owner reclaim after borrower release', '--owner-attests-release', row.project]);
  const settle = command(['res', 'device-app', 'loan-settle', '--device', device, '--bundle', bundle,
    '--project', loan.owner, '--reason', 'Borrowing task ended; metadata return only']);
  return `outstanding loan blocks this claim/replacement: slot=${device}/${bundle}, current borrower=${row.project}, original owner=${loan.owner}, loan task=${row.task}, owner task=${loan.task}, loan time=${loan.loanStartedAt ?? new Date(row.at * 1000).toISOString()}. Metadata-only return: ${settle}\nBorrower same-project replace (fill approval/artifact placeholders): ${borrower}\nOwner reclaim after borrower release: ${reclaim}`;
}

export const appProjectFields = ['project', 'owner', 'approvedBy', 'transferApprovedBy', 'borrower', 'ownerAttestsRelease', 'settledBy'];
export function appProjectView(row, resolve) {
  if (!row || typeof row !== 'object') return row;
  const view = { ...row };
  for (const field of appProjectFields) if (typeof view[field] === 'string') view[field] = resolve(view[field]);
  for (const field of ['replacement', 'reclaim', 'installProof', 'installedProof', 'borrowedLoan', 'returnedLoan']) if (view[field]) view[field] = appProjectView(view[field], resolve);
  return view;
}

// Keep provenance on return without giving the owner the borrower's approval.
export function returnedInstallProof(row, loan) {
  const proof = loan.launchOnly ? loan.installedProof : row.installProof;
  if (!row.reclaim && !row.iosInstallPending && proof?.schema === 1 && proof.project === row.project
    && (loan.launchOnly || proof.task === row.task)
    && proof.identity?.name === row.name && proof.identity.version === row.version) return { installProof: proof };
  return {};
}

export function deviceAppState(root, fail) {
  const statePath = path.join(path.resolve(root), 'device-apps.json');
  const lockPath = `${statePath}.lock`;
  const { resolve } = readProjectAliases(root);
  let locked = false;

  function loadState() {
    try {
      const value = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (value?.schema !== 1 || typeof value.devices !== 'object' || !value.devices || Array.isArray(value.devices)) throw Error('schema');
      return value;
    } catch (error) {
      if (error.code === 'ENOENT') return { schema: 1, devices: {} };
      fail('device-app registry is invalid; refusing to use it');
    }
  }

  function expiredLoans(state) {
    const expired = [];
    for (const [device, apps] of Object.entries(state.devices)) {
      for (const [bundle, row] of Object.entries(apps ?? {})) {
        const replacement = row?.replacement?.borrowedLoan ?? row?.replacement;
        const pending = replacement?.phase === 'pending' && replacement.project
          && resolve(replacement.project) !== resolve(row.project);
        const loan = pending ? { ...replacement, phase: 'active', owner: row.project, task: row.task,
          borrower: replacement.project, borrowerTask: replacement.task,
          original: { name: row.name, version: row.version } } : replacement;
        // Same-owner restore workflows retain their existing lifecycle.
        if (loan?.phase !== 'active' || !loan.owner || !pending && resolve(loan.owner) === resolve(row.project) || !Number.isFinite(row.at)) continue;
        const expiry = loan.loanWindowEndsAt ?? loan.loanExpiresAt;
        const end = expiry ? loanWindowInstant(expiry)
          : (Number.isFinite(loanWindowInstant(loan.loanStartedAt)) ? loanWindowInstant(loan.loanStartedAt) : row.at * 1000) + defaultLoanDurationMs;
        if (!Number.isFinite(end)) fail('device-app registry has an invalid loan expiry; refusing to use it');
        if (end <= Date.now()) expired.push({ device, bundle, row, loan, expiresAt: new Date(end).toISOString() });
      }
    }
    return expired;
  }

  function expire(state) {
    const loans = expiredLoans(state);
    if (!loans.length) return state;
    for (const { device, bundle, row, loan, expiresAt } of loans) {
      // Keep the installed identity accurate: returning ownership never installs or wipes an app.
      const { replacement, reclaim, installProof, unattendedInstallProof, ...installed } = row;
      state.devices[device][bundle] = { ...installed, project: loan.owner, task: loan.task ?? 'loan-return',
        at: Math.floor(Date.now() / 1000), returnedLoan: { owner: loan.owner, borrower: loan.borrower ?? row.project,
          borrowerTask: loan.borrowerTask ?? row.task, task: loan.task ?? 'loan-return', expiresAt, returnedAt: new Date().toISOString(),
          ...(loan.original && { original: loan.original }), ...(!loan.borrower && returnedInstallProof(row, loan)) } };
    }
    // Persist first; repeated reads must not return or log the same loan twice.
    writeState(state);
    for (const loan of loans) {
      try { logDeviceAppLoanReturn(root, loan.device, loan.bundle, loan.row, loan.loan, loan.expiresAt); }
      catch { console.error('res: expired loan returned, but loan history could not be recorded'); }
    }
    return state;
  }

  function readState() {
    const state = loadState();
    if (locked) return expire(state);
    if (!expiredLoans(state).length) return state;
    return withLock(() => expire(loadState()));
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
    locked = true;
    const release = () => { locked = false; fs.rmdirSync(lockPath); };
    // The CLI's validation can exit the process directly.
    process.once('exit', release);
    try { return fn(); } finally {
      process.removeListener('exit', release);
      release();
    }
  }

  function writeState(state) {
    const temporary = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, statePath);
  }

  return { readState, withLock, writeState };
}
