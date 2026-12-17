import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export const epoch = value => Number.isSafeInteger(value) && value > 0 ? value * 1000 : NaN;

export class DoraError extends Error {}
export const need = (condition, message) => { if (!condition) throw new DoraError(message); };
export const safeMessage = error => error instanceof DoraError ? error.message : 'Dora operation could not be verified';

export function command(exe, args, label, { env, timeout = 15_000, captureStderr = false, input, timeoutEvidence, onOutput, signal, onExit, discardStdout = false, continuousStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env, detached: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (input !== undefined) {
      child.stdin.on('error', () => {}); // The command may reject before reading stdin.
      child.stdin.end(input);
    }
    const stdout = [], stderr = [];
    let size = 0, failure;
    const stop = (message, code) => {
      failure ??= Object.assign(new DoraError(message), { code });
      if (child.pid && child.exitCode === null && !child.signalCode) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already gone. */ }
      }
    };
    const timer = setTimeout(() => stop(`${label}: timed out`, 'TIMEOUT'), timeout);
    const collect = (stream, chunks) => chunk => {
      if (!(stream === 'stdout' && discardStdout && continuousStdout)) size += chunk.length;
      if (size > 24 * 1024 * 1024) stop(`${label}: output limit`);
      else {
        if (chunks) chunks.push(chunk);
        if (onOutput && !failure) {
          try { onOutput(stream, chunk); } catch { stop(`${label}: diagnostic write failed`); }
        }
      }
    };
    child.stdout.on('data', collect('stdout', discardStdout ? undefined : stdout));
    if (captureStderr) child.stderr.on('data', collect('stderr', stderr));
    else child.stderr.resume();
    child.on('error', error => stop(`${label}: ${error.code === 'ENOENT' ? 'tool missing' : 'failed to start'}`));
    const abort = () => stop(`${label}: cancelled`, 'ABORTED');
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    if (onExit) child.once('exit', onExit);
    child.on('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failure) {
        if (failure.code === 'TIMEOUT' && timeoutEvidence) {
          try {
            failure.evidence = timeoutEvidence({ code, output: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
          } catch { /* Never let an optional diagnostic replace the timeout. */ }
        }
        reject(failure);
      } else resolve({ code, output: Buffer.concat(stdout), ...(captureStderr && { stderr: Buffer.concat(stderr) }) });
    });
  });
}

export async function checked(exe, args, label, opts) {
  const { code, output } = await command(exe, args, label, opts);
  need(code === 0, `${label}: command failed`);
  return output;
}

export async function dora(verb, ...args) {
  if (verb === 'occupy') { const current = await occupiedCount(); if (current >= 10) throw quotaError(current, 10); }
  return doraDeviceCommand(verb, args);
}

export async function doraDeviceCommand(verb, args, { run = command, wait = delay } = {}) {
  const readback = verb === 'get' || verb === 'list' && args.some((arg, i) => arg === '--scope' && args[i + 1] === 'occupied');
  const invoke = async httpTimeout => {
    const { code, output } = await run('bytedcli', ['--no-auto-upgrade', '--json', '--http-retry-count', '0',
      '--http-timeout-ms', String(httpTimeout), 'dora', 'device', verb, ...args], `Dora ${verb}`, { timeout: httpTimeout + 5000 });
    return parseDoraResult(verb, code, output);
  };
  try { return await invoke(10_000); }
  catch (error) {
    // One bounded retry for transient readback errors only. Never replay a mutation.
    if (!readback || !(error instanceof DoraError) || !['TIMEOUT', 'PROVIDER_TIMEOUT', 'PROVIDER_TRANSIENT'].includes(error.code)) throw error;
    await wait(500);
    return invoke(18_000);
  }
}

