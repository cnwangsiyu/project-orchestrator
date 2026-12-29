import { deviceIdc } from './dora-idc-health.mjs';
import { readProjectAliases } from '../lib/project-aliases.mjs';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { androidStageAbsent, androidTransferTimeoutFor, removeAndroidStage, stagedPackageTimeoutFor, transferAndroidApk, usesParallelTransfer } from './dora-android-transfer.mjs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { androidAnrFocus, androidLaunchFocus, androidScreen, shellQuote, ANDROID_USER_NULL, UNKNOWN } from './device-platform.mjs';
import { doraDeviceLock, readDoraGrant, writeNew } from './dora-lease-common.mjs';
import { deviceTool } from './device-tools.mjs';
import { doraUsage } from './dora-usage.mjs';
import { nativeAndroidInput, nativeAndroidScreen } from './dora-official.mjs';
import { createLogStream } from './dora-android-log-stream.mjs';
import { launchMainLogSize, parseMainLogSize, readMainLogSize } from './dora-android-logcat.mjs';
import { command, checked, dora, detail, findOccupied, matchGeneration, settleOccupy, DoraError, need, safeMessage, epoch, together } from './dora-common.mjs';

// ADB push plus package install over the private Dora transport scales with the APK:
// 60 s base plus 1 s per MiB (a 300 MB TikTok APK gets ~6 min), capped at 20 minutes.
export const androidInstallTimeoutFor = bytes => Math.min(20 * 60_000,
  60_000 + Math.ceil((Number.isFinite(bytes) && bytes > 0 ? bytes : 0) / 2 ** 20) * 1_000);
const artifactBytes = file => { try { return fs.statSync(file).size; } catch { return 0; } };

const here = path.dirname(fileURLToPath(import.meta.url));
export const doraModelPattern = /^[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)*$/;
const shaPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[A-Za-z0-9._-]{1,120}$/;
const serialPattern = /^[A-Za-z0-9-]{4,80}$/;
const hash = data => createHash('sha256').update(data).digest('hex');
const text = value => value.toString().trim();
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function portClosed(port) {
  return new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1');
    const finish = closed => { socket.destroy(); resolve(closed); };
    socket.on('connect', () => finish(false));
    socket.on('error', error => finish(error.code === 'ECONNREFUSED'));
    socket.setTimeout(1500, () => finish(false));
  });
}

export function privateAdb() {
  const adb = deviceTool('adb');
  const env = { ...process.env };
  for (const name of ['ADB_SERVER_SOCKET', 'ANDROID_ADB_SERVER_ADDRESS', 'ANDROID_ADB_SERVER_PORT', 'ADB_TRACE']) delete env[name];
  const child = spawn('python3', ['-I', '-B', path.join(here, 'dora-adb.py'), adb], {
    env, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  let port, dead = false, announced = '';
  child.stdin.on('error', () => {});
  const exited = new Promise(resolve => child.once('close', () => { dead = true; resolve(true); }));
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new DoraError('private ADB listener did not start')), 4000);
    const error = () => { clearTimeout(timer); reject(new DoraError('private ADB supervisor unavailable')); };
    child.on('error', error);
    child.on('close', error);
    child.stdout.on('data', chunk => {
      announced += chunk;
      if (!announced.includes('\n')) return;
      clearTimeout(timer);
      port = Number(announced.trim());
      if (Number.isInteger(port) && port > 1024 && port <= 65535 && port !== 5037) resolve();
      else reject(new DoraError('invalid private ADB listener'));
    });
  });
  return {
    async run(args, timeout, { packageReply = false, stream } = {}) {
      await ready;
      need(!dead, 'private ADB supervisor exited');
      const argv = ['-H', '127.0.0.1', '-P', String(port), ...args];
      return packageReply
        ? command(adb, argv, 'private ADB', { env, timeout, captureStderr: true,
          ...(stream && { ...stream, discardStdout: true, continuousStdout: stream.leaseLong }) })
        : checked(adb, argv, 'private ADB', { env, timeout });
    },
    async close() {
      child.stdin.end();
      let verified = await Promise.race([exited, delay(3500, false, { ref: false })]);
      if (!verified && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already gone. */ }
        verified = await Promise.race([exited, delay(1500, false, { ref: false })]);
      }
      return verified && (!port || await portClosed(port));
    },
  };
}

function endpoint(data) {
  for (const value of [data.address, data.address_v6]) {
    if (typeof value !== 'string') continue;
    const match = /^(?:([A-Za-z0-9][A-Za-z0-9.-]{0,252})|\[([0-9A-Fa-f:]+)\]):([1-9]\d{0,4})$/.exec(value);
    if (match && Number(match[3]) <= 65535 && (!match[2] || net.isIPv6(match[2]))
      && !/^(?:localhost(?:[.]|$)|127[.]|0[.]|::(?:1|$)|::ffff:)/i.test(match[1] ?? match[2])) return value;
  }
  throw new DoraError('Dora did not return an official ADB host:port');
}

const privateDevices = output => {
  const [header, ...rows] = text(output).split(/\r?\n/);
  need(header === 'List of devices attached', 'private ADB device inventory is unverified');
  return rows.filter(Boolean);
};

// UserInfo bits in Android's verbose inventory (ROMs can also render residual bits in hex).
const androidUserFlags = ['PRIMARY', 'ADMIN', 'GUEST', 'RESTRICTED', 'INITIALIZED', 'MANAGED_PROFILE', 'DISABLED', 'QUIET_MODE',
  'EPHEMERAL', 'DEMO', 'FULL', 'SYSTEM', 'PROFILE', 'EPHEMERAL_ON_CREATE', 'MAIN', 'FOR_TESTING'];
const cloneFlags = ['CLONE', 'CLONE_PROFILE', 'DUAL_APP'];
const profileFlags = ['PROFILE', 'MANAGED_PROFILE', ...cloneFlags];
const fullFlags = ['FULL', 'SYSTEM', 'PRIMARY', 'MAIN', 'GUEST', 'RESTRICTED', 'DEMO'];
const userTypes = new Set(['FULL.SYSTEM', 'FULL.SECONDARY', 'FULL.GUEST', 'FULL.DEMO', 'FULL.RESTRICTED', 'SYSTEM.HEADLESS',
  'PROFILE.MANAGED', 'PROFILE.CLONE', 'PROFILE.PRIVATE', 'PROFILE.COMMUNAL', 'PROFILE.TEST', 'PROFILE.DUAL_APP',
  'MANAGED_PROFILE', ...cloneFlags]);

function androidUsers(output, sdk) {
  const [header, ...lines] = output.split(/\r?\n/).filter(line => line.trim());
  const count = Number(header?.match(/^(\d+) users:$/)?.[1]);
  const users = [];
  let complete = count === lines.length && count > 0 && count <= 64;
  for (const [index, line] of lines.slice(0, 64).entries()) {
    const row = /^\s*(\d+): id=(\d+), name=(.*), flags=([A-Za-z0-9_|]+)((?: \([^()]*\))*)$/.exec(line);
    const id = Number(row?.[2]);
    if (!row || !Number.isInteger(id) || id > 2147483647 || users.some(user => user.id === id)) { complete = false; continue; }
    // Android 11/12 omit type=; never interpret an arbitrary user name as a type.
    const rawType = sdk >= 33 ? /, type=([A-Za-z0-9_.]+)$/.exec(row[3])?.[1] : '';
    if (Number(row[1]) !== index || / \((?:partial|pre-created)\)/.test(row[5]) || rawType === undefined) complete = false;
    const type = rawType?.replace(/^android\.os\.usertype\./, '').toUpperCase() ?? '';
    const flags = new Set();
    for (const name of row[4].split('|')) {
      if (androidUserFlags.includes(name) || cloneFlags.includes(name)) flags.add(name);
      else if (/^(?:0x)?[a-f0-9]{1,8}$/.test(name)) {
        const bits = parseInt(name, 16);
        androidUserFlags.forEach((flag, bit) => { if (bits & (1 << bit)) flags.add(flag); });
        if (bits > 0xffff) flags.add('UNKNOWN');
      } else flags.add('UNKNOWN');
    }
    const profileType = /^PROFILE(?:\.|$)/.test(type) || profileFlags.includes(type);
    const fullType = /^FULL(?:\.|$)/.test(type) || type === 'SYSTEM.HEADLESS';
    const profile = profileType || profileFlags.some(flag => flags.has(flag));
    const full = fullType || fullFlags.some(flag => flags.has(flag));
    const safeType = userTypes.has(type) ? type : profileType ? 'PROFILE' : fullType ? 'FULL' : type ? 'UNKNOWN' : undefined;
    users.push({ id, flags: [...flags], type: safeType, profile, full });
  }
  return { users, complete };
}

