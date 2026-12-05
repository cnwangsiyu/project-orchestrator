import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { androidLaunchFocus, androidScreen, shellQuote, UNKNOWN } from './device-platform.mjs';
import { deviceTool } from './device-tools.mjs';
import { doraUsage } from './dora-usage.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const shaPattern = /^[a-f0-9]{64}$/;
const idPattern = /^[A-Za-z0-9._-]{1,120}$/;
const serialPattern = /^[A-Za-z0-9-]{4,80}$/;
const hash = data => createHash('sha256').update(data).digest('hex');
const text = value => value.toString().trim();
const writeNew = (file, data) => fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const epoch = value => Number.isSafeInteger(value) && value > 0 ? value * 1000 : NaN;

class DoraError extends Error {}
const need = (condition, message) => { if (!condition) throw new DoraError(message); };
const safeMessage = error => error instanceof DoraError ? error.message : 'Dora operation could not be verified';

function command(exe, args, label, { env, timeout = 15_000, captureStderr = false } = {}) {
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

async function checked(exe, args, label, opts) {
  const { code, output } = await command(exe, args, label, opts);
  need(code === 0, `${label}: command failed`);
  return output;
}

async function dora(verb, ...args) {
  const { code, output } = await command('bytedcli', ['--no-auto-upgrade', '--json', '--http-retry-count', '0',
    '--http-timeout-ms', '10000', 'dora', 'device', verb, ...args], `Dora ${verb}`);
  let envelope;
  try { envelope = JSON.parse(output); } catch { throw new DoraError(`Dora ${verb}: no structured result`); }
  need(!envelope?.error?.auth_command, `Dora ${verb}: authentication required`);
  need(code === 0 && envelope?.status === 'success' && envelope.data && typeof envelope.data === 'object', `Dora ${verb}: command failed`);
  return envelope.data;
}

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
    async run(args, timeout, { packageReply = false } = {}) {
      await ready;
      need(!dead, 'private ADB supervisor exited');
      const argv = ['-H', '127.0.0.1', '-P', String(port), ...args];
      return packageReply
        ? command(adb, argv, 'private ADB', { env, timeout, captureStderr: true })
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

function detail(data, serial) {
  const info = data.device_info;
  need(info?.device?.serial === serial && Number.isInteger(info?.device_usage_session?.usage), 'Dora detail did not identify the device and usage');
  return { device: info.device, online: info.device_state?.state === 2, session: info.device_usage_session };
}

async function findOccupied(call, serial) {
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

const matchGeneration = (device, row, sessionId) => device.session.session_id === sessionId
  && device.session.usage === 2 && row?.sessionUsage === 2 && !!device.session.occupier
  && row.sessionOccupier === device.session.occupier;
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

function checkCandidateVendor(manufacturer, allowedVendor) {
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

export async function runDoraLease({ profile, serial, model, sdk, seconds, fixture, screenshot, log, allowedVendor }, {
  call = dora, startAdb = privateAdb, assertRunning = () => {}, now = Date.now, guard,
} = {}) {
  const receipt = { status: 'FAILED', kind: profile.kind, serial, model, sdk, leaseVerified: false, timingsMs: {}, cleanup: {},
    outcomes: { install: 'NOT_DISPATCHED', cleanup: 'NOT_ATTEMPTED' } };
  const { timingsMs, cleanup, outcomes } = receipt;
  const timed = async (name, fn) => {
    const start = performance.now();
    try { return await fn(); } finally { timingsMs[name] = Math.round(performance.now() - start); }
  };
  let issued = false, sessionId, registered, adb, target, transport, installIssued = false, removed = false;
  let deadline, suspectConfirmation = false, removeAttempted = false, cleaningUp = false;
  let screenBeforeWake, screenChanged = false;
  const { bundle, activity, sha256 } = fixture;
  const get = async () => detail(await call('get', '--serial', serial), serial);
  const owned = async (device) => {
    device ??= await get();
    const row = await findOccupied(call, serial);
    need(matchGeneration(device, row, sessionId), 'Dora lease generation or current occupancy changed');
    need(epoch(device.session.to_release_at) >= deadline && device.online
      && device.device.os === 1 && device.device.device_type === 1 && device.device.model === model
      && device.device.sdk === sdk && device.device.country === profile.country, 'Dora lease detail differs from the selected Android device');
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
    const rows = privateDevices(await adb.run(['devices', '-l'], 4000));
    const [device, state, ...fields] = (rows[0] ?? '').split(/\s+/);
    const selector = fields.find(value => /^transport_id:[1-9]\d*$/.test(value))?.slice(13);
    need(rows.length === 1 && device === target && state === 'device' && selector
      && (!transport || selector === transport), 'private ADB transport is missing, changed or not exclusive');
    transport = selector;
  };
  const device = async (args, timeout = 8000, { onDispatch, packageReply = false } = {}) => {
    if (!cleaningUp) assertRunning();
    withinLease();
    need(transport, 'private ADB transport was not verified');
    onDispatch?.();
    return adb.run(['-t', transport, ...args], Math.min(timeout, deadline - now() - 4000), { packageReply });
  };
  const packageCommand = async (args, timeout, onDispatch, installing) => {
    try { return packageOutcome(await device(args, timeout, { onDispatch, packageReply: true }), installing); }
    catch (error) {
      if (error.code === 'TIMEOUT') return installing && suspectConfirmation ? 'CONFIRM_PENDING_SUSPECTED' : 'TIMEOUT';
      if (error instanceof DoraError) return 'COMMAND_UNVERIFIED';
      throw error;
    }
  };
  const shell = async (...args) => text(await device(['shell', args.map(shellQuote).join(' ')]));
  let lastUserInventory;
  const checkedUsers = async () => {
    lastUserInventory = [];
    try {
      const { users, complete } = androidUsers(await shell('cmd', 'user', 'list', '-v', '--all'), sdk);
      lastUserInventory = users.map(({ id, type, flags }) => ({ id, ...(type && { type }), flags }));
      need(complete, 'Dora Android user inventory is unverified');
      need(users.some(({ id }) => id === 0) && users.every(({ id, profile, full }) =>
        id === 0 ? !profile && (full || sdk < 33) : profile && !full), 'Dora Android has a full or unverified secondary user');
      need(await shell('am', 'get-current-user') === '0', 'Dora Android user 0 is not active');
      return users.map(({ id }) => id);
    } catch (error) {
      receipt.userInventory = lastUserInventory;
      throw error;
    }
  };
  const present = async id => {
    const rows = (await shell('pm', 'list', 'packages', '-u', '--user', String(id), bundle)).split(/\r?\n/).filter(Boolean);
    need(rows.every(line => /^package:[A-Za-z0-9_.]+$/.test(line)), 'Android package inventory unverified');
    return rows.includes(`package:${bundle}`);
  };
  const absentForAll = async () => {
    for (const id of await checkedUsers()) if (await present(id)) return false;
    return true;
  };
  const installedOnlyForUser0 = async () => {
    const ids = await checkedUsers();
    need(await present(0), 'fixture presence after install is unverified');
    if (ids.length === 1) return;
    // `-u` also lists globally known packages. Read the exact package's installed
    // bits to distinguish a hidden install from an uninstalled profile entry.
    const states = fixtureInstallStates(await shell('dumpsys', 'package', bundle), bundle);
    need(states.size === ids.length && ids.every(id => states.has(id)) && states.get(0), 'fixture per-user install state is unverified');
    need(ids.every(id => id === 0 || !states.get(id)), 'fixture was installed outside Android user 0');
  };
  const verifyApk = async () => {
    const apk = (await shell('pm', 'path', '--user', '0', bundle)).match(/^package:(\/data\/app\/[A-Za-z0-9_./=+~-]+\/base\.apk)$/)?.[1];
    need(apk, 'installed fixture is missing or not a single base APK');
    const gotHash = (await shell('sha256sum', apk)).match(/^([a-f0-9]{64})\s+\//)?.[1];
    need(gotHash === sha256, 'installed fixture SHA-256 differs from the signed APK');
  };
  const dump = async (name, ...args) => {
    const start = performance.now();
    let output = '', outcome = 'COMMAND_UNVERIFIED';
    try {
      // Bound both the Android service dump and the ADB/network wait. The
      // display summary includes focus fields omitted by `window windows`.
      output = text(await device(['shell', ['dumpsys', '-t', '5', ...args].map(shellQuote).join(' ')], 12_000));
      outcome = /DUMP TIMEOUT|dump timed out/i.test(output) ? 'TIMEOUT'
        : /Permission Denial|Can't find service/i.test(output) ? 'COMMAND_UNVERIFIED' : 'PASS';
    } catch (error) {
      outcome = error.code === 'TIMEOUT' ? 'TIMEOUT' : 'COMMAND_UNVERIFIED';
    }
    (receipt.probes ??= {})[name] = { outcome, durationMs: Math.round(performance.now() - start) };
    return { output: outcome === 'PASS' ? output : '', outcome };
  };
  const screenState = async () => {
    const power = await dump('power', 'power');
    const policy = await dump('keyguard', 'window', 'policy');
    return androidScreen(power.output, policy.output, { keyguardDetails: true });
  };
  const unlocked = state => state.screen === 'on' && state.locked === false && state.secure === false
    && (state.keyguardUser === undefined || state.keyguardUser === 0);
  const prepareScreen = async () => {
    screenBeforeWake = await screenState();
    receipt.screenBeforeWake = screenBeforeWake;
    need(screenBeforeWake.secure === false, 'Dora secure or unverified keyguard; no unlock allowed');
    need(screenBeforeWake.keyguardUser === undefined || screenBeforeWake.keyguardUser === 0, 'Dora keyguard user is not Android user 0');
    need(['on', 'off-or-dozing'].includes(screenBeforeWake.screen), 'Dora screen state is unverified');
    // Wake is not an unlock. Never swipe, dismiss keyguard, or enter a PIN.
    await gate();
    await verifyTransport();
    await checkedUsers();
    screenChanged = screenBeforeWake.screen !== 'on';
    await shell('input', 'keyevent', 'KEYCODE_WAKEUP');
    receipt.screenBeforeLaunch = await screenState();
    need(unlocked(receipt.screenBeforeLaunch), 'Dora screen is off, locked or unverified; no unlock allowed');
  };
  const foreground = async () => {
    const window = await dump('windowFocus', 'window', 'displays');
    const activity = await dump('resumedActivity', 'activity', 'activities');
    const { foreground: inFront, focus } = androidLaunchFocus(window.output, activity.output, bundle);
    // Keep only component names, never raw dumps, window titles or activity extras.
    const component = owner => owner ? { packageName: owner.packageName, activity: owner.activity } : null;
    receipt.foregroundEvidence = {
      screen: await screenState(),
      mCurrentFocus: component(focus.mCurrentFocus),
      mFocusedApp: component(focus.mFocusedApp),
      topResumedActivity: component(focus.topResumedActivity),
    };
    const failed = window.outcome !== 'PASS' ? ['windowFocus', window.outcome]
      : activity.outcome !== 'PASS' ? ['resumedActivity', activity.outcome] : null;
    if (failed) throw new DoraError(`Dora foreground ${failed[0]}: ${failed[1]}`);
    // A null window focus may be valid when the fixture is the resumed activity.
    // The shared parser still gives a real foreign or system window priority.
    need(unlocked(receipt.foregroundEvidence.screen) && inFront === true, 'Dora fixture foreground unverified');
  };
  const uninstall = async (cleaning = false) => {
    outcomes.cleanup = 'PRECHECK_UNVERIFIED';
    need(registered?.kind === 'dora-android' && installIssued && !removed && !removeAttempted, 'uninstall requires an install issued by this Dora lease');
    await gate(cleaning);
    await verifyTransport();
    await guard();
    await checkedUsers();
    if (!await present(0)) {
      outcomes.cleanup = 'NOT_PRESENT_BEFORE_UNINSTALL';
      throw new DoraError('fixture is absent from user 0 before uninstall');
    }
    // An install failure can still have committed the APK; require proof on the phone.
    outcomes.cleanup = 'APK_UNVERIFIED';
    await verifyApk();
    outcomes.cleanup = 'PRECHECK_UNVERIFIED';
    await gate(cleaning);
    await verifyTransport();
    const cmd = ['pm', 'uninstall', '--user', '0', bundle].map(shellQuote).join(' ');
    outcomes.cleanup = await packageCommand(['shell', cmd], 8000, () => { removeAttempted = true; }, false);
    need(outcomes.cleanup === 'SUCCESS_LINE', 'fixture uninstall did not return Success');
    // -u includes uninstalled-for-user rows. A newly installed, user-0-only
    // test package must disappear completely, not leave a data-retained entry.
    outcomes.cleanup = 'ABSENCE_UNVERIFIED';
    need(await absentForAll(), 'fixture absence after uninstall is unverified');
    removed = true;
    outcomes.cleanup = 'ABSENCE_VERIFIED';
  };

  try {
    await timed('idle', async () => {
      const listing = await call('list', '--scope', 'public', '--os', 'android', '--device-type', 'physical',
        '--usage', 'idle', '--connect-state', 'online', '--country', profile.country, '--keyword', serial);
      const rows = listing.devices?.filter(row => row.serial === serial) ?? [];
      need(rows.length === 1 && rows[0].type === 1 && rows[0].os === 1 && rows[0].sessionUsage === 1
        && rows[0].country === profile.country && rows[0].model === model && rows[0].sdk === sdk, 'selected device is not a matching idle public Dora Android');
      suspectConfirmation = checkCandidateVendor(rows[0].manufacturer, allowedVendor);
      const current = await get();
      need(current.online && current.session.usage === 1 && !(await findOccupied(call, serial)), 'selected Dora phone is not idle');
    });
    assertRunning();
    const requestDeadline = now() + seconds * 1000;
    await timed('occupy', async () => {
      issued = true;
      const result = await call('occupy', '--serial', serial, '--time-sec', String(seconds));
      need(typeof result.session_id === 'string' && result.session_id.length > 0, 'Dora occupy did not return a lease generation');
      sessionId = result.session_id;
    });
    await timed('leaseReadback', async () => {
      const current = await get();
      deadline = Math.min(requestDeadline, epoch(current.session.to_release_at));
      need(now() + 35_000 < deadline, 'Dora expiry is unverified or too close');
      await owned(current);
      receipt.leaseVerified = true;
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
        && await shell('getprop', 'ro.build.version.sdk') === String(sdk), 'ADB phone serial, model or SDK mismatch');
    });
    await timed('install', async () => {
      await gate();
      await verifyTransport();
      await guard();
      need(await absentForAll(), 'fixture was already present; no update or uninstall allowed');
      await gate();
      await verifyTransport();
      const outcome = await packageCommand(['install', '--user', '0', fixture.artifact], 35_000, () => { installIssued = true; }, true);
      if (installIssued) outcomes.install = outcome;
      need(outcome === 'SUCCESS_LINE', 'ADB install did not return Success');
      await installedOnlyForUser0();
      await verifyApk();
    });
    await timed('launch', async () => {
      await gate();
      await verifyTransport();
      await checkedUsers();
      await verifyApk();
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
        try { await foreground(); break; }
        catch (error) {
          if (attempt === 5 || error.message !== 'Dora fixture foreground unverified') throw error;
          await delay(500);
        }
      }
    });
    await timed('screenshot', async () => {
      await gate(); await verifyTransport(); await foreground();
      const png = await device(['exec-out', 'screencap', '-p']);
      need(png.length > 33 && png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
        && png.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex')), 'Dora screenshot was not a complete PNG');
      await foreground();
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
  } catch (error) {
    receipt.failure = safeMessage(error);
    if (lastUserInventory) receipt.userInventory = lastUserInventory;
  } finally {
    cleaningUp = true;
    if (installIssued && !removed && !removeAttempted) {
      try { await timed('cleanupUninstall', () => uninstall(true)); } catch {
        if (lastUserInventory) receipt.userInventory ??= lastUserInventory;
      }
    }
    if (screenChanged) {
      cleanup.screen = UNKNOWN;
      try {
        await timed('restoreScreen', async () => {
          await gate(true);
          await verifyTransport();
          await checkedUsers();
          await shell('input', 'keyevent', 'KEYCODE_SLEEP');
          receipt.screenAfterRestore = await screenState();
          if (receipt.screenAfterRestore.screen === 'off-or-dozing') cleanup.screen = 'restored-off-or-dozing';
        });
      } catch { /* Release still runs when screen restoration cannot be verified. */ }
    }
    cleanup.fixture = removed ? 'absent' : installIssued ? UNKNOWN : 'unchanged';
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

async function prepare(profile, root, artifact, suppliedSha, scratch) {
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
    && entry.output.target_sdk === fixture.targetSdk && entry.output.path === artifact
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
  const sdk = Number(values.get('sdk')), seconds = Number(values.get('seconds') ?? profile.maxLeaseSec);
  const allowedVendor = values.get('allow-confirmation-vendor')?.toLowerCase();
  need([by, project, task].every(value => idPattern.test(value)) && serialPattern.test(serial)
    && (allowedVendor === undefined || confirmationVendors.includes(allowedVendor))
    && model.length >= 2 && model.length <= 40 && /^[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)*$/.test(model)
    && Number.isInteger(sdk) && sdk >= profile.fixture.minSdk && sdk <= 99
    && Number.isInteger(seconds) && seconds >= 90 && seconds <= profile.maxLeaseSec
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
    const fixture = await prepare(profile, root, artifact, sha256, scratch);
    const guard = async () => {
      const result = await command(process.execPath, [path.join(here, 'device-apps.mjs'), 'check', root, serial, fixture.bundle, project], 'Dora device-app guard');
      need(result.code === 5 && text(result.output) === 'UNREGISTERED', 'Dora device-app guard refused; check app ownership before proceeding');
    };
    const assertActive = () => {
      assertRunning();
      need(fixture.registrationExpiry > Date.now(), 'Dora fixture signing registration expired');
    };
    return await lock('dora-android', assertActive, async () => {
      await guard();
      assertActive();
      return runDoraLease({ profile, serial, model, sdk, seconds, fixture, screenshot, log, allowedVendor }, { assertRunning: assertActive, guard });
    });
  } catch (error) {
    throw new DoraError(safeMessage(error));
  } finally {
    for (const signal of signals) process.off(signal, stop);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
