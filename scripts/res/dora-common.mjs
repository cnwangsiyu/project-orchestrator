import { spawn } from 'node:child_process';

export const epoch = value => Number.isSafeInteger(value) && value > 0 ? value * 1000 : NaN;

export class DoraError extends Error {}
export const need = (condition, message) => { if (!condition) throw new DoraError(message); };
export const safeMessage = error => error instanceof DoraError ? error.message : 'Dora operation could not be verified';

export function command(exe, args, label, { env, timeout = 15_000, captureStderr = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [], stderr = [];
    let size = 0, failure;
    const stop = (message, code) => {
      failure ??= Object.assign(new DoraError(message), { code });
      if (child.pid && child.exitCode === null && !child.signalCode) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already gone. */ }
      }
    };
    const timer = setTimeout(() => stop(`${label}: timed out`, 'TIMEOUT'), timeout);
    const collect = chunks => chunk => {
      size += chunk.length;
      if (size > 24 * 1024 * 1024) stop(`${label}: output limit`);
      else chunks.push(chunk);
    };
    child.stdout.on('data', collect(stdout));
    if (captureStderr) child.stderr.on('data', collect(stderr));
    else child.stderr.resume();
    child.on('error', error => stop(`${label}: ${error.code === 'ENOENT' ? 'tool missing' : 'failed to start'}`));
    child.on('close', code => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else resolve({ code, output: Buffer.concat(stdout), ...(captureStderr && { stderr: Buffer.concat(stderr) }) });
    });
  });
}

export async function checked(exe, args, label, opts) {
  const { code, output } = await command(exe, args, label, opts);
  need(code === 0, `${label}: command failed`);
  return output;
}

export async function dora(verb, ...args) {
  const { code, output } = await command('bytedcli', ['--no-auto-upgrade', '--json', '--http-retry-count', '0',
    '--http-timeout-ms', '10000', 'dora', 'device', verb, ...args], `Dora ${verb}`);
  let envelope;
  try { envelope = JSON.parse(output); } catch { throw new DoraError(`Dora ${verb}: no structured result`); }
  need(!envelope?.error?.auth_command, `Dora ${verb}: authentication required`);
  need(code === 0 && envelope?.status === 'success' && envelope.data && typeof envelope.data === 'object', `Dora ${verb}: command failed`);
  return envelope.data;
}

export function detail(data, serial) {
  const info = data.device_info;
  need(info?.device?.serial === serial && Number.isInteger(info?.device_usage_session?.usage), 'Dora detail did not identify the device and usage');
  return { device: info.device, online: info.device_state?.state === 2, session: info.device_usage_session };
}

export async function findOccupied(call, serial) {
  for (let page = 1; page <= 10; page++) {
    const data = await call('list', '--scope', 'occupied', '--page', String(page), '--page-size', '24');
    const { devices, total, page_size: size } = data;
    need(Array.isArray(devices) && Number.isInteger(total) && total >= 0 && data.page === page
      && Number.isInteger(size) && size > 0 && devices.length === Math.min(size, Math.max(0, total - (page - 1) * size))
      && devices.every(row => typeof row?.serial === 'string'), 'Dora occupied list is incomplete');
    const rows = devices.filter(row => row.serial === serial);
    need(rows.length <= 1, 'Dora occupied list is ambiguous');
    if (rows.length) return rows[0];
    if (page * size >= total) return null;
  }
  throw new DoraError('Dora occupied list exceeded the readback limit');
}

export const matchGeneration = (device, row, sessionId) => device.session.session_id === sessionId
  && device.session.usage === 2 && row?.sessionUsage === 2 && !!device.session.occupier
  && row.sessionOccupier === device.session.occupier;