function fixtureInstallStates(output, bundle) {
  const lines = output.split(/\r?\n/);
  const packages = lines.map((line, index) => /^  Package \[([^\]]+)\] \([a-f0-9]+\):$/.test(line) ? index : -1).filter(index => index >= 0);
  need(packages.length === 1 && lines[packages[0]].startsWith(`  Package [${bundle}] (`), 'fixture per-user install state is unverified');
  const states = new Map();
  for (const line of lines.slice(packages[0] + 1)) {
    if (line && !line.startsWith('    ')) break;
    if (!line.startsWith('    User ')) continue;
    const row = /^    User (\d+): ceDataInode=-?\d+ installed=(true|false)(?:\s|$)/.exec(line);
    const id = Number(row?.[1]);
    need(row && !states.has(id), 'fixture per-user install state is unverified');
    states.set(id, row[2] === 'true');
  }
  return states;
}

const confirmationVendors = ['oppo', 'oneplus', 'realme', 'vivo', 'iqoo', 'xiaomi', 'redmi', 'honor', 'huawei'];

export function checkCandidateVendor(manufacturer, allowedVendor) {
  const label = typeof manufacturer === 'string' ? manufacturer.trim().toLowerCase() : '';
  need(/^[a-z0-9][a-z0-9 ._&()/-]{0,79}$/.test(label) && !['unknown', 'n/a', 'generic'].includes(label),
    'Dora candidate manufacturer is unverified');
  const names = label.match(/[a-z0-9]+/g);
  const matches = confirmationVendors.filter(vendor => names.includes(vendor));
  need(allowedVendor ? matches.length === 1 && matches[0] === allowedVendor : matches.length === 0,
    'Dora candidate manufacturer requires matching explicit approval for install confirmation');
  return matches.length > 0;
}

const knownPackageFailures = new Set([
  'INSTALL_FAILED_ABORTED', 'INSTALL_FAILED_ALREADY_EXISTS', 'INSTALL_FAILED_DEPRECATED_SDK_VERSION',
  'INSTALL_FAILED_INSUFFICIENT_STORAGE', 'INSTALL_FAILED_INTERNAL_ERROR', 'INSTALL_FAILED_INVALID_APK',
  'INSTALL_FAILED_OLDER_SDK', 'INSTALL_FAILED_UPDATE_INCOMPATIBLE', 'INSTALL_FAILED_USER_RESTRICTED',
  'INSTALL_FAILED_VERIFICATION_FAILURE', 'INSTALL_FAILED_VERIFICATION_TIMEOUT', 'INSTALL_FAILED_VERSION_DOWNGRADE',
  'DELETE_FAILED_INTERNAL_ERROR', 'DELETE_FAILED_OWNER_BLOCKED', 'DELETE_FAILED_USER_RESTRICTED',
]);

function packageOutcome({ code, output, stderr }, install) {
  // ADB can write the package manager's failure to stderr. Never serialize either stream.
  const failure = /\b(?:Failure\b|(?:INSTALL|DELETE)_FAILED(?:\b|_))/i;
  const stdout = output.toString().split(/\r?\n/).filter(line => line.trim());
  const failures = [...stdout, ...stderr.toString().split(/\r?\n/)].filter(line => failure.test(line));
  if (failures.length) {
    for (const line of failures) {
      for (const [name] of line.matchAll(/\b(?:INSTALL|DELETE)_FAILED_[A-Z0-9_]+\b/g)) {
        if (knownPackageFailures.has(name)) return `FAILURE_CODE:${name}`;
      }
    }
    return 'FAILURE_REPLY';
  }
  if (code !== 0) return 'COMMAND_FAILED';
  return (install ? stdout.at(-1) === 'Success' : text(output) === 'Success') ? 'SUCCESS_LINE' : 'UNRECOGNIZED_REPLY';
}

const boundedDumpsys = args => ['dumpsys', '-t', '5', ...args].map(shellQuote).join(' ');
const dumpOutcome = output => /DUMP TIMEOUT|dump timed out/i.test(output) ? 'TIMEOUT'
  : /Permission Denial|Can't find service/i.test(output) ? 'COMMAND_UNVERIFIED' : 'PASS';
const focusDumps = { windowFocus: ['window', 'displays'], resumedActivity: ['activity', 'activities'],
  power: ['power'], keyguard: ['window', 'policy'] };
// The lease proof before input may be at most this old when the input leaves.
const leaseProofMs = 3000;

// Several read-only commands in one remote shell, so they cost one round trip.
// The random mark ends every section and carries its exit code and the phone
// clock: phone text cannot forge a section and a cut-off reply has too few.
// gzip is lossless and shortens window dumps, which are slow to transfer.
export function phoneScript(mark, commands) {
  return `m() { printf '\\n%s %s %s\\n' ${mark} "$1" "$(date +%s.%N)"; }; { m 0; ${
    commands.map(([, command]) => `${command}; m $?; `).join('')
  }} 2>/dev/null | if command -v gzip >/dev/null 2>&1; then gzip -1 -c; else cat; fi`;
}

export function phoneSections(data, mark, commands) {
  let raw = data;
  if (data[0] === 0x1f && data[1] === 0x8b) {
    try { raw = gunzipSync(data, { maxOutputLength: 128 * 2 ** 20 }); } catch { return; }
  }
  const head = Buffer.from(`\n${mark} `), sections = {};
  let from = 0, clock;
  for (const name of [undefined, ...commands.map(([key]) => key)]) {
    const start = raw.indexOf(head, from), end = start < 0 ? -1 : raw.indexOf('\n', start + head.length);
    const tail = end >= 0 && /^(\d{1,3}) (\S+)$/.exec(raw.toString('latin1', start + head.length, end));
    if (!tail) return;
    const now = Number(tail[2]), ms = Math.round((now - clock) * 1000);
    if (name) sections[name] = { output: raw.subarray(from, start), code: Number(tail[1]), ...(ms >= 0 && { ms }) };
    clock = now;
    from = end + 1;
  }
  return sections;
}

