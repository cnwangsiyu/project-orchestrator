import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export const epoch = value => Number.isSafeInteger(value) && value > 0 ? value * 1000 : NaN;

export class DoraError extends Error {}
export const need = (condition, message) => { if (!condition) throw new DoraError(message); };
// Start independent reads together. All settle before an error leaves, so none
// outlives its action. The first listed failure wins: put a lease check first.
export async function together(...reads) {
  const settled = await Promise.allSettled(reads);
  const failed = settled.find(row => row.status === 'rejected');
  if (failed) throw failed.reason;
  return settled.map(row => row.value);
}
export const safeMessage = error => error instanceof DoraError ? error.message : 'Dora operation could not be verified';

export function command(exe, args, label, { env, timeout = 15_000, captureStderr = false, input, timeoutEvidence, onOutput, signal, onExit, discardStdout = false, continuousStdout = false, drainOnAbort = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env, detached: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (input !== undefined) {
      child.stdin.on('error', () => {}); // The command may reject before reading stdin.
      child.stdin.end(input);
    }
    const stdout = [], stderr = [];
    let size = 0, failure, draining = false;
    const stop = (message, code) => {
      failure ??= Object.assign(new DoraError(message), { code });
      // A reader can parse complete records in its pipes until child close.
      draining = drainOnAbort && code === 'ABORTED' && failure.code === 'ABORTED';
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
        if (onOutput && (!failure || draining)) {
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

// Provider pagination is a moving inventory, not a snapshot. Re-read a drifting
// page once, then restart from page one (at most three enumerations). Idle
// selection can use the final collected rows: admission rechecks the device.
// Occupied readback must finish a coherent enumeration before proving absence
// or spare quota, so persistent drift remains unverified there.
export async function readInventory(call, { scope, args = [], pageSize = 24, maxPages = 10,
  conservative = scope === 'occupied', wait = delay, label = `Dora ${scope} inventory` }) {
  let pageRetries = 0, restarts = 0, drift = false;
  const pause = () => wait(50 + Math.floor(Math.random() * 51));
  for (let attempt = 1; attempt <= 3; attempt++) {
    const collected = new Map(), accepted = new Map(), seen = new Set();
    let previous, inconsistent = false, complete = false;
    for (let page = 1; page <= maxPages; page++) {
      let data, changed;
      for (let retry = 0; retry <= 1; retry++) {
        data = await call('list', '--scope', scope, ...args, '--page', String(page), '--page-size', String(pageSize));
        need(Array.isArray(data?.devices) && Number.isSafeInteger(data.total) && data.total >= 0
          && data.page === page && Number.isSafeInteger(data.page_size) && data.page_size > 0
          && data.devices.every(row => typeof row?.serial === 'string' && row.serial.length > 0), `${label} is incomplete`);
        const serials = data.devices.map(row => row.serial);
        const duplicate = new Set(serials).size !== serials.length;
        need(!conservative || !duplicate, `${label} is ambiguous`);
        changed = duplicate || data.devices.length !== Math.min(data.page_size, Math.max(0, data.total - (page - 1) * data.page_size))
          || previous && (data.total !== previous.total || data.page_size !== previous.page_size)
          || serials.some(serial => seen.has(serial));
        for (const row of data.devices) collected.set(row.serial, row);
        if (!changed) break;
        drift = true;
        if (retry === 0) { pageRetries++; await pause(); }
      }
      inconsistent ||= !!changed;
      if (changed && attempt < 3) break;
      for (const row of data.devices) { seen.add(row.serial); accepted.set(row.serial, row); }
      previous = data;
      if (page * data.page_size >= data.total) { complete = true; break; }
    }
    if (!complete) { inconsistent = true; drift = true; }
    if (inconsistent && attempt < 3) { restarts++; await pause(); continue; }
    need(!conservative || !inconsistent, `${label} drift exceeded the readback limit`);
    return { devices: [...(inconsistent ? collected : accepted).values()],
      ...(drift && { inventoryDrift: { scope, attempts: attempt, pageRetries, restarts, incomplete: inconsistent } }) };
  }
}

export async function findOccupied(call, serial) {
  const { devices } = await readInventory(call, { scope: 'occupied', label: 'Dora occupied list' });
  return devices.find(row => row.serial === serial) ?? null;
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
  const { devices } = await readInventory(call, { scope: 'occupied', pageSize: 100, maxPages: 20 });
  return devices.length;
}

export function quotaError(current = 10, limit = 10) {
  return Object.assign(new DoraError(`QUOTA: current=${current}, limit=${limit}`), { code: 'QUOTA', current, limit });
}