const providerOperations = new Set(['bdc', 'occupy', 'get']);
const providerCode = value => {
  const text = typeof value === 'number' || typeof value === 'string' ? String(value) : '';
  return /^(?:\d{1,10}|[A-Z][A-Z0-9_]{0,63}|[A-Za-z]+(?:[._-][A-Za-z0-9]+){1,4})$/.test(text) && text.length <= 64 ? text : undefined;
};
const providerMessage = value => {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  // Keep short diagnostic prose only, not URLs, credentials or serialized objects.
  const text = value.trim();
  if (text.length > 240 || !/^[\p{L}\p{N} _.,:;()!?-]+$/u.test(text)
    || /password|passwd|secret|token|cookie|bearer|authorization|credential|api.?key|session|ticket|签名|口令|密钥|令牌/i.test(text)
    || /\b[\w-]{24,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(text)) return '[redacted provider message]';
  return text;
};
function providerFailure(verb, error, status) {
  if (!providerOperations.has(verb)) return undefined;
  let response = error?.details?.response;
  if (typeof response === 'string' && response.length <= 16_384) {
    try { response = JSON.parse(response); } catch { response = undefined; }
  }
  const body = response?.error ?? response?.ResponseMetadata?.Error ?? response;
  const request = error?.request_id ?? response?.request_id ?? response?.requestId ?? response?.log_id
    ?? response?.ResponseMetadata?.RequestId ?? body?.request_id;
  const requestId = typeof request === 'string' && /^[A-Za-z0-9_-]{4,80}$/.test(request) ? request : undefined;
  return { operation: verb, httpStatus: status >= 400 && status < 600 ? status : undefined,
    code: providerCode(body?.code ?? body?.Code ?? body?.status_code) ?? providerCode(error?.code),
    message: providerMessage(body?.message ?? body?.Message ?? body?.status_message ?? body?.msg ?? error?.message), requestId };
}

export function parseDoraResult(verb, code, output) {
  let envelope;
  try { envelope = JSON.parse(output); } catch { throw new DoraError(`Dora ${verb}: no structured result`); }
  const error = envelope?.error;
  const status = Number(error?.status_code ?? error?.code);
  const provider = providerFailure(verb, error, status);
  const reject = (message, code) => Object.assign(new DoraError(`Dora ${verb}: ${message}`), { code, provider });
  if (error?.auth_command) throw reject('authentication required');
  const quota = /Over Max Debugging Device Count[^\d]*(?:current[=: ]+(\d+)[^\d]*limit[=: ]+(\d+))?/i.exec(JSON.stringify(envelope));
  if (quota) throw Object.assign(quotaError(Number(quota[1] ?? 10), Number(quota[2] ?? 10)), { provider });
  if (code === 0 && envelope?.status === 'success' && envelope.data && typeof envelope.data === 'object') return envelope.data;
  const reason = error?.details?.reason;
  if (status === 408 || error?.code === 'HTTP_ERROR' && typeof reason === 'string' && /timed?\s*out|deadline exceeded/i.test(reason)) {
    throw reject('provider request timed out', 'PROVIDER_TIMEOUT');
  }
  if ([429, 500, 502, 503, 504].includes(status)) throw reject(`provider HTTP ${status}`, 'PROVIDER_TRANSIENT');
  if (status >= 400 && status < 600) throw reject(`provider HTTP ${status}`);
  throw reject('command failed');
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

// A lost occupy reply can be settled without guessing from the serial alone:
// the selected phone was idle, it must now appear in OUR account's occupied
// list, and the expiry must fit this one request's bounded dispatch interval.
export async function settleOccupy(call, serial, startedAt, seconds, now = Date.now) {
  const row = await findOccupied(call, serial);
  if (!row) return { neverOccupied: true };
  const current = detail(await call('get', '--serial', serial), serial);
  const expiresAt = epoch(current.session.to_release_at), finishedAt = now();
  need(typeof current.session.session_id === 'string' && current.session.session_id.length > 0
    && matchGeneration(current, row, current.session.session_id) && current.online
    && finishedAt >= startedAt && finishedAt - startedAt <= 60_000
    && expiresAt >= startedAt + seconds * 1000 - 5000 && expiresAt <= finishedAt + seconds * 1000 + 5000,
    'Dora occupy failure could not be matched to this request');
  return { sessionId: current.session.session_id, occupier: current.session.occupier, expiresAt };
}

export async function occupiedCount(call = dora) {
  const seen = new Set();
  for (let page = 1; page <= 20; page++) {
    const result = await call('list', '--scope', 'occupied', '--page', String(page), '--page-size', '100');
    need(result.page === page && Number.isInteger(result.total) && result.total >= 0 && Number.isInteger(result.page_size) && result.page_size > 0
      && Array.isArray(result.devices) && result.devices.length === Math.min(result.page_size, Math.max(0, result.total - (page - 1) * result.page_size)),
    'Dora occupied inventory is incomplete');
    for (const row of result.devices) { need(typeof row.serial === 'string' && !seen.has(row.serial), 'Dora occupied inventory is ambiguous'); seen.add(row.serial); }
    if (page * result.page_size >= result.total) return seen.size;
  }
  need(false, 'Dora occupied inventory exceeded its bound');
}

export function quotaError(current = 10, limit = 10) {
  return Object.assign(new DoraError(`QUOTA: current=${current}, limit=${limit}`), { code: 'QUOTA', current, limit });
}