export async function runDoraLease({ profile, serial, model, sdk, seconds, fixture, screenshot, log, allowedVendor, session }, {
  call: provider = dora, startAdb = privateAdb, assertRunning = () => {}, now = Date.now, guard, authorize = () => {},
} = {}) {
  const receipt = { status: 'FAILED', kind: profile.kind, serial, model, sdk, idc: deviceIdc(session?.idc), idcSelection: session?.idcSelection, leaseVerified: false, timingsMs: {}, cleanup: {},
    ...(session?.inventoryDrift && { inventoryDrift: session.inventoryDrift }),
    outcomes: { install: 'NOT_DISPATCHED', cleanup: 'NOT_ATTEMPTED' } };
  const { timingsMs, cleanup, outcomes } = receipt;
  const timed = async (name, fn) => {
    const start = performance.now();
    try { return await fn(); } finally { timingsMs[name] = Math.round(performance.now() - start); }
  };
  let issued = false, sessionId, registered, adb, target, transport, installIssued = false, removed = false;
  let deadline, suspectConfirmation = false, removeAttempted = false, cleaningUp = false;
  let screenBeforeWake, screenChanged = false, mainLogBefore, logStream;
  const { bundle, activity, sha256 } = fixture ?? {};
  const ownedInstalls = new Map(), ownedStages = new Set();
  let uncertainStagedInstall = false;
  let hardDeadline, providerDeadline;
  // Durations and remote round trips of one action, for its receipt. No phone content.
  let trace;
  const startTrace = () => {
    const own = { from: performance.now(), stages: [], provider: 0, phone: 0 };
    trace = own;
    return () => {
      if (trace === own) trace = undefined;
      return { totalMs: Math.round(performance.now() - own.from), roundTrips: { provider: own.provider, phone: own.phone }, stages: own.stages };
    };
  };
  const span = async (stage, run) => {
    if (!trace || trace.stages.length >= 100) return run({});
    const start = performance.now(), row = { stage, startMs: Math.round(start - trace.from) };
    trace.stages.push(row);
    try { return await run(row); } finally { row.ms = Math.round(performance.now() - start); }
  };
  const call = (...args) => { if (trace) trace.provider++; return provider(...args); };
  const get = async () => detail(await call('get', '--serial', serial), serial);
  const owned = async (device) => {
    session?.checkCandidate({ serial, model });
    // Neither read uses the other's result; both must agree on the generation.
    const [current, row] = await together(device ?? get(), findOccupied(call, serial));
    device = current;
    need(matchGeneration(device, row, sessionId), 'Dora lease generation or current occupancy changed');
    need((session ? epoch(device.session.to_release_at) === providerDeadline : epoch(device.session.to_release_at) >= deadline) && device.online
      && device.device.os === 1 && device.device.device_type === 1 && device.device.model === model
      && device.device.sdk === sdk && device.device.country === profile.country
      && (!session?.idc || deviceIdc(device.device.idc) === session.idc)
      && (!session?.osVersion || device.device.version === session.osVersion), 'Dora lease detail differs from the selected Android device');
  };
  const withinLease = () => need(registered && now() + 5000 < deadline, 'Dora transient registration is absent or expiring');
  const gate = async (cleaning = false) => {
    if (!cleaning) assertRunning();
    withinLease();
    await owned();
    withinLease();
    if (!cleaning) assertRunning();
  };
  const verifyTransport = async () => {
    if (!cleaningUp) assertRunning();
    withinLease();
    let rows;
    try { rows = privateDevices(await adb.run(['devices', '-l'], 4000)); }
    catch (error) {
      if (session && error instanceof DoraError) error.doraEvidence = { stage: 'adb-devices', outcome: error.code === 'TIMEOUT' ? 'TIMEOUT' : UNKNOWN };
      throw error;
    }
    const [device, state, ...fields] = (rows[0] ?? '').split(/\s+/);
    const selector = fields.find(value => /^transport_id:[1-9]\d*$/.test(value))?.slice(13);
    need(rows.length === 1 && device === target && state === 'device' && selector
      && (!transport || selector === transport), 'private ADB transport is missing, changed or not exclusive');
    transport = selector;
  };
  const device = async (args, timeout = 8000, { beforeDispatch, onDispatch, alongside, packageReply = false, operation = false, stream, stage } = {}) => {
    if (!cleaningUp) assertRunning();
    withinLease();
    if (session && operation) {
      let provenAt;
      // The last window read can share the time of the lease check: both only read.
      await together(dispatchCheckpoint('before-dispatch').then(() => { provenAt = performance.now(); }), alongside?.());
      if (performance.now() - provenAt > leaseProofMs) await dispatchCheckpoint('before-dispatch');
    }
    need(transport, 'private ADB transport was not verified');
    if (beforeDispatch) {
      await beforeDispatch();
      assertRunning();
      withinLease();
    }
    if (stream?.signal.aborted) throw Object.assign(new DoraError('private ADB: cancelled'), { code: 'ABORTED' });
    onDispatch?.();
    // A live controller can renew its lease. For this reader use the absolute
    // lease cap; normal release/expiry aborts it before any device cleanup.
    const limit = stream?.leaseLong ? hardDeadline - now() : Math.min(timeout, deadline - now() - 4000);
    if (trace) trace.phone++;
    const send = () => adb.run(['-t', transport, ...args], limit, { packageReply, ...(stream && { stream }) });
    const result = await (stage ? span(stage, send) : send());
    if (session && operation) await dispatchCheckpoint('after-dispatch');
    return result;
  };
  // Lost or unproven ownership, transport or app identity must end the lease,
  // even if a later read would pass. Other failures can leave it usable.
  const endsLeaseOnFailure = async check => {
    try { return await check(); }
    catch (error) {
      if (error && typeof error === 'object') error.endsLease = true;
      throw error;
    }
  };
  const checkpoint = (cleaning = false) => endsLeaseOnFailure(() => span('lease-check', async () => { await gate(cleaning); await verifyTransport(); }));
  const dispatchCheckpoint = async phase => {
    try { await checkpoint(); }
    catch (error) {
      if (error instanceof DoraError) error.doraEvidence = { stage: 'lease-checkpoint', outcome: error.code === 'TIMEOUT' ? 'TIMEOUT' : UNKNOWN,
        ...error.doraEvidence, phase };
      throw error;
    }
  };
  const mainLogSize = async () => {
    const { code, output } = await device(['shell', readMainLogSize], 4000, { packageReply: true });
    return code === 0 ? parseMainLogSize(output.toString()) : undefined;
  };
  const setMainLogSize = (bytes, beforeDispatch, onDispatch) => device(['logcat', '-b', 'main', '-G', String(bytes)], 4000,
    { packageReply: true, operation: !cleaningUp, beforeDispatch, onDispatch });
  const resizeMainLog = async recheck => {
    // A denied exact read or resize is not a launch failure. Never elevate.
    let original;
    try { original = await mainLogSize(); } catch { /* Read unavailable. */ }
    if (!original) return 'UNAVAILABLE';
    if (mainLogBefore !== undefined) return 'UNVERIFIED';
    if (original >= launchMainLogSize) return 'UNCHANGED';
    try {
      await setMainLogSize(launchMainLogSize, recheck, () => { mainLogBefore = original; });
      const current = await mainLogSize();
      if (current === launchMainLogSize) return 'ENLARGED';
      if (current === original) return 'UNCHANGED';
    } catch { /* A dispatched mutation still requires readback in restoreMainLog. */ }
    return 'UNVERIFIED';
  };
  const restoreMainLog = async () => {
    if (mainLogBefore === undefined) return;
    cleanup.logcatBuffer = UNKNOWN;
    await checkpoint(cleaningUp);
    const current = await mainLogSize();
    if (current !== mainLogBefore) {
      await setMainLogSize(mainLogBefore);
      need(await mainLogSize() === mainLogBefore, 'Dora main logcat ring restoration is unverified');
    }
    await checkpoint(cleaningUp);
    cleanup.logcatBuffer = current === mainLogBefore ? 'unchanged' : 'restored';
    mainLogBefore = undefined;
  };
  const packageCommand = async (args, timeout, onDispatch, installing) => {
    try { return packageOutcome(await device(args, timeout, { onDispatch, packageReply: true }), installing); }
    catch (error) {
      if (error.code === 'TIMEOUT') return installing && suspectConfirmation ? 'CONFIRM_PENDING_SUSPECTED' : 'TIMEOUT';
      if (error instanceof DoraError) return 'COMMAND_UNVERIFIED';
      throw error;
    }
  };
  const readPhone = (stage, commands, timeout) => span(stage, async row => {
    const mark = randomUUID();
    const data = await device(['exec-out', phoneScript(mark, commands)], timeout);
    const sections = phoneSections(data, mark, commands);
    if (!sections) throw Object.assign(new DoraError('Dora phone reply is incomplete'), {
      doraEvidence: { stage: 'phone-read', outcome: 'INCOMPLETE_REPLY', bytes: data.length } });
    // Compare with the stage's own duration to tell a slow phone from a slow link.
    row.onPhoneMs = Object.fromEntries(Object.entries(sections).map(([name, section]) => [name, section.ms ?? null]));
    row.bytes = data.length;
    return sections;
  });
  const shell = async (...args) => text(await device(['shell', args.map(shellQuote).join(' ')]));
  const startLogStream = async ({ bundle, uid, dir, filter, byteLimit }) => {
    need(!logStream, 'Dora lease already has a logcat stream');
    const since = await shell('date', '+%s.%N');
    const mark = async (tag, value, stopping) => {
      if (stopping) await checkpoint(cleaningUp);
      const args = ['log', '-p', 'i', '-t', tag, value].map(shellQuote).join(' ');
      const result = await device(['shell', args], 4000, { packageReply: true });
      need(result.code === 0, 'Dora logcat marker could not be written');
    };
    logStream = createLogStream({ device, mark, dir, bundle, uid, since, filter, byteLimit });
    logStream.setDeadline(deadline - now());
    try { return await logStream.ready(); }
    catch (error) {
      // The capture is optional. Close it so the lease and its apps stay usable.
      const { log: partialLog, receipt: partialReceipt, lineCount, lastReceivedEpoch } = await stopLogStream('start-failed');
      if (error instanceof DoraError) error.doraEvidence = { stage: 'logs-stream-start', outcome: 'NOT_STARTED',
        log: partialLog, receipt: partialReceipt, startEpoch: since, lineCount, lastReceivedEpoch, ...error.doraEvidence };
      throw error;
    }
  };
  const markLogPhase = (bundle, action) => logStream?.bundle === bundle ? logStream.phase(action) : undefined;
  const stopLogStream = async reason => {
    need(logStream, 'Dora lease has no active logcat stream');
    const result = await endsLeaseOnFailure(() => logStream.finish(reason));
    logStream = undefined;
    receipt.logStream = result;
    cleanup.logStream = 'stopped and masked';
    return result;
  };
  let lastUserInventory;
  const checkUsers = async (list, currentUser) => {
    lastUserInventory = [];
    try {
      const { users, complete } = androidUsers(await list(), sdk);
      lastUserInventory = users.map(({ id, type, flags }) => ({ id, ...(type && { type }), flags }));
      need(complete, 'Dora Android user inventory is unverified');
      need(users.some(({ id }) => id === 0) && users.every(({ id, profile, full }) =>
        id === 0 ? !profile && (full || sdk < 33) : profile && !full), 'Dora Android has a full or unverified secondary user');
      need(await currentUser() === '0', 'Dora Android user 0 is not active');
      return users.map(({ id }) => id);
    } catch (error) {
      receipt.userInventory = lastUserInventory;
      throw error;
    }
  };
  const checkedUsers = () => checkUsers(() => shell('cmd', 'user', 'list', '-v', '--all'), () => shell('am', 'get-current-user'));
  const listed = (output, bundle) => {
    const rows = output.split(/\r?\n/).filter(Boolean);
    need(rows.every(line => /^package:[A-Za-z0-9_.]+$/.test(line)), 'Android package inventory unverified');
    return rows.includes(`package:${bundle}`);
  };
  const present = async (id, bundle) => listed(await shell('pm', 'list', 'packages', '-u', '--user', String(id), bundle), bundle);
  const absentForAll = async (bundle) => {
    for (const id of await checkedUsers()) if (await present(id, bundle)) return false;
    return true;
  };
  const onlyForUser0 = async (ids, inUser0, bundle) => {
    need(inUser0, 'fixture presence after install is unverified');
    if (ids.length === 1) return;
    // `-u` also lists globally known packages. Read the exact package's installed
    // bits to distinguish a hidden install from an uninstalled profile entry.
    const states = fixtureInstallStates(await shell('dumpsys', 'package', bundle), bundle);
    need(states.size === ids.length && ids.every(id => states.has(id)) && states.get(0), 'fixture per-user install state is unverified');
    need(ids.every(id => id === 0 || !states.get(id)), 'fixture was installed outside Android user 0');
  };
  const installedOnlyForUser0 = async bundle => {
    const ids = await checkedUsers();
    await onlyForUser0(ids, await present(0, bundle), bundle);
  };
  const apkPath = output => {
    const apk = output.match(/^package:(\/data\/app\/[A-Za-z0-9_./=+~-]+\/base\.apk)$/)?.[1];
    need(apk, 'installed fixture is missing or not a single base APK');
    return apk;
  };
  const checkApkHash = (output, sha256) => need(output.match(/^([a-f0-9]{64})\s+\//)?.[1] === sha256,
    'installed fixture SHA-256 differs from the signed APK');
  const verifyApk = async (bundle, sha256) => {
    const apk = apkPath(await shell('pm', 'path', '--user', '0', bundle));
    checkApkHash(await shell('sha256sum', apk), sha256);
  };
  // The checks of installedOnlyForUser0 and verifyApk with one round trip.
  // Install and clean-up keep the single commands: they must not depend on this.
  const verifyIdentity = async (bundle, sha256) => {
    const quoted = shellQuote(bundle);
    const reads = await readPhone('app-identity', [
      ['users', 'cmd user list -v --all'], ['currentUser', 'am get-current-user'],
      ['packages', `pm list packages -u --user 0 ${quoted}`],
      ['path', `p=$(pm path --user 0 ${quoted}); r=$?; printf '%s\\n' "$p"; (exit $r)`],
      ['hash', 'sha256sum "${p#package:}"'],
    ], 20_000);
    const read = name => {
      need(reads[name].code === 0, `Dora app identity read failed: ${name}`);
      return text(reads[name].output);
    };
    const ids = await checkUsers(() => read('users'), () => read('currentUser'));
    await onlyForUser0(ids, listed(read('packages'), bundle), bundle);
    const apk = apkPath(read('path')), hashed = read('hash');
    checkApkHash(hashed, sha256);
    need(hashed.endsWith(` ${apk}`), 'installed fixture SHA-256 was read from another file');
  };
  const dump = async (name, ...args) => {
    const start = performance.now();
    let output = '', outcome = 'COMMAND_UNVERIFIED';
    try {
      // Bound both the Android service dump and the ADB/network wait. The
      // display summary includes focus fields omitted by `window windows`.
      output = text(await device(['shell', boundedDumpsys(args)], 12_000));
      outcome = dumpOutcome(output);
    } catch (error) {
      outcome = error.code === 'TIMEOUT' ? 'TIMEOUT' : 'COMMAND_UNVERIFIED';
    }
    (receipt.probes ??= {})[name] = { outcome, durationMs: Math.round(performance.now() - start) };
    return { output: outcome === 'PASS' ? output : '', outcome };
  };
  const screenState = async () => screenFrom(await dump('power', 'power'), await dump('keyguard', 'window', 'policy'));
  // Set once a phone reports no keyguard user: later focus reads then carry the
  // two follow-up reads below in the same round trip.
  let keyguardUserUnset = false;
  const screenFrom = async (power, policy, owner) => {
    const state = androidScreen(power.output, policy.output, { keyguardDetails: true, keyguardMonitor: true });
    if (state.keyguardUser === ANDROID_USER_NULL && state.keyguardMonitor && state.secure === false
      && state.locked === false && state.screen !== UNKNOWN) {
      // An unset delegate user is not proof of who owns the keyguard.
      // An explicitly disabled user-0 lockscreen also rules out a stale secure=false.
      keyguardUserUnset = true;
      const start = performance.now();
      let verified = false;
      try {
        verified = owner ? owner.currentUser === '0' && owner.lockDisabled === 'true'
          : await shell('am', 'get-current-user') === '0'
            && await shell('cmd', 'lock_settings', 'get-disabled', '--user', '0') === 'true';
      } catch { /* A failed read cannot qualify the sentinel. */ }
      (receipt.probes ??= {}).keyguardUser0 = {
        outcome: verified ? 'PASS' : 'UNVERIFIED', durationMs: Math.round(performance.now() - start),
      };
      state.keyguardUser0Verified = verified;
    }
    return state;
  };
  const forUser0 = state => state.keyguardUser === 0
    || (state.keyguardUser === ANDROID_USER_NULL && state.keyguardUser0Verified === true);
  const unlocked = state => state.screen === 'on' && state.locked === false && state.secure === false
    && forUser0(state);
  const prepareScreen = async ({ wake = true } = {}) => {
    const observedBeforeWake = await screenState();
    if (!wake) {
      receipt.screenBeforeLaunch = observedBeforeWake;
      need(unlocked(observedBeforeWake), 'Dora marker exception requires an already-awake, unlocked device; no wake input allowed');
      return;
    }
    screenBeforeWake ??= observedBeforeWake;
    receipt.screenBeforeWake = observedBeforeWake;
    need(observedBeforeWake.secure === false, 'Dora secure or unverified keyguard; no unlock allowed');
    need(forUser0(observedBeforeWake), 'Dora keyguard user is not verified as Android user 0');
    need(['on', 'off-or-dozing'].includes(observedBeforeWake.screen), 'Dora screen state is unverified');
    need(observedBeforeWake.locked !== UNKNOWN, 'Dora keyguard showing state is unverified');
    // Wake is not an unlock. Never swipe, dismiss keyguard, or enter a PIN.
    await gate();
    await verifyTransport();
    await checkedUsers();
    screenChanged ||= observedBeforeWake.screen !== 'on';
    await shell('input', 'keyevent', 'KEYCODE_WAKEUP');
    if (session) await checkpoint();
    receipt.screenBeforeLaunch = await screenState();
    need(unlocked(receipt.screenBeforeLaunch), 'Dora screen is off, locked or unverified; no unlock allowed');
  };
  const focusCommands = (suffix = '') => [
    ...Object.entries(focusDumps).map(([name, args]) => [name + suffix, boundedDumpsys(args)]),
    ...(keyguardUserUnset ? [[`currentUser${suffix}`, 'am get-current-user'],
      [`lockDisabled${suffix}`, 'cmd lock_settings get-disabled --user 0']] : []),
  ];
  // The four focus dumps of one readPhone call, with the outcome rules of dump().
  const focusOf = (sections, suffix = '') => {
    const reads = Object.fromEntries(Object.keys(focusDumps).map(name => {
      const { output, code, ms } = sections[name + suffix];
      const body = text(output), outcome = code === 0 ? dumpOutcome(body) : 'COMMAND_UNVERIFIED';
      (receipt.probes ??= {})[name] = { outcome, ...(ms !== undefined && { onPhoneMs: ms }) };
      return [name, { output: outcome === 'PASS' ? body : '', outcome }];
    }));
    const value = name => {
      const section = sections[name + suffix];
      return section.code === 0 ? text(section.output) : undefined;
    };
    if (sections[`currentUser${suffix}`]) reads.keyguardOwner = { currentUser: value('currentUser'), lockDisabled: value('lockDisabled') };
    return reads;
  };
  const readFocus = async () => {
    try { return focusOf(await readPhone('foreground', focusCommands(), 25_000)); }
    catch (error) {
      const outcome = error.code === 'TIMEOUT' ? 'TIMEOUT' : 'COMMAND_UNVERIFIED';
      return Object.fromEntries(Object.keys(focusDumps).map(name => {
        (receipt.probes ??= {})[name] = { outcome };
        return [name, { output: '', outcome }];
      }));
    }
  };
  const foreground = async (bundle, ...expected) => checkFocus(await readFocus(), bundle, ...expected);
  // The last read before input: focus, then every window with its geometry, then
  // the displays again, so that a change during the read is seen.
  const inputWindow = async (bundle, sameWindow) => {
    const sections = await readPhone('input-window', [...focusCommands(),
      ['windows', boundedDumpsys(['window', 'windows'])], ['displaysAfter', boundedDumpsys(['window', 'displays'])]], 45_000);
    const window = await checkFocus(focusOf(sections), bundle, true, sameWindow);
    const reply = ({ output, code }) => ({ code, stdout: output, stderr: Buffer.alloc(0) });
    return { window, displays: reply(sections.windowFocus), windows: reply(sections.windows), displaysAfter: reply(sections.displaysAfter) };
  };
  // The screen between two focus reads. The caller compares both.
  const captureScreen = async (bundle, sameWindow, anrNames) => {
    const sections = await readPhone('screen-capture', [...focusCommands(), ['screencap', 'screencap -p'], ...focusCommands('After')], 45_000);
    const before = await checkFocus(focusOf(sections), bundle, true, sameWindow, anrNames);
    const after = () => checkFocus(focusOf(sections, 'After'), bundle, true, before?.window ?? before, anrNames);
    need(sections.screencap.code === 0, 'Dora screenshot command failed');
    return { before, png: sections.screencap.output, after: await after() };
  };
  const checkFocus = async ({ windowFocus: window, resumedActivity: activity, power, keyguard, keyguardOwner }, bundle, strictWindow = false, sameWindow, anrNames) => {
    const { foreground: inFront, focus } = androidLaunchFocus(window.output, activity.output, bundle);
    // Keep only component names, never raw dumps, window titles or activity extras.
    const component = owner => owner ? { packageName: owner.packageName, activity: owner.activity } : null;
    receipt.foregroundEvidence = {
      screen: await screenFrom(power, keyguard, keyguardOwner),
      mCurrentFocus: component(focus.mCurrentFocus),
      mFocusedApp: component(focus.mFocusedApp),
      topResumedActivity: component(focus.topResumedActivity),
    };
    const failed = window.outcome !== 'PASS' ? ['windowFocus', window.outcome]
      : activity.outcome !== 'PASS' ? ['resumedActivity', activity.outcome] : null;
    const refuse = (message, outcome, owner) => {
      throw Object.assign(new DoraError(message), { doraEvidence: { outcome,
        ...(owner?.packageName && { focusedWindow: { ...component(owner), ...(owner.dialog && { dialog: owner.dialog }) } }) } });
    };
    if (failed) refuse(`Dora foreground ${failed[0]}: ${failed[1]}`, failed[1]);
    // A null window focus may be valid when the fixture is the resumed activity.
    // The shared parser still gives a real foreign or system window priority.
    if (!unlocked(receipt.foregroundEvidence.screen)) refuse('Dora foreground keyguard or screen is unverified', 'SCREEN_NOT_READY');
    if (inFront !== true && anrNames?.length) {
      const details = await dump('anrWindow', 'window', 'windows');
      const dialog = details.outcome === 'PASS' && androidAnrFocus(window.output, details.output, anrNames);
      if (dialog && (!sameWindow || sameWindow === dialog.id)) return { window: dialog.id, anrProcess: dialog.name };
    }
    const current = focus.mCurrentFocus;
    if (inFront !== true) {
      const owner = current ?? [focus.mFocusedApp, focus.topResumedActivity].find(row => row?.dialog) ?? focus.mFocusedApp ?? focus.topResumedActivity;
      refuse('Dora app foreground unverified', owner?.dialog ? 'SYSTEM_DIALOG' : inFront === false ? 'OTHER_APP_WINDOW'
        : current ? 'UNIDENTIFIED_WINDOW' : 'NO_FOCUSED_WINDOW', owner);
    }
    if (strictWindow) {
      const message = 'Dora app does not own the expected focused window';
      if (!current) refuse(message, 'NO_FOCUSED_WINDOW');
      if (current.user !== 0 || current.packageName !== bundle || !current.window?.id) refuse(message, 'UNIDENTIFIED_WINDOW', current);
      if (sameWindow && current.window.id !== sameWindow) refuse(message, 'WINDOW_CHANGED', current);
    }
    return current?.window?.id;
  };
  const uninstall = async (cleaning = false) => {
    outcomes.cleanup = 'PRECHECK_UNVERIFIED';
    need(registered?.kind === 'dora-android' && installIssued && !removed && !removeAttempted, 'uninstall requires an install issued by this Dora lease');
    await gate(cleaning);
    await verifyTransport();
    await guard();
    await checkedUsers();
    if (!await present(0, bundle)) {
      outcomes.cleanup = 'NOT_PRESENT_BEFORE_UNINSTALL';
      throw new DoraError('fixture is absent from user 0 before uninstall');
    }
    // An install failure can still have committed the APK; require proof on the phone.
    outcomes.cleanup = 'APK_UNVERIFIED';
    await verifyApk(bundle, sha256);
    outcomes.cleanup = 'PRECHECK_UNVERIFIED';
    await gate(cleaning);
    await verifyTransport();
    const cmd = ['pm', 'uninstall', '--user', '0', bundle].map(shellQuote).join(' ');
    outcomes.cleanup = await packageCommand(['shell', cmd], 8000, () => { removeAttempted = true; }, false);
    need(outcomes.cleanup === 'SUCCESS_LINE', 'fixture uninstall did not return Success');
    // -u includes uninstalled-for-user rows. A newly installed, user-0-only
    // test package must disappear completely, not leave a data-retained entry.
    outcomes.cleanup = 'ABSENCE_UNVERIFIED';
    need(await absentForAll(bundle), 'fixture absence after uninstall is unverified');
    removed = true;
    outcomes.cleanup = 'ABSENCE_VERIFIED';
  };

  try {
    const requestDeadline = now() + seconds * 1000;
    hardDeadline = now() + profile.maxLeaseSec * 1000;
    if (session?.resume) { sessionId = session.resume; issued = true; } else {
    await timed('idle', async () => {
      const listing = await call('list', '--scope', 'public', '--os', 'android', '--device-type', 'physical',
        '--usage', 'idle', '--connect-state', 'online', '--country', profile.country, '--keyword', serial);
      const rows = listing.devices?.filter(row => row.serial === serial) ?? [];
      need(rows.length === 1 && rows[0].type === 1 && rows[0].os === 1 && rows[0].sessionUsage === 1
        && rows[0].country === profile.country && rows[0].model === model && rows[0].sdk === sdk, 'selected device is not a matching idle public Dora Android');
      session?.checkCandidate(rows[0]);
      need(!session?.idc || deviceIdc(rows[0].idc) === session.idc, 'Dora Android candidate IDC changed');
      suspectConfirmation = checkCandidateVendor(rows[0].manufacturer, allowedVendor);
      const current = await get();
      need(!session?.idc || deviceIdc(current.device.idc) === session.idc, 'Dora Android idle IDC changed');
      need(current.online && current.session.usage === 1 && !(await findOccupied(call, serial)), 'selected Dora phone is not idle');
      if (session) {
        session.checkCandidate({ serial, model });
        need(current.device.os === 1 && current.device.device_type === 1 && current.device.country === profile.country
          && current.device.model === model && current.device.sdk === sdk, 'Dora idle detail does not match the candidate');
      }
    });
    assertRunning();
    hardDeadline = now() + profile.maxLeaseSec * 1000;
    await timed('occupy', async () => {
      issued = true;
      let result;
      const attemptedAt = now();
      try {
        result = await call('occupy', '--serial', serial, '--time-sec', String(seconds));
        need(typeof result.session_id === 'string' && result.session_id.length > 0, 'Dora occupy did not return a lease generation');
      }
      catch (error) {
        try {
          const observed = await settleOccupy(call, serial, attemptedAt, seconds, now);
          if (observed.neverOccupied) { issued = false; cleanup.release = 'never occupied'; }
          else {
            sessionId = observed.sessionId;
            session?.recordLease?.({ providerGeneration: sessionId, expiresAt: new Date(observed.expiresAt).toISOString() });
          }
        } catch { /* Ambiguous ownership retains quarantine. */ }
        throw error;
      }
      sessionId = result.session_id;
    });
    }
    await timed('leaseReadback', async () => {
      const current = await get();
      providerDeadline = epoch(current.session.to_release_at);
      deadline = Math.min(requestDeadline, providerDeadline);
      need(now() + 35_000 < deadline, 'Dora expiry is unverified or too close');
      await owned(current);
      receipt.leaseVerified = true;
      session?.recordLease?.({ providerGeneration: sessionId, expiresAt: new Date(providerDeadline).toISOString() });
    });
    // Only this wrapper dispatches to the transient device, and only while
    // both the registered deadline and the provider's generation are current.
    registered = { ...profile };
    await timed('endpoint', async () => { await gate(); target = endpoint(await call('adb', '--serial', serial)); });
    await timed('connect', async () => {
      await gate();
      adb = startAdb();
      need(privateDevices(await adb.run(['devices', '-l'], 6000)).length === 0, 'private ADB server attached an unexpected transport');
      assertRunning();
      withinLease();
      await adb.run(['connect', target], 8000);
      await verifyTransport();
      need(await shell('getprop', 'ro.serialno') === serial && await shell('getprop', 'ro.product.model') === model
        && await shell('getprop', 'ro.build.version.sdk') === String(sdk)
        && (!session?.osVersion || await shell('getprop', 'ro.build.version.release') === session.osVersion), 'ADB phone serial, model or SDK mismatch');
    });
    if (session) {
      delete receipt.outcomes;
      const remaining = () => deadline - now();
      // Keep a conservative, incremental reserve for cleanup of every dispatched install.
      const reserve = () => 35_000 + (logStream ? 55_000 : 0) + (screenChanged ? 35_000 : 0) + ownedInstalls.size * 55_000 + ownedStages.size * 25_000;
      const assertBudget = (extra = 0) => need(remaining() > reserve() + extra,
        'Dora lease has insufficient time for the action and verified cleanup');
      const verify = bundle => endsLeaseOnFailure(async () => {
        const app = ownedInstalls.get(bundle);
        need(app?.verified, 'package was not verified as installed by this Dora lease');
        await session.guard(bundle);
        await together(checkpoint(), verifyIdentity(bundle, app.sha256));
        return app;
      });
      const install = async (options, recheck) => {
        const bytes = artifactBytes(options.artifact), started = now();
        const transport = usesParallelTransfer(bytes) ? 'parallel-adb-push' : 'adb-install';
        let dispatched = false;
        const recordHealth = outcome => {
          const event = { outcome, bytes, transport, durationMs: now() - started };
          (receipt.installHealth ??= []).push(event);
          session.recordInstallHealth?.(event);
        };
        try {
          return await installApp(options, recheck, () => { dispatched = true; }, () => recordHealth('success'));
        } catch (error) {
          if (error.code === 'TIMEOUT' && error.doraEvidence?.stage === 'staged-install' && error.doraEvidence?.phase === 'push'
            || dispatched && error.code === 'INSTALL_TIMEOUT') recordHealth('timeout');
          throw error;
        }
      };
      const installApp = async ({ bundle, sha256, artifact, ...metadata }, recheck, markDispatched, onVerified) => {
        const bytes = artifactBytes(artifact), parallel = usesParallelTransfer(bytes);
        const transferTimeout = parallel ? androidTransferTimeoutFor(bytes) : androidInstallTimeoutFor(bytes);
        const packageTimeout = parallel ? stagedPackageTimeoutFor(bytes) : transferTimeout;
        const required = 70_000 + transferTimeout + (parallel ? packageTimeout + 75_000 : 0);
        assertBudget(required);
        need(!ownedInstalls.has(bundle), 'Dora never replaces an installed package');
        need(!logStream || !metadata.markerException, 'Dora marker exception does not permit all-buffer capture');
        await checkpoint();
        await session.guard(bundle);
        need(await absentForAll(bundle), 'package already present on Dora; no update or uninstall allowed');
        await checkpoint();
        assertBudget(required);
        let staged, transfer, measure = (_phase, fn) => fn();
        if (parallel) {
          staged = `/data/local/tmp/res-dora-apk-${randomUUID().replaceAll('-', '')}`;
          need(await androidStageAbsent(device, staged), 'Dora staging path was already present');
          need(session.recordStage, 'Dora staged install requires a durable staging journal');
          session.recordStage(staged);
          ownedStages.add(staged);
          transfer = { bundle, bytes, transport: 'parallel-adb-push', pushTimeoutMs: transferTimeout, packageTimeoutMs: packageTimeout, timingsMs: {} };
          (receipt.transfers ??= []).push(transfer);
          measure = async (phase, fn) => {
            const start = performance.now();
            try { return await fn(); }
            catch (error) {
              if (error instanceof DoraError) error.doraEvidence ??= {
                stage: 'staged-install', phase, outcome: error.code === 'TIMEOUT' ? 'TIMEOUT' : UNKNOWN,
              };
              throw error;
            } finally { transfer.timingsMs[phase] = Math.round(performance.now() - start); }
          };
          await transferAndroidApk({ artifact, bytes, sha256, dir: staged, timeout: transferTimeout, device, checkpoint, timed: measure });
          await checkpoint();
          await session.guard(bundle);
          need(await absentForAll(bundle), 'package already present on Dora; no update or uninstall allowed');
          await checkpoint();
          assertBudget(70_000 + packageTimeout);
        }
        if (recheck) {
          await recheck();
          await checkpoint();
        }
        session.recordInstall?.({ bundle, sha256 });
        const app = { sha256, ...metadata, verified: false };
        // Package Manager reads the assembled file on the phone; ADB only sends
        // the command and receives the result, as with adb install --no-streaming.
        const args = staged ? ['shell', ['pm', 'install', '-g', '--user', '0', `${staged}/app.apk`].map(shellQuote).join(' ')]
          : ['install', '-g', '--user', '0', artifact];
        const outcome = await measure('packageInstall', () => packageCommand(args, packageTimeout,
          () => { markDispatched(); ownedInstalls.set(bundle, app); }, true));
        app.installOutcome = outcome;
        // A lost shell reply does not prove the provider-side PM command exited.
        uncertainStagedInstall ||= !!staged && ['TIMEOUT', 'CONFIRM_PENDING_SUSPECTED', 'COMMAND_UNVERIFIED',
          'COMMAND_FAILED', 'UNRECOGNIZED_REPLY'].includes(outcome);
        if (outcome === 'TIMEOUT' || outcome === 'CONFIRM_PENDING_SUSPECTED') {
          throw Object.assign(new DoraError(`Dora install: INSTALL_TIMEOUT (${outcome})`), {
            code: 'INSTALL_TIMEOUT', doraEvidence: { stage: 'install', phase: staged ? 'packageInstall' : 'adbInstall',
              outcome: 'INSTALL_TIMEOUT', timeoutMs: packageTimeout, packageOutcome: outcome },
          });
        }
        need(outcome === 'SUCCESS_LINE', `Dora install: ${outcome}`);
        await measure('installedHash', async () => {
          await checkpoint();
          await installedOnlyForUser0(bundle);
          await verifyApk(bundle, sha256);
        });
        onVerified();
        if (staged) {
          await measure('stagingCleanup', () => removeAndroidStage(device, staged));
          ownedStages.delete(staged);
        }
        app.verified = true;
        return { bundle, sha256, installOutcome: outcome, ...(transfer && { transfer }) };
      };
      const renew = async seconds => {
        await checkpoint();
        // Bound both additive and from-now interpretations of the provider API.
        need(providerDeadline + seconds * 1000 + 15_000 <= hardDeadline,
          'Dora renewal would exceed the four-hour lease limit');
        try { await call('renew', '--serial', serial, '--time-sec', String(seconds)); } catch { /* Read back; do not resend. */ }
        const current = await get(), row = await findOccupied(call, serial);
        const renewed = epoch(current.session.to_release_at);
        need(matchGeneration(current, row, sessionId) && renewed > providerDeadline && renewed <= hardDeadline,
          'Dora renewal was not verified on the original generation');
        providerDeadline = renewed;
        deadline = renewed;
        logStream?.setDeadline(deadline - now());
        await checkpoint();
        const expiresAt = new Date(renewed).toISOString();
        session?.recordLease?.({ providerGeneration: sessionId, expiresAt });
        (receipt.renewals ??= []).push({ expiresAt });
      };
      const recover = async (packages, stages = []) => {
        for (const dir of stages) ownedStages.add(dir);
        for (const { bundle, sha256 } of packages) {
          assertBudget(55_000);
          await checkpoint();
          await session.guard(bundle);
          if (!await absentForAll(bundle)) {
            await installedOnlyForUser0(bundle);
            await verifyApk(bundle, sha256);
          }
          ownedInstalls.set(bundle, { sha256, verified: true, installOutcome: 'RECOVERY_JOURNAL' });
        }
        await checkpoint();
      };
      const assertAbsent = async bundle => {
        await checkpoint();
        await session.guard(bundle);
        need(await absentForAll(bundle), 'quarantined package still present; no removal on a different lease');
        await checkpoint();
      };
      const nativeInput = async (args, beforeDispatch, mark) => {
        assertBudget(45_000);
        await beforeDispatch?.();
        await checkpoint();
        mark?.('UNKNOWN');
        await nativeAndroidInput(serial, args);
        mark?.('SENT');
        await checkpoint();
      };
      const nativeScreen = async () => {
        assertBudget(55_000);
        await checkpoint();
        const data = await nativeAndroidScreen(serial);
        await checkpoint();
        return data;
      };
      await session.serve({ serial, model, sdk, idc: receipt.idc, idcSelection: receipt.idcSelection, deadline: () => deadline, remaining, reserve, assertBudget, checkpoint,
        ...(receipt.inventoryDrift && { inventoryDrift: receipt.inventoryDrift }),
        checkedUsers, assertAbsent, recover, verify, install, renew, prepareScreen, foreground, inputWindow, captureScreen, startTrace, shell, device, dump, screenState,
        nativeInput, nativeScreen, resizeMainLog, restoreMainLog, startLogStream, stopLogStream, markLogPhase, hasMarkerException: () => [...ownedInstalls.values()].some(app => app.markerException),
        markPower: state => { screenBeforeWake ??= state; screenChanged = true; } });
      receipt.status = 'PASS';
    } else {
      await timed('install', async () => {
        await gate();
        await verifyTransport();
        await guard();
        need(await absentForAll(bundle), 'fixture was already present; no update or uninstall allowed');
        await authorize();
        await gate();
        await verifyTransport();
        const outcome = await packageCommand(['install', '--user', '0', fixture.artifact], androidInstallTimeoutFor(artifactBytes(fixture.artifact)), () => { installIssued = true; }, true);
        if (installIssued) outcomes.install = outcome;
        need(outcome === 'SUCCESS_LINE', 'ADB install did not return Success');
        await installedOnlyForUser0(bundle);
        await verifyApk(bundle, sha256);
      });
      await timed('launch', async () => {
        await gate();
        await verifyTransport();
        await checkedUsers();
        await verifyApk(bundle, sha256);
        await prepareScreen();
        await gate();
        await verifyTransport();
        const result = await shell('am', 'start', '-W', '--user', '0', '-n', `${bundle}/${activity}`);
        need(/^Status:\s*ok\s*$/m.test(result), 'fixture launch did not return Status: ok');
        receipt.activityMs = {
          total: Number(result.match(/^TotalTime:\s*(\d+)/m)?.[1] ?? NaN),
          wait: Number(result.match(/^WaitTime:\s*(\d+)/m)?.[1] ?? NaN),
        };
      });
      await timed('foreground', async () => {
        await gate();
        await verifyTransport();
        for (let attempt = 0; ; attempt++) {
          assertRunning();
          try { await foreground(bundle); break; }
          catch (error) {
            if (attempt === 5 || error.message !== 'Dora app foreground unverified') throw error;
            await delay(500);
          }
        }
      });
      await timed('screenshot', async () => {
        await gate(); await verifyTransport(); await foreground(bundle);
        const png = await device(['exec-out', 'screencap', '-p']);
        need(png.length > 33 && png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
          && png.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex')), 'Dora screenshot was not a complete PNG');
        await foreground(bundle);
        assertRunning();
        writeNew(screenshot, png);
      });
      await timed('logs', async () => {
        await gate(); await verifyTransport();
        const pid = await shell('pidof', '-s', bundle);
        need(/^[1-9]\d*$/.test(pid), 'fixture PID is unverified');
        const output = await device(['logcat', '-d', '--pid', pid, '-v', 'brief', '-s', `${fixture.tag}:I`, '*:S']);
        need(await shell('pidof', '-s', bundle) === pid, 'fixture PID changed during log capture');
        need(text(output).split(/\r?\n/).some(line => {
          const row = /^I\/([A-Za-z0-9]+)\s*\(\s*(\d+)\): (.*)$/.exec(line);
          return row?.[1] === fixture.tag && row[2] === pid && row[3] === fixture.marker;
        }), 'fixture marker missing in PID-filtered logcat');
        assertRunning();
        writeNew(log, `${fixture.marker}\n`);
      });
      await timed('uninstall', () => uninstall());
      receipt.status = 'PASS';
    }
  } catch (error) {
    receipt.failure = safeMessage(error);
    if (error.code === 'INSTALL_TIMEOUT') receipt.failureCode = error.code;
    if (error.code === 'QUOTA') Object.assign(receipt, { status: 'QUOTA', current: error.current, limit: error.limit });
    if (error instanceof DoraError && error.doraEvidence) receipt.failureDetails = error.doraEvidence;
    if (lastUserInventory) receipt.userInventory = lastUserInventory;
  } finally {
    cleaningUp = true;
    if (logStream) {
      cleanup.logStream = UNKNOWN;
      try { await stopLogStream('lease-close'); }
      catch { /* Never publish unmasked output. Continue with device cleanup. */ }
    }
    try { await restoreMainLog(); } catch { /* Keep unverified cleanup in quarantine. */ }
    if (installIssued && !removed && !removeAttempted) {
      try { await timed('cleanupUninstall', () => uninstall(true)); } catch {
        if (lastUserInventory) receipt.userInventory ??= lastUserInventory;
      }
    }
    if (session) {
      receipt.packages = [];
      for (const [bundle, app] of [...ownedInstalls].reverse()) {
        const row = { bundle, sha256: app.sha256, installOutcome: app.installOutcome, cleanup: UNKNOWN,
          ...(app.coverage && { coverage: app.coverage, coverageEvidence: app.coverageEvidence }),
          ...(app.markerException && { markerException: app.markerException }) };
        receipt.packages.push(row);
        try {
          await checkpoint(true);
          await session.guard(bundle);
          if (!await absentForAll(bundle)) {
            await installedOnlyForUser0(bundle);
            await verifyApk(bundle, app.sha256);
            await session.guard(bundle);
            await checkpoint(true);
            const cmd = ['pm', 'uninstall', '--user', '0', bundle].map(shellQuote).join(' ');
            row.uninstallOutcome = await packageCommand(['shell', cmd], 8000, undefined, false);
            await checkpoint(true);
            need(await absentForAll(bundle), 'Dora package absence was not verified');
          }
          await gate(true);
          row.cleanup = 'ABSENCE_VERIFIED';
        } catch { /* Never retry or remove bytes not proven to be owned by this lease. */ }
      }
      cleanup.packages = receipt.packages.some(row => row.cleanup === UNKNOWN) ? UNKNOWN : 'all absent';
      if (uncertainStagedInstall) cleanup.packageInstall = UNKNOWN;
      if (ownedStages.size || receipt.transfers?.length) {
        cleanup.staging = 'all absent';
        for (const dir of ownedStages) {
          try {
            await checkpoint(true);
            await removeAndroidStage(device, dir);
          } catch { cleanup.staging = UNKNOWN; }
        }
      }
    }
    if (screenChanged) {
      cleanup.screen = UNKNOWN;
      try {
        await timed('restoreScreen', async () => {
          await gate(true);
          await verifyTransport();
          await checkedUsers();
          const desired = session ? screenBeforeWake.screen : 'off-or-dozing';
          if (session) {
            const state = await screenState();
            need(state.secure === false && state.locked === false && forUser0(state), 'Dora screen restoration is not safe');
            if (state.screen !== desired) {
              await checkpoint(true);
              await shell('input', 'keyevent', desired === 'on' ? 'KEYCODE_WAKEUP' : 'KEYCODE_SLEEP');
            }
          } else {
          await shell('input', 'keyevent', 'KEYCODE_SLEEP');
          }
          receipt.screenAfterRestore = await screenState();
          if (receipt.screenAfterRestore.screen === desired) cleanup.screen = `restored-${desired}`;
        });
      } catch { /* Release still runs when screen restoration cannot be verified. */ }
    }
    if (!session) cleanup.fixture = removed ? 'absent' : installIssued ? UNKNOWN : 'unchanged';
    if (adb) {
      cleanup.disconnect = UNKNOWN;
      try {
        await timed('disconnect', async () => {
          await adb.run(['disconnect', target], 4000);
          if (privateDevices(await adb.run(['devices', '-l'], 4000)).length === 0) cleanup.disconnect = 'disconnected';
        });
      } catch { /* Stop the owned server regardless. */ }
      try { cleanup.adb = await adb.close() ? 'stopped' : UNKNOWN; } catch { cleanup.adb = UNKNOWN; }
    }
    if (issued) {
      cleanup.release = UNKNOWN;
      try {
        await timed('release', async () => {
          // No generation in a timed-out/malformed occupy response: do not
          // release by serial, even if the same account now owns that phone.
          const current = await get(), row = await findOccupied(call, serial);
          if (!sessionId) return;
          const gone = (observed, occupied) => (observed.session.usage === 1 || observed.session.session_id !== sessionId)
            && (!occupied || occupied.sessionOccupier !== current.session.occupier);
          if (gone(current, row)) { cleanup.release = 'generation absent'; return; }
          if (!matchGeneration(current, row, sessionId) || now() + 15_000 >= epoch(current.session.to_release_at)) return;
          try { await call('release', '--serial', serial); } catch { /* Read back; never resend. */ }
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt) await delay(500);
            const observed = await get(), occupied = await findOccupied(call, serial);
            if (gone(observed, occupied)) { cleanup.release = 'generation absent'; return; }
          }
        });
      } catch { /* No release without current ownership and generation proof. */ }
    }
    if (registered) { registered = undefined; cleanup.registration = 'deregistered'; }
    if (Object.values(cleanup).includes(UNKNOWN)) receipt.status = UNKNOWN;
  }
  return receipt;
}

