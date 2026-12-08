import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { processAlive, processIdentity, processIdentityActive } from './process-identity.mjs';

export function readRegularFile(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Expected a single-link regular file');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

// Publish a complete file without opening the destination for writing. Only
// clean up a temporary path after this process has successfully created it.
export function replaceRegularFile(file, data, { append = false, exclusive = false } = {}) {
  const dir = path.dirname(file);
  if (fs.realpathSync.native(dir) !== dir) throw Error('Output directory is not canonical');
  const prior = fs.lstatSync(file, { throwIfNoEntry: false });
  if (prior && (exclusive || !prior.isFile() || prior.nlink !== 1))
    throw Error('Output destination is already in use or is not a single-link regular file');
  const tmp = path.join(dir, `.${path.basename(file)}.${randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      if (append && prior) fs.writeFileSync(fd, readRegularFile(file));
      fs.writeFileSync(fd, data);
    } finally { fs.closeSync(fd); }
    // link publishes a new file without replacing an existing directory entry.
    if (exclusive) fs.linkSync(tmp, file);
    else { fs.renameSync(tmp, file); renamed = true; }
  } finally {
    if (!renamed) fs.unlinkSync(tmp);
  }
}

// mkdir serializes shared read-modify-write operations; recover locks left by a dead writer.
export const acquireLock = (file, { timeoutMs = 10000, retryMs = 100, ownerPid = false, createParent = true } = {}) => {
  const lock = `${file}.lock`, until = Date.now() + timeoutMs;
  if (createParent) fs.mkdirSync(path.dirname(file), { recursive: true });
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 30000) {
          let alive = false;
          if (ownerPid) {
            const saved = fs.readFileSync(path.join(lock, 'pid'), 'utf8');
            let identity; try { identity = JSON.parse(saved); } catch {}
            if (identity?.started) alive = processIdentityActive(identity);
            else if (Number.isSafeInteger(identity) && identity > 0) alive = processAlive(identity); // Legacy lock.
          }
          if (!alive) {
            if (ownerPid) fs.rmSync(path.join(lock, 'pid'), { force: true });
            fs.rmdirSync(lock); continue;
          }
        }
      } catch (error) {
        if (ownerPid && error.code === 'ENOENT') {
          try { if (Date.now() - fs.statSync(lock).mtimeMs > 30000) { fs.rmdirSync(lock); continue; } } catch {}
        }
      }
      if (Date.now() >= until) return null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(retryMs, until - Date.now()));
    }
  }
  if (ownerPid) {
    try { fs.writeFileSync(path.join(lock, 'pid'), JSON.stringify(processIdentity(process.pid) ?? process.pid)); }
    catch (error) { try { fs.rmdirSync(lock); } catch {} throw error; }
  }
  return () => { try { if (ownerPid) fs.unlinkSync(path.join(lock, 'pid')); fs.rmdirSync(lock); } catch {} };
};
export const withLock = (file, fn, options) => {
  const release = acquireLock(file, options);
  if (!release) throw new Error(`lock busy: ${file}.lock`);
  try { return fn(); } finally { release(); }
};

export const writeJson = (file, value, space) => {
  const tmp = `${file}.${process.pid}`;
  try { fs.writeFileSync(tmp, JSON.stringify(value, null, space)); fs.renameSync(tmp, file); }
  finally { try { fs.unlinkSync(tmp); } catch {} }
};
