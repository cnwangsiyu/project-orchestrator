import { execFileSync } from 'node:child_process';

// `comm` deliberately omits arguments. We retain it solely to make PID reuse
// fail closed; callers may print only the PID and this basename.
const readProcessIdentity = (pid, exec) => {
  const line = String(exec('/bin/ps', ['-p', String(pid), '-o', 'stat=', '-o', 'lstart=', '-o', 'comm='], {
    encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
  })).trim().replace(/\s+/g, ' ');
  const match = /^(\S+) (\S+ \S+ \d+ [\d:]+ \d{4}) (.+)$/.exec(line);
  if (!match) throw Error('unrecognized ps process identity');
  // A zombie has exited and only awaits its parent's wait(); it is not a live owner of the PID.
  if (match[1].startsWith('Z')) return null;
  return { pid, started: match[2], name: match[3].split('/').at(-1).replace(/ <defunct>$/, '').slice(0, 120) };
};

const validPid = pid => Number.isSafeInteger(pid) && pid > 0;

export const processIdentity = (pid, { exec = execFileSync } = {}) => {
  if (!validPid(pid)) return null;
  try { return readProcessIdentity(pid, exec); } catch { return null; }
};

// A signal-zero probe succeeds for zombies, although they cannot finish a write.
export const processIsZombie = (pid, { exec = execFileSync } = {}) => {
  if (!validPid(pid)) return false;
  try { return readProcessIdentity(pid, exec) === null; } catch { return false; }
};

export const sameProcessIdentity = (record, probe = processIdentity) => {
  if (!record || !validPid(record.pid) || typeof record.started !== 'string' || typeof record.name !== 'string') return false;
  const current = probe(record.pid);
  return current !== null && current.started === record.started && current.name === record.name;
};

export const processAlive = (pid, kill = process.kill) => {
  try { kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

// Recovery may defer cleanup for an uncertain owner. This is not proof of
// identity and must not be used to authorize sending a signal to the PID.
export const processIdentityActive = (record, { exec = execFileSync, kill = process.kill } = {}) => {
  try { return sameProcessIdentity(record, pid => readProcessIdentity(pid, exec)); }
  catch { return processAlive(record.pid, kill); }
};