async function prepareDoraFixture(profile, root, artifact, suppliedSha, scratch) {
  const signing = path.join(root, 'user-signing');
  const { fixture } = profile;
  let entry, receipt, identity;
  try {
    const matches = readJson(path.join(signing, 'registry.json')).entries.filter(row => row.id === fixture.registration);
    need(matches.length === 1, 'Dora fixture signing registration is missing or ambiguous');
    [entry] = matches;
    const identities = readJson(path.join(signing, 'identities.json')).identities.filter(row => row.id === fixture.identity);
    need(identities.length === 1, 'Dora fixture signing identity is missing or ambiguous');
    [identity] = identities;
    receipt = readJson(path.join(signing, 'receipts', `${fixture.registration}.json`));
  } catch (error) {
    if (error instanceof DoraError) throw error;
    throw new DoraError('Dora fixture signing registration, identity or receipt unavailable');
  }
  const expiry = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
  const registrationExpiry = typeof entry.expires_at === 'string' && expiry.test(entry.expires_at) ? Date.parse(entry.expires_at) : NaN;
  need(entry.enabled === true && registrationExpiry > Date.now(), 'Dora fixture signing registration is disabled or expired');
  const scope = typeof identity.covers === 'string' &&
    /^([A-Za-z0-9_-]+) only; package ([A-Za-z0-9_.]+) only(?: \([^;\r\n]*\))?(?:; [^\r\n]+)?$/.exec(identity.covers);
  const { enabled = true, disabled = false, revoked = false } = identity;
  need(identity.platform === 'android' && identity.certSha256 === fixture.certSha256
    && enabled === true && disabled === false && revoked === false && !identity.revokedAt && !identity.revoked_at
    && scope?.[1] === profile.kind && scope[2] === fixture.bundle
    && Array.isArray(identity.applicationIds) && identity.applicationIds.length === 1 && identity.applicationIds[0] === fixture.bundle,
  'Dora fixture signing identity does not match the approved device, package or certificate');
  need(entry.kind === 'android-apk' && entry.approved_card === profile.card && entry.identity_id === fixture.identity
    && entry.input?.sha256 === fixture.inputSha256 && entry.expected_certificate?.sha256 === fixture.certSha256
    && entry.output?.application_id === fixture.bundle && entry.output.target_device === profile.kind
    && entry.output.target_sdk === fixture.targetSdk && typeof entry.output.path === 'string' && readProjectAliases(root).samePath(entry.output.path, artifact)
    && receipt.status === 'PASS' && receipt.id === fixture.registration && receipt.identityId === fixture.identity
    && receipt.inputSha256 === fixture.inputSha256 && receipt.outputSha256 === suppliedSha
    && receipt.certSha256 === fixture.certSha256 && receipt.applicationId === fixture.bundle && receipt.targetSdk === fixture.targetSdk,
  'Dora fixture registration, signed receipt or SHA-256 does not match the approved scope');
  const stat = fs.statSync(artifact);
  need(stat.isFile() && stat.size <= 1024 * 1024, 'expected the small registered Dora APK');
  const staged = path.join(scratch, 'fixture.apk');
  const bytes = fs.readFileSync(artifact);
  need(hash(bytes) === suppliedSha, 'Dora signed APK SHA-256 mismatch');
  writeNew(staged, bytes);
  const signer = entry.method?.apksigner;
  need(typeof signer === 'string' && path.isAbsolute(signer) && path.basename(signer) === 'apksigner', 'registered Android signer path is invalid');
  const verifyEnv = { ...process.env, ...(entry.method.java_home && { JAVA_HOME: entry.method.java_home }) };
  const certs = text(await checked(signer, ['verify', '--print-certs', staged], 'fixture certificate verification', { env: verifyEnv }));
  const signers = [...certs.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-f0-9]{64})\s*$/gm)].map(row => row[1]);
  need(signers.length === 1 && signers[0] === fixture.certSha256, 'Dora fixture certificate mismatch');
  const aapt = path.join(path.dirname(signer), 'aapt2');
  const badging = text(await checked(aapt, ['dump', 'badging', staged], 'fixture manifest verification'));
  const packageLine = badging.match(/^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'(?: |$)/m);
  const permissions = text(await checked(aapt, ['dump', 'permissions', staged], 'fixture permission check'));
  need(packageLine?.[1] === fixture.bundle && `${packageLine[3]}/${packageLine[2]}` === fixture.version
    && badging.split(/\r?\n/).includes(`sdkVersion:'${fixture.minSdk}'`)
    && badging.split(/\r?\n/).includes(`targetSdkVersion:'${fixture.targetSdk}'`) && permissions === `package: ${fixture.bundle}`,
  'Dora fixture manifest, version or requested permissions differ from the blank APK');
  return { ...fixture, artifact: staged, sha256: suppliedSha, registrationExpiry };
}

