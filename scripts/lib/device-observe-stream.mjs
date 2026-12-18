import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fail } from './device-observe-common.mjs';
import { recordDeviceProcess } from './worker-process.mjs';

const supervisor = fileURLToPath(new URL('./device-observe-child.mjs', import.meta.url));

export function startStream(exe, args, { checkLease, fds = [], signal, timeout, graceful = true, env, onData } = {}) {
  const lease = checkLease?.();
  const child = spawn(process.execPath, [supervisor, String(fds.length), exe, ...args], {
    detached: true, stdio: ['pipe', 'pipe', 'pipe', ...fds], env: env && { ...process.env, ...env },
  });
  recordDeviceProcess(child, lease);
  let issue, graceTimer, stoppedAt, closed = false;
  const chunks = [];
  let bytes = 0;
  const kill = () => {
    if (!closed && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') issue ??= error; }
    }
  };
  const stop = () => {
    if (closed || stoppedAt !== undefined) return;
    stoppedAt = Date.now();
    if (graceful) {
      child.stdin.write('stop\n');
      graceTimer = setTimeout(kill, 5000);
    } else kill();
  };
  const cancel = () => signal.reason?.kind === 'CANCELLED' && graceful ? stop() : (issue ??= signal.reason, kill());
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const watcher = checkLease && setInterval(() => {
    try { checkLease(); } catch (error) { issue ??= error; kill(); }
  }, 2000);
  const timer = timeout && setTimeout(() => {
    issue ??= Object.assign(Error(`${exe} did not complete within its deadline`), { kind: 'TIMEOUT' });
    stop();
  }, timeout);
  const receive = channel => chunk => {
    try { onData?.(chunk, channel); }
    catch (error) { issue ??= error; kill(); }
    if (channel === 'stdout' && (bytes += chunk.length) <= 4 * 1024 * 1024) chunks.push(chunk);
  };
  child.stdout.on('data', receive('stdout'));
  child.stderr.on('data', receive('stderr'));
  child.stdin.on('error', () => {});
  const done = new Promise(resolve => {
    child.on('error', error => { issue ??= error; });
    child.on('close', (code, exitSignal) => {
      closed = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      clearInterval(watcher);
      signal?.removeEventListener('abort', cancel);
      resolve({ code, exitSignal, stoppedAt, issue, stdout: Buffer.concat(chunks), pid: child.pid });
    });
  });
  return { pid: child.pid, get closed() { return closed; }, stop, done };
}

export function streamOutput(result, label, allowed = [0]) {
  if (result.issue) throw result.issue;
  if (!allowed.includes(result.code) || result.exitSignal) {
    fail(result.code === 127 ? 'TOOL_MISSING' : 'BACKEND_FAILED', `${label} failed (${result.exitSignal || `exit ${result.code}`})`);
  }
  return result.stdout.toString();
}

export async function withSignals(fn) {
  const events = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const abort = new AbortController();
  const interrupt = () => abort.abort(Object.assign(Error('device operation interrupted'), { kind: 'CANCELLED' }));
  for (const event of events) process.on(event, interrupt);
  try { return await fn(abort.signal); }
  finally { for (const event of events) process.removeListener(event, interrupt); }
}
