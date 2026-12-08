import fs from 'node:fs';
import path from 'node:path';

export const loanWindowInstant = value => typeof value === 'string'
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;

export const appProjectFields = ['project', 'owner', 'approvedBy', 'transferApprovedBy', 'borrower', 'ownerAttestsRelease'];
export function appProjectView(row, resolve) {
  if (!row || typeof row !== 'object') return row;
  const view = { ...row };
  for (const field of appProjectFields) if (typeof view[field] === 'string') view[field] = resolve(view[field]);
  for (const field of ['replacement', 'reclaim', 'installProof']) if (view[field]) view[field] = appProjectView(view[field], resolve);
  return view;
}

export function deviceAppState(root, fail) {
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