export async function doraCli(args, { profile, root, lock }) {
  const values = new Map();
  const required = ['by', 'project', 'task', 'serial', 'model', 'sdk', 'artifact', 'sha256', 'screenshot', 'log'];
  for (let i = 0; i < args.length; i += 2) {
    const arg = args[i], name = arg.slice(2), value = args[i + 1];
    need(arg.startsWith('--') && [...required, 'seconds', 'allow-confirmation-vendor'].includes(name) && !values.has(name)
      && value && !/[\r\n\0]/.test(value), doraUsage);
    values.set(name, value);
  }
  need(required.every(key => values.has(key)), doraUsage);
  const { by, project, task, serial, model, artifact, sha256, screenshot, log } = Object.fromEntries(values);
  const sdk = Number(values.get('sdk')), seconds = Number(values.get('seconds') ?? Math.min(1800, profile.maxLeaseSec));
  const allowedVendor = values.get('allow-confirmation-vendor')?.toLowerCase();
  need([by, project, task].every(value => idPattern.test(value)) && serialPattern.test(serial)
    && (allowedVendor === undefined || confirmationVendors.includes(allowedVendor))
    && model.length >= 2 && model.length <= 40 && doraModelPattern.test(model)
    && Number.isInteger(sdk) && sdk >= profile.fixture.minSdk && sdk <= 99
    && Number.isInteger(seconds) && seconds >= 90 && seconds <= Math.min(1800, profile.maxLeaseSec)
    && shaPattern.test(sha256) && [artifact, screenshot, log].every(file => path.isAbsolute(file) && path.normalize(file) === file)
    && artifact.endsWith('.apk') && screenshot.endsWith('.png') && /\.(log|txt)$/.test(log)
    && !fs.lstatSync(screenshot, { throwIfNoEntry: false }) && !fs.lstatSync(log, { throwIfNoEntry: false }), doraUsage);
  need(os.hostname() === profile.host, 'Dora operations require the approved main-mini executor');
  for (const dest of [screenshot, log]) fs.accessSync(path.dirname(dest), fs.constants.W_OK);
  const parent = process.ppid;
  let interrupted = false;
  const stop = () => { interrupted = true; };
  const assertRunning = () => need(!interrupted && process.ppid === parent && parent > 1, 'Dora device wrapper interrupted or owner exited');
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'res-dora-apk-'));
  for (const signal of signals) process.on(signal, stop);
  try {
    const authorize = () => readDoraGrant(path.join(root, 'board'),
      { cardId: profile.card, project, device: profile.kind, bundle: profile.fixture.bundle }, { testSha256: sha256 });
    await authorize();
    const fixture = await prepareDoraFixture(profile, root, artifact, sha256, scratch);
    const guard = async () => {
      const result = await command(process.execPath, [path.join(here, 'device-apps.mjs'), 'check', root, serial, fixture.bundle, project], 'Dora device-app guard');
      need(result.code === 5 && text(result.output) === 'UNREGISTERED', 'Dora device-app guard refused; check app ownership before proceeding');
    };
    const assertActive = () => {
      assertRunning();
      need(fixture.registrationExpiry > Date.now(), 'Dora fixture signing registration expired');
    };
    return await lock(doraDeviceLock('android', serial), assertActive, async () => {
      const { requireNoQuarantine } = await import('./dora-android-quarantine.mjs');
      requireNoQuarantine(root, serial);
      await authorize();
      await guard();
      assertActive();
      return runDoraLease({ profile, serial, model, sdk, seconds, fixture, screenshot, log, allowedVendor }, { assertRunning: assertActive, guard, authorize });
    });
  } catch (error) {
    throw new DoraError(safeMessage(error));
  } finally {
    for (const signal of signals) process.off(signal, stop);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
