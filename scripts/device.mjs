#!/usr/bin/env node
import { readProjectAliases } from './lib/project-aliases.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { androidCommandRejected, androidResolvedComponent, artifactDigest, diagnose, fields, iosAlertDisplayName, platform, requireResult, shellQuote, UNKNOWN } from './res/device-platform.mjs';
import { iosFocusObserver } from './res/device-ios-focus.mjs';
import { iosAlertFrameClearance, iosMStaffClearSurface, iosPermissionFrame, iosProfileFrameClearance, iosContactsPage, iosContactsPageFrame } from './res/device-ios-permission-frame.mjs';
import { installerSpaceGap, iosInstallerRefusal, storageInterrupted, storageThresholds, storageWarnings } from './res/device-storage.mjs';
import { cleanupTrigger, readCleanupMarker } from './res/device-unattended-cleanup.mjs';
import { waitForReboot } from './res/device-reboot.mjs';
import { networkRoutes, netrouteSnapshot, routeBaseline, routeLine, routeRemedy, routeVerdict } from './res/device-netroute.mjs';
import { androidRegionFallbacks, androidRegionLog, androidRegionSince, commandText, expectedRegion, iosRegionFallbacks, lastIosRegionLog, regionSummary } from './res/device-region.mjs';
import { maskDeviceTestLog } from './res/device-test-log.mjs';
import { androidRuntimeGrants } from './res/device-runtime-grants.mjs';
import { interactionActions, interactionOptions, interactionCheck, runChecks } from './res/device-interaction.mjs';
import { ownedUrlScheme } from './res/device-url.mjs';
import { mergeRestore, radioAgeSeconds, radioBaseline, radioEvidence, radioFields, radioJournal, radioLeaseInstance, radioMismatch, radioUnverified, radioView, trustNetworkBlock } from './res/device-radio.mjs';
import { maskLogText } from './lib/nightly-audit.mjs';
import { canonicalPath } from './lib/launch-paths.mjs';
import { profiles, leaseProfiles, cableProbe, cableCommand } from './res/device-host.mjs';
import { deviceInvocation } from './res/device-tools.mjs';
import { androidLogCoversSince, logLineFilter, nativeOutputLimit, maxLogGreps, maxLogGrepBytes, iosLifecycleProcesses, iosSystemLogLimit, iosSystemLogFilter } from './res/device-log-filter.mjs';
import { readAndroidAnrTrace } from './res/dora-android-anr.mjs';
import { doraUsage, doraProjectUsage, doraRunTestUsage } from './res/dora-usage.mjs';
import { doraIosUsage } from './res/dora-ios-usage.mjs';
import { doraLeaseCli, leaseUsage, routesDoraIos } from './res/dora-ios-lease.mjs';
import { parseUiSelector, readCardApproval } from './board/card-approval.mjs';
import { recordAndroidScreen } from './res/device-screenrecord.mjs';
import { playFiles } from './res/device-play-file.mjs';
import { observabilityActions, observabilityOptions } from './lib/device-observe.mjs';
import { systemCrashWindow } from './lib/device-observe-crashes.mjs';
import { installedProofIdentity, matchesInstallProof, verifiableInstallIdentity, versionAtLeast } from './res/device-install-proof.mjs';
import { lastDeviceAppVersion, logDeviceAppVersion } from './res/device-app-history.mjs';
import { registeredAppNameAliases } from './res/device-app-names.mjs';
import { appProjectView, deviceAppState, loanWindowInstant, outstandingLoanMessage } from './res/device-app-state.mjs';
import { dvtInstallProgress, dvtInstallReconcileMs, dvtInstallTotalMs, dvtTimeoutIdentity } from './res/device-dvt-install.mjs';
import { readUnattendedProof } from './lib/tiktok-unattended-proof.mjs';
import { deviceLeaseStamp } from './res/device-lease.mjs';
import { recordDeviceProcess } from './lib/worker-process.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const res = path.join(here, 'res/res');
const root = path.resolve(process.env.RES_DIR || path.join(os.homedir(), '.claude/orchestrator/_shared'));
const projectView = () => readProjectAliases(root);
const namePattern = /^[A-Za-z0-9._-]{1,120}$/;
const bundlePattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,253}\.[A-Za-z0-9_-]+$/;
const provenancePattern = /^[a-f0-9]{64}$/;
const legacyOriginalNote = 'original not recorded (loan predates proof recording)';
const wdaOptions = ['wda-session', 'wda-bundle', 'wda-name'];
const preparedTapEndpoint = 'POST /wda/tapRaw';
const scopedRunnerBundle = 'com.example.T44WDA2.xctrunner';
const scopedRunnerProject = 'lynx-view';
const scopedRunnerTask = 'R-iphone11-wda-app-foreground';
const pointTarget = /^point:(\d{1,5}),(\d{1,5})$/;
const alertOptions = ['auto-alerts', 'no-auto-alerts', ...wdaOptions];
const runOptions = ['bundle', 'artifact', 'sha256', 'terminate', 'fresh-container', 'approved-card', ...alertOptions];
const uiInteractionOptions = interactionOptions(wdaOptions);
const options = {
  ...uiInteractionOptions,
  'run-test': [...runOptions, 'tap', 'screenshot', 'region-check', 'expect-region', ...runChecks],
  'reclaim-run': [...runOptions, 'owner-attests-release'],
  region: ['bundle', 'expect-region', 'out'],
  info: [], storage: [], 'app-storage': ['bundle'], apps: ['by-size'], reboot: [], netroute: ['clear'],
  'wda-prepare': ['bundle', 'name', 'wda-bundle', 'prepared-raw'],
  'wda-cleanup': ['bundle', 'name', 'wda-bundle', 'prepared-raw'],
  'wda-status': [...wdaOptions, 'reuse-only', 'calibrate', 'bundle', 'require-prepared-runner'],
  preflight: ['bundle', 'name', 'thermal', 'wake', 'out', 'observe', 'approved-card', 'offline-ok'],
  wake: ['bundle', 'name', 'out', 'approved-card', 'offline-ok'],
  'verify-wake-helper': ['bundle', 'name'],
  'screen-state': ['out'],
  'ensure-unlocked': ['bundle', 'name', 'out', 'offline-ok'],
  'prepare-replacement': ['bundle', 'name', 'version', 'sha256', 'approved-card', 'artifact'],
  'prepare-reclaim': ['bundle', 'name', 'version', 'sha256', 'approved-card', 'owner-attests-release', 'loan-window-ended-at', 'reason'],
  'cancel-reclaim': ['bundle'],
  'cancel-replacement': ['bundle', 'approved-card', 'install-receipt'],
  'borrow-installed': ['bundle', 'approved-card', 'transfer-approved-by', 'reason', 'install-receipt'],
  'reprove-own-build': ['bundle', 'artifact', 'sha256', 'approved-card', 'transfer-approved-by', 'reason', 'receipt'],
  'fresh-container-reinstall': ['bundle', 'artifact', 'sha256', 'approved-card', 'backup-artifact', 'receipt'],
  'replacement-status': ['bundle'],
  'backup-apk': ['bundle', 'out'],
  uninstall: ['bundle', 'name', 'approved-card', 'backup-artifact'],
  install: ['bundle', 'name', 'artifact', 'sha256', 'signer', 'receipt', 'replace-approved-by', 'restore-for', 'reclaim-for', 'approved-card', 'unattended-proof', 'fresh-container', 'backup-artifact', 'owner-waived-restore', 'waiver-reason', 'no-auto-alerts'],
  launch: ['bundle', 'name', 'activity', 'env', 'arg', 'payload-url', 'terminate-existing', 'out', 'receipt', 'seconds', 'approved-card', 'offline-ok', 'check-alerts-only', 'wda-idle-free', ...alertOptions],
  'open-url': ['bundle', 'name', 'url', 'env', 'terminate-existing', 'out', 'seconds', 'approved-card', 'receipt', 'offline-ok', 'dvt-url-argument'],
  dumpsys: ['bundle', 'name', 'service', 'out', 'approved-card'],
  'dismiss-debug-dialog': ['bundle', 'name', 'approved-card', 'out'],
  keyevent: ['bundle', 'name', 'key', 'approved-card', 'out'],
  'ui-dump': ['bundle', 'name', 'approved-card', 'out', 'task-dir', ...wdaOptions],
  tap: ['bundle', 'name', 'approved-card', 'target', 'element-text', 'element-desc', 'element-id', 'row-text', 'task-dir', ...alertOptions, 'x', 'y', 'out', 'prepared-raw'],
  alert: ['bundle', 'name', 'approved-card', 'accept', 'dismiss', 'button', 'out', 'transfer-approved-by', 'reason', ...wdaOptions],
  text: ['bundle', 'name', 'approved-card', 'selector', 'value', 'submit', 'task-dir', 'out', ...wdaOptions],
  terminate: ['bundle', 'name', 'approved-card', 'unattended-proof', 'replace-approved-by', 'reclaim-for', 'yield-cleanup'],
  'anr-trace': ['bundle', 'name', 'approved-card', 'since-receipt', 'out'],
  logs: ['bundle', 'name', 'seconds', 'out', 'approved-card', 'tag', 'since-receipt', 'grep', 'process', 'task-dir'],
  screenshot: ['bundle', 'name', 'out', 'approved-card', 'no-input', 'wake', 'dvt', 'wda', 'task-dir', ...wdaOptions],
  screenrecord: ['bundle', 'name', 'out', 'approved-card', 'seconds'],
  'play-file': ['file', 'player', 'seconds', 'at', 'out'],
  ...observabilityOptions,
  'safe-state': ['snapshot', 'restore', 'preset', 'observe', 'receipt', 'wda-session', 'wda-bundle', 'wda-name', 'manual-readback', 'reason'],
  'verify-developer': ['bundle', 'name', 'out', 'manual', ...alertOptions],
  volume: ['set', 'observe', 'app-receipt'],
  'hand-back': ['state-receipt', 'bundle', 'name', 'receipt'],
  run: ['plan'],
};
const androidOwnedDiagnostics = ['dumpsys', 'keyevent', 'dismiss-debug-dialog', 'ui-dump'];
const androidScopedActions = new Set([...androidOwnedDiagnostics, 'tap', 'text']);
const approvedUiActions = new Set(['ui-dump', 'tap', 'text']);
const androidCardActions = new Set([...androidScopedActions, 'anr-trace', 'open-url', 'logs', 'launch', 'screenshot', 'screenrecord', 'terminate']);
const androidAppKeys = new Set(['HOME', 'BACK']);
const screenOff = (action, opts) => action === 'keyevent' && opts.key === 'POWER';
const androidClockPattern = /^\d{10}\.\d{3,9}$/;
const accountActions = new Set(['wake', 'launch', 'open-url', 'logs', 'screenshot', 'terminate', 'crashes']);
const alertLimit = 10;

class DeviceError extends Error {
  constructor(kind, message, details) {
    super(message);
    this.kind = kind;
    this.details = details;
  }
}
const fail = (kind, message, details) => { throw new DeviceError(kind, message, details); };
const human = (action, details) => fail('NEEDS_HUMAN', `needs human: ${action}`, details);
const textLine = value => typeof value === 'string' && value.length > 0 && !/[\r\n\0\t]/.test(value);
const releaseAlias = 'release-approved-by';
const storageSnapshot = Symbol('storage snapshot for current test session');
const cleanupLaunch = Symbol('verified unattended cleanup launch');
const skipStorageCleanup = Symbol('storage guard is observational only');
const foregroundCalibration = Symbol('read-only WDA foreground calibration');
const preparedCapturePid = Symbol('calibrated PID for prepared post-tap capture');
const preparedRawTarget = Symbol('validated generic prepared raw target');

function rawTapTarget(target) {
  const point = pointTarget.exec(target ?? '');
  if (point) return { kind: 'point', value: `${point[1]},${point[2]}` };
  const label = /^ocr:(.+)$/.exec(target ?? '')?.[1];
  if (label && label.trim() === label && Buffer.byteLength(label) <= 128) return { kind: 'ocr', value: label };
}

function parse(verb, args, global = false, warn = console.error) {
  if (!Object.hasOwn(options, verb)) fail('USAGE', `unknown or forbidden verb ${verb}`);
  const parsed = {};
  for (let i = 0; i < args.length; i++) {
    const alias = verb === 'prepare-reclaim' && args[i] === '--' + releaseAlias;
    const name = alias ? 'owner-attests-release' : args[i].slice(2);
    if (!args[i].startsWith('--') || ![...options[verb], ...(global ? ['by', 'project', 'task'] : [])].includes(name)) {
      const flag = /^--[a-z][a-z0-9-]*$/.test(args[i]) ? ' ' + args[i] : '';
      fail('USAGE', `unknown option${flag} for ${verb}`);
    }
    if (['by-size', 'thermal', 'wake', 'manual', 'submit', 'accept', 'dismiss', 'auto-alerts', 'no-auto-alerts', 'check-alerts-only', 'fresh-container', 'owner-waived-restore', 'terminate', 'terminate-existing', 'audio', 'perfetto', 'clear', 'reuse-only', 'calibrate', 'require-prepared-runner', 'prepared-raw', 'yield-cleanup', 'wda-idle-free', 'dvt-url-argument', 'no-input', 'dvt', 'wda', 'include-system', 'region-check'].includes(name)) {
      if (parsed[name]) fail('USAGE', `duplicate --${name}`);
      parsed[name] = true;
      continue;
    }
    const value = args[++i];
    if (value === undefined || !textLine(value)) fail('USAGE', `missing or invalid --${name}`);
    if (['reason', 'waiver-reason', 'offline-ok'].includes(name) && (!value.trim() || value.length > 500)) {
      fail('USAGE', `--${name} requires a reason of 1–500 characters`);
    }
    if (['arg', 'env', 'grep', 'process'].includes(name) || verb === 'play-file' && name === 'file') {
      if (name === 'process' && (!iosLifecycleProcesses.includes(value) || parsed.process?.includes(value))) {
        fail('USAGE', `--process requires a unique allowlisted iOS lifecycle process: ${iosLifecycleProcesses.join(', ')}`);
      }
      if (name === 'grep' && ((parsed.grep?.length ?? 0) >= maxLogGreps || Buffer.byteLength(value) > maxLogGrepBytes)) {
        fail('USAGE', `--grep accepts at most ${maxLogGreps} strings of 1–${maxLogGrepBytes} UTF-8 bytes`);
      }
      (parsed[name] ??= []).push(value);
    }
    else {
      if (parsed[name] !== undefined) fail('USAGE', `duplicate --${name}`);
      parsed[name] = value;
      if (alias) warn('res: --release-approved-by is deprecated; use --owner-attests-release');
    }
  }
  if (['auto-alerts', 'no-auto-alerts', 'check-alerts-only'].filter(flag => parsed[flag]).length > 1) fail('USAGE', 'conflicting alert flags');
  if (parsed['expect-region'] !== undefined) {
    if (verb === 'run-test' && !parsed['region-check']) fail('USAGE', '--expect-region requires --region-check in run-test');
    try { parsed['expect-region'] = expectedRegion(parsed['expect-region']); }
    catch (error) { fail('USAGE', error.message); }
  }
  if (['region', 'app-storage'].includes(verb) && !bundlePattern.test(parsed.bundle ?? '')) fail('USAGE', `${verb} requires an exact --bundle`);
  return parsed;
}

function runLocal(exe, args, { forwardStderr, ...config } = {}) {
  const result = spawnSync(exe, args, { encoding: 'utf8', timeout: 10_000, ...config });
  if (result.error || result.status !== 0) {
    const err = result.stderr?.trim() || result.error?.code || `exit ${result.status}`;
    const dirtyReturn = exe === res && args[0] === 'return' && result.status === 7;
    fail(dirtyReturn ? 'NETROUTE_NOT_CLEAN' : 'PREFLIGHT_FAILED', `${path.basename(exe)}: ${err}`);
  }
  if (forwardStderr && result.stderr) process.stderr.write(result.stderr);
  return result.stdout.trim();
}

function leaseReader(id, context, profile) {
  if (!['main-mini', 'mini2'].includes(profile.host) || profile.policy === 'never') fail('DEVICE_FORBIDDEN', `${id} is forbidden`);
  if (profile.forbiddenProjects?.some(project => projectView().same(project, context.project))) fail('DEVICE_FORBIDDEN', `${id} is unavailable to this project`);
  let generation;
  return ({ cleanup = false, inFlight = false } = {}) => {
    let observed;
    try { observed = JSON.parse(runLocal(res, ['device-lease', id, context.by])); }
    catch (error) { fail('LEASE_REQUIRED', error.message.replace(/^res: /, '')); }
    if (!projectView().same(observed.project, context.project) || observed.task !== context.task) fail('LEASE_REQUIRED', 'lease project or task mismatch');
    if (observed.preempted && !cleanup && !inFlight) {
      fail('PREEMPTED', `queued normal-priority holder ${observed.preemptWaiter}; restore the declared baseline and res return ${id}`);
    }
    if (!/^[A-Za-z0-9-]{4,80}$/.test(observed.target)) fail('LEASE_REQUIRED', 'invalid registered device selector');
    const hold = fs.lstatSync(path.join(root, 'locks', id + '.d'), { bigint: true, throwIfNoEntry: false });
    if (!hold?.isDirectory()) fail('LEASE_CHANGED', 'device hold disappeared during lease readback');
    const stamp = deviceLeaseStamp(id, observed, hold);
    if (stamp.deadline <= Date.now()) fail('LEASE_EXPIRED', 'recorded lease deadline passed');
    if (generation && generation !== stamp.generation) fail('LEASE_CHANGED', 'lease generation changed during device operation');
    generation = stamp.generation;
    return { ...observed, ...stamp, radioLeaseInstance: radioLeaseInstance(hold),
      startedAtMs: Math.max(observed.start * 1000, Number(hold.birthtimeNs / 1_000_000n)) };
  };
}

// flock remains held by this process's open file description across child
// calls. The file is intentionally persistent so waiters share the same inode.
async function lock(name, checkLease, action, { label = 'transport', mode = 'exclusive', immediate = false } = {}) {
  const file = path.join(root, 'locks', `.device-kit-${name}.lock`);
  const open = target => fs.openSync(target, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  const fds = [open(file)];
  let acquired = false;
  const identity = randomUUID();
  const metadata = (operation, generation = '', currentLabel = label) => spawnSync('python3', ['-B',
    path.join(here, 'res/device-lock.py'), operation, generation, identity, String(process.pid), currentLabel, mode, file + '.metadata'],
  { stdio: ['ignore', 'pipe', 'ignore', ...fds], encoding: 'utf8', timeout: 3000, maxBuffer: 65536 });
  try {
    if (mode === 'shared' || mode === 'mutation') fds.push(open(file + '.active'));
    const expires = Date.now() + 15_000;
    for (;;) {
      const observed = checkLease();
      const result = metadata('acquire', observed?.generation ?? '');
      let state;
      try { state = result.status === 0 && JSON.parse(result.stdout); } catch { /* Fail closed. */ }
      if (state?.acquired) { acquired = true; break; }
      if (!state || immediate || Date.now() >= expires) {
        const holders = state?.holders ?? [];
        const holder = holders[0];
        const details = { reason: immediate ? 'readiness-needs-exclusive' : 'transport-busy',
          holder: holder?.action ?? UNKNOWN, mode: holder?.mode ?? UNKNOWN, since: holder?.startedAt ?? UNKNOWN, holders };
        fail('DEVICE_BUSY', `${name} held by ${details.holder} (${details.mode}) since ${details.since}`, details);
      }
      await delay(250);
    }
    checkLease();
    return await action(currentLabel => {
      if (!namePattern.test(currentLabel) || metadata('label', '', currentLabel).status !== 0) {
        fail('LOCK_UNVERIFIED', 'could not update device holder action metadata');
      }
    }, fds);
  } finally {
    if (acquired) metadata('release');
    for (const fd of fds.reverse()) fs.closeSync(fd);
  }
}

function capture(exe, args, { timeout = 25_000, checkLease, logGrep, logFormat, systemLog, transportFds = [], onStdout, onInput, onCancel, outputFd,
  outputLimit = nativeOutputLimit, truncateLogs = false, progress, env, abortSignal, managedLease }) {
  return new Promise((resolve, reject) => {
    const executedAt = new Date().toISOString();
    const child = spawn(process.execPath, [path.join(here, 'res/device-capture-child.mjs'), String(process.pid), String(transportFds.length), exe, ...args],
      { detached: true, stdio: [onInput ? 'pipe' : 'ignore', 'pipe', 'pipe', ...transportFds], env: env && { ...process.env, ...env } });
    recordDeviceProcess(child, managedLease);
    if (onInput) { child.stdin.on('error', () => {}); onInput(child.stdin); }
    const stdout = [], stderr = [];
    let size = 0, timeoutReason, idleTimer, error, truncated = false, lastWatchdogThermal;
    const cut = new Set();
    const kill = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch (caught) { if (caught.code !== 'ESRCH') error ??= caught; }
    };
    const cancel = signal => {
      error = new DeviceError('CANCELLED', `device step interrupted by ${signal}`);
      if (!onCancel?.(signal)) kill();
    };
    const expire = reason => {
      timeoutReason ??= reason;
      kill();
    };
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => expire('idle'), progress.idleMs());
    };
    const finish = channel => chunk => {
      if (truncateLogs && chunk.length > outputLimit - size) {
        truncated = true;
        cut.add(channel);
        chunk = chunk.subarray(0, outputLimit - size);
        if (!chunk.length) return;
      }
      size += chunk.length;
      if (size <= outputLimit) {
        if (progress?.ingest(channel === stdout ? 0 : 1, chunk) && !timeoutReason) armIdle();
        if (channel === stdout && outputFd !== undefined) {
          try {
            let offset = 0;
            while (offset < chunk.length) {
              const written = fs.writeSync(outputFd, chunk, offset, chunk.length - offset);
              if (!written) throw Error('recording output write made no progress');
              offset += written;
            }
          } catch (caught) { error ??= caught; kill(); }
        } else channel.push(chunk);
        if (channel === stdout && onStdout) onStdout(chunk);
      }
      else { error ??= new DeviceError('OUTPUT_LIMIT', 'native output exceeded limit'); kill(); }
    };
    const retainStdout = finish(stdout);
    const filtered = systemLog ? iosSystemLogFilter(systemLog.processes, systemLog.bundle, logGrep, maskLifecycleLog, (chunk, thermal) => {
      if (thermal && chunk.length <= outputLimit - size) lastWatchdogThermal = thermal;
      retainStdout(chunk);
    }, () => { truncated = true; }) : logGrep && logLineFilter(logGrep, logFormat, retainStdout, () => {
      if (truncateLogs) { truncated = true; return; }
      error ??= new DeviceError('OUTPUT_LIMIT', 'matching log line exceeded limit'); kill();
    });
    const abort = () => kill();
    abortSignal?.addEventListener('abort', abort, { once: true });
    if (abortSignal?.aborted) abort();
    child.stdout.on('data', filtered ? chunk => filtered.write(chunk) : finish(stdout));
    // Raw system relay diagnostics can contain unrelated device or account data.
    child.stderr.on('data', systemLog ? () => {} : finish(stderr));
    child.on('error', caught => {
      error = new DeviceError('TOOL_MISSING', `${path.basename(exe)} failed to start (${caught.code || caught.name})`);
    });
    const timer = setTimeout(() => expire('total'), timeout);
    if (progress) armIdle();
    const watcher = checkLease && setInterval(() => {
      try { checkLease({ inFlight: true }); } catch (caught) { error ??= caught; kill(); }
    }, 2000);
    const interrupt = () => cancel('SIGINT'), terminate = () => cancel('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    child.on('close', code => {
      filtered?.end();
      abortSignal?.removeEventListener('abort', abort);
      clearTimeout(timer);
      clearTimeout(idleTimer);
      clearInterval(watcher);
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', terminate);
      if (code === 127 && !error) error = new DeviceError('TOOL_MISSING', `${path.basename(exe)} failed to start`);
      if (error) reject(error);
      else {
        const retain = channel => {
          const bytes = Buffer.concat(channel);
          // Never pass a byte-cut log line to the text masker.
          return cut.has(channel) ? bytes.subarray(0, bytes.lastIndexOf(10) + 1) : bytes;
        };
        resolve({ code, timedOut: !!timeoutReason, timeoutReason, executedAt, stdout: retain(stdout), stderr: retain(stderr),
          ...(lastWatchdogThermal && { lastWatchdogThermal }), ...(truncated && { truncated, outputLimitBytes: outputLimit }) });
      }
    });
  });
}

function transport(profile, checkLease, transportFds) {
  let mini2;
  return async (exe, args, config = {}) => {
    checkLease();
    const remote = profile.host === 'mini2';
    let [command, argv] = deviceInvocation(exe, args, config.deviceTool, remote);
    if (remote) {
      if (!mini2) {
        const probe = await capture('python3', ['-B', cableProbe, '--probe'], { checkLease, timeout: 25_000, transportFds });
        if (probe.code !== 0) fail('HOST_UNAVAILABLE', 'mini2 cable probe failed');
        mini2 = JSON.parse(probe.stdout);
        if (mini2.link !== 'UP') fail('HOST_UNAVAILABLE', 'mini2 verified cable path unavailable');
      }
      argv = cableCommand(mini2, command, argv);
      command = '/usr/bin/ssh';
    }
    const call = async () => {
      const lease = checkLease();
      const result = await capture(command, argv, { ...config, checkLease, transportFds, managedLease: config.leaseHelper ? lease : undefined });
      checkLease();
      return result;
    };
    const attempt = async () => {
      if (!config.stagger) return call();
      let operation;
      await lock('host-' + profile.host, checkLease, async () => {
        operation = call();
        // Retain the per-device lock for the operation. The host lock
        // only reserves the interval around a CoreDevice start.
        operation.catch(() => {});
        await delay(2500);
      }, { label: args.includes('launch') ? 'launch' : args.includes('install') ? 'install' : 'coredevice-start' });
      return operation;
    };
    const first = await attempt();
    if (first.code !== 0 && (config.retry && diagnose(first) === 'TRANSPORT'
      || config.stagger && config.contention && diagnose(first) === 'HOST_CONTENTION')) {
      await delay(1000);
      return attempt();
    }
    return first;
  };
}

function writeNew(file, value) {
  fs.writeFileSync(path.resolve(file), value, { flag: 'wx', mode: 0o600 });
}
const json = value => JSON.stringify(value, null, 2) + '\n';
const emit = value => process.stdout.write(json(value));
const failureReceipt = error => ({ status: error.kind ?? 'FAILED', ...(error.details && { details: error.details }) });

// Android can re-read the APK. On iOS a pinned test needs provenance from an
// install we verified during this lease, tied to the live install location.
const iosInstallIdentity = app => app?.url && JSON.stringify([app.url, app.name, app.version]);
function readInstalledCache(file) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077) && stat.size <= 128 * 1024) {
        const saved = JSON.parse(fs.readFileSync(fd, 'utf8'));
        return { ...saved, savedAt: stat.mtimeMs };
      }
    } finally { fs.closeSync(fd); }
  } catch { /* No usable cache. */ }
}

function installedCache(id, lease, checkLease, ios) {
  const file = path.join(root, 'locks', `.device-kit-${id}-installed.json`);
  let entries = new Map(), apks = new Map(), preparedRunners = new Map();
  try {
    const saved = readInstalledCache(file);
    if (saved) {
      if (saved.lease === lease.generation) {
        entries = new Map(saved.entries);
        if (ios && Array.isArray(saved.preparedRunners)) preparedRunners = new Map(saved.preparedRunners);
      }
      // Only generation bindings expire at lease boundaries. Metadata indexed
      // by the APK digest is reusable after a new live SHA check.
      if (!ios && Array.isArray(saved.apks)) apks = new Map(saved.apks);
      else if (!ios && Array.isArray(saved.entries)) {
        for (const [, entry] of saved.entries) {
          if (provenancePattern.test(entry?.app?.sha256 ?? '')) apks.set(entry.app.sha256, entry.app);
        }
      }
    }
  } catch { /* No usable cache. */ }
  const save = (required = false, preparing = false) => {
    checkLease();
    const temp = file + '.' + randomUUID();
    try {
      writeNew(temp, json({ lease: lease.generation, entries: [...entries],
        ...(ios ? { preparedRunners: [...preparedRunners] } : { apks: [...apks] }) }));
      fs.renameSync(temp, file);
    } catch {
      if (preparing) fail('INFRA', 'could not persist WDA runner verification', {
        phase: 'inventory', reasonCode: 'WDA_RUNNER_RECEIPT_WRITE_FAILED', subject: 'runner',
      });
      if (required) fail('INSTALL_UNVERIFIED', 'could not invalidate prior install provenance');
    } finally { try { fs.rmSync(temp, { force: true }); } catch { /* Best effort. */ } }
  };
  const validApk = app => /^\d+$/.test(app.code) && app.version.endsWith('/' + app.code)
    && Array.isArray(app.signers) && app.signers.length && app.signers.every(value => provenancePattern.test(value));
  const valid = (bundle, app) => app?.bundle === bundle && textLine(app.name)
    && textLine(app.version) && provenancePattern.test(app.sha256);
  const remember = app => {
    const verified = apks.get(app.sha256)?.cleanupCapable === true;
    apks.delete(app.sha256);
    apks.set(app.sha256, verified && !app.cleanupCapable ? { ...app, cleanupCapable: true } : app);
    if (apks.size > 64) apks.delete(apks.keys().next().value);
  };
  return {
    historical(bundle, fingerprint, before) {
      const saved = readInstalledCache(file);
      if (!ios || !Number.isFinite(before) || !saved || saved.savedAt >= before || !Array.isArray(saved.entries)) return;
      const entry = saved.entries.find(item => Array.isArray(item) && item[0] === bundle)?.[1];
      if (entry?.fingerprint === fingerprint && valid(bundle, entry.app)
        && iosInstallIdentity(entry.app) === fingerprint) return entry.app;
    },
    get(bundle, fingerprint) {
      const entry = entries.get(bundle);
      const app = entry?.app;
      if (entry?.fingerprint === fingerprint && valid(bundle, app)
        && (ios ? iosInstallIdentity(app) === fingerprint : validApk(app))) return app;
    },
    iosReceipt(bundle) {
      const entry = entries.get(bundle);
      const fingerprint = iosInstallIdentity(entry?.app);
      return ios && fingerprint ? this.get(bundle, fingerprint) : undefined;
    },
    // Metadata-only verification is never artifact provenance.
    preparedRunner(bundle) { return preparedRunners.get(bundle); },
    prepareRunner(bundle, receipt) {
      const cleared = preparedRunners.delete(bundle);
      if (receipt) {
        preparedRunners.set(bundle, receipt);
        if (preparedRunners.size > 16) preparedRunners.delete(preparedRunners.keys().next().value);
      }
      if (cleared || receipt) save(true, true);
    },
    getBySha(bundle, digest) {
      const app = apks.get(digest);
      if (valid(bundle, app) && app.sha256 === digest && validApk(app)) return app;
    },
    remember(app) { remember(app); save(); },
    put(bundle, fingerprint, app) {
      entries.set(bundle, { fingerprint, app });
      if (entries.size > 64) entries.delete(entries.keys().next().value);
      if (!ios) remember(app);
      save();
    },
    drop(bundle, required = ios) {
      const historical = ios && required ? readInstalledCache(file)?.entries : null;
      const cleared = preparedRunners.delete(bundle);
      if (entries.delete(bundle) || cleared || Array.isArray(historical) && historical.some(entry => entry[0] === bundle)) save(required);
    },
  };
}
const masked = text => maskLogText(text).text.split(/\r?\n/).map(line =>
  /password|passwd|secret|token|api[_-]?key|access[_-]?key|credential|auth|cookie|private.?key|密码|密钥|令牌/i.test(line)
    ? '[MASKED LINE: sensitive field]' : line).join('\n');
const maskLifecycleLog = text => masked(text).split(/\r?\n/).map(line =>
  /\b(?:account|email|phone(?:Number)?|handle|username|user[_ -]?id|cookie|session[_ -]?id|dsid|appleid)\b|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/i.test(line)
    ? '[MASKED LINE: account data]' : line).join('\n');
const consoleEvidence = result => '[stdout]\n' + masked(result.stdout.toString()) + '\n[stderr]\n' + masked(result.stderr.toString());

function commandSummary(exe, argv) {
  // Keep the verb, not paths, identifiers, intent data or opaque argument values.
  const tool = path.basename(exe);
  if (tool === 'adb') {
    const [, , verb, script = ''] = argv;
    const prefix = script.match(/^'([a-z0-9_-]+)'(?: '([a-z0-9_]+)')?(?: '([a-z0-9_]+)')?/i);
    return ['adb', verb, ...(verb === 'shell' ? prefix?.slice(1).filter(Boolean) ?? [] : [])].join(' ');
  }
  if (tool === 'xcrun') return [tool, ...argv.slice(0, argv[0] === 'devicectl' && argv[2] !== 'install' ? 4 : 3)].join(' ');
  if (tool === 'pymobiledevice3') return [tool, ...argv.slice(0, argv[0] === 'developer' ? 3 : 2)].join(' ');
  if (tool === 'sh') return [tool, '-c', '[script]', argv[2]].join(' ');
  return tool;
}

function commandEvidence(result, command, privateValues = []) {
  const values = [...new Set(privateValues.flatMap(value => [value, JSON.stringify(value).slice(1, -1)]))]
    .filter(Boolean).sort((a, b) => b.length - a.length);
  const clean = bytes => {
    if (bytes.includes(0)) return '[non-text output omitted]';
    let text = bytes.toString().replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
    for (const value of values) text = text.replaceAll(value, '[REDACTED]');
    return masked(text).trimEnd();
  };
  const stdout = clean(result.stdout), stderr = clean(result.stderr);
  return {
    details: { command, exitCode: result.code, stdoutTail: stdout.slice(-2048), stderrTail: stderr.slice(-2048),
      ...(result.timedOut && { timedOut: true }) },
    console: '[stdout]\n' + stdout + '\n[stderr]\n' + stderr + '\n',
  };
}
const seconds = (value = '8', max = 60) => {
  if (!/^[1-9][0-9]{0,3}$/.test(value) || Number(value) > max) fail('USAGE', `--seconds must be 1–${max}`);
  return Number(value) * 1000;
};
// Linux limits one argument to 128 KiB, and the joined WDA helper exceeds it.
// Pass each file as its own argument; the helper sees its usual sys.argv.
const pythonSource = (...parts) => ['-B', '-c',
  `import sys\nexec(compile('\\n'.join(sys.argv.pop(1) for _ in range(${parts.length})), 'device-wda', 'exec'))`, ...parts];
function outputAvailable(file) {
  if (!file) fail('USAGE', 'an exact new --out path is required');
  if (fs.lstatSync(file, { throwIfNoEntry: false }) || !fs.statSync(path.dirname(path.resolve(file))).isDirectory()) {
    fail('EVIDENCE_PATH', 'use a new output in an existing task directory');
  }
}

function taskOutputAvailable(file) {
  outputAvailable(file);
  const relative = path.relative(fs.realpathSync(process.cwd()), fs.realpathSync(path.dirname(path.resolve(file))));
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    fail('EVIDENCE_PATH', 'use a new output inside the current task directory');
  }
}

// A worktree cwd is not a task evidence root. Worker launches carry the
// root; standalone callers must declare it. Never write through an alias.
function uiTaskDirectory(opts, task, workerRoot = process.env.CODEX_WORKER_TASK_DIR) {
  const requested = opts['task-dir'];
  if (!workerRoot && !requested) fail('USAGE', 'UI evidence requires --task-dir or the worker task directory');
  try {
    const dir = fs.realpathSync(workerRoot || requested);
    const home = canonicalPath(os.homedir());
    const roots = ['.claude/orchestrator', 'code/.claude-data/orchestrator']
      .map(root => canonicalPath(path.join(home, root)));
    const inTasks = roots.some(root => {
      const relative = path.relative(root, dir);
      return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    });
    if (!fs.statSync(dir).isDirectory() || !inTasks || path.basename(path.dirname(dir)) !== 'tasks'
      || path.basename(dir) !== task
      || workerRoot && requested && fs.realpathSync(requested) !== dir) throw Error();
    return dir;
  } catch { fail('EVIDENCE_PATH', 'use an existing orchestrator tasks directory matching the lease task'); }
}

function uiOutput(file, dir) {
  if (!file) fail('USAGE', 'an exact new --out path is required');
  try {
    const resolved = path.resolve(file);
    const parent = fs.realpathSync(path.dirname(resolved));
    const relative = path.relative(dir, parent);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw Error();
    const destination = path.join(parent, path.basename(resolved));
    outputAvailable(destination);
    return destination;
  } catch { fail('EVIDENCE_PATH', 'use a new output inside the caller task directory'); }
}

// A new directory below the caller's directory or the lease task's own directory.
function newTaskDirectory(target, task) {
  if (!target || !path.isAbsolute(target)) fail('USAGE', '--out requires an absolute path of a new directory');
  try { taskOutputAvailable(target); return target; }
  catch (error) {
    if (error.kind !== 'EVIDENCE_PATH') throw error;
    for (let dir = fs.realpathSync(path.dirname(target)); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (path.basename(dir) === task && path.basename(path.dirname(dir)) === 'tasks') return uiOutput(target, uiTaskDirectory({ 'task-dir': dir }, task, null));
    }
    throw error;
  }
}

function planEvidenceDirectory(plan, task) {
  for (let dir = path.dirname(fs.realpathSync(plan)); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (path.basename(dir) !== task || path.basename(path.dirname(dir)) !== 'tasks') continue;
    try { return uiTaskDirectory({ 'task-dir': dir }, task, null); } catch { return undefined; }
  }
}

function explainLaunch(result, id, manual) {
  const code = diagnose(result);
  if (code === 'VERIFY_APP') {
    const action = `在 ${id} 上接入能访问 ppq.apple.com 的已获准 Wi-Fi，确认日期与时间为自动设置。在「设置 → 通用 → VPN 与设备管理」打开与本轮测试包配套的开发者条目，点「验证 App」；如果没有相符条目，请联网点开该测试 App 一次。完成后回复以便重测。`;
    if (manual) human(action, { observed: code });
    fail(code, 'the exact app needs developer verification', { action, automated: 'Use the approved Settings UI path when calibrated. Retry the exact app after device-side PPQ and clock checks.' });
  }
  if (code === 'LOCKED') human(`请点亮并解锁 ${id}，停在主屏幕。`, { observed: code });
  if (code === 'COREDEVICE_10002') fail(code, '10002 launch denied with no conclusive trust, lock or contention evidence');
  fail(code, 'launch failed; see the command details', result.failureDetails?.());
}

function readJson(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 256_000) fail('EVIDENCE_PATH', 'expected a small named JSON file');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function screenCapture(buffer, rejectNearBlack = false) {
  if (buffer.length < 33 || buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a'
    || buffer.subarray(12, 16).toString() !== 'IHDR') fail('UNVERIFIED_CAPTURE', 'screenshot is not PNG');
  const image = { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), image: UNKNOWN };
  if (!image.width || !image.height) return image;
  // sips is available on macOS. Keep the exact captured PNG and use a
  // private BMP conversion solely to distinguish unusable black frames from visible ones.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'device-screen-'));
  try {
    const png = path.join(tmp, 'screen.png'), bmp = path.join(tmp, 'screen.bmp');
    fs.writeFileSync(png, buffer, { mode: 0o600 });
    const conversion = spawnSync('sips', ['-s', 'format', 'bmp', png, '--out', bmp], { timeout: 4000 });
    if (conversion.status !== 0 || !fs.existsSync(bmp)) return image;
    const bytes = fs.readFileSync(bmp);
    if (bytes.length < 54 || bytes.subarray(0, 2).toString() !== 'BM' || bytes.readUInt32LE(30) !== 0) return image;
    const offset = bytes.readUInt32LE(10), depth = bytes.readUInt16LE(28) / 8;
    const stride = Math.ceil(image.width * depth / 4) * 4;
    if (![3, 4].includes(depth) || offset + stride * image.height > bytes.length) return image;
    const pixels = image.width * image.height;
    // A Home indicator alone is not evidence of an otherwise usable screen.
    const minLitPixels = rejectNearBlack ? Math.ceil(pixels / 50) : 1;
    let lit = 0;
    for (let row = 0; row < image.height; row++) {
      for (let col = 0; col < image.width; col++) {
        const at = offset + row * stride + col * depth;
        const b = bytes[at], g = bytes[at + 1], r = bytes[at + 2];
        // Approximate Rec. 709 luma on the 8-bit BMP channels.
        const bright = rejectNearBlack ? 54 * r + 183 * g + 19 * b > 8 * 256 : b || g || r;
        if (bright && ++lit >= minLitPixels) return { ...image, image: 'visible' };
      }
    }
    return { ...image, image: 'black', ...(rejectNearBlack && { darkPixelsPercent: 100 * (pixels - lit) / pixels }) };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function audioEvidence(output, bundle, pids) {
  const pidSet = new Set(pids.map(String));
  const pidPattern = new RegExp(`(?:\\bpid[ =:]+|\\buid/pid[ =:]+[0-9]+/)(?:${pids.join('|')})(?![0-9])`, 'i');
  const pkg = bundle.replaceAll('.', '\\.');
  const packagePattern = new RegExp(`(^|[^\\w.])${pkg}(?![\\w.])`);
  let trackHeader, headerWritten = false;
  const matches = [];
  for (const line of output.split(/\r?\n/)) {
    if (/^\s*Type\s+Id\s+Active\s+Client\s+Session\b/.test(line)) {
      trackHeader = line;
      headerWritten = false;
      continue;
    }
    // AudioFlinger omits the Type field for ordinary tracks and adds F<n> for fast tracks.
    const client = trackHeader && line.match(/^\s*(?:F\d+\s+)?(?:[SP?]\s+)?\d+\s+(?:yes|no)\s+(\d+)\s+\d+\b/)?.[1];
    if (!client) trackHeader = undefined;
    if (pidSet.has(client) && !headerWritten) {
      matches.push(trackHeader);
      headerWritten = true;
    }
    if (packagePattern.test(line) || pidPattern.test(line) || pidSet.has(client)) matches.push(line);
  }
  return matches.join('\n');
}

function controller(id, profile, context, lease, checkLease, native, sharedRead = false, fds = [], withLogPreparation = action => action()) {
  let executedAt, firstDispatch;
  const ipaAppDigests = new WeakMap();
  const invoke = async (exe, args, config) => {
    const result = await native(exe, args, config);
    firstDispatch ??= result.executedAt;
    if (config?.operation) executedAt = result.executedAt;
    result.failureDetails = () => commandEvidence(result, config?.diagnosticCommand ?? commandSummary(exe, args),
      config?.privateValues).details;
    return result;
  };
  const ios = profile.platform === 'ios';
  const cache = installedCache(id, lease, checkLease, ios);
  const launchFile = path.join(root, 'locks', `.device-kit-${id}-last-launch.json`);
  const launchIdentity = app => [app.bundle, app.name, app.version, app.url ?? null];
  const launchRegistration = row => row && !row.replacement && !row.reclaim && !row.iosInstallPending
    ? [row.bundle, row.name, row.version, row.project, row.task, row.at] : undefined;
  const recordIosLaunch = value => {
    checkLease();
    const temp = launchFile + '.' + randomUUID();
    try {
      writeNew(temp, json({ lease: lease.generation, ...value }));
      fs.renameSync(temp, launchFile);
    } finally { fs.rmSync(temp, { force: true }); }
  };
  const recentIosLaunch = (app, saved = readInstalledCache(launchFile)) => {
    if (saved?.lease === lease.generation && Number.isInteger(saved.pid) && saved.pid > 0
      && Number.isSafeInteger(saved.launchedAtMs) && saved.launchedAtMs >= lease.startedAtMs
      && saved.launchedAtMs <= Date.now() && JSON.stringify(saved.app) === JSON.stringify(launchIdentity(app))) return saved;
  };
  const device = platform(profile, lease.target, invoke, ios ? undefined : cache);
  const routes = networkRoutes(device, lease.target);
  const routeSnapshot = netrouteSnapshot(root, id, lease.generation);
  const timestamp = () => ({ executedAt: executedAt ?? firstDispatch ?? new Date().toISOString() });
  const wdaPhase = stage => ({ xctest: 'runner-launch', 'runner-status': 'status', 'runner-bind': 'bind',
    'prelaunch-session': 'session', 'session-readback': 'session', 'bound-readback': 'session' }[stage] ?? stage);
  const issueView = (error, fallbackPhase) => ({ status: error.kind ?? UNKNOWN,
    phase: error.details?.phase ?? wdaPhase(error.details?.stage) ?? fallbackPhase,
    reasonCode: error.details?.reasonCode, subject: error.details?.subject });

  const preparedIdentityRequired = subject => fail('INFRA', `no verified same-lease ${subject} receipt for prepared WDA calibration`, {
    stage: 'inventory', phase: 'inventory', reasonCode: subject === 'runner' ? 'WDA_RUNNER_PREPARATION_REQUIRED' : 'WDA_TARGET_LAUNCH_REQUIRED',
    subject, tapped: false,
  });

  async function wdaInventory(subject, read) {
    try { return await read(); }
    catch (error) {
      if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error;
      const timedOut = error.kind === 'TIMEOUT' || error.details?.timedOut === true;
      fail('INFRA', 'could not verify iOS app identity: ' + (timedOut ? 'inventory timed out' : 'inventory unavailable'), {
        ...error.details, stage: 'inventory', phase: 'inventory', subject,
        reasonCode: timedOut ? 'IOS_APP_INVENTORY_TIMEOUT' : 'IOS_APP_INVENTORY_UNVERIFIED',
      });
    }
  }

  const lookupWdaApp = (bundle, subject, options) => wdaInventory(subject,
    () => device.installed(bundle, { ...options, targetedIOS: true }));
  const expectedRadios = radioBaseline(profile);
  const radios = radioJournal(root, id, { owner: context.by, project: context.project, task: context.task,
    leaseStart: lease.start, leaseGeneration: lease.generation, leaseInstance: lease.radioLeaseInstance });

  async function trustPreflight(app, action, opts = {}) {
    if (!ios || app.developerSigned === false || !Object.keys(expectedRadios).length) return;
    const cached = app.bundle && cache.get(app.bundle, iosInstallIdentity(app));
    let developer = app.developerSigned ?? cached?.developerSigned;
    if (developer === false) return;
    let evidence;
    try { evidence = radios.state(); }
    catch { /* Unavailable journal is not proof that the phone is offline. */ }
    const launchOnly = ['launch', 'wake', 'open-url'].includes(action);
    const fresh = evidence?.fresh.leaseGeneration === lease.generation ? evidence.fresh : undefined;
    // Launching an already-trusted app does not validate trust. Judge deliberate offline
    // operation by last known evidence, not by the install/verify freshness window.
    const readback = launchOnly ? evidence?.offline : fresh;
    const offline = launchOnly ? readback?.reason : trustNetworkBlock(readback?.fields);
    const remedy = 'Turn Airplane Mode OFF, connect to a working network, and record a fresh radio readback before retrying.';
    if (!offline) {
      const fields = fresh?.fields;
      const oldOffline = evidence?.offline;
      if (evidence?.latest?.source === 'manual' || oldOffline || fields?.airplane !== false
          || !(fields.networkReachable === true || fields.wifiConnected === true || fields.cellular === true)) {
        const lastKnown = oldOffline
          ? `; last known offline state (${radioAgeSeconds(oldOffline.observedAt)}s ago): ${oldOffline.reason}` : '';
        console.error(`res device: ${id}: radio/network readiness unverified${lastKnown}. Check Airplane Mode is OFF and a working network is available for iOS developer trust.`);
      }
      return;
    }
    if (developer === undefined && action !== 'verify-developer') {
      try { developer = (await device.signingIdentity(app)).developerSigned; }
      catch (error) { if (/^(?:LEASE|CANCELLED)/.test(error.kind ?? '')) throw error; }
    }
    if (developer === false) return;
    const details = { radios: readback.fields, observedAt: readback.observedAt, fieldObservedAt: readback.fieldObservedAt, remedy };
    if (launchOnly) {
      const intent = evidence.explainingIntent;
      if (opts['offline-ok']) {
        checkLease();
        radios.append({ event: 'radio-offline-override', action, bundle: opts.bundle, reason: masked(opts['offline-ok']),
          observedAt: readback.observedAt, observedLeaseGeneration: readback.leaseGeneration, fields: readback.fields });
        console.error(`res device: ${id}: ${offline}; proceeding offline as requested. Only already-trusted developer apps can launch offline.`);
      } else if (intent?.leaseGeneration === lease.generation) {
        console.error(`res device: ${id}: ${offline}; intentional offline radio change recorded for this lease. Only already-trusted developer apps can launch offline.`);
      } else if (developer === true) {
        fail('IOS_OFFLINE_UNEXPLAINED', `${id}: last known radio state: ${offline}. ${remedy} For an intentional offline test, use --offline-ok "<reason>".`, details);
      } else console.error(`res device: ${id}: ${offline}; signing class unverified. ${remedy}`);
    } else if (action === 'verify-developer' || (action === 'install' && developer === true)) {
      fail('IOS_TRUST_NEEDS_NETWORK', `${id}: ${offline}; iOS developer trust needs a network. ${remedy}`, details);
    } else console.error(`res device: ${id}: ${offline}; ${developer === true ? 'iOS developer trust needs a network.' : 'signing class unverified.'} ${remedy}`);
  }

  async function accountApproval(opts, action, packageOperation, replacement, ownLaunch = false) {
    const cardId = opts['approved-card'];
    const allowed = device.ios ? accountActions : androidCardActions;
    const iosTap = device.ios && ['tap', 'alert'].includes(action);
    if ((!packageOperation && !iosTap && !allowed.has(action) && (device.ios || action !== 'preflight'))
      || !namePattern.test(cardId ?? '')) {
      fail('PROTECTED_APP', `${id} requires an answered --approved-card for ${action}`);
    }
    if ((!ownLaunch && opts.env) || opts.arg || opts.activity) {
      fail('PROTECTED_APP', 'account app launch accepts no custom environment, arguments or activity');
    }
    if (!ownLaunch && action === 'open-url' && (!/^[a-z][a-z0-9+.-]*:\/\/[^\s]+$/i.test(opts.url ?? '')
      || /^(?:file|javascript|data):/i.test(opts.url))) {
      fail('PROTECTED_APP', 'URL must match the read-only navigation URL recorded on the approval card');
    }
    if (action === 'keyevent' && !androidAppKeys.has(opts.key)) {
      fail('PROTECTED_APP', 'app keyevent requires HOME or BACK explicitly listed on the approval card');
    }
    const approval = await readCardApproval(path.join(root, 'board'), {
      cardId, project: context.project, device: id, bundle: opts.bundle, ios: device.ios,
    });
    if (approval.error) fail('PROTECTED_APP', approval.error);
    const scope = {
      ...(action === 'open-url' && !ownLaunch && { url: opts.url }),
      ...(ownLaunch && { requireTestPin: true }),
      ...(action === 'keyevent' && { key: opts.key }),
      ...(action === 'tap' && { selector: opts.uiSelector }),
      ...(iosTap && { requireTestPin: true }),
      ...(action === 'text' && { text: opts.value, submit: opts.submit === true }),
      ...(action === 'screenrecord' && { screenRecordSeconds: Number(opts.seconds) }),
      ...(action === 'prepare-replacement' || action === 'install' && !replacement?.restoreFor
        ? { testSha256: opts.sha256 } : {}),
      ...(action === 'install' && replacement?.restoreFor && { restoreSha256: opts.sha256 }),
    };
    const check = async extra => {
      const request = { ...scope, ...extra };
      const field = replacement?.restoreFor ? 'restoreSha256' : 'testSha256';
      const artifact = device.ios && packageOperation && opts.artifact;
      const decision = artifact && path.extname(artifact) === '.ipa'
        ? await approval.evaluateIPA(request, field, () => ipaAppDigest(opts, request[field]))
        : approval.evaluate(request, artifact ? { nonIpaField: field } : undefined);
      if (decision.error) fail('PROTECTED_APP', decision.error);
      return decision;
    };
    const decision = await check();
    return { cardId, check, decision, requiresInstalledSha: ownLaunch || approval.requiresInstalledSha };
  }

  const registryRows = () => JSON.parse(runLocal(res, ['device-app', 'list', '--device', id]));
  const registryRow = bundle => registryRows().find(row => row.bundle === bundle);
  const readRegistryApp = bundle => {
    // This is a recheck of an already guarded row, not a substitute for the CLI
    // ownership check. Use the same registry reader without spawning a new CLI.
    const { readState } = deviceAppState(root, (message, code) =>
      fail(code === 2 ? 'REGISTRY_BUSY' : 'OWNER_UNVERIFIED', message));
    const row = appProjectView(readState().devices[id]?.[bundle], projectView().resolve);
    return row && { bundle, ...row };
  };
  const ownedNameAliases = (bundle, row) => registeredAppNameAliases(id, bundle, context.project, row);

  async function updateDeviceApp(bundle, expected, update) {
    const { readState, withLock, writeState } = deviceAppState(root,
      (message, code) => fail(code === 2 ? 'REGISTRY_BUSY' : 'TRANSFER_REQUIRED', message));
    for (let attempt = 0; ; attempt++) {
      checkLease();
      try {
        return withLock(() => {
          checkLease();
          const state = readState(), current = appProjectView(state.devices[id]?.[bundle], projectView().resolve);
          if (JSON.stringify(current) !== JSON.stringify(expected)) {
            fail('TRANSFER_REQUIRED', 'device-app registry changed before update');
          }
          state.devices[id] ??= {};
          if (current) state.devices[id][bundle] = current;
          update(current, state.devices[id]);
          writeState(state);
        });
      } catch (error) {
        if (error.kind !== 'REGISTRY_BUSY' || attempt === 2) throw error;
        await delay(250 * (attempt + 1));
      }
    }
  }

  async function persistedIOSProof(opts, app, row = registryRow(app.bundle)) {
    const proof = opts['unattended-proof'] ? row?.unattendedInstallProof : row?.installProof;
    if (!proof || proof.project !== row.project || proof.task !== row.task
      || proof.cardId !== (opts['unattended-proof'] ? 'unattended-branch' : opts['approved-card'])) return;
    const identity = installedProofIdentity(app, await device.signingIdentity(app));
    if (matchesInstallProof(proof, identity)) return proof;
  }

  function inPlaceIOS(bundle) {
    if (!device.ios || !profile.accountBundleNames?.includes(bundle) || !profile.inPlaceOnlyApps?.includes(bundle)
      || profile.protectedApps.includes(bundle) || /^com\.apple\./i.test(bundle)) {
      fail('PROTECTED_APP', 'operation requires an iOS in-place account slot');
    }
  }

  async function verifiedSlotIdentity(bundle, row) {
    const app = await device.installed(bundle, { fresh: true });
    if (app?.bundle !== bundle || app.name !== row.name || app.version !== row.version) {
      fail('IDENTITY_UNVERIFIED', 'installed inventory differs from the recorded slot');
    }
    const identity = installedProofIdentity(app, await device.signingIdentity(app));
    if (!verifiableInstallIdentity(identity)) {
      fail('IDENTITY_UNVERIFIED', 'installed signing identity and bundle location could not be verified');
    }
    return { app, identity };
  }

  function returnedIOSProof(row, app, identity, receiptPath, before = Infinity) {
    const returned = row.returnedLoan;
    if (row.iosInstallPending || returned?.owner !== row.project || returned.task !== row.task || !returned.borrower) return;
    const proof = returned.installProof;
    if (proof) return proof.project === returned.borrower && matchesInstallProof(proof, identity) ? proof : undefined;
    if (!receiptPath) return;
    // Older settlements removed the registry proof. A caller's receipt alone
    // is not provenance: corroborate it with the kit's pre-return cache.
    const returnedAt = Date.parse(returned.returnedAt);
    const cached = cache.historical(app.bundle, iosInstallIdentity(app), Math.min(before, returnedAt));
    if (!cached) return;
    let receipt;
    try {
      if (!path.isAbsolute(receiptPath)) fail('EVIDENCE_PATH', 'use an absolute install receipt path');
      receipt = readJson(receiptPath);
    } catch { fail('ORIGINAL_UNVERIFIED', 'could not read the named legacy install receipt'); }
    const recovered = receipt?.installProof, observedAt = Date.parse(recovered?.observedAt);
    if (recovered?.project !== returned.borrower || recovered?.task !== returned.borrowerTask
      || !Number.isFinite(observedAt) || observedAt > returnedAt
      || !matchesInstallProof(recovered, identity) || cached.sha256 !== recovered.sha256
      || cached.appSha256 !== recovered.appSha256) return;
    return recovered;
  }

  function checkLaunchOnlyClaim(app) {
    if (!app.launchOnlyClaim) return;
    checkLease();
    if (JSON.stringify(registryRow(app.bundle)) !== JSON.stringify(app.launchOnlyClaim)) {
      fail('TRANSFER_REQUIRED', 'launch-only loan changed before dispatch');
    }
  }

  function checkLifecycleClaim(app) {
    checkLease();
    if (JSON.stringify(registryRow(app.bundle)) !== JSON.stringify(app.lifecycleClaim)) {
      fail('TRANSFER_REQUIRED', 'app registration changed during lifecycle diagnostics');
    }
  }

  async function checkBorrowedAlertClaim(app) {
    checkLease();
    if (JSON.stringify(registryRow(app.bundle)) !== JSON.stringify(app.borrowedSlot)) {
      fail('TRANSFER_REQUIRED', 'borrowed test app registration changed before alert input');
    }
    const installed = await device.installed(app.bundle, { fresh: true });
    if (!installed || !matchesInstallProof(app.borrowedAlertProof, installedProofIdentity(installed, await device.signingIdentity(installed)))) {
      fail('IDENTITY_UNVERIFIED', 'installed borrowed test build changed before alert input');
    }
  }

  function pendingSelf(row) {
    return row?.replacement?.phase === 'pending' ? sameProjectLoan(row) : null;
  }

  function sameProjectLoan(row) {
    const loan = row?.replacement;
    return !device.ios && loan && ['pending', 'active'].includes(loan.phase) && loan.approvedCard && loan.original
      && row.project === context.project && row.task === context.task
      && loan.owner === context.project && loan.approvedBy === context.project
      && (loan.phase === 'active' || loan.project === context.project) && loan.task === context.task ? loan : null;
  }

  function registeredApks(bundle, row) {
    const loan = row?.replacement;
    if (!loan) return [];
    const test = loan.phase === 'active' ? { name: row.name, version: row.version, sha256: loan.sha256, signers: loan.apkSigners } : loan;
    return [loan.original, test].filter(app => textLine(app?.name) && /\/\d+$/.test(app?.version ?? '')
      && provenancePattern.test(app.sha256 ?? '')).map(app => ({ bundle, name: app.name, version: app.version,
        code: app.version.split('/').at(-1), sha256: app.sha256, signers: app.signers ?? [] }));
  }

  function replacementRetry(bundle, loan) {
    return ['res', 'device', 'cancel-replacement', id, '--bundle', bundle, '--by', context.by,
      '--project', context.project, '--task', context.task, '--approved-card', loan.approvedCard].join(' ');
  }

  async function replacementIdentity(bundle, row) {
    const loan = row.replacement;
    let observed;
    try { observed = await device.androidInstalledIdentity(bundle); }
    catch (error) {
      if (/^(?:LEASE|CANCELLED)/.test(error.kind ?? '')) throw error;
      observed = { source: 'unverified', readbackError: error.kind ?? 'INVENTORY_UNVERIFIED' };
    }
    const { present, split, source, readbackError, sha256, deviceSha256, inspection } = observed;
    const matches = !split && sha256 ? (loan?.original?.sha256 === sha256 ? 'original'
      : loan?.sha256 === sha256 ? 'test' : row.reclaim?.sha256 === sha256 ? 'reclaim' : null) : null;
    return { device: id, bundle, loanPhase: loan?.phase ?? null,
      state: !loan ? 'NO_REPLACEMENT' : matches ? `${matches.toUpperCase()}_INSTALLED` : 'IDENTITY_UNVERIFIED',
      deviceSha256: deviceSha256 ?? null, sha256: sha256 ?? null, matches, present: present ?? null,
      ...(source && { source }), ...(split !== undefined && { split }), ...(readbackError && { readbackError }),
      ...(inspection && { inspection }) };
  }

  function reclaimArtifactObserved(app, bundle, reclaim) {
    if (app?.bundle !== bundle) return false;
    // iOS cannot rehash an installed app. Treat a matching identity as a
    // possible completed install, then reapply the pinned artifact to finish.
    return device.ios ? app.name === reclaim.name && app.version === reclaim.version
      : !app.split && app.sha256 === reclaim.sha256;
  }

  function replacementFor(opts, explicitPin) {
    if (device.ios && registryRow(opts.bundle)?.replacement?.launchOnly) {
      fail('TRANSFER_REQUIRED', 'settle the launch-only loan before changing the installed package');
    }
    const explicit = opts['replace-approved-by'], restoreFor = opts['restore-for'];
    if (opts['reclaim-for']) {
      if (explicit || restoreFor) fail('USAGE', 'reclaim cannot be combined with replacement or restore');
      const { bundle, ...row } = registryRow(opts.bundle) ?? {};
      const reclaim = row.reclaim, loan = row.replacement;
      if (opts['reclaim-for'] !== context.project || loan?.phase !== 'active' || loan.owner !== context.project
        || reclaim?.project !== context.project || reclaim.task !== context.task
        || reclaim.approvedCard !== opts['approved-card'] || reclaim.name !== opts.name || reclaim.sha256 !== opts.sha256) {
        fail('TRANSFER_REQUIRED', 'prepare an owner reclaim with borrower release or ended loan window before --reclaim-for OWNER');
      }
      return { row, loan, reclaim, reclaimFor: context.project };
    }
    const owner = explicit ?? restoreFor;
    if ((explicit && restoreFor) || (owner && !namePattern.test(owner))
      || !bundlePattern.test(opts.bundle ?? '') || !textLine(opts.name)) {
      fail('USAGE', 'install requires an exact bundle and display name, with at most one owner option');
    }
    const { bundle, ...row } = registryRow(opts.bundle) ?? {};
    const loan = row.replacement;
    if (!owner && !loan) return null;
    if (loan?.phase === 'active' && loan.owner !== row.project && !restoreFor && !explicit) {
      fail('TRANSFER_REQUIRED', outstandingLoanMessage(id, opts.bundle, row, { ...opts, by: context.by, task: context.task }));
    }
    if (explicit && loan?.phase === 'active') {
      if (row.project !== context.project || row.task !== context.task || explicit !== loan.approvedBy) {
        fail('WRONG_OWNER', 'swap requires the active borrower project/task and the recorded approver');
      }
      if (loan.approvedCard || opts['approved-card'] || protectedIdentity(opts.bundle, opts.name)
        || protectedIdentity(opts.bundle, row.name, row.project)
        || protectedIdentity(opts.bundle, loan.original?.name ?? loan.name, loan.owner)) {
        fail('PROTECTED_APP', 'card-free swaps are only for non-account test builds');
      }
      if (row.reclaim || !Array.isArray(loan.swapShas) || !loan.swapShas.includes(explicitPin)) {
        fail('TRANSFER_REQUIRED', 'swap requires an owner-pinned SHA-256 on the active loan and no prepared reclaim');
      }
      return { row, loan, swap: true };
    }
    // Only a prepared same-owner loan can infer the approver from the lease.
    const approver = explicit ?? (!restoreFor && loan?.approvedCard ? context.project : undefined);
    if (!approver && !restoreFor) fail('TRANSFER_REQUIRED', 'use the recorded replacement or restore operation for this claim');
    if (row.project !== (approver ?? context.project)) {
      fail('WRONG_OWNER', 'replacement owner does not match the current registry; report to both orchestrators');
    }
    const matches = restoreFor
      ? (loan?.phase === 'active' && loan.owner === restoreFor && loan.name === opts.name && row.task === context.task)
        || (restoreFor === context.project && pendingSelf(row) && loan.original.name === opts.name)
      : loan?.phase === 'pending' && loan.approvedBy === approver && loan.project === context.project
        && loan.task === context.task && loan.name === opts.name && loan.sha256 === opts.sha256;
    if (!matches) fail('TRANSFER_REQUIRED', 'no matching recorded replacement transfer for this app and task');
    if (!restoreFor && loan.swapShas && (protectedIdentity(opts.bundle, opts.name)
      || protectedIdentity(opts.bundle, row.name, row.project))) {
      fail('PROTECTED_APP', 'swap pins are only for non-account test builds; use the existing account approval flow');
    }
    if (!restoreFor && loan.artifact && loan.artifact !== opts.artifact) {
      fail('ARTIFACT_MISMATCH', 'use the recorded host-side IPA path for the prepared loan');
    }
    if (loan.approvedCard && loan.approvedCard !== opts['approved-card']) {
      fail('PROTECTED_APP', 'install and restore require the same --approved-card recorded at preparation');
    }
    return { row, loan, restoreFor };
  }

  async function finishReplacement(exe, args, receipt) {
    const retryDelays = [250, 500];
    for (let attempt = 0; ; attempt++) {
      checkLease();
      const result = spawnSync(exe, args, { encoding: 'utf8', timeout: 10_000 });
      if (result.status === 0) return;
      const diagnostic = result.stderr?.trim();
      if (result.status !== 2 || diagnostic !== 'res: device-app registry is busy; retry'
        || attempt === retryDelays.length) {
        fail('INSTALL_UNVERIFIED', `installed APK/app was verified but registry completion failed: ${diagnostic || result.error?.code || `exit ${result.status}`}`, receipt);
      }
      await delay(retryDelays[attempt]);
    }
  }

  async function reconcileDvtInstallTimeout(opts, previous, candidate, result, progress) {
    let readback = { installedState: UNKNOWN };
    try {
      checkLease();
      const first = await device.installed(opts.bundle, { reconcile: true });
      await delay(1_000);
      checkLease();
      const second = await device.installed(opts.bundle, { reconcile: true });
      readback = dvtTimeoutIdentity(previous, candidate, first, second);
    } catch (error) {
      readback.readbackError = error.kind ?? 'INVENTORY_UNVERIFIED';
    }
    const receipt = {
      device: id, host: profile.host, bundle: opts.bundle, name: opts.name, ...timestamp(),
      candidateVersion: candidate.version, previousVersion: previous?.version ?? null, expectedSha256: opts.sha256,
      observedAt: new Date().toISOString(), timeoutReason: result.timeoutReason, ...progress.details(), ...readback,
      registryUpdated: false, artifactVerified: false, mayStillComplete: true,
      ...(opts['approved-card'] && { approvedCard: opts['approved-card'] }),
    };
    if (opts.receipt) writeNew(opts.receipt, json(receipt));
    fail('TIMEOUT', 'in-place install timed out; inventory readback is not an install receipt and later steps are cancelled',
      { ...result.failureDetails(), ...receipt });
  }

  function logAccountAction(action, bundle, cardId, extras = '', requireLease = true) {
    if (requireLease) checkLease();
    const at = runLocal('date', ['+%Y-%m-%d %H:%M']);
    const detail = `action=${action} project=${context.project} task=${context.task} bundle=${bundle} ${cardId ? 'approved-card=' + cardId : 'lease-owned'}${extras}`;
    fs.appendFileSync(path.join(root, 'log.tsv'), [at, 'device-action', id, context.by, detail].join('\t') + '\n', { mode: 0o600 });
  }

  const matchesProtectedBundle = bundle => profile.protectedBundlePatterns?.some(pattern => new RegExp(pattern).test(bundle));

  const s21FreshSlot = bundle => id === 's21' && !device.ios && profile.freshApkCardApps?.includes(bundle)
    && profile.protectedApps.includes(bundle) && !profile.accountBundleNames?.includes(bundle)
    && bundle !== 'com.zhiliaoapp.musically' && !/^com\.apple\./i.test(bundle);

  function isAccountHost(bundle, name, project = context.project) {
    // An existing Trill may be the legacy signed-in install. Preserve its account guards.
    return (profile.accountBundleNames?.includes(bundle) || s21FreshSlot(bundle))
      && !(bundle === 'com.ss.iphone.ugc.TrillInhouse1' && projectView().same(project, 'video-agent') && name === 'VideoAgent');
  }

  function protectedIdentity(bundle, name, project = context.project) {
    return !!(profile.protectedApps.includes(bundle) || /^com\.apple\./i.test(bundle) || matchesProtectedBundle(bundle)
      || isAccountHost(bundle, name, project));
  }

  const readS21Card = (bundle, cardId) => readCardApproval(path.join(root, 'board'), {
    cardId, project: context.project, device: id, bundle,
  });
  async function requireS21ExistingUninstall(bundle, cardId) {
    const approval = await readCardApproval(path.join(root, 'board'), {
      cardId, project: context.project, device: id, bundle, existingUninstallTask: context.task,
    });
    if (!approval.existingUninstall) fail('PROTECTED_APP', approval.error);
  }

  function requireS21Pin(approval, sha256) {
    const error = approval.error ?? approval.s21FreshApkRefusal({ task: context.task, sha256 });
    if (error) fail('PROTECTED_APP', error);
  }

  async function owned(opts, action, replacement, onApproval, stale, freshApk) {
    const { bundle, name } = opts;
    const lifecycle = device.ios && (action === 'crashes' || action === 'logs' && opts.process);
    const verifyWakeHelper = action === 'verify-wake-helper';
    const legacyWake = device.legacy && (action === 'wake' || verifyWakeHelper);
    if (!bundlePattern.test(bundle ?? '') || !textLine(name)) fail('USAGE', 'exact --bundle and --name are required');
    const approver = action === 'alert' && opts['transfer-approved-by'];
    const alertClaim = approver && registryRow(bundle);
    if (approver && (!alertClaim || !projectView().same(approver, alertClaim.project) || alertClaim.project === context.project)) {
      fail('WRONG_OWNER', 'alert approval must name the current registered owner of a different project');
    }
    if (alertClaim && (alertClaim.replacement || alertClaim.reclaim)) {
      fail('TRANSFER_REQUIRED', 'alert approval does not apply during a package loan or reclaim');
    }
    const launchOnlyRow = device.ios ? alertClaim || registryRow(bundle) : null;
    const launchOnly = launchOnlyRow?.replacement?.launchOnly && launchOnlyRow.replacement;
    if (['fresh-container-reinstall', 'reapplied-pinned-artifact'].includes(launchOnlyRow?.iosInstallPending?.source)
      && action !== 'install') {
      fail('INSTALL_UNVERIFIED', 'borrowed build install is incomplete; reprove before app actions');
    }
    const borrowedAlert = action === 'alert' && id === 'iphone11' && !alertClaim
      && launchOnlyRow?.replacement?.phase === 'active' && !launchOnlyRow.reclaim
      && launchOnlyRow.project === context.project && launchOnlyRow.task === context.task;
    if (borrowedAlert && (!opts['approved-card'] || !opts.accept)) {
      fail('PROTECTED_APP', 'borrowed test build permissions require --approved-card CARD and --accept');
    }
    if (launchOnly) {
      if ((!borrowedAlert && !['launch', 'open-url', 'logs', 'screenshot', 'terminate', 'crashes'].includes(action)) || replacement) {
        fail('TRANSFER_REQUIRED', 'launch-only loan permits launch, scoped system permissions, approved navigation, observation and stop only');
      }
      if (opts['approved-card'] !== launchOnly.approvedCard || opts['unattended-proof']) {
        fail('PROTECTED_APP', 'use the card recorded on the launch-only loan');
      }
    }
    const accountHost = isAccountHost(bundle, name);
    const s21Row = s21FreshSlot(bundle) && registryRow(bundle);
    const freshProof = s21Row?.s21FreshInstall;
    if (s21FreshSlot(bundle) && !freshApk && opts['approved-card']) {
      const card = await readS21Card(bundle, opts['approved-card']);
      if (card.s21FreshRequested && !freshProof) fail('PROTECTED_APP', 'S21 fresh APK card requires the recorded test install');
    }
    if (freshProof && (!['launch', 'terminate', 'open-url', 'logs', 'screenshot', 'dismiss-debug-dialog', 'anr-trace'].includes(action)
      || opts['approved-card'] !== freshProof.cardId || s21Row.project !== context.project || s21Row.task !== context.task)) {
      fail('PROTECTED_APP', 'action is not approved for this card-pinned S21 install or does not match its task/card');
    }
    const customLaunch = ['launch', 'open-url'].includes(action) && (opts.env || opts['payload-url']
      || opts['terminate-existing'] || opts.out && Number(opts.seconds) > 60);
    const ownLaunch = device.ios && accountHost && !!customLaunch;
    if (ownLaunch && (!profile.inPlaceOnlyApps?.includes(bundle) || profile.protectedApps.includes(bundle))) {
      fail('PROTECTED_APP', 'custom launch requires a supported own test build slot');
    }
    const interactive = ['wake', 'launch', 'open-url', 'tap', 'text', 'alert', 'screenshot'].includes(action);
    // The registered kit diagnostic target permits lifecycle checks only, not Settings input or package operations.
    const settingsLifecycle = id === 'iphone11' && bundle === 'com.apple.Preferences' && name === 'Settings'
      && context.project === 'orchestrator' && ['launch', 'terminate'].includes(action)
      && !opts.arg && !opts.env && !opts.out && !opts['approved-card'] && !opts['auto-alerts']
      && !opts['payload-url'] && !opts['terminate-existing']
      && registryRow(bundle)?.project === 'orchestrator';
    const separatelyProtected = !settingsLifecycle && (profile.protectedApps.includes(bundle) || /^com\.apple\./i.test(bundle)
      || !interactive && action !== 'verify-developer' && matchesProtectedBundle(bundle));
    const protectedApp = accountHost || separatelyProtected;
    const leaseUi = interactive && accountHost && !opts['approved-card'];
    const ownUi = ['tap', 'text', 'alert'].includes(action) && (!protectedApp || leaseUi)
      || !device.ios && !protectedApp && androidOwnedDiagnostics.includes(action);
    if (accountHost && interactive && (opts.activity || opts.arg || opts.env && !ownLaunch)) fail('PROTECTED_APP', 'account apps do not accept custom launch options');
    if (ownLaunch && (opts.env ?? []).some(pair => {
      const [variable, ...value] = pair.split('=');
      return !profile.ownBuildLaunch?.environment?.[variable]?.includes(value.join('='));
    })) fail('PROTECTED_APP', 'own test build launch environment is not allowlisted');
    const iosTap = device.ios && ['tap', 'alert'].includes(action);
    if ((iosTap || device.ios && action === 'text') && (protectedApp && !leaseUi && !borrowedAlert || /^com\.apple\./i.test(bundle) || /^(?:com\.apple\.)?springboard$/i.test(name))) {
      fail('PROTECTED_APP', 'iOS tap permits only a project-owned test app and runner');
    }
    const packageOperation = ['install', 'prepare-replacement'].includes(action);
    const loanRow = replacement?.row ?? launchOnlyRow;
    const loan = loanRow?.replacement;
    const crossProjectTestLoan = device.ios && loan && !loan.launchOnly && !protectedApp
      && !protectedIdentity(bundle, loanRow.name, loanRow.project)
      && (loan.phase === 'pending' ? loanRow.project !== loan.project
        : loan.phase === 'active' && loan.owner !== loanRow.project && !protectedIdentity(bundle, loan.name, loan.owner));
    const cardLoanInstall = crossProjectTestLoan && action === 'install' && opts['approved-card']
      && !opts['fresh-container'] && replacement && !replacement.reclaimFor && !replacement.swap && !loan.swapShas;
    const cardLoanAction = crossProjectTestLoan && loan.phase === 'active' && loan.approvedCard
      && (lifecycle || ['launch', 'open-url', 'terminate'].includes(action) || action === 'screenshot' && opts.dvt);
    const inPlace = (packageOperation || action === 'preflight') && profile.inPlaceOnlyApps?.includes(bundle);
    const androidAccountAction = !device.ios && androidCardActions.has(action);
    let approval;
    let unattended;
    if (opts['unattended-proof']) {
      if (opts['approved-card'] || replacement || opts['fresh-container'] || opts.arg || opts.env || opts.activity
        || accountHost && !profile.inPlaceOnlyApps?.includes(bundle)) {
        fail('PROTECTED_APP', 'unattended proof permits only a same-owner in-place install or cold-stop');
      }
      try {
        unattended = readUnattendedProof(opts['unattended-proof'], { action, device: id,
          project: context.project, task: context.task, bundle, sha256: opts.sha256, artifact: opts.artifact });
      } catch (error) { fail('PROTECTED_APP', error.message); }
      approval = { unattended: true, requiresInstalledSha: action === 'terminate', check: ({ installedSha256 }) => {
        if (installedSha256 !== unattended.sha256) fail('PROTECTED_APP', 'cold-stop requires the exact installed unattended package');
        return { unattended: true };
      } };
    }
    const approvedAndroidPreflight = !device.ios && action === 'preflight' && !!opts['approved-card'];
    if (freshApk) {
      approval = { cardId: opts['approved-card'] };
    } else if (launchOnly || borrowedAlert) {
      approval = await accountApproval(opts, action, false, undefined, ownLaunch);
    } else if (pinnedDvt && iosTap && !alertClaim && (action !== 'alert' || opts['approved-card'])) {
      approval = await accountApproval(opts, action, false);
    } else if (unattended && (!protectedApp || accountHost && profile.inPlaceOnlyApps?.includes(bundle))) {
      // The proof changes package/stop admission only, never the launch guard.
    } else if (ownLaunch) {
      approval = await accountApproval(opts, action, false, undefined, true);
    } else if (leaseUi) {
      // Navigation is lease-scoped; package and diagnostic actions still use their card paths.
    } else if (!device.ios && action === 'screenrecord' && (!protectedApp || accountHost)) {
      approval = await accountApproval(opts, action, false, undefined, ownLaunch);
    } else if ((androidAccountAction || approvedAndroidPreflight) && accountHost) {
      approval = await accountApproval(opts, action, false);
    } else if (!ownUi && !device.ios && (androidScopedActions.has(action) || androidAccountAction && opts['approved-card'])) {
      fail('PROTECTED_APP', 'requires a supported Android account app');
    } else if (cardLoanAction) {
      if (opts['approved-card'] !== loan.approvedCard || opts['unattended-proof'] || opts['payload-url']) {
        fail('PROTECTED_APP', 'use the recorded loan card and open-url for card-listed navigation');
      }
      approval = await accountApproval(opts, action, false);
    } else if (cardLoanInstall) {
      // Approval belongs to this prepared loan, not to the ordinary test slot.
      approval = await accountApproval(opts, action, true, replacement);
    } else if (action === 'install' && device.ios && opts['fresh-container'] && opts['approved-card']
      && profile.freshContainerCardApps?.includes(bundle)) {
      // This slot supports card-backed fresh installs without changing its ordinary Lynx test-build policy.
      approval = await accountApproval(opts, action, true, replacement);
    } else if (packageOperation && (protectedApp || replacement?.reclaimFor && protectedIdentity(bundle, replacement.row.name, replacement.row.project))) {
      if (!inPlace) fail('PROTECTED_APP', `${id} profile forbids ${action} for ${bundle}`);
      approval = await accountApproval(opts, action, true, replacement);
    } else if (accountHost && !separatelyProtected && !inPlace) {
      approval = await accountApproval(opts, action, false);
    } else if (protectedApp && !inPlace) {
      fail('PROTECTED_APP', `${id} profile forbids ${action} for ${bundle}`);
    } else if (opts['approved-card'] && !ownUi) {
      fail('USAGE', 'operation requires a supported account app');
    }
    const cardId = approval?.cardId;
    const ownedOpenUrl = action === 'open-url' && !cardId;
    const guardProject = alertClaim?.project ?? replacement?.row.project ?? context.project;
    const aliases = profile.appRegistryNameAliases?.[bundle];
    const allowMissingVersion = device.ios && ['terminate', 'launch'].includes(action)
      && !protectedApp && !profile.accountBundleNames?.includes(bundle);
    const row = alertClaim || (opts[foregroundCalibration] || legacyWake || lifecycle || leaseUi || cardId || unattended || aliases
      || profile.appRegistryNameEquivalences?.[bundle] || allowMissingVersion || ownedOpenUrl || ownUi ? registryRow(bundle) : null);
    const nameAliases = ownedNameAliases(bundle, row);
    // A legacy wake helper is an ordinary same-project registration, not a loan or a proven build.
    const wakeHelperClaim = legacyWake && !opts['approved-card'] && !protectedIdentity(bundle, name)
      && !profile.accountBundleNames?.includes(bundle) && !profile.inPlaceOnlyApps?.includes(bundle)
      && !profile.freshContainerCardApps?.includes(bundle) && row?.project === context.project && row.name === name
      && !row.replacement && !row.reclaim && !row.returnedLoan && !row.iosInstallPending
      && !row.installProof && !row.unattendedInstallProof ? row : undefined;
    const pendingRestore = replacement?.restoreFor && pendingSelf(replacement.row);
    const pendingStop = action === 'terminate' && pendingSelf(row);
    const stopTest = pendingStop && pendingStop.name === name ? pendingStop : null;
    if (stopTest && stopTest.approvedCard !== cardId) {
      fail('PROTECTED_APP', 'pending test APK termination requires its recorded --approved-card');
    }
    const alertName = alertClaim && device.ios && iosAlertDisplayName(alertClaim.name, alertClaim.version);
    const usesRegisteredName = stopTest || nameAliases.includes(name) || aliases?.[row?.name] === name
      || alertName && iosAlertDisplayName(name, alertClaim.version) === alertName;
    const prior = opts['fresh-container'] && action === 'install' ? registryRow(bundle) : null;
    // A stale or fresh install may normally take a new label, but not in a name-equivalent slot.
    const guardName = nameAliases.length && !nameAliases.includes(name) ? name
      : replacement?.row.name ?? stale?.name ?? prior?.name ?? (usesRegisteredName ? row.name : name);
    checkLease();
    const registry = spawnSync(res, ['device-app', 'check', '--device', id, '--bundle', bundle,
      '--project', guardProject, '--expect-name', guardName], { encoding: 'utf8', timeout: 10_000 });
    const line = registry.stdout?.trim();
    if (registry.status === 4 && line?.startsWith('OWNED-BY-OTHER')) {
      fail('WRONG_OWNER', line + '; report to both orchestrators');
    }
    if (replacement?.reclaimFor && (registry.status !== 0 || line !== 'OWNED-BY-YOU')) {
      fail('OWNER_UNVERIFIED', 'reclaim requires the recorded borrower registration');
    }
    if (!(registry.status === 0 && line === 'OWNED-BY-YOU') && !(registry.status === 5 && line === 'UNREGISTERED')) {
      fail('OWNER_UNVERIFIED', 'app registry response could not be verified');
    }
    if (lifecycle && (line !== 'OWNED-BY-YOU' || row?.name !== guardName || row.project !== context.project || row.task !== context.task
      || row.replacement?.phase === 'pending' || row.reclaim)) {
      fail('OWNER_UNVERIFIED', 'iOS lifecycle diagnostics require an app registered to this lease project and task');
    }
    if (ownedOpenUrl && (line !== 'OWNED-BY-YOU' || row?.project !== context.project || row.name !== guardName
      || row.replacement?.phase === 'pending' || row.reclaim)) {
      fail('OWNER_UNVERIFIED', 'open-url requires an owned test app registered to the lease project');
    }
    if (cardId && !replacement && !(action === 'install' && (line === 'UNREGISTERED' || stale))) {
      if (line !== 'OWNED-BY-YOU' || row?.name !== guardName
        || row.project !== context.project || row.task !== context.task) {
        fail('OWNER_UNVERIFIED', 'approved app must be registered to the current project and task');
      }
    }
    if ((ownUi || leaseUi) && (line !== 'OWNED-BY-YOU' || row?.reclaim || row?.replacement?.phase === 'pending')) {
      fail('OWNER_UNVERIFIED', 'UI input requires an owned test app registration, not a pending or card-scoped transfer');
    }
    if (verifyWakeHelper && (line !== 'OWNED-BY-YOU' || !wakeHelperClaim)) {
      fail('OWNER_UNVERIFIED', 'wake helper verification requires the exact ordinary project-owned registration');
    }
    const lookupOptions = { fresh: !!alertClaim || !!launchOnly || borrowedAlert || packageOperation || !!stopTest || action === 'screenrecord' || !!freshProof,
      allowMissingVersion: allowMissingVersion || !!wakeHelperClaim,
      includeSystemApp: settingsLifecycle, knownApks: registeredApks(bundle, replacement?.row ?? row),
      requireSigners: packageOperation, targetedIOS: lifecycle || opts.dvt && ['screenshot', 'launch'].includes(action) };
    const wdaTarget = device.ios && profile.wda && (opts[foregroundCalibration] || opts['yield-cleanup'] || ['tap', 'text', 'alert', 'ui-dump'].includes(action)
      || action === 'screenshot' && !opts.dvt && !opts.wake);
    // Reuse the launch receipt only where the caller pins that exact live PID:
    // read-only calibration and the exclusive prepared tap plan. Loans and
    // card-backed builds keep their fresh identity checks.
    const preparedTapApp = action === 'tap' && preparedIdleFree?.bundle === bundle;
    let saved;
    if ((opts[foregroundCalibration] || preparedTapApp) && !approval && line === 'OWNED-BY-YOU' && row?.project === context.project
      && !row.replacement && !row.reclaim && !row.iosInstallPending) {
      const launch = readInstalledCache(launchFile);
      const [launchedBundle, launchedName, version, url] = Array.isArray(launch?.app) ? launch.app : [];
      if (launchedBundle === bundle && (launchedName === row.name || nameAliases.includes(launchedName)
        || aliases?.[row.name] === launchedName) && version === row.version && url
        && JSON.stringify(launch.registration) === JSON.stringify(launchRegistration(row))) {
        const app = { bundle, name: launchedName, version, url };
        if (recentIosLaunch(app, launch) && (!preparedTapApp || launch.pid === preparedIdleFree.pid)) {
          saved = { app, pid: launch.pid, registration: launch.registration, launchedAtMs: launch.launchedAtMs };
        }
      }
    }
    if (!saved && opts[foregroundCalibration] && opts['require-prepared-runner']) preparedIdentityRequired('target');
    const app = saved?.app ?? (wdaTarget ? await lookupWdaApp(bundle, 'target', lookupOptions) : await device.installed(bundle, lookupOptions));
    if (freshProof) {
      if (!app || app.split || app.sha256 !== freshProof.sha256) fail('ARTIFACT_MISMATCH', 'installed S21 APK differs from its test install receipt');
      requireS21Pin(await readS21Card(bundle, freshProof.cardId), app.sha256);
      if (action === 'launch') opts['no-auto-alerts'] = true;
    }
    const removedBorrower = replacement?.reclaim?.removedBorrower && !app;
    const retryReclaim = replacement?.reclaimFor && reclaimArtifactObserved(app, bundle, replacement.reclaim);
    const pendingTest = pendingRestore || stopTest;
    const verifiedPendingTest = pendingTest && app && !app.split && app.sha256 === pendingTest.sha256;
    const verifiedOriginal = stopTest && app && !app.split && app.sha256 === stopTest.original.sha256;
    if (!verifiedPendingTest && (pendingRestore || (stopTest && !(name === row.name && verifiedOriginal)))) {
      fail('ARTIFACT_MISMATCH', 'installed APK is not the recorded pending test APK');
    }
    if (!app && !device.ios && action === 'launch') {
      const users = await androidPackageQuery(['pm', 'list', 'users'], 'Android user inventory');
      const ids = [...users.matchAll(/^[ \t]*UserInfo\{(\d+):/gm)].map(([, user]) => user);
      if (!ids.includes('0') || new Set(ids).size !== ids.length) {
        fail('APP_PROFILE_UNVERIFIED', 'Android user inventory could not be verified', { foreground: UNKNOWN });
      }
      const installedUsers = [];
      for (const user of ids.filter(user => user !== '0')) {
        const inventory = await androidPackageQuery(['cmd', 'package', 'list', 'packages', '--user', user, bundle],
          'Android package inventory');
        if (inventory.split(/\r?\n/).includes('package:' + bundle)) installedUsers.push(Number(user));
      }
      if (installedUsers.length) fail('APP_WRONG_PROFILE',
        'package is installed outside Android user 0 only; cross-profile launch is forbidden',
        { expectedUser: 0, installedUsers, foreground: UNKNOWN });
    }
    let actualVersion = app?.version ?? '-';
    // This system-app registration records CFBundleShortVersionString only.
    if (settingsLifecycle && /^file:\/\/\/Applications\/Preferences\.app\/?$/.test(app?.url ?? '')) {
      actualVersion = actualVersion.split('/')[0];
    }
    if (wakeHelperClaim && app) verifyLegacyWakeMetadata(app, wakeHelperClaim, verifyWakeHelper);
    const matchesScopedName = guardName === row?.name && nameAliases.includes(app?.name);
    if (app?.incomplete) {
      if (row?.project !== context.project || !matchesScopedName && (row.name !== name || app.name !== name)
        || !(row.version === actualVersion || row.version === 'unknown' && actualVersion === '-/-')) {
        fail('APP_GUARD_REFUSED', 'missing iOS versions must exactly match the owned app registry');
      }
      actualVersion = row.version;
    }
    if (stale && (action !== 'install' || app || stale.project !== context.project || stale.replacement || stale.reclaim
      || JSON.stringify(registryRow(bundle)) !== JSON.stringify(stale))) fail('APP_GUARD_REFUSED', 'stale slot changed before install');
    const matchesAlertName = alertName && alertClaim.name === guardName && app?.version === alertClaim.version
      && iosAlertDisplayName(app.name, app.version) === alertName;
    const actualName = matchesAlertName || !verifiedPendingTest && aliases?.[guardName] === app?.name ? guardName : app?.name;
    checkLease();
    try {
      if (!removedBorrower) runLocal('bash', [path.join(here, 'device-app-guard.sh'), '--device', id, '--bundle', bundle,
        '--project', guardProject, '--expect-name', guardName, '--actual-name', app ? actualName : '-',
        '--actual-version', actualVersion, ...(stale ? ['--operation', 'install'] : []),
        ...(verifiedPendingTest ? ['--pending-test-sha256', app.sha256] : []),
        ...(retryReclaim ? ['--prepared-reclaim-sha256', replacement.reclaim.sha256,
          '--reclaim-owner', context.project, '--reclaim-task', context.task] : [])],
      { env: { ...process.env, DEVICE_APP_RES: res } });
    } catch (error) { fail('APP_GUARD_REFUSED', error.message); }
    if (!app && (action !== 'install' || protectedApp && !cardId && !unattended || replacement && !replacement.reclaim?.removedBorrower)) fail('APP_MISSING', 'requires the identified app to be installed',
      !device.ios && action === 'launch' ? { expectedUser: 0, foreground: UNKNOWN } : undefined);
    if (ownUi && actualName !== guardName && !matchesScopedName) fail('APP_GUARD_REFUSED', 'operation requires the exact registered display name');
    let ownLaunchProof;
    if (ownLaunch) {
      const proof = launchOnly?.installedProof ?? row?.installProof;
      if (!proof || proof.cardId !== cardId || proof.project !== context.project || proof.task !== context.task
        || !matchesInstallProof(proof, installedProofIdentity(app, await device.signingIdentity(app)))) {
        fail('PROTECTED_APP', 'custom launch requires the matching installed own test build proof and its test-pinned card');
      }
      await approval.check({ installedSha256: proof.sha256, installedAppSha256: proof.appSha256, requireTestPin: true });
      ownLaunchProof = proof;
    }
    if (action === 'prepare-replacement' && app.sha256 && !app.split) await approval.check({ restoreSha256: app.sha256 });
    if (launchOnly) {
      const proof = launchOnly.installedProof;
      if (!matchesInstallProof(proof, installedProofIdentity(app, await device.signingIdentity(app)))) {
        fail('IDENTITY_UNVERIFIED', 'installed app no longer matches the launch-only loan');
      }
      await approval.check({ installedSha256: proof.sha256, installedAppSha256: proof.appSha256, requireTestPin: true });
    } else if (cardLoanAction || cardLoanInstall && replacement.restoreFor) {
      const proof = await persistedIOSProof(opts, app, loanRow);
      if (!proof || proof.sha256 !== loan.sha256) {
        fail('IDENTITY_UNVERIFIED', 'installed test build no longer matches the card-pinned loan');
      }
      approval.decision = await approval.check({ installedSha256: proof.sha256, installedAppSha256: proof.appSha256, requireTestPin: true });
    } else if (approval?.requiresInstalledSha && !packageOperation && !borrowedAlert) {
      const identity = device.ios && iosInstallIdentity(app);
      const installed = ownLaunchProof ?? (identity && (cache.get(bundle, identity)
        ?? (lifecycle || ['terminate', 'screenshot'].includes(action) ? await persistedIOSProof(opts, app, row) : undefined)));
      const installedSha256 = device.ios ? installed?.sha256 : !app.split && app.sha256;
      const allowInstalledRestore = action === 'terminate' || !device.ios && ['launch', 'dumpsys', 'screenshot', 'screenrecord'].includes(action);
      approval.decision = await approval.check({ installedSha256, allowInstalledRestore, installedAppSha256: installed?.appSha256 });
    }
    if (unattended) logAccountAction(action, bundle, undefined, ` unattended-branch=${unattended.branch} job=${unattended.jobId}`);
    if (cardId && (approvedUiActions.has(action) || ['alert', 'screenrecord'].includes(action))) onApproval?.(approval.decision);
    else if (action === 'install' && approval?.decision) onApproval?.(approval.decision);
    else if (cardId && !packageOperation || leaseUi && ['wake', 'launch', 'open-url', 'screenshot'].includes(action)) {
      logAccountAction(action, bundle, cardId);
    }
    let verifiedApp = ownLaunchProof ? { ...app, ownLaunchProof, ownLaunchClaim: row } : app;
    if (freshProof) verifiedApp = { ...app, s21FreshInstall: freshProof };
    if ((action === 'launch' || borrowedAlert) && id === 'iphone11' && launchOnlyRow?.replacement?.phase === 'active' && !launchOnlyRow.reclaim) {
      const proof = launchOnly?.installedProof ?? launchOnlyRow.installProof;
      verifiedApp = { ...verifiedApp, borrowedSlot: launchOnlyRow };
      if (!opts['no-auto-alerts'] && !opts['check-alerts-only'] && cardId && proof?.cardId === cardId
        && proof.project === context.project && proof.task === context.task
        && (launchOnly || proof === ownLaunchProof || matchesInstallProof(proof, installedProofIdentity(app, await device.signingIdentity(app))))) {
        if (!launchOnly && proof !== ownLaunchProof) {
          await approval.check({ installedSha256: proof.sha256, installedAppSha256: proof.appSha256, requireTestPin: true });
        }
        verifiedApp.borrowedAlertProof = proof;
      } else if (borrowedAlert) {
        fail('IDENTITY_UNVERIFIED', 'alert requires this task’s live installed test build proof and matching card');
      }
    }
    if (saved) verifiedApp = { ...verifiedApp, verifiedLaunchPid: saved.pid, verifiedLaunchRegistration: saved.registration,
      verifiedLaunchedAtMs: saved.launchedAtMs };
    if (lifecycle) verifiedApp = { ...verifiedApp, lifecycleClaim: row };
    if (wakeHelperClaim && (app.incomplete || verifyWakeHelper)) verifiedApp = { ...verifiedApp, wakeHelperClaim };
    if (launchOnly) return { ...verifiedApp, launchOnlyClaim: launchOnlyRow };
    if (alertClaim) return { ...verifiedApp, alertClaim, ...(alertName && { alertName }), alertTransfer: {
      owner: alertClaim.project, approvedBy: approver, reason: masked(opts.reason),
    } };
    return ownedOpenUrl || freshProof && action === 'open-url' ? { ...verifiedApp, urlClaim: row } : verifiedApp;
  }

  function verifyLegacyWakeMetadata(app, claim, readOnly) {
    const registered = claim.version === 'unknown' ? '-/-' : claim.version;
    const registeredFields = registered.split('/');
    const legacyVersion = registeredFields.length === 2 && registeredFields.includes('-');
    // Full-version wake continues to use the existing app guard.
    if (!readOnly && !app.incomplete && !legacyVersion) return;
    const contextArgs = `--by ${shellQuote(context.by)} --project ${shellQuote(context.project)} --task ${shellQuote(context.task)}`;
    const appArgs = `--bundle ${shellQuote(app.bundle)} --name ${shellQuote(claim.name)}`;
    const reproofCommand = `res device verify-wake-helper ${id} ${contextArgs} ${appArgs}`;
    const details = { bundle: app.bundle, registeredVersion: claim.version, observedVersion: app.version, reproofCommand };
    if (app.name !== claim.name || !/^\/[^\0\r\n]+\.app\/?$/.test(app.url ?? '')) {
      fail('WAKE_HELPER_METADATA_MISMATCH', `wake helper name or installed app path did not match; verify the owned helper with: ${reproofCommand}`, details);
    }
    if ((!app.incomplete && !legacyVersion) || app.version === registered) return;
    const observedFields = app.version.split('/');
    if (legacyVersion && !app.incomplete && textLine(app.version) && observedFields.length === 2
      && registeredFields.every((field, i) => field === '-' || field === observedFields[i])) {
      const schemes = (claim.urlSchemes ?? []).map(scheme => ` --url-scheme ${shellQuote(scheme)}`).join('');
      const repairCommand = `res device-app claim --device ${id} ${appArgs} ${contextArgs} --version ${shellQuote(app.version)}${schemes}`;
      fail('WAKE_HELPER_METADATA_MISMATCH', `wake helper now reports complete version metadata; refresh the registration with: ${repairCommand}`, { ...details, repairCommand });
    }
    fail('WAKE_HELPER_METADATA_MISMATCH', `wake helper version fields did not match; verify the owned helper with: ${reproofCommand}`, details);
  }

  function checkWakeHelperClaim(app) {
    if (!app.wakeHelperClaim) return;
    checkLease();
    if (JSON.stringify(registryRow(app.bundle)) !== JSON.stringify(app.wakeHelperClaim)) {
      fail('OWNER_UNVERIFIED', 'wake helper registration changed after installed metadata verification');
    }
  }

  function verifyAlertClaim(app) {
    checkLease();
    if (JSON.stringify(registryRow(app.bundle)) !== JSON.stringify(app.alertClaim)) {
      fail('OWNER_UNVERIFIED', 'alert app registration changed before input');
    }
  }

  function checkUrlClaim(app) {
    checkLease();
    if (JSON.stringify(registryRow(app.bundle)) !== JSON.stringify(app.urlClaim)) {
      fail('OWNER_UNVERIFIED', 'open-url app registration changed before dispatch');
    }
  }

  const pinnedDvt = device.legacy && profile.wda?.launch === 'dvt';
  const nativeDisplayScale = profile.wda?.nativeDisplayScale;
  async function readNativeDisplay() {
    // Cache the scale in the per-device profile, not screen state. Sample
    // pixel dimensions for each operation so display zoom cannot go stale.
    try {
      const started = performance.now();
      const pixels = await device.displayPixels();
      return { pixels, scale: nativeDisplayScale, captureMs: Math.round(performance.now() - started) };
    } catch (error) {
      if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error;
      fail('WDA_UNAVAILABLE', 'could not verify native display dimensions', {
        reasonCode: 'WDA_NATIVE_DISPLAY_UNVERIFIED', stage: 'display-calibration', source: 'dvt-display', tapped: false,
      });
    }
  }
  let closeRunner, runnerBackend, reusableSession, preparedIdleFree, focusObserver;
  async function finishIdleFreePlan() {
    let result;
    try { await focusObserver?.close(); }
    finally { focusObserver = undefined; result = await releaseIosWda(); }
    return result;
  }
  async function releaseIosWda() {
    const close = closeRunner;
    closeRunner = runnerBackend = reusableSession = preparedIdleFree = undefined;
    return await close?.();
  }

  const isScopedRunnerCandidate = (row, explicitBundle, rawCandidate) => id === 'iphone11'
    && context.project === scopedRunnerProject && explicitBundle === scopedRunnerBundle
    && row.project === scopedRunnerProject && row.task === scopedRunnerTask && row.name === 'SpringBoard Readback Candidate'
    && (rawCandidate ? row.version === '1.0/4' : context.task === scopedRunnerTask && ['1.0/2', '1.0/3', '1.0/4'].includes(row.version));

  const registeredRunners = (explicitBundle, rawCandidate) => JSON.parse(runLocal(res, ['device-app', 'list', '--device', id]))
    .filter(row => (row.bundle === scopedRunnerBundle ? isScopedRunnerCandidate(row, explicitBundle, rawCandidate)
      : /WebDriverAgentRunner|(?:^|[. -])WDA(?:[. -]|$)/i.test(row.name))
      && !row.replacement && !row.reclaim && !row.iosInstallPending
      && !protectedIdentity(row.bundle, row.name, row.project) && !/^com\.apple\./i.test(row.bundle));

  function verifyRunnerRegistration(runner) {
    checkLease();
    const current = readRegistryApp(runner.bundle);
    if (!current || JSON.stringify(current) !== JSON.stringify(runner)) {
      fail('OWNER_UNVERIFIED', 'runner registration changed', { stage: 'runner-identity', phase: 'runner-identity' });
    }
  }

  const validXctest = app => !!app?.xctest && app.xctest.CFBundleIdentifier === app.bundle
    && /^\/[A-Za-z0-9_ ./-]+\.app$/.test(app.xctest.Path ?? '')
    && /^[A-Za-z0-9_.-]+-Runner$/.test(app.xctest.CFBundleExecutable ?? '')
    && /^\/[A-Za-z0-9_ ./-]+$/.test(app.xctest.Container ?? '')
    && ![app.xctest.Path, app.xctest.Container].some(value => value.split('/').some(part => part === '.' || part === '..'))
    && pathToFileURL(app.xctest.Path.replace(/^\/var\//, '/private/var/') + '/').href === app.url;

  async function selectIosRunner(opts, targetBundle, registered, { fresh = false, preparedTarget, rawCandidate = false } = {}) {
    if (!profile.wda) fail('WDA_UNAVAILABLE', 'no WDA backend for this device');
    const pin = pinnedDvt && profile.wda.runner;
    if (pinnedDvt) {
      if (id !== 'iphone8' || profile.host !== 'main-mini' || profile.wda.settings !== false
        || profile.wda.viewport?.join(',') !== '375,667' || !bundlePattern.test(pin?.bundle ?? '')
        || !pin.bundle.endsWith('.xctrunner') || !textLine(pin.name) || !provenancePattern.test(pin.sha256 ?? '')) {
        fail('IOS_WDA_RUNNER_UNCONFIGURED', 'configure the compatible runner bundle, name, digest and portrait viewport');
      }
      if (pin.bundle === targetBundle || opts['wda-bundle'] && opts['wda-bundle'] !== pin.bundle
        || opts['wda-name'] && opts['wda-name'] !== pin.name) {
        fail('IOS_WDA_RUNNER_MISMATCH', 'requested runner does not match the iPhone 8 profile');
      }
    }
    const rows = (registered ?? registeredRunners(opts['wda-bundle'], rawCandidate)).filter(row => row.bundle !== targetBundle && (!opts['wda-bundle'] || row.bundle === opts['wda-bundle'])
      && (!opts['wda-name'] || row.name === opts['wda-name']));
    if (pinnedDvt) {
      const row = rows.find(candidate => candidate.bundle === pin.bundle && candidate.name === pin.name);
      if (!row) fail('IOS_WDA_RUNNER_NOT_REGISTERED', 'install and register the approved iOS 16 WDA runner in this lease');
      if (row.project !== context.project) fail('WRONG_OWNER', 'iOS 16 WDA runner must belong to the current lease project');
      rows.splice(0, rows.length, row);
    }
    if (!rows.length) fail('OWNER_UNVERIFIED', 'expected a registered WDA runner distinct from the target');
    const source = fs.readFileSync(path.join(here, 'res/device-wda.py'), 'utf8');
    const toolLookup = fs.readFileSync(path.join(here, 'res/device-tools.sh'), 'utf8');
    let runner = rows.length === 1 ? rows[0] : undefined;
    if (!runner) {
      for (const row of rows) {
        const status = await invoke('python3', ['-B', '-c', source, lease.target, row.bundle,
          ...profile.wda.viewport.map(String), toolLookup, 'runner-status'], { timeout: 10_000, leaseHelper: true });
        if (status.code === 0 && !status.timedOut) { runner = row; break; }
      }
      if (!runner) fail('WDA_UNAVAILABLE', 'no registered WDA runner answered with its identity', { stage: 'runner-status', phase: 'status' });
    }
    verifyRunnerRegistration(runner);
    // Modern PID readback independently matches the install URL. The pinned
    // classic DVT backend reads PID by bundle only; it still needs live path proof.
    const prepared = !fresh && !device.legacy && cache.preparedRunner(runner.bundle);
    const app = prepared?.app;
    const matchesPreparation = app?.bundle === runner.bundle && app.name === runner.name && app.version === runner.version
      && validXctest(app)
      && JSON.stringify(prepared.registration) === JSON.stringify(runner)
      && Number.isSafeInteger(prepared.verifiedAtMs) && prepared.verifiedAtMs >= lease.startedAtMs && prepared.verifiedAtMs <= Date.now()
      && (!preparedTarget || prepared.verifiedAtMs <= preparedTarget.verifiedLaunchedAtMs
        && JSON.stringify(prepared.targetRegistration) === JSON.stringify(preparedTarget.verifiedLaunchRegistration));
    if (preparedTarget && !matchesPreparation) preparedIdentityRequired('runner');
    const cached = !fresh && !device.legacy && cache.iosReceipt(runner.bundle);
    const useInstallReceipt = cached && cached.name === runner.name && cached.version === runner.version;
    const wda = matchesPreparation ? app : useInstallReceipt ? cached : await lookupWdaApp(runner.bundle, 'runner', { xctestMetadata: fresh });
    verifyRunnerRegistration(runner);
    if (!wda && pinnedDvt) fail('IOS_WDA_RUNNER_NOT_INSTALLED', 'the registered iOS 16 runner is not installed', { stage: 'inventory', phase: 'inventory' });
    if (!wda) fail('RUNNER_MISSING', `registered WDA runner ${runner.bundle} is not installed; report to the rules owner: the shared runner must be rebuilt and re-registered`,
      { bundle: runner.bundle, name: runner.name, stage: 'inventory', phase: 'inventory' });
    if (wda.name !== runner.name || wda.version !== runner.version) {
      fail('OWNER_UNVERIFIED', 'installed runner differs from its registration', { stage: 'inventory', phase: 'inventory' });
    }
    const identity = pinnedDvt && iosInstallIdentity(wda);
    if (pinnedDvt && (!identity || cache.get(wda.bundle, identity)?.sha256 !== pin.sha256)) {
      fail('IOS_WDA_RUNNER_UNVERIFIED', 'install the profile-pinned WDA runner with its verified digest in this lease');
    }
    return { wda, source, runner, toolLookup,
      runnerIdentitySource: matchesPreparation ? 'prepared-receipt' : useInstallReceipt ? 'install-receipt' : 'inventory' };
  }

  function wdaHelper({ wda, source, toolLookup }, session, details = {}, runnerMarker) {
    const alerts = fs.readFileSync(path.join(here, 'res/device-wda-alerts.py'), 'utf8');
    return async (mode, request, readBudgetMs, permitDispatch) => {
      const extra = ['interaction', 'observe'].includes(mode) ? fs.readFileSync(path.join(here, 'res/device-interaction.py'), 'utf8') : '';
      const timeout = readBudgetMs ?? (request.preparedIdleFree ? 10_000
        : request.preparedForeground && request.readOnly ? 20_000
        : mode === 'observe' ? (request.calibrate ? 30_000 : 20_000)
        : mode === 'tap' && request.kind === 'text' ? 90_000 : 55_000);
      const dispatchReady = 'WDA_DISPATCH_READY\n';
      let input, waiting = '', dispatchGateError, gateDone;
      const gate = permitDispatch && {
        onInput: stream => { input = stream; },
        onStdout: chunk => {
          if (!input) return;
          waiting += chunk.toString();
          if (waiting.length < dispatchReady.length) return;
          const stream = input;
          input = undefined;
          gateDone = (async () => {
            let allowed = false;
            try { allowed = waiting.startsWith(dispatchReady) && await permitDispatch(); }
            catch (error) { dispatchGateError = error; }
            if (!stream.destroyed) stream.end(!allowed ? undefined : request.preparedRaw ? `GO ${allowed.x},${allowed.y}\n` : 'GO\n');
          })();
        },
      };
      const result = await invoke('python3', [...pythonSource(extra, alerts, source),
        lease.target, session, JSON.stringify({ ...request, runnerBundle: wda.bundle, runnerMarker, pinnedDvt, toolLookup, ocrHelper: path.join(here, 'res/device-ocr.swift') }), ...profile.wda.viewport.map(String), mode],
      { ...gate, timeout, leaseHelper: true, operation: mode === 'interaction' && !['tree', 'focus'].includes(request.op) || mode === 'radio' && !!Object.keys(request.desired).length || mode === 'tap' && !request.readOnly && !request.checkBinding || mode === 'alert' && !!request.proof });
      await gateDone;
      if (dispatchGateError && (!request.preparedForeground || result.code !== 0 || result.timedOut)) throw dispatchGateError;
      if (readBudgetMs !== undefined && result.timedOut) {
        if (request.clearanceFallback) return { status: 'IOS_TAP_UNAVAILABLE', reasonCode: 'WDA_CLEARANCE_RETRY_TIMEOUT' };
        if (request.systemPromptOnly) return { status: 'IOS_TAP_UNAVAILABLE', reasonCode: 'WDA_ALERT_READ_TIMEOUT' };
        return request.alertTextOnly ? { status: 'IOS_TAP_UNAVAILABLE', reasonCode: 'WDA_ALERT_TEXT_TIMEOUT' }
          : { status: 'FOREGROUND_SETTLE_TIMEOUT' };
      }
      const nativeProbe = mode === 'tap' && request.readOnly && (request.nativeDisplay || request.preparedForeground);
      const unverified = mode === 'observe' ? ({ tree: 'UI_DUMP_UNAVAILABLE', status: 'WDA_UNAVAILABLE' }[request.op] ?? 'UNVERIFIED_CAPTURE')
        : mode === 'interaction' ? 'INTERACTION_UNVERIFIED' : nativeProbe ? 'WDA_UNAVAILABLE'
          : mode === 'tap' ? 'TAP_UNVERIFIED' : 'ALERT_UNVERIFIED';
      if (result.code !== 0 || result.timedOut) {
        const reasonCode = result.timedOut ? 'WDA_HELPER_TIMEOUT' : 'WDA_HELPER_FAILED';
        fail(unverified, 'WDA did not return a verified result; do not retry blindly', request.nativeDisplay || request.preparedIdleFree || request.preparedForeground
          ? { reasonCode, stage: request.preparedForeground ? 'foreground-readback' : 'native-tap-helper', ...(nativeProbe && { tapped: false }) }
          : mode === 'alert' && !request.proof ? { reasonCode } : undefined);
      }
      let view;
      try {
        const stdout = result.stdout.toString();
        view = JSON.parse(permitDispatch && stdout.startsWith(dispatchReady) ? stdout.slice(dispatchReady.length) : stdout);
      }
      catch { fail(mode === 'observe' || request.preparedIdleFree || request.preparedForeground ? unverified : 'IOS_TAP_UNAVAILABLE', 'invalid WDA helper response', { reasonCode: 'WDA_INVALID_RESPONSE', ...details }); }
      if (!view || typeof view !== 'object' || Array.isArray(view) || mode !== 'radio' && typeof view.status !== 'string') {
        fail(mode === 'observe' || request.preparedIdleFree || request.preparedForeground ? unverified : 'IOS_TAP_UNAVAILABLE', 'invalid WDA helper result', { reasonCode: 'WDA_INVALID_RESPONSE', ...details });
      }
      if (dispatchGateError) {
        dispatchGateError.details = { ...dispatchGateError.details, foregroundReadbacks: view.foregroundReadbacks };
        throw dispatchGateError;
      }
      if (view.status === 'WDA_UNAVAILABLE') fail('WDA_UNAVAILABLE', view.reason ?? view.reasonCode, { ...view, ...details });
      return view;
    };
  }

  async function wdaPids(app, bounded = false) {
    try { return await device.pids(app.bundle, app, false, { bounded }); }
    catch (error) {
      if (!pinnedDvt || error.kind !== 'COMMAND_FAILED') throw error;
      fail('IOS_WDA_DVT_PREREQUISITE', 'DVT PID readback failed; check USB trust, Developer Mode and the pinned classic DDI');
    }
  }

  async function readRegisteredRunnerPids({ runner, wda }) {
    verifyRunnerRegistration(runner);
    try { return await wdaPids(wda, true); }
    catch (error) {
      error.details = { ...error.details, stage: 'runner-identity', phase: 'runner-identity' };
      throw error;
    }
  }

  async function stopRegisteredRunner(selection, pid, subject, { fresh = false } = {}) {
    const { runner, wda } = selection;
    // Reads may use the receipt; a signal needs fresh install and PID proof.
    verifyRunnerRegistration(runner);
    if (!fresh) {
      const installed = await lookupWdaApp(runner.bundle, subject, { xctestMetadata: !!wda.xctest });
      if (!installed || JSON.stringify(launchIdentity(installed)) !== JSON.stringify(launchIdentity(wda))
        || wda.xctest && (!validXctest(installed) || installed.xctest.CFBundleExecutable !== wda.xctest.CFBundleExecutable)) {
        fail('OWNER_UNVERIFIED', 'runner installation changed', { stage: 'inventory', phase: 'inventory', subject });
      }
    }
    const current = await readRegisteredRunnerPids(selection);
    if (!current.length) return true;
    if (current.length !== 1 || current[0] !== pid) return false;
    verifyRunnerRegistration(runner);
    const result = device.legacy
      ? await device.dvt(['kill', String(pid)], { operation: true })
      : await device.devicectl(['process', 'terminate', '--device', lease.target, '--pid', String(pid), '--kill'], { operation: true, timeout: 8000 });
    return result.code === 0 && !result.timedOut && !(await readRegisteredRunnerPids(selection)).length;
  }

  // A failed cold runner may outlive both its helper and the device lease.
  // Keep its exact dispatch receipt separate from install/launch metadata.
  const runnerDispatchFile = bundle => path.join(root, 'locks', `.device-kit-${id}-wda-${bundle}.json`);
  const runnerDispatchIdentity = ({ wda, runner }) => [launchIdentity(wda), wda.xctest.CFBundleExecutable, runner];
  const runnerCleanupDetails = (pid, reasonCode) => ({ phase: 'runner-cleanup', reasonCode, runnerPid: pid });
  function readRunnerDispatch(selection) {
    const file = runnerDispatchFile(selection.wda.bundle);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
    const saved = readInstalledCache(file);
    if (!Number.isSafeInteger(saved?.pid) || saved.pid < 1 || typeof saved.lease !== 'string'
      || JSON.stringify(saved.identity) !== JSON.stringify(runnerDispatchIdentity(selection))) {
      fail('OWNER_UNVERIFIED', 'leftover runner receipt does not match the current registration and install',
        runnerCleanupDetails(undefined, 'WDA_RUNNER_RECEIPT_MISMATCH'));
    }
    return saved;
  }

  function recordRunnerDispatch(selection, pid) {
    checkLease();
    const file = runnerDispatchFile(selection.wda.bundle), temp = file + '.' + randomUUID();
    try {
      writeNew(temp, json({ pid, lease: lease.generation, identity: runnerDispatchIdentity(selection) }));
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
  }

  function clearRunnerDispatch(selection, pid) {
    checkLease();
    const saved = readRunnerDispatch(selection);
    if (!saved) return;
    if (saved.pid !== pid) fail('OWNER_UNVERIFIED', 'runner dispatch receipt changed', runnerCleanupDetails(pid, 'WDA_RUNNER_RECEIPT_MISMATCH'));
    fs.unlinkSync(runnerDispatchFile(selection.wda.bundle));
  }

  async function reapRunnerDispatch(selection, { fresh = false, pid, requireStopped = false } = {}) {
    const saved = readRunnerDispatch(selection);
    pid ??= saved?.pid;
    const pids = await readRegisteredRunnerPids(selection);
    const result = { status: 'PASS', pids: [], ...(pid !== undefined && { runnerPid: pid }) };
    if (pids.length) {
      if (!requireStopped && !saved && pid === undefined) return { ...result, pids };
      if (pids.length !== 1 || pids[0] !== pid || saved && saved.pid !== pid) {
        fail('OWNER_UNVERIFIED', 'live WDA PID does not match a managed dispatch; no signal sent', {
          ...runnerCleanupDetails(pid, 'WDA_RUNNER_PID_MISMATCH'), pids,
        });
      }
      if (!await stopRegisteredRunner(selection, pid, 'runner-cleanup', { fresh })) {
        fail('WDA_UNAVAILABLE', 'exact runner cleanup could not be verified', runnerCleanupDetails(pid, 'RUNNER_CLEANUP_UNVERIFIED'));
      }
      result.reaped = true;
    }
    if (saved) clearRunnerDispatch(selection, pid);
    return result;
  }

  async function iosWda(opts, targetBundle, registered, automatic = false, {
    screenshotOnly = false, deferCalibration = false, idleFree = false, selection,
  } = {}) {
    if (!profile.wda) fail('IOS_TAP_UNAVAILABLE', 'no WDA backend for this device');
    if (runnerBackend) return runnerBackend;
    const selected = selection ?? await selectIosRunner(opts, targetBundle, registered);
    const { wda, source, runner, toolLookup } = selected;
    const runnerPids = () => readRegisteredRunnerPids(selected);
    const stopRunner = (pid, subject) => stopRegisteredRunner(selected, pid, subject);
    const preparedSelection = selected.runnerIdentitySource === 'prepared-receipt';
    if (preparedSelection && readRunnerDispatch(selected)) {
      fail('INFRA', 'pending WDA cleanup must be verified with the target stopped', {
        ...runnerCleanupDetails(undefined, 'WDA_RUNNER_CLEANUP_PENDING'), runnerCleanup: 'DEFERRED',
      });
    }
    const pids = await runnerPids();
    if (preparedSelection && pids.length) {
      fail('OWNER_UNVERIFIED', 'prepared WDA requires the runner to remain stopped until dispatch', {
        ...runnerCleanupDetails(undefined, 'WDA_RUNNER_PID_MISMATCH'), pids,
      });
    }
    let cold = !pids.length;
    if (idleFree && !cold) fail('WDA_SESSION_UNAVAILABLE', 'idle-free launch requires an unused runner; no runner was stopped', {
      reasonCode: 'WDA_IDLE_FREE_REQUIRES_FRESH_RUNNER', stage: 'prelaunch-session', runnerProcessCount: pids.length,
    });
    let session = opts['wda-session'], runnerMarker;
    if (session && !namePattern.test(session)) fail(pinnedDvt ? 'IOS_TAP_UNAVAILABLE' : 'USAGE', 'invalid WDA session id');
    if (pinnedDvt && !cold && !session) fail('IOS_WDA_SESSION_REQUIRED', 'supply the verified session of the running pinned runner');
    if (pinnedDvt && session && pids.length !== 1) fail('IOS_TAP_UNAVAILABLE', 'pinned runner has no unique live process');
    const alerts = fs.readFileSync(path.join(here, 'res/device-wda-alerts.py'), 'utf8');
    const nextCommand = `res device wda-status ${id} --wda-bundle ${wda.bundle} --by ${context.by} --project ${context.project} --task ${context.task}`;
    let recovery, bindingReadiness, dispatchPid;
    let boundRunnerPid = pids.length === 1 ? pids[0] : undefined;
    const invokeWda = (mode, request, timeout = 55_000) => invoke('python3', [...pythonSource(alerts, source),
      lease.target, session, JSON.stringify({ ...request, runnerBundle: wda.bundle, pinnedDvt, runnerMarker, toolLookup,
        ocrHelper: path.join(here, 'res/device-ocr.swift') }), ...profile.wda.viewport.map(String), mode], { timeout, leaseHelper: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      let failure;
      if (!session || cold) {
        const ready = Promise.withResolvers();
        const managed = cold;
        let managedPid, dispatchIssue;
        let pipe, buffer = '';
        const preparedXctest = cold && preparedSelection;
        const args = [lease.target, session || '', JSON.stringify({ runner: wda.bundle, cold, legacy: device.legacy, pinnedDvt, toolLookup, idleFree,
          ...(preparedXctest && { runnerApp: wda.xctest, xctestSource: fs.readFileSync(path.join(here, 'res/device-wda-xctest.py'), 'utf8') }),
        }), ...profile.wda.viewport.map(String), 'session'];
        const sessionSource = pinnedDvt ? fs.readFileSync(path.join(here, 'res/device-wda-dvt.py'), 'utf8') + '\n' + source : source;
        const job = invoke('sh', ['-c', 'exec python3 -B -c "$1" "$device_tool" "$2" "$3" "$4" "$5" "$6" "$7"',
          'wda-session', sessionSource, ...args], { deviceTool: 'pymobiledevice3', leaseHelper: true,
          timeout: idleFree ? Math.max(160_000, lease.deadline - Date.now()) : 160_000,
          onInput: value => { pipe = value; }, onStdout: chunk => {
            buffer += chunk.toString();
            let newline;
            while ((newline = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, newline);
              buffer = buffer.slice(newline + 1);
              const marker = preparedXctest && /^WDA_XCTEST_PID ([1-9]\d{0,9})$/.exec(line);
              if (!marker) { ready.resolve(line); continue; }
              const pid = Number(marker[1]);
              if (managedPid !== undefined) {
                dispatchIssue = true;
                continue;
              }
              dispatchPid = managedPid = pid;
              try { recordRunnerDispatch(selected, pid); }
              catch { dispatchIssue = true; }
            }
          } });
        job.then(() => ready.resolve(''), ready.reject);
        closeRunner = async () => {
          pipe?.end();
          const completion = await job;
          if (!managed) return;
          if (preparedXctest) {
            try { return await reapRunnerDispatch(selected, { pid: managedPid, requireStopped: true }); }
            catch (error) {
              const transient = ['INFRA', 'TIMEOUT', 'COMMAND_FAILED', 'PREEMPTED', 'CANCELLED'].includes(error.kind);
              error.details = { ...error.details, ...(managedPid !== undefined && { runnerPid: managedPid }),
                ...(targetBundle && managedPid !== undefined && transient && { runnerCleanup: 'DEFERRED' }) };
              throw error;
            }
          }
          const remaining = await runnerPids();
          if (!remaining.length && (!pinnedDvt || !runnerMarker || completion.code === 0 && !completion.timedOut)) return;
          if (pinnedDvt) fail('IOS_WDA_CLEANUP_UNVERIFIED', 'the pinned runner did not stop; do not repeat the action blindly');
          // Closing the host XCTest helper can leave its on-device process behind.
          // Reap only the PID observed after this invocation's successful cold bind.
          if (remaining.length === 1 && remaining[0] === managedPid && await stopRunner(managedPid, 'runner-cleanup')) return;
          fail('WDA_UNAVAILABLE', 'managed runner cleanup could not be verified', {
            reasonCode: 'RUNNER_CLEANUP_UNVERIFIED', stage: 'runner-cleanup', phase: 'runner-cleanup', nextCommand,
          });
        };
        closeRunner.startedRunner = managed;
        const response = await ready.promise;
        let sessionReadback = response;
        if (pinnedDvt) {
          let bound;
          try { bound = JSON.parse(response); } catch {}
          if (typeof bound?.marker === 'string' && bound.marker.startsWith(wda.bundle + '.run.')
            && /^[a-f0-9]{32}$/.test(bound.marker.slice(wda.bundle.length + 5))) {
            runnerMarker = bound.marker;
            sessionReadback = bound.session;
          } else sessionReadback = '';
        }
        if (preparedXctest && (dispatchIssue || managedPid === undefined) && namePattern.test(sessionReadback ?? '')) {
          failure = { status: 'INFRA', stage: 'xctest', reasonCode: 'WDA_RUNNER_DISPATCH_UNVERIFIED',
            reason: 'could not verify and persist the prepared runner dispatch PID' };
        } else if (typeof sessionReadback !== 'string' || !namePattern.test(sessionReadback)) {
          try { failure = JSON.parse(response); } catch {}
          pipe?.end();
          const result = await job;
          failure ??= { status: 'WDA_UNAVAILABLE', reasonCode: result.timedOut ? 'BIND_TIMEOUT' : 'INVALID_BIND_RESPONSE',
            stage: 'runner-bind', reason: 'registered XCTest runner did not bind a session' };
        } else {
          session = sessionReadback;
          if (managed) {
            const pids = await runnerPids();
            if (pids.length === 1 && (!preparedXctest || pids[0] === managedPid)) [boundRunnerPid] = pids;
            else if (preparedXctest) fail('OWNER_UNVERIFIED', 'bound runner PID does not match dispatch',
              { phase: 'runner-identity', runnerPid: managedPid, pids });
            if (!preparedXctest) managedPid = boundRunnerPid;
          }
        }
      }
      if (!failure) {
        const check = await invokeWda('tap', { checkBinding: true, bundle: automatic ? 'auto' : targetBundle ?? 'auto',
          ...(screenshotOnly && { screenshotOnly }), ...(deferCalibration && { deferCalibration }), verifyIdleFree: idleFree });
        try { failure = JSON.parse(check.stdout); } catch {}
        if (check.code === 0 && !check.timedOut && failure?.status === 'PASS') {
          bindingReadiness = failure.readiness;
          break;
        }
        if (!failure?.status) failure = { status: 'WDA_UNAVAILABLE', reasonCode: check.timedOut ? 'READBACK_TIMEOUT' : 'INVALID_READBACK_RESPONSE',
          reason: 'bound WDA settings were unreadable' };
        failure.stage ??= 'bound-readback';
      }
      // Retry only unreadable runner/session state, before any app action.
      // Identity and configuration mismatches remain explicit refusals.
      const calibrationTransportFailure = failure.stage === 'display-calibration'
        && ['WDA_CALIBRATION_TIMEOUT', 'WDA_CALIBRATION_UNREACHABLE'].includes(failure.reasonCode);
      const recoverable = (['WDA_UNAVAILABLE', 'WDA_SESSION_UNAVAILABLE'].includes(failure.status)
        || !cold && failure.status === 'WDA_START_FAILED' && failure.stage === 'runner-status')
        && (failure.stage !== 'display-calibration' || calibrationTransportFailure)
        && !['RUNNER_IDENTITY_MISMATCH', 'HOST_TOOL_MISSING'].includes(failure.reasonCode)
        && !/listener.*(?:ownership|owned iproxy)/.test(failure.reason ?? '');
      if (pinnedDvt && cold && failure.status !== 'IOS_TAP_UNAVAILABLE') {
        fail('IOS_WDA_DVT_START_FAILED', 'could not verify the pinned iOS 16 runner and its session', { ...failure, nextCommand });
      }
      const statusTimeout = failure.reasonCode === 'WDA_RUNNER_STATUS_TIMEOUT'
        || failure.stage === 'runner-status' && failure.lastReadback?.reasonCode === 'WDA_RUNNER_STATUS_TIMEOUT';
      // A slow read is not proof the runner died. Keep a live runner on a
      // busy page; cold-start only after a fresh read proves it is absent.
      const needsAbsentRunner = !pinnedDvt && (statusTimeout || calibrationTransportFailure);
      const startupFailure = id === 'iphone11' && failure.status === 'WDA_START_FAILED';
      let runnerProcessCount, infra;
      const refuse = async (count = runnerProcessCount) => {
        const storage = startupFailure && (!preparedSelection || failure.reasonCode === 'XCTEST_NO_SPACE') ? await storageView() : undefined;
        fail(failure.status ?? 'WDA_UNAVAILABLE', failure.reason ?? 'WDA binding refused', {
          ...failure, phase: wdaPhase(failure.stage), ...(count !== undefined && { runnerProcessCount: count }),
          ...(dispatchPid !== undefined && { runnerPid: dispatchPid }),
          ...(infra && { recoveryIssue: infra }), recovery, nextCommand,
          ...(storage && { storage, storageCause: failure.reasonCode === 'XCTEST_NO_SPACE' ? 'NO_SPACE_REPORTED' : UNKNOWN }),
        });
      };
      const recoveryRead = async read => {
        try { return await read(); }
        catch (error) {
          if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error;
          infra = issueView(error);
          return refuse();
        }
      };
      // The prepared helper has an exact dispatch receipt. Stop it before PID
      // readback, and never launch a replacement after a failed prepared start.
      if (preparedSelection) await refuse();
      if (needsAbsentRunner || startupFailure) runnerProcessCount = (await recoveryRead(runnerPids)).length;
      if (idleFree || pinnedDvt || attempt || !recoverable || needsAbsentRunner && runnerProcessCount) await refuse();
      await recoveryRead(releaseIosWda);
      if (needsAbsentRunner) await delay(750);
      const current = await recoveryRead(runnerPids);
      if (current.length) {
        if (needsAbsentRunner || current.length !== 1 || current[0] !== boundRunnerPid) await refuse(current.length);
        if (!await recoveryRead(() => stopRunner(boundRunnerPid, 'runner-recovery'))) await refuse(current.length);
      }
      recovery = { restarted: true, attempts: 1,
        cause: (failure.stage === 'runner-status' ? failure.lastReadback?.reasonCode : undefined) ?? failure.reasonCode ?? failure.status,
        stage: failure.stage, phase: wdaPhase(failure.stage), ...(failure.lastReadback && { lastReadback: failure.lastReadback }) };
      cold = true;
      boundRunnerPid = undefined;
      session = undefined;
    }
    if (!cold) reusableSession = { session, bundle: wda.bundle };
    runnerBackend = wdaHelper(selected, session, { recovery, nextCommand }, runnerMarker);
    runnerBackend.recovery = recovery;
    runnerBackend.bindingReadiness = bindingReadiness;
    runnerBackend.dispatchPid = dispatchPid;
    runnerBackend.boundPid = boundRunnerPid;
    runnerBackend.readRunnerProcess = async () => {
      const currentPids = await runnerPids();
      return { bundle: wda.bundle, boundPid: boundRunnerPid, pids: currentPids, observedAt: new Date().toISOString() };
    };
    runnerBackend.rebind = async (options, bundle) => {
      verifyRunnerRegistration(runner);
      await releaseIosWda();
      return iosWda({ ...options, 'wda-bundle': wda.bundle, 'wda-session': undefined }, bundle, undefined, automatic, { selection: selected });
    };
    return runnerBackend;
  }

  async function boundWda(opts, bundle) {
    const session = opts['wda-session'];
    if (!namePattern.test(session ?? '')) fail('USAGE', 'invalid or missing --wda-session');
    return wdaHelper(await selectIosRunner(opts, bundle), session);
  }

  async function observeWda(backend, op, bundle, pid, name, extra) {
    const view = await backend('observe', { op, bundle, pid, name, ...extra });
    if (view.status !== 'PASS') fail(view.status, `iOS WDA ${op}: ${view.status}`, {
      ...(view.reasonCode && { reasonCode: view.reasonCode }), ...(view.stage && { stage: view.stage }),
      ...(view.lastReadback && { lastReadback: view.lastReadback }),
      ...iosForegroundEvidence(view), ...(view.captureStage && { captureStage: view.captureStage }),
    });
    return view;
  }

  async function wdaShot(backend, bundle, pid) {
    const view = await observeWda(backend, 'screenshot', bundle, pid);
    if (typeof view.png !== 'string') fail('UNVERIFIED_CAPTURE', 'missing WDA PNG');
    return Buffer.from(view.png, 'base64');
  }

  function iosForegroundEvidence(view) {
    const readback = view.foregroundReadback;
    if (!readback) return {};
    const { alert, sourceRoots, ...foreground } = readback;
    const cleanAlert = ({ title, text, buttons, ...fields }) => ({ ...fields,
      ...(title !== undefined && { title: masked(title) }), ...(text !== undefined && { text: masked(text) }),
      ...(buttons && { buttons: buttons.map(masked) }) });
    return { foregroundReadback: { ...foreground, ...(sourceRoots && { sourceRoots: sourceRoots.map(masked) }),
      ...(alert && { alert: cleanAlert(alert) }) },
      elapsedSinceLaunchMs: view.elapsedSinceLaunchMs };
  }

  const mStaffBundle = 'com.zhiliaoapp.musically.ep';
  const springboardLagLaunch = (app, claim) => id === 'iphone11' && app.bundle === mStaffBundle
    && ownedNameAliases(app.bundle, claim).includes(app.name) && recentIosLaunch(app);

  async function readFastIosAlert(wda, request) {
    if (!wda) return { status: 'WDA_UNAVAILABLE' };
    // Clearance fallback reads alert text, focus and lock in a fresh bound
    // forward. Do not squeeze those reads into the fast probe's watchdog.
    try { return await wda('alert', request, request.clearanceFallback ? 20_000 : 8000); }
    catch (error) {
      if (!['ALERT_UNVERIFIED', 'IOS_TAP_UNAVAILABLE', 'WDA_UNAVAILABLE'].includes(error.kind)) throw error;
      return { status: error.kind, reasonCode: error.details?.reasonCode };
    }
  }

  // A read WDA did not answer in time can still be running in the runner and in
  // the app. Closing the client or stopping the runner cannot cancel the app's part.
  const wdaReadTimedOut = view => !!view && (/^(?:ENDPOINT|READBACK|BIND|WDA_[A-Z_]+)_TIMEOUT$/.test(view.reasonCode ?? '')
    || wdaReadTimedOut(view.lastReadback));

  function iosAlerts(opts, app, pid, wda, launchReadback, { systemPromptOnly = false } = {}) {
    const handled = [], handledProofs = new Set();
    const dismiss = opts.dismiss === true;
    const cardId = opts['approved-card'];
    const out = opts.out && path.resolve(opts.out);
    const paths = out && Array.from({ length: alertLimit }, (_, index) => out + '.alert-' + (index + 1) + '.png');
    if (paths) paths.forEach(taskOutputAvailable);
    const scoped = !!(app.alertTransfer || app.borrowedAlertProof || app.ownDvtPermissionClaim);
    // iPhone 11 can refuse its own app's prompt on the SpringBoard-only route too.
    const testClaim = !app.alertTransfer && (!dismiss || id === 'iphone11') && ownPermissionClaim(app);
    const lastLaunch = testClaim && recentIosLaunch(app);
    const testPrompt = !!lastLaunch && (pid === undefined || lastLaunch.pid === pid);
    const aliasContacts = testPrompt && opts.button === 'Continue' && ownedNameAliases(app.bundle, testClaim).includes(app.name);
    const name = app.alertName ?? (scoped || testPrompt ? iosAlertDisplayName(app.name, app.version) : app.name);
    const base = { bundle: app.bundle, name, pid: testPrompt ? lastLaunch.pid : pid, button: opts.button, dismiss,
      verifyForeground: !!launchReadback,
      ...(aliasContacts && { aliasContacts }),
      ...(systemPromptOnly && { systemPromptOnly }),
      ...(testPrompt && { testPrompt, ...(id === 'iphone11' && { springboardEndpoint: true }),
        launchedAtMs: lastLaunch.launchedAtMs }),
      ...(launchReadback && !testPrompt && { launchedAtMs: launchReadback.launchedAtMs }),
      ...(app.alertTransfer && { transferPermission: true }),
      ...(app.ownDvtPermissionClaim && { ownDvtPermission: true }),
      ...(app.borrowedAlertProof && { borrowedPermission: true }),
      ...(scoped && id === 'iphone11' && { mixedPermissionTree: true }),
      ...(pinnedDvt && !scoped && { grant: app.dvtAlertGrant ?? false }),
      ...(opts['check-alerts-only'] && { checkOnly: true }) };
    const verifyUniqueName = () => wdaInventory('alert-display-name', () =>
      device.hasUniqueIOSDisplayName(app.bundle, app.name, scoped || testPrompt ? app.version : undefined));
    const refuse = result => fail('ALERT_PRESENT', 'system alert not handled; inspect the text and buttons', {
      alertKind: result.alertKind ?? result.kind ?? 'unrecognized',
      alertTitle: masked(typeof result.alertTitle === 'string' ? result.alertTitle : '[MASKED]'),
      alertText: masked(result.alertText ?? result.alertTitle ?? ''), buttons: (result.buttons ?? []).map(masked),
      ...(result.reason && { reason: result.reason }),
      handled,
      ...iosForegroundEvidence(result),
    });
    return {
      handled,
      async drain(once = false) {
        const refuseForeground = view => fail('FOREGROUND_MISMATCH', 'launched iOS app is not verified in the foreground', {
          handled, ...iosForegroundEvidence(view),
        });
        const refuseReadback = (probe, phase) => {
          const lastReadback = probe.lastReadback ?? { stage: `${phase}-readback`, reasonCode: probe.reasonCode ?? probe.status };
          fail('IOS_TAP_UNAVAILABLE', `could not verify the bound iOS ${phase} readback`, { probeStatus: probe.status, lastReadback,
            ...(firstReadback && { firstReadback }), handled });
        };
        let firstReadback;
        const read = async (request, phase, budget) => {
          try { return await wda('alert', request, budget); }
          catch (error) {
            // Only read calls can enter the launch fallback. An uncertain
            // click result must never be reclassified as observation-only.
            if (!launchReadback || handled.length || !['ALERT_UNVERIFIED', 'IOS_TAP_UNAVAILABLE', 'WDA_UNAVAILABLE'].includes(error.kind)) throw error;
            refuseReadback({ status: error.kind, reasonCode: error.details?.reasonCode }, phase);
          }
        };
        if (launchReadback) {
          let mismatch;
          const expired = () => {
            if (mismatch) refuseForeground(mismatch);
            refuseReadback({ status: 'FOREGROUND_SETTLE_TIMEOUT' }, 'foreground');
          };
          for (;;) {
            const remaining = Math.ceil(launchReadback.deadline - performance.now());
            if (remaining <= 0) expired();
            const probe = await read({ ...base, foregroundOnly: true }, 'foreground', remaining);
            if (probe.status === 'FOREGROUND_SETTLE_TIMEOUT') expired();
            if (probe.status === 'FOREGROUND_READY') break;
            if (probe.status !== 'FOREGROUND_MISMATCH') refuseReadback(probe, 'foreground');
            mismatch = probe;
            // Let a just-launched app settle without opening or handling any alert.
            if (launchReadback.deadline - performance.now() <= 500 || probe.foregroundReadback?.locked !== false) refuseForeground(probe);
            await delay(500);
          }
        }
        for (let unreadable = 0; ;) {
          const probe = await read({ ...base, ...(once && !scoped && !systemPromptOnly && { verifyClear: true }), screenshot: !!paths && handled.length < alertLimit,
            openInTargetVerified: false }, 'alert', systemPromptOnly ? 30_000 : undefined);
          // A transient WDA read error gets one fresh probe before refusal. The
          // system-only check makes no slow reads: a timeout there means WDA is
          // stuck, and another probe would only queue behind it.
          if (probe.status === 'IOS_TAP_UNAVAILABLE' && !(systemPromptOnly && wdaReadTimedOut(probe)) && unreadable++ < 1) {
            firstReadback = probe.lastReadback ?? { reasonCode: probe.reasonCode ?? probe.status };
            await delay(1000);
            continue;
          }
          if (['CLEAR', 'SCREEN_UNVERIFIED'].includes(probe.status)) return iosForegroundEvidence(probe);
          if (probe.status === 'FOREGROUND_MISMATCH') refuseForeground(probe);
          if (opts['check-alerts-only'] && ['READY', 'ALERT_PRESENT'].includes(probe.status)) refuse(probe);
          if (probe.status === 'ALERT_PRESENT' || probe.status === 'READY'
            && (handled.length >= alertLimit || handledProofs.has(probe.proof))) refuse(probe);
          if (probe.status !== 'READY' || !provenancePattern.test(probe.proof) || !textLine(probe.button) || !textLine(probe.kind)) {
            refuseReadback(probe, 'alert');
          }
          if ((probe.kind === 'open-in' || scoped || testPrompt) && !await verifyUniqueName()) {
            refuse({ ...probe, reason: 'alert app display name not verified as unique by installed-app inventory' });
          }
          if (app.alertTransfer) verifyAlertClaim(app);
          if (app.ownDvtPermissionClaim && JSON.stringify(ownPermissionClaim(app)) !== JSON.stringify(app.ownDvtPermissionClaim)) {
            fail('OWNER_UNVERIFIED', 'permission app registration changed before input');
          }
          if (app.borrowedAlertProof) await checkBorrowedAlertClaim(app);
          const checkTestLaunch = async () => {
            if (!testPrompt) return;
            checkLease();
            const current = recentIosLaunch(app);
            const pids = await wdaPids(app, true);
            if (current?.launchedAtMs !== lastLaunch.launchedAtMs || current?.pid !== lastLaunch.pid
              || JSON.stringify(ownPermissionClaim(app)) !== JSON.stringify(testClaim)
              || pids.length !== 1 || pids[0] !== lastLaunch.pid) {
              refuse({ ...probe, reason: 'last launched owned test app or its live PID changed' });
            }
          };
          const screenshot = paths?.[handled.length];
          if (screenshot) {
            const png = typeof probe.png === 'string' && Buffer.from(probe.png, 'base64');
            if (!png || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
              fail('ALERT_UNVERIFIED', 'pre-tap alert screenshot could not be verified');
            }
            taskOutputAvailable(screenshot);
            writeNew(screenshot, png);
          }
          const entry = { kind: probe.kind, button: masked(probe.button), appName: masked(app.name), at: new Date().toISOString(),
            ...(app.alertTransfer && { ...app.alertTransfer, title: masked(probe.alertTitle) }),
            ...(app.borrowedAlertProof && { permissionScope: 'borrowed-test-build', title: masked(probe.alertTitle) }),
            ...(app.ownDvtPermissionClaim && { permissionScope: 'own-test-app', title: masked(probe.alertTitle) }),
            ...(testPrompt && probe.testPrompt && { permissionScope: 'own-test-app', title: masked(probe.alertTitle),
              alertText: masked(probe.alertText ?? '') }),
            ...(screenshot && { screenshot }) };
          const detail = ' alert=' + JSON.stringify(entry);
          logAccountAction('alert', app.bundle, cardId, detail + ' result=PENDING');
          let status = UNKNOWN, observer, backboardPid, dispatchedAt, after;
          const systemClearance = testPrompt && id === 'iphone11' && probe.springboardEndpoint === true;
          const checkedClearance = systemClearance || id === 'iphone11' && aliasContacts;
          // SpringBoard's own prompt is gone once only the app is active. Asking
          // for alert text then would search M-Staff's tree and can stall it.
          const afterClick = systemClearance && { postSystemAlert: true, ...(app.bundle === mStaffBundle && { appListClearance: true }) };
          try {
            if (systemClearance && app.bundle === mStaffBundle && probe.kind === 'local-network') {
              // The live native observer must be armed before the focus change;
              // starting it on timeout would miss the post-dismissal event.
              try {
                backboardPid = await device.backboardPid();
                // The native observer uses the same relay as logs. Do not wait
                // here: a logs holder may be waiting for our active lock during
                // preflight. WDA and frame clearance remain available.
                const invoke = (...args) => lock('ios-syslog-' + id, checkLease, (_label, relayFds) =>
                  transport(profile, checkLease, [...fds, ...relayFds])(...args), { label: 'alert-focus', immediate: true });
                observer = iosFocusObserver(invoke, lease.target, backboardPid);
                if (!await observer.arm()) backboardPid = undefined;
              } catch (error) {
                if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error;
                backboardPid = undefined;
              }
            }
            await checkTestLaunch();
            checkLease();
            dispatchedAt = performance.now();
            const click = await wda('alert', { ...base, proof: probe.proof,
              openInTargetVerified: probe.kind === 'open-in' && await verifyUniqueName() });
            if (click.status === 'ALERT_PRESENT') {
              status = 'REFUSED';
              refuse(click);
            }
            if (click.status === 'FOREGROUND_MISMATCH') refuseForeground(click);
            if (click.status !== 'HANDLED' || click.proof !== probe.proof) fail('ALERT_UNVERIFIED', 'alert click not verified; do not retry blindly');
            status = 'HANDLED';
            handledProofs.add(probe.proof);
            handled.push(entry);
            if (checkedClearance) {
              after = await readFastIosAlert(wda, { ...base, ...afterClick });
              if (!['CLEAR', 'ALERT_PRESENT', 'READY'].includes(after.status)) {
                if (after.status === 'FOREGROUND_MISMATCH') refuseForeground(after);
                const nativeClearance = backboardPid && await readIosNativeAlertClearance(app, base.pid, observer, backboardPid, dispatchedAt);
                const wdaReason = after.lastReadback?.reasonCode ?? after.reasonCode ?? after.status;
                if (nativeClearance?.foregroundReadback) {
                  entry.clearance = { state: 'CLEAR', source: 'dvt-frame-and-backboard-focus', pid: base.pid, wdaReason };
                  return nativeClearance;
                }
                const nativeReason = nativeClearance?.reasonCode ?? 'NATIVE_OBSERVER_UNAVAILABLE';
                // A read-only retry on the same bound session must explicitly say
                // no alert; neither a timeout nor an OCR result alone is clearance.
                const retry = await readFastIosAlert(wda, { ...base, ...afterClick, postSystemAlert: true, clearanceFallback: true,
                  allowSpringboardLag: testPrompt && springboardLagLaunch(app, testClaim)?.pid === base.pid });
                if (retry.status === 'FOREGROUND_MISMATCH') refuseForeground(retry);
                if (retry.status === 'ALERT_PRESENT') fail('ALERT_PRESENT', 'an iOS alert is still visible after the click', { handled });
                const visual = retry.status === 'CLEAR' ? await readIosAlertFrameClearance(probe) : undefined;
                if (visual?.status === 'CLEAR') {
                  entry.clearance = { state: 'CLEAR', source: 'screenshot-fallback', wdaReason, nativeReason,
                    ...(visual.nextSurface && { nextSurface: visual.nextSurface }) };
                  return iosForegroundEvidence(retry);
                }
                fail('ALERT_UNVERIFIED', 'the click was sent, but the prompt could not be verified as gone; do not repeat it blindly', {
                  handled, clearance: { state: UNKNOWN, wdaReason, nativeReason,
                    ...(visual && { screenshotReason: visual.status }),
                    ...(retry.status !== 'CLEAR' && { retryReason: retry.lastReadback?.reasonCode ?? retry.reasonCode ?? retry.status }),
                    ...(nativeClearance?.nativeFocus && { nativeFocus: nativeClearance.nativeFocus }) },
                });
              }
            }
          } catch (error) {
            // Whatever stopped the readback, keep the click's own outcome in view.
            if (dispatchedAt !== undefined) {
              const sent = status === 'HANDLED' ? true : status === 'REFUSED' ? false : UNKNOWN;
              error.details = { ...error.details, click: { sent, kind: entry.kind, button: entry.button, at: entry.at },
                ...(sent !== false && { doNotRepeat: true, nextStep: (sent === true ? 'The click was sent once and must not be repeated blindly. '
                  : 'The click may have been sent, so do not repeat it blindly. ') + screenNextStep }) };
            }
            throw error;
          } finally {
            try { logAccountAction('alert', app.bundle, cardId, detail + ' result=' + status, false); }
            finally { await observer?.close(); }
          }
          if (checkedClearance) {
            if (after.status === 'CLEAR') {
              entry.clearance = { state: 'CLEAR', source: after.foregroundReadback?.alert?.source === 'wda-apps-list' && !after.foregroundReadback.alert.present ? 'wda-apps-list'
                : systemClearance ? 'wda-alert-text' : 'wda-source' };
              return iosForegroundEvidence(after);
            }
            if (once) fail('ALERT_PRESENT', 'an iOS alert is still visible after the click', { handled });
            continue; // Verify any next prompt through the existing ownership gates.
          }
          if (once) {
            const after = await wda('alert', base);
            if (after.status === 'CLEAR') return;
            if (after.status === 'FOREGROUND_MISMATCH') refuseForeground(after);
            if (after.status === 'READY' || after.status === 'ALERT_PRESENT') refuse(after);
            fail('ALERT_UNVERIFIED', 'could not read back the alert after the click', { handled });
          }
        }
      },
    };
  }

  async function preparedForegroundRead(reads, stage, endpoint, timeoutMs, prefix, kind, read) {
    const started = performance.now();
    const receipt = { stage, endpoint, timeoutMs, startedAtMs: Date.now() };
    reads.push(receipt);
    try {
      const value = await read(receipt);
      receipt.status = 'PASS';
      return value;
    } catch (error) {
      const timedOut = error.kind === 'TIMEOUT' || error.details?.timedOut === true;
      const reasonCode = error.details?.reasonCode ?? (timedOut ? `${prefix}_TIMEOUT` : `${prefix}_UNVERIFIED`);
      Object.assign(receipt, { status: 'FAIL', reasonCode, cause: error.kind ?? UNKNOWN });
      if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error;
      fail(error.kind === 'ALERT_PRESENT' ? 'ALERT_PRESENT' : kind, 'could not verify ' + endpoint,
        { stage, endpoint, reasonCode, tapped: false });
    } finally {
      receipt.durationMs = Math.round(performance.now() - started);
    }
  }

  async function readPreparedAppPid(app, reads, stage = 'foreground-readback') {
    return preparedForegroundRead(reads, stage, 'CoreDevice target process', 7000, 'WDA_TARGET_PID', 'FOREGROUND_MISMATCH', async () => {
      checkLaunchRegistration(app);
      const pids = await wdaPids(app, true);
      if (pids.length !== 1 || pids[0] !== app.verifiedLaunchPid) {
        fail('FOREGROUND_MISMATCH', 'target does not match the verified launch PID', { reasonCode: 'CALIBRATION_LAUNCH_PID_CHANGED' });
      }
      return pids[0];
    });
  }

  async function preparedPointReadback(app, backend, { readOnly, value, rawTarget }, reads = []) {
    const stage = 'foreground-readback';
    const orientation = phase => preparedForegroundRead(reads, phase, 'SpringBoard interface orientation', 5000,
      'WDA_NATIVE_ORIENTATION', 'WDA_UNAVAILABLE', async () => {
        if (await device.interfaceOrientation() !== '1') {
          fail('WDA_UNAVAILABLE', 'device is not proven upright', { reasonCode: 'WDA_NATIVE_ORIENTATION_UNVERIFIED' });
        }
      });
    const nativeProof = async phase => {
      await preparedForegroundRead(reads, phase, 'CoreDevice lock state', 7000, 'WDA_DEVICE_LOCK', 'FOREGROUND_MISMATCH', async () => {
        const state = await device.screen({ bounded: true });
        if (state.locked !== false || state.unlockedSinceBoot !== true) {
          fail('FOREGROUND_MISMATCH', 'device is not proven unlocked', { reasonCode: 'WDA_DEVICE_NOT_UNLOCKED' });
        }
      });
      await readPreparedAppPid(app, reads, phase);
      await preparedForegroundRead(reads, phase, 'CoreDevice runner process', 7000, 'WDA_RUNNER_PID', 'FOREGROUND_MISMATCH', async () => {
        const { pids, boundPid } = await backend.readRunnerProcess();
        if (!backend.dispatchPid || backend.dispatchPid !== boundPid || pids.length !== 1 || pids[0] !== boundPid) {
          fail('FOREGROUND_MISMATCH', 'runner no longer matches the exact dispatch PID', { reasonCode: 'WDA_RUNNER_PID_MISMATCH' });
        }
      });
    };
    const allReads = wdaReads => [...reads, ...(wdaReads ?? [])].sort((a, b) => a.startedAtMs - b.startedAtMs);
    let permitted = false, tapped = false, completedWdaReads;
    try {
      const nativeDisplay = await preparedForegroundRead(reads, 'display-calibration', 'DVT display geometry', 10_000,
        'WDA_NATIVE_DISPLAY', 'WDA_UNAVAILABLE', async () => {
          const pixels = await device.displayPixels();
          const viewport = profile.wda.viewport;
          if (!Array.isArray(pixels) || pixels.length !== viewport.length
            || !viewport.every((size, i) => pixels[i] === size * nativeDisplayScale)) {
            fail('WDA_UNAVAILABLE', 'native display does not match the calibrated viewport', { reasonCode: 'WDA_VIEWPORT_MISMATCH' });
          }
          return pixels;
        });
      if (readOnly) {
        await orientation('display-calibration');
        await nativeProof(stage);
      }
      const permitDispatch = !readOnly && (async () => {
        await orientation('tap-pre-dispatch');
        await readPreparedAppPid(app, reads, 'tap-pre-dispatch');
        if (rawTarget) {
          // The runner's alert proof covers alerts and sheets, not a full system page.
          const page = await readIosSystemPage();
          const tapDetails = { stage: 'tap-pre-dispatch', tapped: false };
          if (page?.screen === 'SHOWN') refuseSystemPage(page, tapDetails);
          if (page?.screen === 'UNREADABLE') fail('IOS_TAP_UNAVAILABLE', 'could not rule out the iOS contacts-sharing page', {
            ...tapDetails, reasonCode: 'SYSTEM_PAGE_UNVERIFIED', systemPage: page,
          });
        }
        let point;
        if (rawTarget) {
          point = await readPreparedRawPoint(rawTarget, reads, nativeDisplay);
        } else {
          const [x, y] = value.split(',').map(Number);
          await readPreparedProfileClearance(app, reads, 'tap-pre-dispatch', nativeDisplay,
            { x: x / profile.wda.viewport[0], y: y / profile.wda.viewport[1] });
        }
        await nativeProof('tap-pre-dispatch');
        checkLease();
        checkLaunchRegistration(app);
        const holder = JSON.parse(runLocal(res, ['holder', id, '--by', context.by]));
        if (holder.mine !== 'yes' || holder.waiters !== 0 || holder['yield-requested'] === 'yes') {
          fail('PREEMPTED', 'another holder is waiting; no tap sent', { stage: 'tap-pre-dispatch', tapped: false });
        }
        permitted = true;
        return point ?? true;
      });
      const view = await backend('tap', { preparedForeground: true, bundle: app.bundle, readOnly,
        ...(rawTarget ? { preparedRaw: true } : { value }) }, undefined, permitDispatch);
      tapped = view.tapped === true;
      completedWdaReads = view.foregroundReadbacks;
      if (view.status === 'PASS' && readOnly) {
        await readPreparedAppPid(app, reads, stage);
        if (!rawTarget) {
          await readPreparedProfileClearance(app, reads, stage, nativeDisplay);
          await readPreparedAppPid(app, reads, stage);
        }
      }
      if (view.status === 'PASS' && tapped && !rawTarget) await nativeProof('post-tap-readback');
      return { ...view, ...(tapped && rawTarget?.kind === 'ocr' && { resolution: 'passive-frame-ocr' }),
        readiness: { calibrationSource: 'dvt-display', nativePixels: nativeDisplay,
        viewport: profile.wda.viewport, displayScale: nativeDisplayScale, rotation: 'upright-portrait',
        foregroundReadbacks: allReads(completedWdaReads), ...(view.tapDispatch && { tapDispatch: view.tapDispatch }) } };
    } catch (error) {
      const dispatchUnknown = rawTarget && permitted && error.kind === 'TAP_UNVERIFIED' && error.details?.tapped === undefined;
      error.details = { ...error.details, foregroundReadbacks: allReads(error.details?.foregroundReadbacks ?? completedWdaReads),
        ...(dispatchUnknown && { stage: 'tap-dispatch', endpoint: preparedTapEndpoint }),
        tapped: tapped || (error.details?.tapped ?? (permitted ? UNKNOWN : false)) };
      throw error;
    }
  }

  async function iosTap(opts, kind, value) {
    if (opts['row-text'] || opts['task-dir'] || opts.out && opts['no-auto-alerts']) {
      fail('USAGE', 'iOS tap does not use Android row anchors or task-dir; --out requires automatic alerts');
    }
    const uiSelector = kind + ':' + value;
    if (device.legacy && !profile.wda) fail('IOS_WDA_RUNNER_UNCONFIGURED', 'no qualified iPhone 8 WDA profile');
    if (pinnedDvt && (!['text', 'desc', 'id'].includes(kind) || !opts['approved-card'] || protectedIdentity(opts.bundle, opts.name, context.project))) {
      fail('PROTECTED_APP', 'iPhone 8 tap requires an owned test app and a card-pinned exact selector');
    }
    let grant;
    const app = await owned(pinnedDvt ? { ...opts, uiSelector } : opts, kind === 'type' ? 'text' : 'tap', undefined,
      decision => { grant = decision?.scope.alerts; });
    if (pinnedDvt) app.dvtAlertGrant = grant;
    const rawTarget = opts[preparedRawTarget];
    const preparedPoint = opts['require-prepared-runner'] && (kind === 'point' || !!rawTarget);
    const pids = preparedIdleFree ? [preparedIdleFree.pid] : preparedPoint ? [app.verifiedLaunchPid] : await wdaPids(app, !!opts['require-prepared-runner']);
    checkLaunchRegistration(app);
    if (pids.length !== 1 || app.verifiedLaunchPid && app.verifiedLaunchPid !== pids[0]) {
      fail('FOREGROUND_MISMATCH', 'cannot verify the approved installed app launch PID', { tapped: false });
    }
    // Native display proof avoids app-backed /window/size while a modal is up.
    // Selector taps still verify geometry, rotation and the exact target below.
    const nativeGeometry = !!nativeDisplayScale;
    const aliasClaim = id === 'iphone11' && ownPermissionClaim(app);
    const allowSpringboardLag = !opts['wda-session'] && kind === 'text' && value === 'OK'
      && springboardLagLaunch(app, aliasClaim)?.pid === pids[0];
    const wda = preparedIdleFree ? (mode, request) => preparedTap(app, request)
      : await iosWda(opts, app.bundle, undefined, false, { deferCalibration: nativeGeometry || allowSpringboardLag });
    const alerts = (pinnedDvt ? opts['auto-alerts'] : !opts['no-auto-alerts']) && iosAlerts(opts, app, pids[0], wda);
    const aliases = ownedNameAliases(app.bundle, aliasClaim);
    const ownedDialogAliases = aliases.includes(app.name) ? aliases.filter(name => name !== app.name) : undefined;
    const cardId = opts['approved-card'];
    const detail = kind === 'type' ? ' text-input' : ` target=${JSON.stringify(masked(uiSelector))}`;
    logAccountAction('tap', app.bundle, cardId, detail + ' result=PENDING');
    let outcome = UNKNOWN;
    let tapped = false, resolution, point, readiness;
    try {
      for (;;) {
        const nativeDisplay = nativeGeometry && !preparedIdleFree && !preparedPoint ? await readNativeDisplay() : undefined;
        checkLaunchRegistration(app);
        if (ownedDialogAliases && JSON.stringify(ownPermissionClaim(app)) !== JSON.stringify(aliasClaim)) {
          fail('OWNER_UNVERIFIED', 'dialog app registration changed before input');
        }
        const view = preparedPoint ? await preparedPointReadback(app, wda, { value, rawTarget, readOnly: false })
          : await wda('tap', { bundle: app.bundle, name: app.name, pid: pids[0], kind, value,
            nativeDisplay, readOnly: tapped, ownedDialogAliases, allowSpringboardLag });
        tapped ||= view.tapped === true;
        resolution ??= view.resolution; point ??= view.point; readiness ??= view.readiness;
        if (view.status === 'PASS') break;
        if (view.status === 'ALERT_PRESENT' && alerts && !view.ownedDialog) {
          const count = alerts.handled.length;
          await alerts.drain();
          if (alerts.handled.length > count) continue;
        }
        if (!['IOS_TAP_UNAVAILABLE', 'FOREGROUND_MISMATCH', 'ALERT_PRESENT', 'UI_TARGET_UNRESOLVED',
          'UI_TARGET_CHANGED', 'TAP_UNVERIFIED'].includes(view.status)) fail('TAP_UNVERIFIED', 'invalid WDA tap result');
        fail(view.status, 'iOS tap stopped: ' + view.status, {
          ...(view.reasonCode && { reasonCode: view.reasonCode }), ...(view.stage && { stage: view.stage }),
          ...(view.lastReadback && { lastReadback: view.lastReadback }),
          ...(preparedPoint && { endpoint: view.endpoint, foregroundReadbacks: view.readiness?.foregroundReadbacks,
            ...(view.tapDispatch && { tapDispatch: view.tapDispatch }) }),
          ...(view.tapped !== undefined && (preparedIdleFree || opts['require-prepared-runner']) && { tapped: view.tapped }),
          ...iosForegroundEvidence(view),
          ...(view.status === 'UI_TARGET_UNRESOLVED' && { nextCommand: `res device tap ${id} --bundle ${app.bundle} --x X --y Y --by ${context.by} --project ${context.project} --task ${context.task}` }),
          ...(view.status === 'ALERT_PRESENT' && !preparedPoint && { alertKind: view.alertKind, alertTitle: masked(view.alertTitle), alertText: masked(view.alertText ?? view.alertTitle), buttons: view.buttons ?? [] }),
        });
      }
      outcome = 'PASS';
      return { bundle: app.bundle, tapped: true, foreground: true, resolution, ...(point && { point }),
        ...(readiness && { pid: pids[0], readiness }), ...(wda.recovery && { recovery: wda.recovery }),
        ...(kind === 'type' ? { textSent: true } : { target: masked(uiSelector) }), approvedCard: cardId,
        ...(alerts && { alerts: alerts.handled }) };
    } catch (error) {
      const inputState = tapped || (error.details?.tapped ?? (error.kind === 'TAP_UNVERIFIED' ? UNKNOWN : false));
      outcome = (error.kind ?? UNKNOWN) + (inputState === true ? '_AFTER_TAP' : '');
      fail(error.kind ?? UNKNOWN, error.message, { ...error.details, tapped: inputState });
    } finally {
      // Retain the outcome even if the lease vanished during dispatch.
      logAccountAction('tap', app.bundle, cardId, detail + ' result=' + outcome, false);
    }
  }

  async function stop(opts, app, includeServices = device.ios || !!opts['approved-card']) {
    const bounded = !!opts['yield-cleanup'];
    const pids = () => device.pids(opts.bundle, app, includeServices, { bounded });
    const before = await pids();
    for (const pid of before) {
      if (!device.ios) {
        await device.shell(['am', 'force-stop', '--user', '0', opts.bundle], 'Android stop', { operation: true });
        break;
      }
      checkLaunchOnlyClaim(app);
      if (!device.legacy && !(await pids()).includes(pid)) continue;
      const result = device.legacy
        ? await device.dvt(['kill', String(pid)], { operation: true })
        : await device.devicectl(['process', 'terminate', '--device', lease.target, '--pid', String(pid), '--kill'],
          { operation: true, ...(bounded && { timeout: 8000 }) });
      requireResult(result, 'terminate');
    }
    let remaining = await pids();
    if (remaining.length && ios && !device.legacy && opts['terminate-existing']) {
      // CoreDevice can briefly list a killed process. Re-read without issuing
      // a second signal, and keep the independent pre-dispatch restart check.
      const deadline = performance.now() + 5000;
      while (remaining.length && deadline - performance.now() > 350) {
        await delay(250);
        checkLease();
        const timeout = Math.ceil(deadline - performance.now());
        if (timeout <= 0) break;
        remaining = await device.pids(opts.bundle, app, includeServices, { timeout });
      }
    }
    if (remaining.length) fail('STOP_UNVERIFIED', 'owned app still has a PID');
    return { pids: [], stopped: before.length > 0 };
  }

  async function stopLoan(opts) {
    const { bundle, name } = opts;
    if (!bundlePattern.test(bundle ?? '') || !textLine(name) || opts['replace-approved-by'] && opts['reclaim-for']) {
      fail('USAGE', 'loan stop needs an exact bundle/name and one replacement or reclaim owner');
    }
    const { bundle: _, ...row } = registryRow(bundle) ?? {};
    const loan = row.replacement, reclaim = row.reclaim;
    const protectedApp = protectedIdentity(bundle, row.name, row.project);
    if (protectedApp && !profile.inPlaceOnlyApps?.includes(bundle)) fail('PROTECTED_APP', 'profile forbids a loan stop for this app');
    const prepared = !!opts['replace-approved-by'];
    if (prepared ? loan?.phase !== 'pending' || loan.project !== context.project || loan.task !== context.task
      || loan.approvedBy !== opts['replace-approved-by'] || row.project !== loan.approvedBy || row.project === context.project
      : loan?.phase !== 'active' || loan.owner !== context.project || opts['reclaim-for'] !== context.project
        || reclaim?.project !== context.project || reclaim.task !== context.task || reclaim.approvedCard !== opts['approved-card']) {
      fail('TRANSFER_REQUIRED', 'loan stop requires the prepared transfer or owner reclaim under its project/task lease');
    }
    if (name !== row.name) fail('ARTIFACT_MISMATCH', 'loan stop must name the currently registered app');
    let artifactEquivalence;
    if (prepared && loan.approvedCard && opts['approved-card'] !== loan.approvedCard) {
      fail('PROTECTED_APP', 'loan stop requires the card recorded at preparation');
    }
    if (prepared || protectedIdentity(bundle, row.name, row.project) || protectedIdentity(bundle, reclaim.name)) {
      const artifact = prepared && loan.artifact && fs.existsSync(loan.artifact) ? loan.artifact : undefined;
      const { decision } = await accountApproval({ ...opts, artifact, sha256: prepared ? loan.sha256 : reclaim.sha256 }, 'install', true);
      ({ artifactEquivalence } = decision);
    }
    const app = await device.installed(bundle, { fresh: true });
    if (!app) fail('APP_MISSING', 'loan stop requires the recorded app to be installed');
    checkLease();
    try {
      runLocal('bash', [path.join(here, 'device-app-guard.sh'), '--device', id, '--bundle', bundle,
        '--project', row.project, '--expect-name', name, '--actual-name', app.name, '--actual-version', app.version],
      { env: { ...process.env, DEVICE_APP_RES: res } });
    } catch (error) { fail('APP_GUARD_REFUSED', error.message); }
    if (!prepared && device.ios) {
      const signing = await device.signingIdentity(app);
      const identity = installedProofIdentity(app, signing);
      if (!/^[A-Z0-9]{10}$/.test(signing.team ?? '') || !/^[A-Z0-9]{10}\./.test(signing.applicationId ?? '')
        || !signing.applicationId.endsWith('.' + bundle)
        || row.installProof && !matchesInstallProof(row.installProof, identity)) {
        fail('ARTIFACT_MISMATCH', 'owner reclaim stop could not verify the recorded test app identity');
      }
    }
    if (!prepared && !device.ios && (app.split || loan.sha256 && app.sha256 !== loan.sha256)) {
      fail('ARTIFACT_MISMATCH', 'owner reclaim stop could not verify the recorded test APK');
    }
    const { bundle: _current, ...current } = registryRow(bundle) ?? {};
    if (JSON.stringify(current) !== JSON.stringify(row)) fail('TRANSFER_REQUIRED', 'loan registry changed before stop');
    logAccountAction('loan-stop', bundle, opts['approved-card'],
      ` mode=${prepared ? 'prepared-transfer' : 'owner-reclaim'} owner=${prepared ? row.project : loan.owner} borrower=${prepared ? context.project : row.project}`
      + (prepared ? ` approver=${loan.approvedBy}` : reclaimEvidence(reclaim, loan))
      + ` reason=${masked(prepared ? loan.reason : reclaim.reason)}`);
    return { ...await stop(opts, app, true), owner: prepared ? row.project : loan.owner,
      borrower: prepared ? context.project : row.project, mode: prepared ? 'prepared-transfer' : 'owner-reclaim',
      ...(artifactEquivalence && { artifactEquivalence }) };
  }

  function reclaimEvidence(reclaim, loan) {
    const borrower = reclaim.ownerAttestsRelease ?? reclaim.releaseApprovedBy;
    if (borrower) return ` release=owner-attestation attested-borrower=${borrower}`;
    return ` release=${loan.loanWindowEndsAt ? 'recorded-window-ended' : 'legacy-window-attestation'} ended-at=${reclaim.loanWindowEndedAt}`;
  }

  function androidFocusSummary(focus) {
    return ['mCurrentFocus', 'mFocusedApp', 'topResumedActivity'].map(name => {
      const owner = focus[name];
      const label = owner?.window?.title ?? [owner?.packageName, owner?.activity].filter(Boolean).join('/');
      const description = owner?.packageName && owner.packageName !== label && !label.startsWith(owner.packageName + '/')
        ? `${owner.packageName}: ${label}` : label;
      return `${name}=${masked(description || UNKNOWN)}`;
    }).join(', ');
  }

  function requireVisibleIOSCapture(evidence, source, woke) {
    if (evidence.image === 'black') {
      const hint = 'display likely asleep; use --wake';
      fail('CAPTURE_BLACK', woke
        ? 'iOS capture was black or nearly black after reactivation; verify the display is awake and unlocked before retrying'
        : `iOS capture was black or nearly black; ${hint} with --bundle BUNDLE`,
      { ...evidence, source, ...(!woke && { hint }) });
    }
    if (evidence.image !== 'visible') fail('UNVERIFIED_CAPTURE', 'could not verify iOS capture pixels', { ...evidence, source });
  }

  async function shot(out, operation = true, captureOptions) {
    if (out) outputAvailable(out);
    const result = await device.screenshot(operation, captureOptions);
    requireResult(result, 'screenshot');
    const evidence = screenCapture(result.stdout, ios);
    if (out) writeNew(out, result.stdout);
    return { ...evidence, ...(out && { out: path.resolve(out) }) };
  }

  const screenshotPids = app => device.pids(app.bundle, app, false, { screenshot: true });

  async function verifyCapturePid(app, pid, source) {
    if (app) {
      checkLaunchOnlyClaim(app);
      const pids = await screenshotPids(app);
      if (pids.length !== 1 || pids[0] !== pid) fail('APP_NOT_RUNNING', `owned app process changed during ${source} capture`);
    }
    checkLease();
  }

  async function iosDvtFrame(opts, app, pid, wake) {
    if (opts.dvt || wake) {
      if (app && !pid) fail('APP_NOT_RUNNING', 'DVT capture requires one owned app process');
      if (device.legacy) {
        if (app) checkLaunchOnlyClaim(app);
        const { state: screen, bytes, capture: evidence } = await legacyScreen();
        // An unreadably dark frame may trigger only the existing no-terminate
        // reactivation; never write it or trust it as unlock evidence.
        const dark = evidence?.image === 'black' && screen.unlockEvidence.nativeBefore === false
          && screen.unlockEvidence.nativeAfter === false;
        if (screen.locked !== false && !dark) fail('SCREEN_LOCKED', 'DVT capture requires a verified unlocked device', { screen });
        return { png: bytes, evidence };
      }
      const screen = await device.screen();
      if (screen.locked !== false || screen.unlockedSinceBoot !== true) {
        fail('SCREEN_LOCKED', 'DVT capture requires a verified unlocked device', { screen });
      }
    }
    if (app) checkLaunchOnlyClaim(app);
    const result = await device.screenshot(!opts.dvt, opts.dvt ? { directDvt: true, retry: false } : undefined);
    requireResult(result, opts.dvt ? 'DVT screenshot' : 'screenshot');
    return { png: result.stdout, evidence: screenCapture(result.stdout, ios) };
  }

  function dvtOutput(opts) {
    const dir = opts['task-dir'] ? uiTaskDirectory(opts, context.task) : opts.planEvidenceDirectory;
    if (dir) return uiOutput(opts.out, dir);
    taskOutputAvailable(opts.out);
    return opts.out;
  }

  async function iosDvtScreenshot(opts, app, pid, wake) {
    let { png, evidence } = await iosDvtFrame(opts, app, pid, wake);
    // DVT can prove visibility and a stable app PID, not foreground ownership.
    if (evidence.image === 'black' && wake?.method === 'already-visible') {
      await wakeForScreenshot(opts, wake);
      ({ png, evidence } = await iosDvtFrame(opts, app, pid, wake));
    }
    requireVisibleIOSCapture(evidence, 'dvt', opts.wake);
    if (opts.dvt || wake) await verifyCapturePid(app, pid, 'DVT');
    if (opts.dvt) opts.out = dvtOutput(opts);
    else outputAvailable(opts.out);
    writeNew(opts.out, png);
    return { ...evidence, source: 'dvt', ...(opts.dvt && { noInput: wake?.method !== 'reactivate', foreground: UNKNOWN,
      ...(app && { pids: [pid] }) }), out: path.resolve(opts.out) };
  }

  async function iosScreenshot(opts, app, pid, wake) {
    const explicit = opts['wda-session'] !== undefined;
    const requireWda = explicit || opts.wda || opts['wda-bundle'] !== undefined || opts['wda-name'] !== undefined;
    const runners = !explicit && profile.wda ? registeredRunners().filter(row => row.bundle !== app?.bundle) : [];
    let wdaFallback;
    if (requireWda || runners.length) {
      const source = explicit ? 'bound-wda' : 'wda';
      let png, evidence;
      try {
        const backend = explicit ? await boundWda(opts, app?.bundle)
          : await iosWda(opts, app?.bundle, runners, false, { screenshotOnly: true });
        const capture = async () => {
          if (app) checkLaunchOnlyClaim(app);
          png = await wdaShot(backend, app?.bundle ?? 'com.apple.springboard', pid);
          evidence = screenCapture(png, ios);
          requireVisibleIOSCapture(evidence, source, opts.wake);
        };
        try { await capture(); }
        catch (error) {
          if (!wake || !wdaWakeNeeded(error, app.bundle, pid)) throw error;
          await wakeForScreenshot(opts, wake);
          await capture();
        }
      } catch (error) {
        // DVT is not foreground-bound. Do not use it to bypass a negative
        // foreground or identity readback, or an explicitly bound session.
        if (requireWda || !['RUNNER_MISSING', 'WDA_START_FAILED', 'WDA_UNAVAILABLE', 'WDA_SESSION_UNAVAILABLE',
          'UNVERIFIED_CAPTURE', 'CAPTURE_BLACK'].includes(error.kind)
          || error.details?.reasonCode === 'RUNNER_IDENTITY_MISMATCH'
          || error.details?.reasonCode === 'RUNNER_CLEANUP_UNVERIFIED') throw error;
        wdaFallback = { status: error.kind, ...(error.details?.reasonCode && { reasonCode: error.details.reasonCode }) };
      }
      if (!wdaFallback) {
        checkLease();
        if (app) checkLaunchOnlyClaim(app);
        if (wake) await verifyCapturePid(app, pid, 'WDA');
        writeNew(opts.out, png);
        return { ...evidence, out: path.resolve(opts.out), source };
      }
      await releaseIosWda();
    }
    try {
      return { ...await iosDvtScreenshot(opts, app, pid, wake), ...(wdaFallback && { wdaFallback }) };
    } catch (error) {
      if (wdaFallback) error.details = { ...error.details, wdaFallback };
      throw error;
    }
  }

  function wdaWakeNeeded(error, bundle, pid) {
    if (error.kind === 'CAPTURE_BLACK') return true;
    if (error.kind !== 'FOREGROUND_MISMATCH' || error.details?.captureStage !== 'before') return false;
    const view = error.details.foregroundReadback;
    // Do not reactivate when WDA saw a different process for this bundle, or
    // when focus was lost after capture. A pre-capture background target can be activated.
    if (!view || view.activeApps?.some(app => app.bundle === bundle && app.pid !== pid)) return false;
    return view.locked === true || view.locked === false && view.frontmost && view.frontmost.bundle !== bundle;
  }

  async function androidPackageQuery(argv, label) {
    const result = await device.shellResult(argv, { diagnosticCommand: ['adb', 'shell', ...argv].join(' ') });
    if (androidCommandRejected(result)) fail(diagnose(result), label + ' failed', result.failureDetails());
    return result.stdout.toString().trim();
  }

  async function readAndroidScreen() {
    try {
      return await device.screen({ keyguardDetails: true });
    } catch (error) {
      if (/^(?:LEASE|CANCELLED)/.test(error.kind ?? '')) throw error;
      return { screen: UNKNOWN, locked: UNKNOWN, secure: UNKNOWN, readback: error.kind ?? 'FAILED' };
    }
  }

  function androidScreenIssue(state) {
    if (state.locked === true && state.secure === true) {
      return new DeviceError('SCREEN_LOCKED_SECURE', 'Android secure keyguard is showing; no unlock input was sent');
    }
    if (state.screen === 'off-or-dozing') return new DeviceError('SCREEN_OFF', 'Android display is off or dozing');
    if (state.screen !== 'on') return new DeviceError('SCREEN_STATE_UNVERIFIED', 'Android display power could not be confirmed');
    if (state.locked === true && state.secure === false) return new DeviceError('SCREEN_LOCKED', 'Android keyguard is still showing');
    if (state.locked !== false) return new DeviceError('SCREEN_LOCK_UNVERIFIED', 'Android keyguard state or security could not be confirmed');
    return null;
  }

  function inspectionError(error) {
    if (['SCREEN_LOCKED_SECURE', 'SCREEN_LOCKED', 'SCREEN_LOCK_UNVERIFIED'].includes(error.kind)) {
      fail('KEYGUARD', error.message, { ...error.details, screenStatus: error.kind });
    }
    throw error;
  }

  async function approvedUiFocus(bundle, sameWindow, reportForeign = false, inspect = false) {
    const issue = androidScreenIssue(await readAndroidScreen());
    if (issue) { if (inspect) inspectionError(issue); throw issue; }
    const { foreground, focus } = await device.launchForeground(bundle, { wait: false });
    const current = focus.mCurrentFocus, resumed = focus.topResumedActivity;
    if (inspect && current?.dialog === 'KEYGUARD') fail('KEYGUARD', 'Android keyguard owns the focused window');
    if (reportForeign && current?.packageName && current.packageName !== bundle) {
      fail('FOREIGN_FOCUS', `focused Android package is ${current.packageName}, not ${bundle}`,
        { focusedPackage: current.packageName });
    }
    if (foreground !== true || current?.user !== 0 || current.packageName !== bundle || !current.window?.id
      || resumed?.ambiguous || (resumed?.packageName && resumed.packageName !== bundle)
      || (sameWindow && sameWindow !== current.window.id)) {
      fail('FOREGROUND_MISMATCH', 'the approved Android app does not own the focused window');
    }
    return inspect ? current : current.window.id;
  }

  async function approvedUiRead(bundle, mode, selection, sameWindow, inspect = false) {
    const reportForeign = mode === 'ui-owned-dump';
    const screenReadiness = inspect && await androidScreenReady().catch(inspectionError);
    const owner = await approvedUiFocus(bundle, sameWindow, reportForeign, inspect);
    const window = inspect ? owner.window.id : owner;
    const inspectFocus = inspect && (async () => (await approvedUiFocus(bundle, window, reportForeign, true)).activity);
    const view = await device.approvedUi(bundle, mode, selection, inspectFocus);
    await approvedUiFocus(bundle, window, reportForeign, inspect);
    if (!view.ownedRoot) fail('FOREGROUND_MISMATCH', 'the Android UI hierarchy does not belong to the approved app');
    return { window, ...view, ...(inspect && { screenReadiness }) };
  }

  const approvedUiGrant = async (opts, action) => {
    let grant;
    await owned(opts, action, undefined, decision => { grant = decision; });
    return grant ? { field: grant.scope.textField, labels: grant.selectors.map(parseUiSelector), approved: true } : { labels: [] };
  };
  const sameUiNode = (first, after) => !!after && JSON.stringify(first.node) === JSON.stringify(after.node);
  const sameBounds = (first, after) => !!after && JSON.stringify(first.bounds) === JSON.stringify(after.bounds);
  // After text input a field may show a trailing clear button: only its right edge may move inward.
  const sameFieldAfterText = (first, after) => {
    if (!sameUiNode(first, after) || !Array.isArray(first.bounds) || !Array.isArray(after.bounds)) return false;
    const [left, top, right, bottom] = first.bounds, [l2, t2, r2, b2] = after.bounds;
    return l2 === left && t2 === top && b2 === bottom && r2 <= right && r2 > l2;
  };
  const boundsReceipt = (first, after) => ({ bounds: first.bounds, afterBounds: after?.bounds ?? null,
    sameNode: sameUiNode(first, after), boundsUnchanged: after ? sameBounds(first, after) : null });

  async function stableUiTarget(bundle, mode, selection, first, dir, unresolved) {
    await delay(300);
    const second = await approvedUiRead(bundle, mode, selection, first.window);
    if (!sameUiNode(first.target, second.target) || !sameBounds(first.target, second.target)) {
      const evidence = !second.target && second.dump && unresolved ? unresolved(second.dump) : {};
      fail('UI_TARGET_CHANGED', 'the approved Android target changed before input', { ...boundsReceipt(first.target, second.target), ...evidence });
    }
    const [left, top, right, bottom] = second.target.bounds;
    const point = [Math.floor((left + right) / 2), Math.floor((top + bottom) / 2)];
    const issue = await device.uiPoint(bundle, second.window, point, mode === 'ui-tap' ? second.target.bounds : undefined);
    if (issue?.code) {
      const details = { bounds: second.target.bounds };
      if (issue.evidence && dir) {
        details.reason = issue.reason;
        details.windowDump = uiOutput(path.join(dir, 'android-ui-window-' + randomUUID() + '.json'), dir);
        writeNew(details.windowDump, json({ reason: issue.reason, ...issue.evidence }));
      }
      fail(issue.code, 'the Android target or its unobscured window could not be verified', details);
    }
    return issue ?? { point };
  }

  async function postUiTarget(bundle, mode, selection, window) {
    try { return (await approvedUiRead(bundle, mode, selection, window)).target; }
    catch (error) { if (error.kind !== 'UI_DUMP_UNAVAILABLE') throw error; return null; }
  }

  async function approvedUiInput(args, label) {
    const result = await device.shellResult(['input', ...args], { operation: true });
    if (androidCommandRejected(result)) fail(diagnose(result), `Android ${label} failed`);
  }

  async function androidScreenReady(readOnly = false) {
    const before = await readAndroidScreen(), actions = [];
    let state = before;
    const receipt = () => ({ before, after: state, actions });
    const send = async (args, label, condition) => {
      if (readOnly) fail('EXCLUSIVE_REQUIRED', 'screenshot readiness requires an exclusive device lock');
      actions.push(label);
      try {
        await device.shell(args, label, { operation: true, timeout: 2500 });
      } catch (error) {
        if (/^(?:LEASE|CANCELLED)/.test(error.kind ?? '')) throw error;
        state = await readAndroidScreen();
        const issue = androidScreenIssue(state);
        fail(issue?.kind ?? error.kind ?? 'COMMAND_FAILED', issue?.message ?? `${label} failed`, { screenReadiness: receipt() });
      }
      for (let attempt = 0; attempt < 4; attempt++) {
        state = await readAndroidScreen();
        if (condition(state) || state.locked === true && state.secure === true) break;
        if (attempt < 3) await delay(200);
      }
    };
    if (state.screen === 'off-or-dozing' && !(state.locked === true && state.secure === true)) {
      await send(['input', 'keyevent', 'KEYCODE_WAKEUP'], 'KEYCODE_WAKEUP', next => next.screen === 'on');
    }
    if (state.screen === 'on' && state.locked === true && state.secure === false
      && (state.keyguardUser === undefined || state.keyguardUser === 0)) {
      await send(['wm', 'dismiss-keyguard'], 'dismiss-keyguard', next => next.locked === false);
    }
    const issue = androidScreenIssue(state);
    if (issue) fail(issue.kind, issue.message, { screenReadiness: receipt() });
    return receipt();
  }

  async function drainAndroid(opts, app, handled, observation, once = false) {
    const sample = async () => device.launchForeground(app.bundle, { wait: false });
    observation ??= await sample();
    const row = registryRow(app.bundle);
    const testPrompt = !opts.dismiss && !app.alertTransfer && !protectedIdentity(app.bundle, app.name)
      && row?.project === context.project && !row.replacement && !row.reclaim;
    const selection = { name: app.name, button: opts.button, dismiss: opts.dismiss, testPrompt,
      ...(app.alertTransfer && { transferPermission: true }) };
    let previous, lastRuntime = false;
    for (;;) {
      const { mCurrentFocus: owner, topFocusedDisplayId } = observation.focus;
      const runtime = owner?.dialog === 'RUNTIME_PERMISSION';
      const ownModal = testPrompt && observation.foreground === true && owner?.packageName === app.bundle && !owner.window?.starting;
      const systemModal = testPrompt && owner?.dialog === 'APP_UPDATED';
      if ((!runtime && !ownModal && !systemModal) || owner.user !== 0 || !owner.window?.id || topFocusedDisplayId > 0) {
        if (previous && !lastRuntime) fail('ALERT_UNVERIFIED', 'owned Android prompt clearance could not be verified', { handled });
        return observation;
      }
      const read = () => device.approvedUi(owner.packageName, runtime ? 'permission-controls' : 'test-prompt', selection);
      let view;
      try { view = await read(); }
      catch (error) {
        if (ownModal && !previous && error.kind === 'UI_DUMP_UNAVAILABLE' && !once) return observation;
        throw error;
      }
      if (systemModal && !previous && view.blocked === 'unverified-prompt-owner') return observation;
      if (view.none && (!runtime || !previous)) return observation;
      const targetVisible = ({ focus, foreground }) => runtime || systemModal ? [focus.mFocusedApp, focus.topResumedActivity].some(record =>
        record?.user === 0 && record.packageName === app.bundle) : foreground === true;
      const details = { alertText: masked(view.text ?? ''), buttons: (view.buttons ?? []).map(masked), handled,
        ...(view.blocked && { reasonCode: view.blocked }) };
      const identity = JSON.stringify(view);
      if (!targetVisible(observation) || !view.point || identity === previous || handled.length >= alertLimit || once && handled.length) {
        fail('ALERT_PRESENT', 'Android permission prompt remains', details);
      }
      const screenIssue = androidScreenIssue(await readAndroidScreen());
      if (screenIssue) throw screenIssue;
      const currentSample = await sample(), current = currentSample.focus.mCurrentFocus;
      if (!targetVisible(currentSample) || current?.window?.id !== owner.window.id || current?.packageName !== owner.packageName || current?.user !== 0
        || JSON.stringify(await read()) !== identity) fail('ALERT_PRESENT', 'permission prompt changed before input', details);
      const entry = { kind: view.kind ?? 'runtime-permission', button: masked(view.button),
        ...(testPrompt && { alertText: details.alertText }),
        ...(app.alertTransfer && { ...app.alertTransfer, title: masked(view.text) }) };
      const detail = ' alert=' + JSON.stringify(entry);
      if (app.alertTransfer) {
        verifyAlertClaim(app);
        logAccountAction('alert', app.bundle, undefined, detail + ' result=PENDING');
      }
      let status = UNKNOWN;
      try {
        if (testPrompt && JSON.stringify(registryRow(app.bundle)) !== JSON.stringify(row)) {
          fail('OWNER_UNVERIFIED', 'Android test app registration changed before prompt input');
        }
        await approvedUiInput(['tap', ...view.point], 'permission');
        handled.push(entry);
        status = 'HANDLED';
      } finally {
        if (app.alertTransfer) logAccountAction('alert', app.bundle, undefined, detail + ' result=' + status, false);
      }
      if (!app.alertTransfer) logAccountAction('alert', app.bundle, undefined, ` button=${JSON.stringify(masked(view.button))}`);
      previous = identity;
      lastRuntime = runtime;
      await delay(250);
      observation = await sample();
    }
  }

  async function launchAndroid(opts, app, env, args, beforeDispatch) {
    if (opts.activity && !/^[A-Za-z.][A-Za-z0-9_.]*$/.test(opts.activity)) fail('USAGE', 'invalid Android activity');
    const screenReadiness = await androidScreenReady();
    const user = '0', intent = ['-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER'];
    const interrupted = error => /^(?:LEASE|CANCELLED)/.test(error.kind ?? '');
    let failure, result, runClock, startAttempted = false;
    try {
      let component = opts.activity && opts.bundle + '/' + opts.activity;
      if (!component) {
        const resolve = ['cmd', 'package', 'resolve-activity', '--brief', '--user', user, ...intent, opts.bundle];
        const query = await device.shellResult(resolve, { diagnosticCommand: ['adb', 'shell', ...resolve].join(' ') });
        if (androidCommandRejected(query)) fail(diagnose(query), 'Android launcher resolution failed', query.failureDetails());
        component = androidResolvedComponent(query.stdout.toString(), opts.bundle);
        if (!component) fail('LAUNCHER_UNRESOLVED', 'no unique launcher activity for the package in Android user 0',
          query.failureDetails());
      }
      const extras = [
        ...(Object.keys(env).length ? ['--es', 'res_device_env', JSON.stringify(env)] : []),
        ...(args.length ? ['--es', 'res_device_args', JSON.stringify(args)] : []),
        ...(opts[cleanupLaunch] === true ? ['--es', cleanupTrigger, '1'] : []),
      ];
      const start = ['am', 'start', '-W', '--user', user, ...intent, '-n', component];
      const command = ['adb', 'shell', ...start, ...(extras.length ? ['[extras redacted]'] : [])].join(' ');
      const privateValues = [...Object.values(env), ...args];
      if (opts.receipt) runClock = await androidRunClock();
      await beforeDispatch?.();
      startAttempted = true;
      result = await device.shellResult([...start, ...extras], { operation: true, diagnosticCommand: command, privateValues });
      if (opts.out) writeNew(opts.out, commandEvidence(result, command, privateValues).console);
      if (androidCommandRejected(result)) fail(diagnose(result), 'Android launch rejected; see the command details', result.failureDetails());
    } catch (error) {
      if (interrupted(error)) throw error;
      failure = error;
    }

    let observation = await device.launchForeground(opts.bundle, { wait: !failure });
    const alerts = [];
    if (!failure && !opts['no-auto-alerts']) {
      observation = await drainAndroid(opts, app, alerts, observation);
    }
    const { foreground, focus, foregroundReadback } = observation;
    const nullFocus = !focus.mCurrentFocus && !focus.mFocusedApp && !focus.topResumedActivity;
    const screenAfterLaunch = startAttempted ? await readAndroidScreen() : undefined;
    const screenIssue = screenAfterLaunch && androidScreenIssue(screenAfterLaunch);
    const details = { ...result?.failureDetails(), ...observation, screenReadiness, screenAfterLaunch };
    async function failLaunch(issue, checkDialog = false) {
      const evidence = { ...details, ...issue.details,
        ...(failure && issue !== failure && { launchStatus: failure.kind ?? 'FAILED' }) };
      if (startAttempted) {
        const dir = opts.out ? path.dirname(path.resolve(opts.out)) : process.cwd();
        const out = path.join(dir, 'android-launch-' + randomUUID() + '.png');
        try {
          // Diagnostic capture must not wake/unlock a device after launch failed.
          evidence.screenBeforeScreenshot = screenIssue ? screenAfterLaunch : await readAndroidScreen();
          const captureIssue = androidScreenIssue(evidence.screenBeforeScreenshot);
          if (captureIssue) {
            if (captureIssue.kind === 'SCREEN_LOCKED_SECURE' || (nullFocus && captureIssue.kind === 'SCREEN_OFF')) {
              if (failure) evidence.launchStatus = failure.kind ?? 'FAILED';
              issue = captureIssue;
            }
            throw captureIssue;
          }
          evidence.screenshot = await shot(out, false, { timeout: 5000, retry: false });
        } catch (error) {
          if (interrupted(error)) throw error;
          evidence.screenshot = { status: UNKNOWN, reason: error.kind ?? 'FAILED' };
        }
      }
      if (checkDialog && (!evidence.screenBeforeScreenshot || !androidScreenIssue(evidence.screenBeforeScreenshot))) {
        try {
          const dialog = await device.systemDialog(focus);
          if (dialog) {
            evidence.systemDialog = dialog.text ? { ...dialog, text: masked(dialog.text) } : dialog;
            if (failure) evidence.launchStatus = issue.kind ?? 'FAILED';
            issue = new DeviceError('SYSTEM_DIALOG', `Android ${dialog.marker} system dialog was observed during launch; no tap was attempted`);
          }
        } catch (error) {
          if (interrupted(error)) throw error;
          evidence.systemDialogReadback = { status: UNKNOWN, reason: error.kind ?? 'FAILED' };
        }
      }
      const readback = androidFocusSummary(focus);
      const screenshot = evidence.screenshot?.out ? `; screenshot: ${evidence.screenshot.out}`
        : evidence.screenshot ? '; screenshot: UNVERIFIED' : '';
      fail(issue.kind ?? 'FAILED', `${issue.message} (${readback})${screenshot}`, evidence);
    }

    if (screenIssue && (!failure || screenIssue.kind === 'SCREEN_LOCKED_SECURE' || (nullFocus && screenIssue.kind === 'SCREEN_OFF'))) {
      return failLaunch(screenIssue);
    }
    if (failure) return failLaunch(failure, !!result && foreground !== true);
    if (foreground !== true) {
      const error = foregroundReadback?.window ?? foregroundReadback?.windowDisplays ?? foregroundReadback?.activity;
      return failLaunch(new DeviceError(error?.status ?? 'FOREGROUND_MISMATCH',
        'the Android package was not verified in the foreground'), true);
    }
    const output = result.stdout.toString() + '\n' + result.stderr.toString();
    if (!/^[ \t]*(?:Status:[ \t]*ok[ \t]*\r?$|Warning: Activity not started, (?:its current task has been brought to the front|intent has been delivered to currently running top-most instance)\b)/mi.test(output)) {
      return failLaunch(new DeviceError('LAUNCH_UNVERIFIED', 'Android did not confirm starting or reusing the activity'));
    }
    let pids;
    try {
      pids = await device.pids(opts.bundle, app);
    } catch (error) {
      if (interrupted(error)) throw error;
      return failLaunch(error);
    }
    if (!pids.length) return failLaunch(new DeviceError('LAUNCH_UNVERIFIED', 'owned app PID absent after launch'));
    const receipt = { bundle: opts.bundle, installedVersion: app.version, pids, foreground, screenReadiness, screenAfterLaunch, alerts,
      console: opts.out && path.resolve(opts.out), ...(runClock && { ...runClock, device: id, project: context.project, task: context.task,
        leaseStart: lease.start, card: opts['approved-card'] }) };
    if (opts.receipt) writeNew(opts.receipt, json(receipt));
    return receipt;
  }

  async function launch(opts, app, wake = false) {
    const guard = opts[storageSnapshot];
    if (!wake && guard?.warnings.length && !guard.cleanup && !opts[skipStorageCleanup] && !opts['check-alerts-only'] && !opts['wda-idle-free']) {
      const proof = await cleanupInstallProof(app, false);
      if (proof) return launchForStorage(opts, app, guard, proof);
    }
    return dispatchLaunch(opts, app, wake);
  }

  async function dispatchLaunch(opts, app, wake, beforeDispatch) {
    const core = !device.legacy;
    if (opts['payload-url']) {
      if (opts.url) fail('USAGE', 'use only one launch URL');
      opts = { ...opts, url: opts['payload-url'] };
    }
    if ((opts['payload-url'] || opts.url && opts.out) && (!device.ios || !core)
      || opts['terminate-existing'] && !device.ios) {
      fail('USAGE', 'payload URL and cold launch console options require iOS CoreDevice');
    }
    if (opts.url && !ownedUrlScheme(opts.url)) fail('USAGE', 'launch requires a valid URL with an allowed scheme');
    if (opts.out) (!device.ios && opts['approved-card'] ? taskOutputAvailable : outputAvailable)(opts.out);
    const env = Object.fromEntries((opts.env || []).map(pair => {
      const match = pair.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (!match || /password|passwd|secret|token|key|credential|auth|cookie/i.test(match[1])) fail('USAGE', 'use non-sensitive test environment assignments');
      return [match[1], match[2]];
    }));
    if (device.ios && opts[cleanupLaunch] === true) env[cleanupTrigger] = '1';
    const args = opts.arg ?? [];
    if (!device.ios) return launchAndroid(opts, app, env, args, beforeDispatch);
    const consoleTimeout = opts.out && !wake ? seconds(opts.seconds,
      app.ownLaunchProof ? Math.min(300, profile.ownBuildLaunch?.maxConsoleSeconds ?? 60)
        : isAccountHost(app.bundle, app.name) ? 60 : 300) : 25_000;
    if (Date.now() + consoleTimeout >= lease.deadline) fail('USAGE', 'launch duration must fit within the current device lease');
    const verifyOwnLaunch = async () => {
      if (!app.ownLaunchProof) return;
      checkLease();
      if (JSON.stringify(registryRow(app.bundle)) !== JSON.stringify(app.ownLaunchClaim)
        || !matchesInstallProof(app.ownLaunchProof, installedProofIdentity(
          await device.installed(app.bundle), await device.signingIdentity(app)))) {
        fail('PROTECTED_APP', 'installed own test build identity or registration changed before launch');
      }
    };
    await verifyOwnLaunch();
    if (opts['payload-url'] && !app.ownLaunchProof) {
      const scheme = ownedUrlScheme(opts.url);
      if (!registryRow(app.bundle)?.urlSchemes?.includes(scheme) && !(await device.iosUrlSchemes(opts.bundle)).includes(scheme)) {
        fail('URL_SCHEME_UNVERIFIED', 'URL scheme is not declared or registered for this iOS bundle');
      }
    }
    checkLaunchOnlyClaim(app);
    let coldStart;
    if (opts['terminate-existing']) {
      coldStart = await stop(opts, app);
      await verifyOwnLaunch();
      checkLaunchOnlyClaim(app);
      if ((await device.pids(opts.bundle, app, true)).length) fail('STOP_UNVERIFIED', 'owned app restarted before cold launch');
    }
    const privateValues = [...Object.values(env), ...args, ...(opts.url ? [opts.url] : [])];
    const dvtUrl = opts['dvt-url-argument'];
    await beforeDispatch?.();
    const captureStarted = performance.now();
    const expectedPid = opts.expectedCapturePid;
    const registration = launchRegistration(readRegistryApp(app.bundle));
    // Invalidate the previous proof before dispatch, including an uncertain launch.
    recordIosLaunch();
    const launchedAtMs = Date.now();
    let result;
    if (core) {
      result = await device.devicectl(['process', 'launch', '--device', lease.target,
        ...(opts.out && !wake ? ['--console'] : []),
        // devicectl cannot decode an empty dictionary; omit the option when no variables are set.
        ...(Object.keys(env).length ? ['--environment-variables', JSON.stringify(env)] : []),
        ...(wake || app.urlClaim ? ['--activate'] : []), ...(opts.url ? ['--payload-url', opts.url] : []),
        opts.bundle, ...(args.length ? ['--', ...args] : [])],
       { timeout: consoleTimeout, stagger: true, contention: expectedPid === undefined, operation: true, privateValues });
    } else {
      result = await device.dvt(['launch', '--no-kill-existing', ...(opts.out && !wake ? ['--stream'] : []),
        ...Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
        [opts.bundle, ...(dvtUrl ? ['--res-open-url', opts.url] : args)].map(shellQuote).join(' ')],
       { timeout: consoleTimeout, operation: true, privateValues });
    }
    if (opts.out && !wake) writeNew(opts.out, consoleEvidence(result));
    const boundedConsole = opts.out && !wake && result.timedOut;
    const rejected = !boundedConsole && (result.code !== 0 || result.timedOut);
    if (rejected || /^(?:Error:|Exception occurred|Status: timeout)/m.test(result.stdout.toString())) {
      explainLaunch(result, id, opts.manual);
    }
    if (boundedConsole && ['VERIFY_APP', 'LOCKED', 'SIGNATURE_OR_VERSION', 'COREDEVICE_10002'].includes(diagnose(result))) explainLaunch(result, id, opts.manual);
    const pids = expectedPid === undefined ? await device.pids(opts.bundle, app) : await screenshotPids(app);
    if (expectedPid !== undefined && (pids.length !== 1 || pids[0] !== expectedPid)) {
      fail('WAKE_UNVERIFIED', 'reactivation did not preserve the owned app PID; capture cancelled', { expectedPid, pids });
    }
    if (!pids.length) fail('LAUNCH_UNVERIFIED', 'owned app PID absent after launch');
    if (dvtUrl) {
      const reported = result.stdout.toString().trim().match(/^Process launched with pid ([1-9]\d*)$/);
      if (!reported || pids.length !== 1 || pids[0] !== Number(reported[1])) {
        fail('LAUNCH_UNVERIFIED', 'DVT launch PID did not match the live PID for the owned bundle');
      }
      return { bundle: opts.bundle, installedVersion: app.version, pids, foreground: UNKNOWN, dispatch: 'dvt-launch-argument' };
    }
    if (pids.length === 1) recordIosLaunch({ app: launchIdentity(app), pid: pids[0], launchedAtMs,
      ...(registration && JSON.stringify(launchRegistration(readRegistryApp(app.bundle))) === JSON.stringify(registration) && { registration }) });
    return { bundle: opts.bundle, installedVersion: app.version, pids, foreground: UNKNOWN, console: opts.out && !wake ? path.resolve(opts.out) : undefined,
      ...(coldStart && { coldStart }), ...(app.ownLaunchProof && { ownBuild: { source: 'installed-test-pin', sha256: app.ownLaunchProof.sha256 },
        ...(opts.out && !wake && { consoleSeconds: consoleTimeout / 1000,
          consoleCapture: { elapsedSeconds: (performance.now() - captureStarted) / 1000, timedOut: result.timedOut === true } }) }) };
  }

  async function wakeForScreenshot({ bundle, name, 'approved-card': card, dvt }, wake) {
    // Require launch admission as well as capture admission. Call only the
    // no-terminate dispatch, never launchTest's alert or cold-retry paths.
    const opts = { bundle, name, 'approved-card': card, dvt, 'no-auto-alerts': true };
    const app = await owned(opts, 'launch');
    await trustPreflight(app, 'launch', opts);
    const pids = await screenshotPids(app);
    if (pids.length !== 1 || pids[0] !== wake.pid) {
      fail('APP_NOT_RUNNING', 'owned app process changed before reactivation', { expectedPid: wake.pid, pids });
    }
    await launch({ ...opts, expectedCapturePid: wake.pid }, app, true);
    await delay(1250); // Let the display settle, as in the standalone iOS wake path.
    wake.method = 'reactivate';
  }

  const focusSource = 'lockdown-backboard-input-focus';
  async function preparedRead(read, kind, reasonCode, stage) {
    try { return await read(); }
    catch (error) {
      if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error;
      const timeout = /timeout/i.test(error.kind ?? '') || error.details?.timedOut === true;
      fail(kind, 'could not verify native ' + stage, { reasonCode, stage, cause: timeout ? 'TIMEOUT' : 'READ_FAILED', tapped: false });
    }
  }

  function preparedFocusMatches(row) {
    return row?.pid === preparedIdleFree.pid && (row.bundle === null || row.bundle === preparedIdleFree.bundle);
  }

  function checkLaunchRegistration(app) {
    if (app?.verifiedLaunchRegistration
      && JSON.stringify(launchRegistration(readRegistryApp(app.bundle))) !== JSON.stringify(app.verifiedLaunchRegistration)) {
      fail('OWNER_UNVERIFIED', 'app registration changed after the verified launch', { stage: 'foreground-readback', tapped: false });
    }
  }

  async function preparedGuard(app, { calibrate = false, stage = 'foreground-readback' } = {}) {
    const started = performance.now();
    const prepared = preparedIdleFree;
    const focus = focusObserver.current();
    const refuseFocus = reasonCode => fail('FOREGROUND_MISMATCH', 'native input focus does not prove the owned foreground app', {
      reasonCode, stage, source: focusSource, tapped: false,
    });
    checkLaunchRegistration(app);
    if (app.bundle !== prepared.bundle || app.verifiedLaunchPid && app.verifiedLaunchPid !== prepared.pid) {
      refuseFocus('WDA_PRELAUNCH_APP_CHANGED');
    }
    if (!preparedFocusMatches(focus)) refuseFocus(focus?.pid ? 'IOS_NATIVE_FOREGROUND_MISMATCH' : 'IOS_NATIVE_FOREGROUND_UNVERIFIED');
    const pids = await preparedRead(() => wdaPids(app, true), 'FOREGROUND_MISMATCH', 'IOS_NATIVE_APP_PID_UNVERIFIED', stage);
    if (pids.length !== 1 || pids[0] !== prepared.pid) refuseFocus('WDA_PRELAUNCH_APP_CHANGED');
    const { pids: runners, boundPid } = await preparedRead(() => prepared.backend.readRunnerProcess(),
      'WDA_SESSION_UNAVAILABLE', 'WDA_PRELAUNCH_RUNNER_UNVERIFIED', 'runner-identity');
    if (!boundPid || runners.length !== 1 || runners[0] !== boundPid) {
      fail('WDA_SESSION_UNAVAILABLE', 'the prelaunch runner changed; no rebind attempted', {
        reasonCode: 'WDA_PRELAUNCH_RUNNER_CHANGED', stage: 'runner-identity', runnerProcessCount: runners.length, tapped: false,
      });
    }
    const backboardPid = await preparedRead(device.backboardPid, 'FOREGROUND_MISMATCH', 'IOS_NATIVE_FOREGROUND_UNVERIFIED', stage);
    if (backboardPid !== prepared.backboardPid) refuseFocus('IOS_NATIVE_FOREGROUND_UNVERIFIED');
    let viewportEvidence;
    if (calibrate) {
      const { pixels, scale, captureMs } = await readNativeDisplay();
      const viewport = profile.wda.viewport;
      if (!Array.isArray(pixels) || pixels.length !== 2 || !viewport.every((size, i) => pixels[i] === size * scale)) {
        fail('WDA_UNAVAILABLE', 'native display dimensions differ from the calibrated viewport', {
          reasonCode: 'WDA_VIEWPORT_MISMATCH', stage: 'display-calibration', tapped: false,
        });
      }
      const orientation = await preparedRead(device.interfaceOrientation, 'WDA_UNAVAILABLE',
        'IOS_NATIVE_ORIENTATION_UNVERIFIED', 'display-calibration');
      if (orientation !== '1') fail('WDA_UNAVAILABLE', 'native orientation does not prove upright portrait', {
        reasonCode: /^[2-4]$/.test(orientation) ? 'WDA_VIEWPORT_MISMATCH' : 'IOS_NATIVE_ORIENTATION_UNVERIFIED',
        stage: 'display-calibration', tapped: false,
      });
      viewportEvidence = { calibrationMs: Math.round(performance.now() - started), calibrationSource: 'dvt-display', viewport,
        nativePixels: pixels, displayScale: scale, nativeCaptureMs: captureMs, rotation: 'upright-portrait', orientationSource: 'lockdown-springboard' };
    }
    const screen = await preparedRead(() => device.screen({ bounded: true }), 'FOREGROUND_MISMATCH', 'IOS_NATIVE_LOCK_UNVERIFIED', stage);
    if (screen.locked !== false || screen.unlockedSinceBoot !== true) {
      fail('FOREGROUND_MISMATCH', 'native readback does not prove the device is unlocked', {
        reasonCode: screen.locked === true ? 'SCREEN_LOCKED' : 'IOS_NATIVE_LOCK_UNVERIFIED', stage, tapped: false,
      });
    }
    const current = focusObserver.current();
    if (!preparedFocusMatches(current) || current.revision !== focus.revision) refuseFocus('IOS_NATIVE_FOREGROUND_CHANGED');
    checkLease();
    return { foregroundSource: focusSource, lockSource: 'coredevice', pid: prepared.pid, focusRevision: focus.revision, ...viewportEvidence };
  }

  async function preparedTap(app, { kind, value }) {
    if (kind !== 'point') fail('USAGE', 'prepared taps require exact coordinates');
    const readiness = await preparedGuard(app, { calibrate: true });
    let permitted = false, view;
    try {
      view = await preparedIdleFree.backend('tap', { value, preparedIdleFree: true, dispatchBy: Date.now() + 5000 }, undefined, () => {
        checkLease();
        checkLaunchRegistration(app);
        const focus = focusObserver.current();
        return permitted = preparedFocusMatches(focus) && focus.revision === readiness.focusRevision;
      });
    } catch (error) {
      error.details = { ...error.details, stage: permitted ? 'tap-dispatch' : 'tap-pre-dispatch', tapped: permitted ? UNKNOWN : false };
      throw error;
    }
    if (view.status !== 'PASS') return view;
    try { await preparedGuard(app, { stage: 'post-tap-readback' }); }
    catch (error) {
      error.details = { ...error.details, tapped: true, stage: 'post-tap-readback' };
      throw error;
    }
    return { ...view, readiness };
  }

  async function launchIdleFree(opts, app) {
    if (app.borrowedSlot || app.launchOnlyClaim) fail('PROTECTED_APP', 'idle-free launch requires an owned app');
    const requireStopped = async () => {
      if ((await wdaPids(app, true)).length) fail('WDA_SESSION_UNAVAILABLE', 'stop the owned target before preparing the idle-free session', {
        reasonCode: 'WDA_IDLE_FREE_APP_RUNNING', stage: 'prelaunch-settings', tapped: false,
      });
    };
    await requireStopped();
    const backend = await iosWda(opts, app.bundle, undefined, false, { deferCalibration: true, idleFree: true });
    await requireStopped();
    const { pids, boundPid } = await backend.readRunnerProcess();
    if (!boundPid || pids.length !== 1 || pids[0] !== boundPid) {
      fail('WDA_SESSION_UNAVAILABLE', 'could not verify the newly prepared WDA runner', {
        reasonCode: 'WDA_PRELAUNCH_RUNNER_CHANGED', stage: 'runner-identity', runnerProcessCount: pids.length, tapped: false,
      });
    }
    const wdaPrelaunchReadiness = { ...backend.bindingReadiness, idleFree: true };
    const backboardPid = await preparedRead(device.backboardPid, 'FOREGROUND_MISMATCH', 'IOS_NATIVE_FOREGROUND_UNVERIFIED', 'foreground-subscribe');
    focusObserver = iosFocusObserver(native, lease.target, backboardPid);
    if (!await focusObserver.arm()) fail('FOREGROUND_MISMATCH', 'could not arm the native input-focus observer; app not launched', {
      reasonCode: 'IOS_NATIVE_FOREGROUND_UNVERIFIED', stage: 'foreground-subscribe', tapped: false,
    });
    const launched = await launch(opts, app);
    if (launched.pids.length !== 1) fail('LAUNCH_UNVERIFIED', 'expected one owned app PID', { pids: launched.pids, wdaPrelaunchReadiness });
    const [pid] = launched.pids;
    preparedIdleFree = { bundle: app.bundle, pid, backend, backboardPid };
    try {
      if (!await focusObserver.waitFor(preparedFocusMatches)) fail('FOREGROUND_MISMATCH', 'no native input-focus event proved the launched app', {
        reasonCode: focusObserver.current()?.pid ? 'IOS_NATIVE_FOREGROUND_MISMATCH' : 'IOS_NATIVE_FOREGROUND_UNVERIFIED',
        stage: 'foreground-readback', source: focusSource,
      });
      await preparedGuard(app);
    } catch (error) {
      error.details = { ...error.details, wdaPrelaunchReadiness, pids: launched.pids, tapped: false };
      throw error;
    }
    return { ...launched, foreground: true, foregroundSource: focusSource, alertReadback: UNKNOWN, wdaPrelaunchReadiness };
  }

  async function launchTest(opts, action) {
    const checkStorage = async app => {
      if (action === 'launch' && !opts[storageSnapshot] && !opts['check-alerts-only']) {
        opts[storageSnapshot] = await preTestStorage(app.bundle);
      }
    };
    try {
      const result = await launchTestFlow(opts, action, checkStorage);
      const storageGuard = opts[storageSnapshot];
      return storageGuard ? { ...result, storageGuard } : result;
    } catch (error) {
      if (opts[storageSnapshot]) error.details = { ...error.details, storageGuard: opts[storageSnapshot] };
      throw error;
    }
  }

  async function launchTestFlow(opts, action, checkStorage) {
    if (opts['wda-idle-free']) {
      try {
        const app = await owned(opts, action);
        await checkStorage(app);
        await trustPreflight(app, action, opts);
        return await launchIdleFree(opts, app);
      } catch (error) {
        error.details = { ...error.details, tapped: false };
        throw error;
      }
    }
    const initial = device.ios && id === 'iphone11' && registryRow(opts.bundle);
    const proof = initial?.replacement?.launchOnly ? initial.replacement.installedProof : initial?.installProof;
    const fresh = initial?.freshLaunchPending && initial.freshLaunchPending === proof?.observedAt
      && proof.project === context.project && proof.task === context.task && proof.cardId === opts['approved-card'];
    const consumeFresh = async () => {
      const { bundle, ...expected } = registryRow(opts.bundle) ?? {};
      if (expected.freshLaunchPending !== initial.freshLaunchPending || expected.project !== context.project
        || expected.task !== context.task) fail('TRANSFER_REQUIRED', 'fresh launch registration changed');
      await updateDeviceApp(bundle, expected, current => { delete current.freshLaunchPending; });
    };
    let first;
    try { first = await launchTestAttempt(opts, action, checkStorage); }
    catch (error) {
      if (!fresh || error.kind !== 'FOREGROUND_MISMATCH') throw error;
      await consumeFresh();
      await releaseIosWda();
      const app = await owned(opts, action);
      const stopped = await stop(opts, app);
      await owned(opts, action);
      const retryOpts = opts.out ? { ...opts, out: opts.out + '.foreground-retry.log' } : opts;
      try {
        const result = await launchTestAttempt(retryOpts, action, checkStorage, true);
        return { ...result, foregroundRetry: { attempts: 2, reason: 'FOREGROUND_MISMATCH', stopped,
          ...(opts.out && { firstConsole: opts.out }) } };
      } catch (retryError) {
        retryError.details = { ...retryError.details, foregroundRetry: { attempts: 2, reason: 'FOREGROUND_MISMATCH', stopped } };
        throw retryError;
      }
    }
    if (fresh && first.foreground === true) await consumeFresh();
    return first;
  }

  async function observeIosAutoAlertLaunch(app, claim, launched) {
    const { pids } = launched;
    if (pids.length !== 1) fail('LAUNCH_UNVERIFIED', 'expected one owned app PID', { pids });
    const [pid] = pids;
    const current = recentIosLaunch(app);
    if (current?.pid !== pid) fail('ALERT_READBACK_UNVERIFIED', 'no current owned launch proof for passive alert readback', { pids });
    const clearance = { state: UNKNOWN, reasonCode: 'PASSIVE_ONLY' };
    const evidence = await readIosLaunchAlertFrame(app, claim, pid, { clearance, pids }, { allowAdvisory: true });
    const after = recentIosLaunch(app);
    if (after?.pid !== pid || after.launchedAtMs !== current.launchedAtMs) {
      fail('ALERT_READBACK_UNVERIFIED', 'launch changed during passive alert readback', { pids });
    }
    const { alertReadback, alertObservation } = evidence;
    recordIosLaunch({ app: current.app, pid, launchedAtMs: current.launchedAtMs, registration: current.registration, alertReadback, alertObservation, clearance });
    return { ...launched, ...evidence, alerts: [] };
  }

  async function launchTestAttempt(opts, action, checkStorage, freshReadback = false) {
    const readOnly = opts['check-alerts-only'] || device.ios && opts.bundle === 'com.apple.Preferences' && !opts['no-auto-alerts'];
    if (readOnly && !device.ios) fail('USAGE', '--check-alerts-only applies only to iOS launch');
    const pinnedAlertLaunch = pinnedDvt && (readOnly || opts['auto-alerts']);
    if (pinnedAlertLaunch && (!opts['approved-card'] || protectedIdentity(opts.bundle, opts.name, context.project))) {
      fail('PROTECTED_APP', 'iPhone 8 alert launch requires a card-pinned owned test app');
    }
    const launchClaim = id === 'iphone11' && registryRow(opts.bundle);
    let grant;
    const app = await owned(opts, pinnedAlertLaunch ? 'alert' : action, undefined, decision => { grant = decision?.scope.alerts; });
    if (pinnedAlertLaunch) app.dvtAlertGrant = grant;
    if (opts.receipt) {
      if (!app.s21FreshInstall) fail('USAGE', '--receipt on launch requires a card-pinned fresh S21 test APK');
      taskOutputAvailable(opts.receipt);
    }
    await checkStorage(app);
    await trustPreflight(app, action, opts);
    if (!device.ios) return launch(opts, app);
    const borrowed = app.borrowedSlot || app.launchOnlyClaim;
    if (borrowed && !app.borrowedAlertProof) {
      if (opts['auto-alerts'] || readOnly && id !== 'iphone11' || !readOnly && wdaOptions.some(name => opts[name])) {
        fail('PROTECTED_APP', 'borrowed-slot alerts require a verified test build and its matching card');
      }
      if (!readOnly) return launch(opts, app);
    }
    const passiveClaim = id === 'iphone11' && opts['auto-alerts'] && !borrowed
      && app.bundle === mStaffBundle && ownPermissionClaim(app);
    if (opts['no-auto-alerts'] || pinnedDvt && !pinnedAlertLaunch || passiveClaim) {
      const launched = await launch(opts, app);
      return passiveClaim ? observeIosAutoAlertLaunch(app, passiveClaim, launched) : launched;
    }
    let wda, wdaPrelaunchReadiness;
    let alertsUnavailable = 'no registered WDA runner', alertsUnavailableIssue;
    try {
      const runners = profile.wda ? registeredRunners() : [];
      if (runnerBackend || profile.wda && (runners.length || wdaOptions.some(name => opts[name])) || opts['auto-alerts']) {
        const alreadyBound = !!runnerBackend;
        const backend = await iosWda(opts, app.bundle, runners, !!app.borrowedAlertProof);
        wdaPrelaunchReadiness = backend.bindingReadiness;
        if (alreadyBound) {
          const preflight = await backend('tap', { bundle: app.borrowedAlertProof ? 'auto' : app.bundle, checkBinding: true });
          if (preflight.status !== 'PASS') fail('IOS_TAP_UNAVAILABLE', 'invalid WDA session settings', {
            probeStatus: preflight.status, reasonCode: preflight.reasonCode ?? preflight.status, stage: preflight.stage ?? 'bound-readback',
          });
          wdaPrelaunchReadiness = preflight.readiness;
        }
        wda = backend;
      }
    } catch (error) {
      if (readOnly || pinnedAlertLaunch || /^(?:LEASE|CANCELLED)/.test(error.kind ?? '')) throw error;
      alertsUnavailable = error.kind ?? UNKNOWN;
      alertsUnavailableIssue = issueView(error);
      runnerBackend = undefined;
    }
    if ((readOnly || borrowed && opts['auto-alerts']) && !wda) fail('WDA_UNAVAILABLE', alertsUnavailable);
    checkLease();
    const alertClaim = app.launchOnlyClaim ?? app.borrowedSlot ?? app.ownLaunchClaim ?? launchClaim;
    const retryLaunchedAtMs = freshReadback ? Date.now() : undefined;
    const launched = await launch(opts, app);
    if (!wda) return { ...launched, alertsUnavailable, ...(alertsUnavailableIssue && { alertsUnavailableIssue }) };
    const launchedAtMs = retryLaunchedAtMs ?? Date.parse(timestamp().executedAt);
    // An intentional console attachment can outlast the foreground wait.
    const elapsed = opts.out ? 0 : Math.max(0, Date.now() - launchedAtMs);
    const launchReadback = { launchedAtMs, deadline: performance.now() + Math.max(0, 40_000 - elapsed) };
    if (launched.pids.length !== 1) fail('LAUNCH_UNVERIFIED', 'expected one owned app PID', { pids: launched.pids });
    const alertOpts = readOnly ? { ...opts, 'check-alerts-only': true } : opts;
    let alerts = iosAlerts(alertOpts, app, launched.pids[0], wda, launchReadback);
    let foregroundEvidence, alertRecovery;
    try {
      foregroundEvidence = await alerts.drain();
    } catch (error) {
      error.details = { ...error.details, pids: launched.pids, wdaPrelaunchReadiness };
      const readback = error.details?.lastReadback;
      if (error.kind !== 'IOS_TAP_UNAVAILABLE' || alerts.handled.length || !readback) throw error;
      const fallback = failure => {
        if (id !== 'iphone11') throw failure;
        return readIosLaunchAlertFrame(app, alertClaim, launched.pids[0], failure.details);
      };
      if (readback.reasonCode === 'WDA_CALIBRATION_TIMEOUT'
        || !['ENDPOINT_TIMEOUT', 'ENDPOINT_UNREACHABLE', 'SESSION_STALE'].includes(readback.lastReadback?.reasonCode ?? readback.reasonCode)) {
        return fallback(error);
      }
      // Recover only the readback; the guarded app launch has already happened.
      alertRecovery = { lastReadback: readback };
      let rebound = false;
      try {
        if (!pinnedDvt && readback.reasonCode === 'WDA_RUNNER_STATUS_TIMEOUT') {
          // A busy runner may still own the bound session. Read its process
          // before closing the managed XCTest job, which itself stops the runner.
          alertRecovery.runnerProcess = await wda.readRunnerProcess();
          if (performance.now() >= launchReadback.deadline) throw error;
          const { pids, boundPid } = alertRecovery.runnerProcess;
          if (pids.length > 1 || pids.length === 1 && boundPid && pids[0] !== boundPid) throw error;
          alertRecovery.strategy = pids.length ? 'reuse-bound-session' : 'rebind-absent-runner';
        }
        if (alertRecovery.strategy !== 'reuse-bound-session') wda = await wda.rebind(opts, app.bundle);
        rebound = true;
        // A same-session retry creates a fresh USB forward but does not write
        // settings, renew the deadline, or replace the XCTest runner.
        alerts = iosAlerts(alertOpts, app, launched.pids[0], wda, launchReadback);
        foregroundEvidence = await alerts.drain();
      } catch (retryError) {
        retryError.details = { ...retryError.details, pids: launched.pids, alertRecovery, wdaPrelaunchReadiness };
        if (retryError === error || !alerts.handled.length && (
          retryError.kind === 'IOS_TAP_UNAVAILABLE' && retryError.details.lastReadback
          || !rebound && ['WDA_UNAVAILABLE', 'WDA_SESSION_UNAVAILABLE', 'WDA_START_FAILED', 'IOS_TAP_UNAVAILABLE'].includes(retryError.kind))) {
          return fallback(retryError);
        }
        throw retryError;
      }
    }
    return { ...launched, foreground: true, ...foregroundEvidence, alerts: alerts.handled, wdaPrelaunchReadiness,
      ...(readOnly && { alertReadback: 'CLEAR' }), ...(alertRecovery && { alertRecovery }) };
  }

  const permissionFrameLimit = 4 * 1024 * 1024;

  async function preparedFrame(pixels) {
    const frame = await device.screenshot(false, { directDvt: true, retry: false, timeout: 6500, outputLimit: permissionFrameLimit });
    if (frame.timedOut) fail('TIMEOUT', 'passive DVT frame timed out');
    if (frame.code !== 0) fail('IOS_TAP_UNAVAILABLE', 'passive DVT frame unavailable');
    const capture = screenCapture(frame.stdout, true);
    if (capture.image !== 'visible' || capture.width !== pixels[0] || capture.height !== pixels[1]) {
      fail('IOS_TAP_UNAVAILABLE', 'passive DVT frame not proven visible at native dimensions');
    }
    return frame.stdout;
  }

  async function readPreparedRawPoint({ kind, value }, reads, pixels) {
    const stage = 'tap-pre-dispatch', [width, height] = profile.wda.viewport;
    if (kind === 'point') {
      const [x, y] = value.split(',').map(Number);
      if (x < width && y < height) return { x, y };
      fail('UI_TARGET_UNRESOLVED', 'point is outside the verified viewport', {
        stage, reasonCode: 'WDA_POINT_OUT_OF_BOUNDS', tapped: false,
      });
    }
    const bytes = await preparedForegroundRead(reads, stage, 'Passive DVT target frame', 6500,
      'DVT_TARGET_FRAME', 'UI_TARGET_UNRESOLVED', () => preparedFrame(pixels));
    return preparedForegroundRead(reads, stage, 'Vision exact label', 6500, 'DVT_OCR', 'UI_TARGET_UNRESOLVED', async receipt => {
      const request = JSON.stringify({ text: value, image: bytes.toString('base64') });
      const visual = await invoke('xcrun', ['swift', path.join(here, 'res/device-ocr.swift')],
        { timeout: 6500, outputLimit: 64_000, onInput: input => input.end(request) });
      checkLease();
      if (visual.timedOut) fail('TIMEOUT', 'passive frame OCR timed out');
      if (visual.code !== 0) fail('UI_TARGET_UNRESOLVED', 'passive frame OCR unavailable');
      const { matches } = JSON.parse(visual.stdout);
      if (!Array.isArray(matches) || matches.length !== 1) {
        fail('UI_TARGET_UNRESOLVED', 'expected one exact label in the passive frame', {
          reasonCode: 'DVT_OCR_LABEL_NOT_UNIQUE',
        });
      }
      const { x, y, width: w, height: h } = matches[0] ?? {};
      const point = { x: Math.round((x + w / 2) * width), y: Math.round((y + h / 2) * height) };
      if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1 || y + h > 1
        || point.x / width < x || point.x / width >= x + w || point.y / height < y || point.y / height >= y + h) {
        fail('UI_TARGET_UNRESOLVED', 'OCR label does not have a valid device point', { reasonCode: 'DVT_OCR_INVALID_BOUNDS' });
      }
      receipt.point = point;
      return point;
    });
  }

  function readIosAlertClearanceRows(bytes, mode = 'alert-clearance-lines') {
    const request = JSON.stringify({ mode, image: bytes.toString('base64') });
    return invoke('xcrun', ['swift', path.join(here, 'res/device-ocr.swift')],
      { timeout: 6500, outputLimit: 64_000, onInput: input => input.end(request) });
  }

  async function readPreparedProfileClearance(app, reads, stage, pixels, point) {
    const bytes = await preparedForegroundRead(reads, stage, 'Passive DVT alert-clearance frame', 10_500,
      'DVT_ALERT_FRAME', 'IOS_TAP_UNAVAILABLE', async () => {
        if (id !== 'iphone11' || app.bundle !== mStaffBundle) {
          fail('IOS_TAP_UNAVAILABLE', 'no calibrated visual guard for this app', { reasonCode: 'DVT_PROFILE_CLEARANCE_UNSUPPORTED' });
        }
        return preparedFrame(pixels);
      });
    await preparedForegroundRead(reads, stage, 'DVT frame in-app modal and Profile target', 6500,
      'DVT_PROFILE_CLEARANCE', 'IOS_TAP_UNAVAILABLE', async receipt => {
        const visual = await readIosAlertClearanceRows(bytes, 'profile-clearance');
        checkLease();
        if (visual.timedOut) fail('TIMEOUT', 'passive frame OCR timed out');
        if (visual.code !== 0) fail('IOS_TAP_UNAVAILABLE', 'passive frame OCR unavailable');
        const { status: reasonCode, tabBar } = iosProfileFrameClearance(JSON.parse(visual.stdout), point);
        // Keep the two decisions, never the frame or surrounding OCR text.
        receipt.tabBar = tabBar;
        if (reasonCode !== 'CLEAR') {
          fail(reasonCode === 'DVT_IN_APP_MODAL_VISIBLE' ? 'ALERT_PRESENT' : 'IOS_TAP_UNAVAILABLE',
            'passive DVT frame could not clear the Profile target', { reasonCode });
        }
      });
  }

  async function readIosNativeAlertClearance(app, pid, observer, backboardPid, dispatchedAt, { requireFrame = true, focusWaitMs = 3000 } = {}) {
    const matches = row => row?.pid === pid && (row.bundle === null || row.bundle === app.bundle) && row.readAt >= dispatchedAt;
    const unverifiable = reasonCode => ({ reasonCode, nativeFocus: observer.evidence(pid, app.bundle, dispatchedAt) });
    try {
      if (!await observer.waitFor(matches, focusWaitMs)) return unverifiable('NATIVE_FOCUS_UNVERIFIED');
      const focus = observer.current();
      if (!matches(focus)) return unverifiable('NATIVE_FOCUS_UNVERIFIED');
      if (requireFrame) {
        const frame = await device.screenshot(false, { directDvt: true, retry: false, timeout: 6500, outputLimit: permissionFrameLimit });
        if (frame.code !== 0 || frame.timedOut || screenCapture(frame.stdout, true).image !== 'visible') {
          return unverifiable('DVT_FRAME_UNVERIFIED');
        }
        const visual = await readIosAlertClearanceRows(frame.stdout);
        if (visual.code !== 0 || visual.timedOut || !iosMStaffClearSurface(JSON.parse(visual.stdout))) {
          return unverifiable('DVT_CLEAR_SURFACE_UNVERIFIED');
        }
      }
      const [pids, currentBackboard, screen] = await Promise.all([
        wdaPids(app, true), device.backboardPid(), device.screen({ bounded: true }),
      ]);
      const current = observer.current();
      checkLease();
      if (pids.length !== 1 || pids[0] !== pid || currentBackboard !== backboardPid
        || !matches(current) || current.revision !== focus.revision) return unverifiable('NATIVE_FOCUS_CHANGED');
      if (screen.locked !== false || screen.unlockedSinceBoot !== true) return unverifiable('NATIVE_UNLOCK_UNVERIFIED');
      const frontmost = { bundle: app.bundle, pid, kind: 'target' };
      return { foregroundReadback: { source: focusSource, frontmost, activeApps: [frontmost], locked: false,
        alert: { present: false, source: requireFrame ? 'dvt-frame-ocr' : 'wda-alert-text' } } };
    } catch (error) {
      if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error;
      return unverifiable('NATIVE_CLEARANCE_READ_FAILED');
    }
  }

  async function readIosAlertFrameClearance(probe) {
    try {
      const frame = await device.screenshot(false, { directDvt: true, retry: false, timeout: 6500, outputLimit: permissionFrameLimit });
      if (frame.code !== 0 || frame.timedOut || screenCapture(frame.stdout, true).image !== 'visible') return { status: 'DVT_FRAME_UNVERIFIED' };
      const visual = await readIosAlertClearanceRows(frame.stdout);
      checkLease();
      if (visual.code !== 0 || visual.timedOut) return { status: 'DVT_FRAME_OCR_UNVERIFIED' };
      return iosAlertFrameClearance(JSON.parse(visual.stdout), probe);
    } catch (error) {
      if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error;
      return { status: 'DVT_FRAME_UNVERIFIED' };
    }
  }

  // A read-only look for a full system page that no alert element represents.
  async function readIosSystemPage() {
    if (id !== 'iphone11' || !await device.processRunning(iosContactsPage.executable)) return;
    let screen = 'UNREADABLE';
    const frame = await device.screenshot(false, { directDvt: true, retry: false, timeout: 6500, outputLimit: permissionFrameLimit });
    if (frame.code === 0 && !frame.timedOut && screenCapture(frame.stdout, true).image === 'visible') {
      const visual = await readIosAlertClearanceRows(frame.stdout);
      if (visual.code === 0 && !visual.timedOut) screen = iosContactsPageFrame(JSON.parse(visual.stdout));
    }
    checkLease();
    return { kind: iosContactsPage.kind, owner: iosContactsPage.owner, processRunning: true, screen };
  }

  const screenNextStep = `Something may still be on screen. Take a screenshot before any tap or link: res device screenshot ${id} --bundle BUNDLE --no-input --out FILE`;
  const refuseSystemPage = (systemPage, details) => fail('SYSTEM_PAGE_PRESENT',
    'iOS is showing its own contacts-sharing page; nothing on it was tapped', { ...details, reasonCode: 'IOS_CONTACTS_PAGE_VISIBLE', systemPage,
      ...(!details.handled && { handled: [] }), noInput: true, nextStep: screenNextStep });

  async function recognizeIosPermissionFrame(app, bytes) {
    if (bytes.length > permissionFrameLimit) return;
    const request = JSON.stringify({ mode: 'permission-lines', image: bytes.toString('base64') });
    const read = await invoke('xcrun', ['swift', path.join(here, 'res/device-ocr.swift')],
      { timeout: 10_000, outputLimit: 32_000, onInput: input => input.end(request) });
    if (read.code !== 0 || read.timedOut) return;
    const rows = JSON.parse(read.stdout);
    if (!Array.isArray(rows)) return;
    return { alert: iosPermissionFrame(rows, iosAlertDisplayName(app.name, app.version)) };
  }

  async function readIosLaunchAlertFrame(app, claim, pid, context, { allowAdvisory = false } = {}) {
    const source = 'dvt-frame-ocr';
    const details = { ...context, foreground: UNKNOWN, noInput: true };
    const verifyClaim = () => {
      checkLease();
      if (!claim || JSON.stringify(registryRow(app.bundle)) !== JSON.stringify(claim)) {
        fail('OWNER_UNVERIFIED', 'app registration changed or is missing during alert observation', details);
      }
    };
    const verifyPid = async () => {
      const pids = await screenshotPids(app);
      if (pids.length !== 1 || pids[0] !== pid) fail('APP_NOT_RUNNING', 'launched app process changed during alert observation', details);
    };
    const unlocked = async () => {
      const screen = await device.screen();
      return screen.locked === false && screen.unlockedSinceBoot === true;
    };
    let alert, observation = 'DVT_READ_FAILED';
    verifyClaim();
    try {
      if (!await unlocked()) observation = 'SCREEN_NOT_VERIFIED_UNLOCKED';
      else {
        await verifyPid();
        verifyClaim();
        const frame = await device.screenshot(false, { directDvt: true, retry: false, timeout: 10_000, outputLimit: permissionFrameLimit });
        if (frame.code === 0 && !frame.timedOut && screenCapture(frame.stdout, true).image === 'visible') {
          const recognized = await recognizeIosPermissionFrame(app, frame.stdout);
          if (recognized) {
            observation = 'NO_VERIFIED_OWN_APP_PROMPT';
            alert = recognized.alert;
          }
          if (alert && !await device.hasUniqueIOSDisplayName(app.bundle, app.name, app.version)) {
            alert = undefined;
            observation = 'APP_DISPLAY_NAME_UNVERIFIED';
          }
          if (!await unlocked()) {
            alert = undefined;
            observation = 'SCREEN_NOT_VERIFIED_UNLOCKED';
          }
          await verifyPid();
          // The permission crop cannot recognize a full page; do not call it no prompt.
          if (allowAdvisory && !alert) {
            const page = await readIosSystemPage();
            if (page?.screen === 'SHOWN') refuseSystemPage(page, details);
          }
        }
      }
    } catch (error) {
      if (/^(?:LEASE|CANCELLED|PREEMPTED|OWNER_UNVERIFIED|APP_NOT_RUNNING|SYSTEM_PAGE_PRESENT)/.test(error.kind ?? '')) throw error;
      alert = undefined;
      observation = 'DVT_READ_FAILED';
    }
    verifyClaim();
    if (alert) fail('OWN_APP_ALERT_PENDING', 'DVT observed a matching permission prompt; no alert input was sent', {
      ...details, alertReadback: 'OWN_APP_ALERT_PENDING', alert: { bundle: app.bundle, ...alert, source },
    });
    const alertObservation = { source, reasonCode: observation };
    if (allowAdvisory && observation === 'NO_VERIFIED_OWN_APP_PROMPT') {
      return { ...details, alertReadback: 'NO_PROMPT_SEEN', alertObservation };
    }
    fail('ALERT_READBACK_UNVERIFIED', 'alert readback is unverified; do not assume the screen is clear', {
      ...details, alertReadback: UNKNOWN, alertObservation,
    });
  }

  function reportLegacyLock(state, details) {
    if (state.locked === true) human(`请点亮并解锁 ${id}，停在主屏幕。`, details);
  }

  async function legacyScreen() {
    const before = await device.screen();
    const basis = (locked, reason, visual, after) => ({ ...(after ?? before), locked,
      unlockState: locked === true ? 'LOCKED' : locked === false ? 'UNLOCKED' : 'UNVERIFIED',
      unlockEvidence: { reason, visual, nativeBefore: before.locked, nativeAfter: after?.locked,
        ...(before.nativeLock.reason && { nativeBeforeReason: before.nativeLock.reason }) } });
    if (before.locked === true) return { state: basis(true, 'LOCKDOWN_LOCKED') };

    const frame = await device.screenshot(false, { timeout: 10_000, retry: false, outputLimit: permissionFrameLimit });
    const bytes = frame.code === 0 && !frame.timedOut ? frame.stdout : undefined;
    let capture;
    if (bytes) {
      try { capture = screenCapture(bytes, true); }
      catch (error) { if (error.kind !== 'UNVERIFIED_CAPTURE') throw error; }
    }
    let visual = frame.timedOut ? 'DVT_CAPTURE_TIMEOUT' : !bytes ? 'DVT_CAPTURE_FAILED'
      : capture?.image === 'black' ? 'BLACK_FRAME' : 'UNREADABLE_FRAME';
    if (capture?.image === 'visible') {
      const request = JSON.stringify({ mode: 'classic-lock', image: bytes.toString('base64') });
      const read = await invoke('xcrun', ['swift', path.join(here, 'res/device-ocr.swift')],
        { timeout: 10_000, outputLimit: 1024, onInput: input => input.end(request) });
      const value = read.stdout.toString().trim();
      visual = read.timedOut ? 'VISION_TIMEOUT' : read.code !== 0 ? 'VISION_FAILED'
        : ['LOCK_UI', 'STATUS_BAR_CLOCK', 'INCONCLUSIVE'].includes(value) ? value : 'VISION_UNRECOGNIZED_RESULT';
    }
    const after = await device.screen();
    const classify = () => {
      if (after.locked === true) return basis(true, 'LOCKDOWN_LOCKED', visual, after);
      if (visual === 'LOCK_UI') return after.locked === false || before.locked === false
        ? basis(UNKNOWN, 'LOCKDOWN_FRAME_CONFLICT', visual, after) : basis(true, 'DVT_LOCK_UI', visual, after);
      if (before.locked !== false || after.locked !== false) return basis(UNKNOWN, 'LOCKDOWN_NOT_VERIFIED', visual, after);
      if (visual !== 'STATUS_BAR_CLOCK') return basis(UNKNOWN, visual, visual, after);
      return { ...basis(false, 'LOCKDOWN_AND_DVT_AGREE', visual, after), screen: 'on' };
    };
    return { state: classify(), bytes, capture };
  }

  function legacyUnlockRequired(state, details) {
    reportLegacyLock(state, details);
    if (state.locked !== false) fail('UNLOCK_UNVERIFIED', `legacy iOS unlock evidence: ${state.unlockEvidence.reason}`, details);
  }

  async function checkIosPermissionFrame(opts, state, app, bytes) {
    if (!app || !bytes || state.locked === true || state.unlockEvidence?.visual === 'LOCK_UI') return;
    const { bundle, name, version } = app;
    const claim = ownPermissionClaim(app);
    if (!claim) return;
    let alert;
    try {
      alert = (await recognizeIosPermissionFrame(app, bytes))?.alert;
      if (!alert || !await device.hasUniqueIOSDisplayName(bundle, name, version)) return;
    } catch (error) {
      if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error;
      return; // Missing observation is not unlock evidence.
    }
    checkLease();
    const after = await device.screen();
    if (after.locked === true) human(`请点亮并解锁 ${id}，停在主屏幕。`, { screen: { ...after, unlockState: 'LOCKED' } });
    if (JSON.stringify(ownPermissionClaim(app)) !== JSON.stringify(claim)) {
      fail('OWNER_UNVERIFIED', 'permission app registration changed during screen readback');
    }
    if (opts.out) writeNew(opts.out, bytes);
    fail('OWN_APP_ALERT_PENDING', 'unlocked screen with an own-app permission prompt; clear it before dependent steps', {
      unlockState: 'UNLOCKED_OWN_APP_ALERT_PENDING', nativeLockState: after.locked, ready: false,
      alert: { bundle, ...alert, source: 'dvt-frame-ocr' },
      ...(opts.out && { capture: { out: path.resolve(opts.out), image: 'visible' } }),
    });
  }

  function ownPermissionClaim({ bundle, name, version }) {
    const claim = registryRow(bundle);
    if (claim?.project === context.project && claim.version === version
      && (claim.name === name || ownedNameAliases(bundle, claim).includes(name))
      && !claim.replacement && !claim.reclaim && !claim.iosInstallPending && !protectedIdentity(bundle, name)) return claim;
  }

  async function wake(opts, unlock, guardedApp) {
    if (opts.out) outputAvailable(opts.out);
    if (!device.ios) {
      if (opts['approved-card']) fail('USAGE', 'approved-card operations require an iOS account app');
      if (opts.bundle || opts.name) await owned(opts, 'wake');
      if (unlock) {
        const screenReadiness = await androidScreenReady();
        return { ...screenReadiness.after, screenReadiness, ...(opts.out && { capture: await shot(opts.out, false) }) };
      }
      await device.shell(['input', 'keyevent', 'KEYCODE_WAKEUP'], 'wake', { operation: true });
      const state = await device.screen();
      if (state.screen !== 'on') fail('WAKE_UNVERIFIED', 'Android wake was not read back', state);
      return { ...state, ...(opts.out && { capture: await shot(opts.out, false) }) };
    }
    const app = guardedApp ?? await owned(opts, 'wake');
    const before = device.legacy ? await legacyScreen() : { state: await device.screen() };
    if (device.legacy) {
      reportLegacyLock(before.state, before.state);
      if (before.state.unlockEvidence.visual === 'LOCK_UI') legacyUnlockRequired(before.state, before.state);
      if (unlock || opts.wake) await checkIosPermissionFrame(opts, before.state, app, before.capture?.image === 'visible' && before.bytes);
      if (unlock && before.state.locked === false) return { ...before.state, ...legacyCapture(opts, before) };
    } else if (before.state.locked === true) human(`请点亮并解锁 ${id}，停在主屏幕。`, before.state);
    await trustPreflight(app, 'wake', opts);
    checkWakeHelperClaim(app);
    const launched = await launch(opts, app, true);
    await delay(1250);
    if (device.legacy) {
      const after = await legacyScreen();
      const { state, bytes, capture } = after;
      if (capture?.image === 'visible' && (unlock || opts.wake)) await checkIosPermissionFrame(opts, state, app, bytes);
      const result = { ...launched, ...state, ...legacyCapture(opts, after), foreground: UNKNOWN };
      reportLegacyLock(state, result);
      if (state.unlockEvidence.visual === 'LOCK_UI') legacyUnlockRequired(state, result);
      if (capture?.image === 'black') fail('BLACK_CAPTURE', 'owned app launched via DVT but the frame is all black', result);
      if (capture?.image !== 'visible') fail('WAKE_UNVERIFIED', `DVT screen evidence: ${state.unlockEvidence.visual}`, result);
      if (unlock) legacyUnlockRequired(state, result);
      return result;
    }
    const frame = await device.screenshot(false);
    requireResult(frame, 'screenshot');
    const state = await device.screen();
    const capture = screenCapture(frame.stdout, true);
    if (opts.out) writeNew(opts.out, frame.stdout);
    const result = { ...launched, ...state, capture: { ...capture, ...(opts.out && { out: path.resolve(opts.out) }) }, foreground: UNKNOWN };
    if (state.locked === true) human(`请点亮并解锁 ${id}，停在主屏幕。`, result);
    if (capture.image === 'black') fail('BLACK_CAPTURE', 'owned app launched but image is all black; inspect display and prompt evidence', result);
    if (capture.image !== 'visible') fail('WAKE_UNVERIFIED', 'screen pixels could not be verified', result);
    if (unlock && state.locked !== false) fail('UNLOCK_UNVERIFIED', 'visible pixels and app PID do not prove keyguard state', result);
    return result;
  }

  function legacyCapture(opts, { bytes, capture }) {
    if (!capture) return {};
    if (opts.out) writeNew(opts.out, bytes);
    return { capture: { ...capture, ...(opts.out && { out: path.resolve(opts.out) }) } };
  }

  async function legacyScreenState(opts, requireUnlock = false) {
    if (opts.out) outputAvailable(opts.out);
    const read = await legacyScreen();
    const result = { ...read.state, ...legacyCapture(opts, read) };
    if (requireUnlock) legacyUnlockRequired(read.state, result);
    return result;
  }

  function observed(file, radio = false) {
    if (!file) return {};
    const evidence = readJson(file);
    const at = Date.parse(evidence.observedAt);
    const age = Date.now() - at;
    if (evidence.device !== id || evidence.task !== context.task || !projectView().same(evidence.project, context.project)
      || evidence.leaseStart !== lease.start || (evidence.leaseGeneration && evidence.leaseGeneration !== lease.generation)
      || at < lease.startedAtMs || !(age >= 0 && age <= 60_000)
      || !['approved-wda', 'test-app'].includes(evidence.source) || !evidence.fields) {
      fail('OBSERVATION_UNVERIFIED', 'runner readback must name this device, task, lease and a fresh calibrated source');
    }
    if (radio && Object.keys(radioEvidence(evidence.fields)).length && at < radios.state().validAfter) {
      fail('OBSERVATION_UNVERIFIED', 'radio readback predates a newer observation or tool-driven change');
    }
    return evidence;
  }

  async function safe(opts, useWda = true) {
    if (pinnedDvt && wdaOptions.some(name => opts[name] !== undefined)) {
      fail('WDA_UNAVAILABLE', 'pinned iOS 16 WDA is not calibrated for Settings; use manual or independently qualified readback');
    }
    for (const file of [opts.snapshot, opts.receipt].filter(Boolean)) outputAvailable(file);
    if (opts.snapshot && (opts.restore || opts.preset)) fail('USAGE', '--snapshot is exclusive with --restore or --preset');
    if (opts.restore && opts.preset) fail('USAGE', 'select either --restore or --preset');
    let manual;
    if (opts['manual-readback']) {
      if (['snapshot', 'restore', 'preset', 'observe', 'wda-session', 'wda-bundle', 'wda-name'].some(name => opts[name])) {
        fail('USAGE', '--manual-readback cannot be combined with snapshot, restore, preset or runner/backend options');
      }
      if (!device.ios || profile.wda && profile.wda.settings !== false) fail('MANUAL_READBACK_UNAVAILABLE', 'this device profile has an observation backend; use --observe with approved runner evidence');
      if ((opts.reason?.trim().length ?? 0) < 12) fail('USAGE', '--manual-readback requires --reason of at least 12 characters (who checked and how)');
      manual = {};
      for (const entry of opts['manual-readback'].split(',')) {
        const match = /^(airplane|wifi|bluetooth|cellular)=(on|off)$/.exec(entry);
        if (!match || Object.hasOwn(manual, match[1])) fail('USAGE', '--manual-readback requires unique radio=on|off pairs');
        manual[match[1]] = match[2] === 'on';
      }
    }
    const observation = observed(opts.observe, true);
    const readback = async () => device.ios
      ? { ...(await device.screen().catch(() => ({}))), ...observation.fields }
      : device.settings();
    const stateFields = raw => Object.fromEntries(fields.map(field => [field, stateValue(field, raw[field])]));
    let target = {};
    if (opts.restore) {
      const baseline = readJson(opts.restore);
      if (baseline.device !== id || baseline.leaseStart !== lease.start || baseline.leaseGeneration !== lease.generation
        || !projectView().same(baseline.project, context.project) || baseline.task !== context.task || !baseline.fields) {
        fail('BASELINE_UNVERIFIED', 'snapshot must belong to the current device lease generation');
      }
      target = Object.fromEntries(fields.filter(field => field !== 'screen'
        && (field !== 'cellular' || typeof baseline.fields.cellular === 'boolean'))
        .map(field => [field, stateValue(field, baseline.fields[field])]));
      Object.assign(target, expectedRadios);
    }
    if (opts.preset) {
      if (!Object.hasOwn(profile.presets ?? {}, opts.preset)) fail('USAGE', 'unknown device safe-state preset');
      target = profile.presets[opts.preset];
    }
    const wda = useWda && !opts.observe && profile.wda?.settings !== false && (wdaOptions.some(name => opts[name]) || profile.wda && registeredRunners().length);
    let readWda, backend, wdaReadback;
    if (wda) readWda = async (desired = {}) => {
      wdaReadback = undefined;
      backend ??= await iosWda(opts, 'com.apple.Preferences');
      const result = await backend('radio', { desired });
      wdaReadback = { controlCenter: result.controlCenter ?? UNKNOWN, leftOn: result.leftOn ?? UNKNOWN, ...(result.wifiSource && { wifi: result.wifiSource }) };
      if (wdaReadback.controlCenter !== 'closed') console.error(`res device: ${id}: Control Centre could not be verified closed after the radio readback`);
      if (result.failed) fail('WDA_UNAVAILABLE', result.issue);
      return result;
    };
    const source = manual ? 'manual' : wda ? 'approved-wda' : observation.source ?? (ios ? 'no calibrated radio readback' : 'adb-settings');
    let raw, issue;
    if (readWda) {
      try {
        raw = { ...(await device.screen().catch(() => ({}))), ...(await readWda()).fields };
      } catch (error) {
        if (/^(?:LEASE|CANCELLED)/.test(error.kind ?? '')) throw error;
        raw = {};
        issue = new DeviceError('RESTORE_UNVERIFIED', 'calibrated WDA readback unavailable');
      }
    } else raw = manual ?? await readback();
    const original = stateFields(raw);
    let final = original;
    const changed = [];
    const capable = device.ios ? (readWda ? ['airplane', 'wifi', 'bluetooth'] : []) : radioFields;
    const changes = capable.filter(field => typeof target[field] === 'boolean' && target[field] !== original[field]);
    let change;
    if (!issue && changes.length) {
      const reason = opts.reason ?? (opts.restore ? 'restore declared baseline' : undefined);
      if (!reason) fail('USAGE', 'radio changes require --reason (1–500 characters)');
      checkLease();
      const { pending: open } = radios.state(); // Fail before dispatch if the existing journal cannot be read.
      if (Object.keys(radioEvidence(raw)).length) radios.observe(raw, source, new Date().toISOString());
      change = randomUUID();
      // An airplane-mode change can also affect Wi-Fi, Bluetooth or cellular.
      const planned = Object.fromEntries(radioFields.filter(field => changes.includes(field)
        || changes.includes('airplane') && (typeof original[field] === 'boolean' || Object.hasOwn(expectedRadios, field)))
        .map(field => [field, expectedRadios[field]
          ?? (opts.restore && typeof target[field] === 'boolean' ? target[field] : original[field])]));
      // Carry an open entry's original in the new row: the older row can leave the journal's read window.
      const { plannedRestore } = mergeRestore(open, { project: context.project, task: context.task, plannedRestore: planned });
      radios.append({ event: 'radio-change-intent', change, reason: masked(reason), plannedRestore,
        before: Object.fromEntries(Object.keys(plannedRestore).map(field => [field, original[field]])),
        target: Object.fromEntries(changes.map(field => [field, target[field]])) });
    }
    if (readWda && change) {
      try {
        const result = await readWda(Object.fromEntries(capable.filter(field => typeof target[field] === 'boolean')
          .map(field => [field, target[field]])), true);
        changed.push(...result.changed);
        raw = { screen: raw.screen, ...result.fields };
        if (result.issue) issue = new DeviceError('RESTORE_UNVERIFIED', result.issue);
      } catch (error) {
        raw = {};
        issue = error;
      }
      final = stateFields(raw);
    }
    if (!device.ios) {
      for (const [field, value] of Object.entries(target)) {
        if (value === UNKNOWN || final[field] === value) continue;
        try {
          await device.set(field, value);
          changed.push(field);
          raw = await readback();
          final = stateFields(raw);
          if (final[field] !== value) fail('RESTORE_UNVERIFIED', `${field} did not match after setting`);
        } catch (error) {
          raw = await readback().catch(() => ({}));
          final = stateFields(raw);
          issue = error;
          break;
        }
      }
    }
    const observedAt = observation.observedAt ?? new Date().toISOString();
    if (change) radios.append({ event: 'radio-change-result', change, changed: radioFields.filter(field => changed.includes(field)
      || typeof original[field] === 'boolean' && typeof final[field] === 'boolean' && original[field] !== final[field]),
      ...(issue && { readback: 'partial or unverified' }) });
    const leaseLost = issue && /^(?:LEASE|CANCELLED)/.test(issue.kind ?? '');
    const warning = radioMismatch(expectedRadios, final, { unavailable: radioFields.filter(field => !capable.includes(field)) });
    const retainedReadback = {};
    if (opts.restore && device.ios && (!profile.wda || profile.wda.settings === false)) {
      const { baselineEvidence } = radios.state();
      for (const [field, value] of Object.entries(expectedRadios)) {
        const evidence = baselineEvidence.get(field);
        if (typeof final[field] !== 'boolean' && evidence?.leaseGeneration === lease.generation && evidence.value === value) {
          retainedReadback[field] = evidence;
        }
      }
    }
    const note = opts.restore && radioUnverified(Object.keys(expectedRadios)
      .filter(field => typeof final[field] !== 'boolean' && !retainedReadback[field]));
    const warnings = [warning, note].filter(Boolean);
    const phase = manual ? 'manual' : opts.snapshot ? 'snapshot' : opts.restore ? 'restore' : undefined;
    const hasReadback = Object.keys(radioEvidence(raw)).length > 0;
    if (!leaseLost && (hasReadback || note)) {
      checkLease();
      if (hasReadback) radios.observe(raw, source, observedAt, manual && masked(opts.reason));
      if (phase && warning) radios.append({ event: 'radio-baseline-mismatch', phase, observedAt, warning });
      if (note) radios.append({ event: 'radio-unverified', phase, note });
    }
    const comparison = Object.fromEntries(fields.map(field => [field, {
      before: original[field], actual: final[field],
      ...(Object.hasOwn(target, field) && { expected: target[field] }),
      status: final[field] === UNKNOWN || target[field] === UNKNOWN ? UNKNOWN
        : Object.hasOwn(target, field) && target[field] !== final[field] ? 'MISMATCH' : 'VERIFIED',
    }]));
    const baseline = routeSnapshot.read();
    let netroute = leaseLost ? { verdict: UNKNOWN } : await routes.probe();
    if (!leaseLost) {
      const expected = routeBaseline(baseline);
      if (opts.restore && !ios) netroute = await routes.cleanup(netroute, expected, { restore: true });
      netroute = { ...netroute, ...routeVerdict(netroute.fields, opts.restore ? expected : undefined) };
    }
    const receipt = { device: id, host: profile.host, project: context.project, task: context.task, ...timestamp(),
      leaseStart: lease.start, leaseGeneration: lease.generation, observedAt, lease: 'held', fields: final, changed, comparison, netroute,
      ...(manual && { source }), ...(wdaReadback && { wdaReadback }), ...(warnings.length && { warnings }), ...(opts.restore && {
        radioRestoreExpected: expectedRadios,
        ...(Object.keys(retainedReadback).length && { radioRestoreReadback: retainedReadback }),
        ...(!warnings.length && Object.entries(expectedRadios).every(([field, value]) => final[field] === value) && { restoredTo: expectedRadios }),
        radioRestoreTarget: 'declared baseline where present; otherwise lease snapshot' }) };
    if (opts.snapshot) writeNew(opts.snapshot, json(receipt));
    if (opts.receipt) writeNew(opts.receipt, json(receipt));
    if (opts.preset === 'webview-silent' && typeof final.volume === 'number' && final.volume !== 0
      && !issue && ['airplane', 'wifi', 'bluetooth'].every(field => final[field] === target[field])) {
      human(`请在 ${id} 的控制中心把媒体音量调到 0%，保持其余无线设置，然后回复以便复核。`, receipt);
    }
    if (leaseLost) fail(issue.kind, issue.message, receipt);
    if (opts.restore && warnings.length) fail(warnings[0].kind, warnings[0].message, receipt);
    if (opts.restore && netroute.verdict === 'NOT_CLEAN') fail('NETROUTE_NOT_CLEAN', `${routeLine(netroute)}; ${routeRemedy(id, context)}`, receipt);
    if (issue && (opts.restore || opts.preset)) fail(issue.kind ?? 'RESTORE_UNVERIFIED', issue.message, receipt);
    if (Object.entries(target).some(([field, value]) => !retainedReadback[field] && (value === UNKNOWN || final[field] !== value))) {
      fail('RESTORE_UNVERIFIED', device.ios
        ? 'apply only the selected fields in Settings or through the approved calibrated UI runner; supply a fresh readback'
        : 'safe-state restore mismatched or unverified', receipt);
    }
    return receipt;
  }

  async function androidClock() {
    const time = await device.shell(['date', '+%s.%N'], 'Android log clock');
    if (!androidClockPattern.test(time)) fail('LOG_WINDOW_UNVERIFIED', 'Android log clock could not be verified');
    return time;
  }

  async function androidRunClock() {
    const since = await androidClock();
    const local = await device.shell(['date', '+%Y-%m-%d %H:%M:%S'], 'Android ANR clock');
    if (!/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(local)) fail('LOG_WINDOW_UNVERIFIED', 'Android ANR clock could not be verified');
    return { since, local };
  }

  async function androidPackageUsers(bundle, includeUninstalled = false) {
    const inventory = await androidPackageQuery(['pm', 'list', 'users'], 'Android user inventory');
    const lines = inventory.split(/\r?\n/);
    const users = lines.slice(1).map(line => line.match(/^\s*UserInfo\{(\d+):.*\}[^{}]*$/)?.[1]);
    if (lines[0] !== 'Users:' || users.some(user => !user) || !users.includes('0') || new Set(users).size !== users.length) {
      fail('APP_PROFILE_UNVERIFIED', 'Android user inventory could not be verified');
    }
    const readback = [];
    for (const user of ['0', ...users.filter(user => user !== '0')]) {
      const args = ['cmd', 'package', 'list', 'packages', '--user', user, ...(includeUninstalled ? ['-u'] : []), bundle];
      const result = await device.shellResult(args, { diagnosticCommand: ['adb', 'shell', ...args].join(' ') });
      const stdout = result.stdout.toString().trim(), stderr = result.stderr.toString().trim();
      const entry = { user: Number(user) };
      if (androidCommandRejected(result) || result.truncated || stderr) {
        const [message, ...stack] = (stdout || stderr).split(/\r?\n/);
        const denied = /^(?:Error: )?(?:java\.lang\.)?SecurityException: Shell does not have permission to access user ([0-9]+)$/.exec(message);
        // Android can report this denial despite exit 0. Do not interpret timeouts,
        // mixed output, a different user, or another SecurityException as policy.
        if (user !== '0' && [0, 1].includes(result.code) && !result.timedOut && !result.truncated
          && !(stdout && stderr) && denied?.[1] === user && stack.every(line =>
            /^(?:at[ \t]+)?[\w.$]+(?:\([\w.$]+:\d+\)|:\d+(?:[ \t]+[\w.$]+:\d+)*)$/.test(line.trim()))) {
          readback.push({ ...entry, status: 'UNVERIFIED_BY_POLICY' });
          continue;
        }
        fail(diagnose(result), 'Android package inventory failed', { ...result.failureDetails(), ...entry, packageUsers: readback });
      }
      const packages = stdout.split(/\r?\n/).filter(Boolean);
      if (packages.some(line => !/^package:[\w.]+$/.test(line))) {
        fail('APP_PROFILE_UNVERIFIED', 'Android package inventory could not be verified', { ...entry, packageUsers: readback });
      }
      readback.push({ ...entry, status: packages.includes('package:' + bundle) ? 'PRESENT' : 'ABSENT' });
    }
    return readback;
  }

  const removalForbidden = bundle => id === 's21' || profile.forbiddenActions?.includes('uninstall') || /^com\.apple\./i.test(bundle);
  const validIOSIdentity = (identity, bundle) => {
    const suffix = '.' + bundle;
    return /^[A-Z0-9]{10}$/.test(identity.team ?? '') && !!identity.applicationId?.endsWith(suffix)
      && /^[A-Z0-9]{10}$/.test(identity.applicationId.slice(0, -suffix.length));
  };

  async function verifyWipeBackup(opts, app, digest = false) {
    const bundle = app.bundle, file = opts['backup-artifact'];
    if (!file || !path.isAbsolute(file) || path.extname(file) !== (device.ios ? '.ipa' : '.apk')) {
      fail('BACKUP_REQUIRED', 'account wipe requires the prior APK/IPA only, never app data');
    }
    const backup = await device.artifact(file, device.ios);
    const signature = device.ios && await device.signingIdentity(app);
    if (backup.bundle !== bundle || backup.name !== app.name || backup.version !== app.version || (device.ios
      ? !validIOSIdentity(signature, bundle) || backup.team !== signature.team || backup.applicationId !== signature.applicationId
      : !app.sha256 || app.split || await device.hash(file) !== app.sha256)) {
      fail('BACKUP_REQUIRED', 'backup artifact differs from installed account build');
    }
    if (digest) return device.hash(file);
  }

  async function removeVerified(registration, app, { preserveLoan = false, card, s21Mode } = {}) {
    const { bundle, ...row } = registration;
    const s21Fresh = s21Mode === 'fresh';
    let packageUsers;
    if (s21Mode) {
      if (!s21FreshSlot(bundle) || preserveLoan || row.project !== context.project || row.replacement || row.reclaim) {
        fail('UNINSTALL_FORBIDDEN', 'S21 removal requires an eligible package registered to the lease project without an active transfer');
      }
      if (s21Fresh) {
        if (row.task !== context.task || row.s21FreshInstall?.cardId !== card || app.split || row.s21FreshInstall?.sha256 !== app.sha256) {
          fail('UNINSTALL_FORBIDDEN', 'S21 removal requires this task’s matching card-pinned test install');
        }
      } else if (row.s21FreshInstall || profile.appRegistryNameAliases?.[bundle]?.[row.name]) {
        fail('UNINSTALL_FORBIDDEN', 'existing S21 removal is not allowed for a card-pinned install or a legacy account registration');
      }
      const before = await androidPackageUsers(bundle);
      if (before[0].status !== 'PRESENT' || s21Fresh && before.slice(1).some(user => user.status === 'PRESENT')) {
        fail('APP_PROFILE_UNVERIFIED', s21Fresh ? 'S21 removal requires installation in user 0 and no verified presence in another user'
          : 'S21 removal requires verified installation in user 0', { packageUsers: { before } });
      }
      packageUsers = { before };
      if (s21Fresh) requireS21Pin(await readS21Card(bundle, card), app.sha256);
      else await requireS21ExistingUninstall(bundle, card);
    } else if (removalForbidden(bundle)) fail('UNINSTALL_FORBIDDEN', 'uninstall forbidden for this device or bundle');
    checkLease();
    if (JSON.stringify(registryRow(bundle)) !== JSON.stringify(registration)
      || JSON.stringify(await device.installed(bundle, { fresh: true })) !== JSON.stringify(app)) fail('APP_GUARD_REFUSED', 'app changed before uninstall');
    if (device.ios) cache.prepareRunner(bundle);
    const result = await device.uninstall(bundle);
    const output = requireResult(result, 'uninstall');
    if (s21Mode && (androidCommandRejected(result) || !/^Success\s*$/m.test(output))) {
      fail('REMOVE_UNVERIFIED', 'ADB returned no uninstall success', { packageUsers });
    }
    if (s21Mode) {
      packageUsers.after = await androidPackageUsers(bundle);
      if (packageUsers.after[0].status !== 'ABSENT') {
        fail('REMOVE_UNVERIFIED', 'app still installed in user 0 after uninstall', { packageUsers });
      }
    } else if (await device.installed(bundle, { fresh: true })) fail('REMOVE_UNVERIFIED', 'app still installed after uninstall');
    cache.drop(bundle);
    if (preserveLoan && row.reclaim) {
      await updateDeviceApp(bundle, row, current => { current.reclaim.removedBorrower = true; });
    } else if (!preserveLoan) {
      await updateDeviceApp(bundle, row, (_, rows) => { delete rows[bundle]; });
      if (registryRow(bundle)) fail('REMOVE_UNVERIFIED', 'app absent but registration removal not verified');
    }
    logAccountAction('uninstall', bundle, card, ` previous-project=${row.project} absent=true${s21Mode ? ` android-user=0 mode=${s21Mode}` : ''}`);
    return { device: id, bundle, removed: true, absent: true, registry: preserveLoan ? (row.reclaim ? 'prepared-reclaim' : 'prepared-replacement') : 'cleared',
      previous: { project: row.project, name: app.name, version: app.version, ...(s21Fresh && { sha256: app.sha256 }) },
      ...(packageUsers && { androidUser: 0, packageUsers }), ...(s21Mode === 'existing' && { existing: true }),
      ...(card && { approvedCard: card }) };
  }

  async function installS21FreshApk(opts, candidate, registration, installOptions) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'res-device-s21-apk-'));
    try {
      const staged = path.join(scratch, 'test.apk');
      fs.copyFileSync(opts.artifact, staged, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      const sha256 = await device.hash(staged);
      if (sha256 !== opts.sha256 || JSON.stringify(await device.artifact(staged, true)) !== JSON.stringify(candidate)) {
        fail('ARTIFACT_MISMATCH', 'staged APK differs from the pinned input');
      }
      requireS21Pin(await readS21Card(opts.bundle, opts['approved-card']), sha256);
      const before = await androidPackageUsers(opts.bundle, true);
      if (before.some(user => user.status === 'PRESENT') || JSON.stringify(registryRow(opts.bundle)) !== JSON.stringify(registration)) {
        fail('APP_GUARD_REFUSED', 'empty S21 slot or registration changed before install', { packageUsers: { before } });
      }
      // -R forbids replacement in Package Manager even if a package appears after the readback.
      const result = await device.adb(['install', '-R', '--user', '0', staged], installOptions);
      return { result, packageUsers: { before } };
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  async function withStagedIPA(artifact, sha256, run) {
    if (!path.isAbsolute(artifact) || /[\r\n\0]/.test(artifact) || !provenancePattern.test(sha256 ?? '')) {
      fail('USAGE', 'IPA staging requires an absolute --artifact and explicit --sha256');
    }
    if (profile.host === 'mini2') fail('DEVICE_UNSUPPORTED', 'CoreDevice IPA staging requires the local device host');
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'res-device-ipa-')));
    try {
      const stage = await invoke('python3', ['-B', path.join(here, 'res/device-core-ipa.py'), artifact, scratch, sha256],
        { timeout: 120_000 });
      if (stage.code === 2 && !stage.timedOut) fail('ARTIFACT_MISMATCH', 'IPA does not match its pin or is not a usable single-app archive');
      const app = JSON.parse(requireResult(stage, 'IPA staging'));
      return await run(app);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  function withCoreIPA(opts, install) {
    if (!device.ios || device.legacy || path.extname(opts.artifact ?? '') !== '.ipa') return install(opts);
    return withStagedIPA(opts.artifact, opts.sha256, app => {
      const digest = () => device.hash(app);
      ipaAppDigests.set(opts, digest);
      return install(opts, app);
    });
  }

  function ipaAppDigest(opts, sha256) {
    const digest = ipaAppDigests.get(opts);
    const result = digest ? digest() : withStagedIPA(opts.artifact, sha256, device.hash);
    ipaAppDigests.set(opts, () => result);
    return result;
  }

  // iOS exposes installed metadata, not installed bundle bytes. Re-proof reapplies
  // the pinned artifact in place; it never labels metadata as a content read.
  function reinstallOwnBuild(opts, fresh) {
    return withCoreIPA(opts, async (opts, stagedApp) => {
      inPlaceIOS(opts.bundle);
      if (device.legacy) fail('DEVICE_UNSUPPORTED', 'borrowed own-build reinstall requires CoreDevice');
      if (!path.isAbsolute(opts.artifact ?? '') || !['.app', '.ipa'].includes(path.extname(opts.artifact))
        || !provenancePattern.test(opts.sha256 ?? '')) fail('USAGE', 'use an absolute pinned .app or .ipa');
      if (opts.receipt) outputAvailable(opts.receipt);
      const registration = registryRow(opts.bundle);
      const { bundle: _, ...row } = registration ?? {};
      const returned = row.returnedLoan;
      const loan = row.replacement;
      const adopting = !fresh && !loan && returned?.owner === row.project && returned.task === row.task
        && returned.borrower === context.project && returned.borrowerTask === context.task
        && projectView().same(opts['transfer-approved-by'], row.project)
        && (opts.reason?.trim().length ?? 0) >= 12;
      const borrowed = loan?.phase === 'active' && loan.owner !== context.project
        && row.project === context.project && row.task === context.task && !row.reclaim;
      const pending = row.iosInstallPending;
      const pendingRecovery = !fresh && ['fresh-container-reinstall', 'reapplied-pinned-artifact'].includes(pending?.source)
        && projectView().same(pending.project, context.project) && pending.task === context.task
        && pending.approvedCard === opts['approved-card'] && provenancePattern.test(pending.sha256 ?? '');
      if (pending && !pendingRecovery) fail('INSTALL_UNVERIFIED', 'pending install belongs to another task/card or requires re-proof');
      // Settlement deliberately drops unverified installed proof. The recorded
      // pending input pin still permits this borrower to repeat the same approved
      // install with owner consent, followed by fresh installed readback.
      const priorProof = (adopting ? returned.installProof : loan?.launchOnly ? loan.installedProof : row.installProof)
        ?? (pendingRecovery ? { sha256: pending.sha256, appSha256: pending.appSha256,
          project: context.project, task: context.task, cardId: pending.approvedCard } : undefined);
      if ((!adopting && !borrowed) || row.reclaim || fresh && row.iosInstallPending
        || !priorProof || priorProof.project !== context.project || priorProof.task !== context.task
        || priorProof.cardId !== opts['approved-card'] || !pendingRecovery && !matchesInstallProof(priorProof, priorProof.identity)
        || loan?.launchOnly && loan.approvedCard !== opts['approved-card']) {
        fail('PROTECTED_APP', 'requires this task and card\'s recorded borrowed own test build');
      }
      const approval = await accountApproval(opts, 'install', true);
      const installPath = stagedApp ?? opts.artifact;
      if (!stagedApp && await device.hash(opts.artifact) !== opts.sha256) fail('ARTIFACT_MISMATCH', 'artifact digest differs from its pin');
      const appSha256 = await device.hash(installPath);
      // Staging verifies the IPA bytes against opts.sha256 before extracting the app.
      // Legacy proofs may pin only those IPA bytes; derive their app pin only from
      // that exact archive, or from the card's approved IPA-to-app equivalence.
      const exactLegacyIPA = !priorProof.appSha256 && stagedApp && opts.sha256 === priorProof.sha256;
      const installedAppSha256 = priorProof.appSha256 ?? (exactLegacyIPA ? appSha256 : undefined);
      const { artifactEquivalence } = await approval.check({ installedSha256: priorProof.sha256,
        installedAppSha256, requireTestPin: true });
      const recordedAppSha256 = installedAppSha256 ?? artifactEquivalence?.find(match =>
        match.field === 'installedSha256' && match.ipaSha256 === priorProof.sha256)?.appSha256 ?? priorProof.sha256;
      if (appSha256 !== recordedAppSha256) fail('ARTIFACT_MISMATCH', 'reinstall must use the same recorded test artifact');
      if (pendingRecovery && opts.sha256 !== pending.sha256 && appSha256 !== pending.appSha256
        && !artifactEquivalence?.some(match => match.ipaSha256 === pending.sha256 && match.appSha256 === appSha256)) {
        fail('ARTIFACT_MISMATCH', 'pending recovery must use its recorded artifact pin or approved IPA-to-app mapping');
      }
      const candidate = await device.artifact(installPath, true);
      const app = await device.installed(opts.bundle, { fresh: true });
      const identity = app && installedProofIdentity(app, await device.signingIdentity(app));
      if (!app || app.bundle !== opts.bundle || !textLine(app.name) || !textLine(app.version)
        || !verifiableInstallIdentity(identity)) fail('IDENTITY_UNVERIFIED', 'installed slot identity could not be verified before re-proof');
      if (candidate.bundle !== opts.bundle || candidate.team !== identity.team || candidate.applicationId !== identity.applicationId
        || !validIOSIdentity(candidate, opts.bundle)
        || priorProof.identity && ['bundle', 'team', 'applicationId'].some(field => priorProof.identity[field] !== candidate[field])
        || fresh && (app.name !== row.name || app.version !== row.version)) {
        fail('ARTIFACT_MISMATCH', 'borrowed slot and pinned artifact metadata differ', {
          differingFields: ['bundle', 'team', 'applicationId'].filter(field =>
            candidate[field] !== identity[field] || priorProof.identity && priorProof.identity[field] !== candidate[field]),
          candidateSigningVerified: validIOSIdentity(candidate, opts.bundle),
        });
      }
      if (fresh && !matchesInstallProof(priorProof, identity)) fail('PROTECTED_APP', 'fresh-container requires a current installed own-build proof');
      const appGuard = expected => runLocal('bash', [path.join(here, 'device-app-guard.sh'), '--device', id,
        '--bundle', opts.bundle, '--project', expected.project,
        '--expect-name', expected.name, '--actual-name', app.name, '--actual-version', app.version],
        { env: { ...process.env, DEVICE_APP_RES: res } });
      if (fresh) appGuard(row);
      if (fresh) {
        await verifyWipeBackup(opts, app);
        const backupSha256 = await device.hash(opts['backup-artifact']);
        const backupAppSha256 = await withStagedIPA(opts['backup-artifact'], backupSha256, device.hash);
        if (backupAppSha256 !== appSha256) fail('BACKUP_REQUIRED', 'IPA-only backup must contain the exact own test build');
      }
      const installSpace = await installSpacePreflight(installPath, Boolean(stagedApp));
      await trustPreflight(candidate, 'install');
      const loanDeadline = loan?.loanExpiresAt ? Date.parse(loan.loanExpiresAt) : Infinity;
      if (Math.min(checkLease().deadline, loanDeadline) - Date.now() < 360_000) fail('LEASE_TOO_SHORT', 'reinstall needs six minutes for install and readback');
      const unchanged = async expected => {
        checkLease();
        if (JSON.stringify(registryRow(opts.bundle)) !== JSON.stringify({ bundle: opts.bundle, ...expected })
          || JSON.stringify(identity) !== JSON.stringify(installedProofIdentity(
            await device.installed(opts.bundle, { fresh: true }), await device.signingIdentity(app)))) {
          fail('APP_GUARD_REFUSED', 'borrowed slot changed before reinstall');
        }
      };
      await unchanged(row);
      if (fresh) {
        await stop(opts, app);
        await unchanged(row);
        if ((await device.pids(opts.bundle, app, true)).length) fail('STOP_UNVERIFIED', 'own test app restarted before removal');
        appGuard(row);
      }
      let expected = { ...row, name: app.name, version: app.version,
        iosInstallPending: { sha256: opts.sha256, appSha256, approvedCard: opts['approved-card'],
        project: context.project, task: context.task, source: fresh ? 'fresh-container-reinstall' : 'reapplied-pinned-artifact' } };
      if (adopting) {
        expected = { ...expected, project: context.project, task: context.task, replacement: {
          phase: 'active', launchOnly: true, owner: row.project, task: row.task, name: row.name,
          approvedBy: row.project, approvedCard: opts['approved-card'], reason: opts.reason.trim(),
          loanStartedAt: new Date().toISOString(), loanExpiresAt: new Date(lease.deadline).toISOString(), installedProof: priorProof } };
        delete expected.returnedLoan;
        delete expected.installProof;
        delete expected.unattendedInstallProof;
      }
      await updateDeviceApp(opts.bundle, row, current => { for (const key of Object.keys(current)) delete current[key]; Object.assign(current, expected); });
      await unchanged(expected);
      if (!fresh) appGuard(expected);
      let absence;
      if (fresh) {
        absence = await removeVerified({ bundle: opts.bundle, ...expected }, app, { preserveLoan: true, card: opts['approved-card'] });
      }
      await approval.check({ installedSha256: priorProof.sha256, installedAppSha256, requireTestPin: true });
      if (await device.hash(installPath) !== appSha256) fail('ARTIFACT_MISMATCH', 'artifact changed before native install');
      checkLease();
      if (JSON.stringify(registryRow(opts.bundle)) !== JSON.stringify({ bundle: opts.bundle, ...expected })) fail('TRANSFER_REQUIRED', 'borrowed registry changed before install');
      if (fresh && await device.installed(opts.bundle, { fresh: true })) fail('REMOVE_UNVERIFIED', 'slot no longer absent before install');
      if (!fresh) await unchanged(expected);
      await requireInstallResult(await device.devicectl(['install', 'app', '--device', lease.target, '--timeout', '225', installPath],
        { timeout: 240_000, operation: true }), 'own-build reinstall', installSpace);
      const actual = await device.installed(opts.bundle, { fresh: true });
      const actualIdentity = actual && installedProofIdentity(actual, await device.signingIdentity(actual));
      const differingFields = ['bundle', 'version', 'team', 'applicationId'].filter(field => actualIdentity?.[field] !== candidate[field]);
      // Installed display labels are observed metadata (including localization),
      // not an artifact pin. Record the live label after verifying build/signing.
      if (!textLine(actualIdentity?.name)) differingFields.push('name');
      const stagedDigestVerified = await device.hash(installPath) === appSha256;
      if (!actualIdentity || !verifiableInstallIdentity(actualIdentity) || differingFields.length || !stagedDigestVerified) {
        fail('INSTALL_UNVERIFIED', 'post-install identity does not match the pinned input; later steps cancelled', {
          differingFields, installedIdentityVerified: !!actualIdentity && verifiableInstallIdentity(actualIdentity), stagedDigestVerified });
      }
      const proof = { schema: 1, sha256: opts.sha256, appSha256, cardId: opts['approved-card'], project: context.project,
        task: context.task, identity: actualIdentity, observedAt: new Date().toISOString(), source: 'reapplied-pinned-artifact' };
      await updateDeviceApp(opts.bundle, expected, current => {
        delete current.iosInstallPending;
        current.name = actual.name;
        current.version = actual.version;
        if (fresh || current.freshLaunchPending) current.freshLaunchPending = proof.observedAt;
        if (current.replacement?.launchOnly) current.replacement.installedProof = proof;
        else current.installProof = proof;
      });
      const finalRow = registryRow(opts.bundle);
      const recorded = finalRow?.replacement?.launchOnly ? finalRow.replacement.installedProof : finalRow?.installProof;
      if (finalRow?.iosInstallPending || JSON.stringify(recorded) !== JSON.stringify(proof)) fail('INSTALL_UNVERIFIED', 'refreshed proof registry readback failed');
      cache.put(opts.bundle, iosInstallIdentity(actual), { ...actual, sha256: opts.sha256, appSha256, developerSigned: candidate.developerSigned });
      logAccountAction(fresh ? 'fresh-container-reinstall' : 'reprove-own-build', opts.bundle, opts['approved-card'], ` source=reapplied-pinned-artifact sha256=${opts.sha256}`);
      const receipt = { device: id, bundle: opts.bundle, version: actual.version, freshContainer: fresh,
        appActions: true, ...(absence && { absence }), installProof: proof, previousIdentity: identity,
        installSpace, contentRead: false, metadataRefreshed: true, pendingInstallCleared: !!pending,
        dataContainerPreserved: !fresh && identity.container ? actualIdentity.container === identity.container : null };
      if (opts.receipt) writeNew(opts.receipt, json(receipt));
      return receipt;
    });
  }

  async function storageView() {
    try { return await device.storage(); }
    catch (error) {
      if (storageInterrupted(error)) throw error;
      return { freeBytes: UNKNOWN, totalBytes: UNKNOWN };
    }
  }

  async function appStorageView(bundle) {
    const app = await device.appStorage(bundle);
    const volume = await storageView();
    const storage = device.ios ? { installerUsableBytes: UNKNOWN, installerSpaceSource: UNKNOWN,
      installerSpaceConfidence: UNKNOWN, ...volume } : { ...volume, installerUsableBytes: volume.freeBytes,
      installerSpaceSource: volume.freeBytes === UNKNOWN ? UNKNOWN : 'df:/data',
      installerSpaceConfidence: volume.freeBytes === UNKNOWN ? UNKNOWN : 'FREE_BLOCKS_ESTIMATE' };
    checkLease();
    return { device: id, app, storage, observedAt: new Date().toISOString() };
  }

  async function preTestStorage(bundle) {
    let limits;
    try { limits = storageThresholds(process.env); }
    catch (error) { fail('USAGE', error.message); }
    const view = await appStorageView(bundle);
    const { app: { dynamicBytes }, storage: { installerUsableBytes } } = view;
    const warnings = storageWarnings(view.app, view.storage, limits);
    if (warnings.length) {
      console.error(`res device: ${id} ${bundle}: ${warnings.join(', ')} (app data ${dynamicBytes} B; installer usable ${installerUsableBytes} B). Recheck with res device app-storage ${id} --bundle ${bundle}.`);
    }
    return { ...view, limits, warnings };
  }

  async function cleanupPackage(artifact, bundle, sha256) {
    if (path.extname(artifact) !== (device.ios ? '.ipa' : '.apk')) return false;
    const result = await capture('python3', ['-B', path.join(here, 'lib/tiktok-package-verify.py'),
      '--cleanup-capability', '--platform', device.ios ? 'ios' : 'android', '--expected-bundle', bundle,
      '--artifact', artifact], { checkLease, timeout: 30_000, outputLimit: 4096 });
    checkLease();
    if (result.code !== 0 || result.timedOut || result.truncated) return false;
    try {
      const checked = JSON.parse(result.stdout);
      return checked.passed === true && checked.sha256 === sha256;
    } catch { return false; }
  }

  async function cleanupInstallProof(app, androidRecheck = true) {
    const { bundle } = app;
    const row = registryRow(bundle);
    if (row?.project !== context.project || row.task !== context.task || row.replacement || row.reclaim
      || row.iosInstallPending || row.returnedLoan || /^com\.apple\./i.test(bundle)) return;
    if (device.ios) {
      const fingerprint = iosInstallIdentity(app);
      const installed = fingerprint && cache.get(bundle, fingerprint);
      if (installed?.cleanupCapable !== true) return;
      // An account slot needs its scoped signed install proof as well as the lease cache.
      const proof = row.unattendedInstallProof ?? row.installProof;
      if (protectedIdentity(bundle, app.name) && (!proof || proof.sha256 !== installed.sha256
        || proof.project !== context.project || proof.task !== context.task
        || !matchesInstallProof(proof, installedProofIdentity(app, await device.signingIdentity(app))))) return;
      return { row, fingerprint, sha256: installed.sha256 };
    }
    if (!app.sha256 || app.split || cache.getBySha(bundle, app.sha256)?.cleanupCapable !== true) return;
    if (androidRecheck) {
      const live = await device.androidInstalledIdentity(bundle);
      if (live.split || live.deviceSha256 !== app.sha256) return;
    }
    return { row, sha256: app.sha256 };
  }

  async function launchForStorage(opts, app, guard, proof) {
    const { bundle } = app;
    const verifyClaim = () => {
      checkLease();
      if (JSON.stringify(registryRow(bundle)) !== JSON.stringify(proof.row)) {
        fail('OWNER_UNVERIFIED', 'app registration changed during storage cleanup');
      }
    };
    const before = { observedAt: guard.observedAt, app: guard.app, storage: guard.storage, warnings: guard.warnings };
    const cleanup = guard.cleanup = { status: UNKNOWN, attempts: 1, sha256: proof.sha256, before };
    const journal = (action, fields) => logAccountAction(action, bundle, undefined, ` ${JSON.stringify(fields)}`);
    let captureIos, since, launchError;
    const abort = new AbortController();
    const observed = promise => promise.catch(error => {
      if (storageInterrupted(error)) return { interrupted: error };
    });
    try {
      verifyClaim();
      if (app.name !== proof.row.name && !ownedNameAliases(bundle, proof.row).includes(app.name)) {
        fail('ARTIFACT_MISMATCH', 'installed label does not match the cleanup registration');
      }
      runLocal('bash', [path.join(here, 'device-app-guard.sh'), '--device', id, '--bundle', bundle,
        '--project', context.project, '--expect-name', proof.row.name, '--actual-name', app.name,
        '--actual-version', app.version], { env: { ...process.env, DEVICE_APP_RES: res } });
      if (!(await cleanupInstallProof(app))) fail('ARTIFACT_MISMATCH', 'installed cleanup build is no longer verified');
      verifyClaim();
      journal('storage-cleanup-before', before);
      cleanup.stopped = await stop(opts, app);
      verifyClaim();
      const installed = device.ios ? await device.installed(bundle, { targetedIOS: true }) : app;
      if (!installed || (await cleanupInstallProof(installed))?.sha256 !== proof.sha256) {
        fail('ARTIFACT_MISMATCH', 'owned install changed before storage cleanup relaunch');
      }
      const launched = await dispatchLaunch({ ...opts, 'terminate-existing': false, [cleanupLaunch]: true }, app, false,
        async () => {
          verifyClaim();
          if (device.ios) {
            captureIos = observed(device.iosCleanupLog({ timeout: 15_000, abortSignal: abort.signal,
              outputLimit: 64 * 1024, truncateLogs: true }));
          } else {
            since = await observed(androidClock());
            if (since?.interrupted) throw since.interrupted;
          }
        });
      const livePids = launched.pids?.length ? launched.pids : await device.pids(bundle, app);
      const pid = livePids?.length === 1 ? livePids[0] : undefined;
      const captured = device.ios ? await captureIos : pid && since && await observed(device.adb(
        ['logcat', `--pid=${pid}`, '-T', since, '-v', 'threadtime', '-v', 'epoch', '-v', 'usec', 'TTK_CLEANUP:I', '*:S'],
        { timeout: 12_000, outputLimit: 64 * 1024, truncateLogs: true }));
      if (captured?.interrupted) throw captured.interrupted;
      verifyClaim();
      const current = await device.pids(bundle, app);
      const marker = current.length === 1 && current[0] === pid && readCleanupMarker(captured, pid, device.ios, since);
      if (marker) cleanup.marker = marker;
      return launched;
    } catch (error) {
      launchError = error;
      throw error;
    } finally {
      abort.abort();
      await captureIos;
      // Always try the same app-storage readback after a dispatched cleanup. No repeat on missing proof.
      try {
        verifyClaim();
        const after = await appStorageView(bundle);
        cleanup.after = { observedAt: after.observedAt, app: after.app, storage: after.storage,
          warnings: storageWarnings(after.app, after.storage, guard.limits) };
        const measured = after.app.installed === true
          && (!before.warnings.includes('APP_DATA_HIGH') || Number.isSafeInteger(after.app.dynamicBytes))
          && (!before.warnings.includes('INSTALLER_SPACE_LOW') || Number.isSafeInteger(after.storage.installerUsableBytes));
        if (cleanup.marker && measured) cleanup.status = 'MEASURED';
        journal('storage-cleanup-after', { status: cleanup.status, ...cleanup.after, ...(cleanup.marker && { marker: cleanup.marker }) });
      } catch (error) {
        if (!launchError && (storageInterrupted(error) || error.kind === 'OWNER_UNVERIFIED')) throw error;
        cleanup.readbackError = error.kind ?? 'UNVERIFIED';
      }
    }
  }

  async function storageInventory() {
    const owners = new Map(registryRows().map(row => [row.bundle, row.project]));
    const apps = (await device.appsBySize()).sort((a, b) => (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1) || a.bundle.localeCompare(b.bundle));
    return { device: id, sizeBasis: device.ios ? 'static + dynamic' : 'installed APKs',
      apps: apps.map(row => ({ ...row, sizeBytes: row.sizeBytes ?? UNKNOWN, project: owners.get(row.bundle) ?? null })) };
  }

  async function insufficientIOSSpace(installSpace, installerRefusal) {
    const { storage, neededBytes } = installSpace;
    const free = installerRefusal?.availableBytes ?? (storage.installerUsableBytes === UNKNOWN ? storage.freeBytes : storage.installerUsableBytes);
    const warning = installerSpaceGap(storage.freeBytes, free) ?? storage.warning;
    let inventory;
    try { inventory = await storageInventory(); }
    catch (error) {
      if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error;
      inventory = { status: UNKNOWN };
    }
    const next = `res device apps ${id} --by-size`;
    fail('INSTALL_SPACE_INSUFFICIENT', `INSTALL_SPACE_INSUFFICIENT needed=${installerRefusal?.neededBytes ?? neededBytes} free=${free}; ${warning ? warning + ' ' : ''}next: ${next}`,
      { installSpace, ...(installerRefusal && { installerRefusal }), ...(warning && { warning }), inventory, next });
  }

  async function installSpacePreflight(file, stagedCoreIPA = false) {
    const size = await device.installSize(file, { core: stagedCoreIPA });
    const storage = await storageView();
    const installSpace = { ...size, storage };
    if (device.ios) {
      // If AFC is unavailable, general free can still flag an obvious shortfall;
      // it cannot clear the installer gate or stand in for the installer estimate.
      const free = storage.installerUsableBytes === UNKNOWN ? storage.freeBytes : storage.installerUsableBytes;
      if (Number.isSafeInteger(free) && free < size.neededBytes) await insufficientIOSSpace(installSpace);
      if (storage.warning) console.error(`res device: ${storage.warning}`);
      if (storage.installerUsableBytes === UNKNOWN) console.error('res device: iOS installer space UNVERIFIED; native installer will check');
    } else if (storage.freeBytes === UNKNOWN) console.error('res device: install space UNVERIFIED; native installer will check');
    else if (storage.freeBytes < size.neededBytes) {
      const next = `res device apps ${id} --by-size`;
      fail('INSUFFICIENT_STORAGE', `INSUFFICIENT_STORAGE needed=${size.neededBytes} free=${storage.freeBytes}; next: ${next}`,
        { needed: size.neededBytes, free: storage.freeBytes, next });
    }
    return installSpace;
  }

  async function requireInstallResult(result, label, installSpace) {
    const refusal = device.ios && iosInstallerRefusal(result);
    if (refusal) await insufficientIOSSpace(installSpace, refusal);
    return requireResult(result, label);
  }

  function regionClaim(bundle) {
    if (!['iphone8', 'iphone11', 's21'].includes(id)) fail('DEVICE_UNSUPPORTED', 'region requires iphone8, iphone11 or s21');
    checkLease();
    const row = registryRow(bundle);
    if (row?.project !== context.project || row.replacement?.phase === 'pending' || row.reclaim || row.iosInstallPending
      || /^com\.apple\./i.test(bundle)) fail('OWNER_UNVERIFIED', 'region requires a registered app in the lease project with no pending transfer');
    return () => {
      checkLease();
      if (JSON.stringify(registryRow(bundle)) !== JSON.stringify(row)) fail('OWNER_UNVERIFIED', 'app registration changed during region check');
    };
  }

  const iosRegionLog = (pid, timeout, abortSignal) => device.iosRegionLog(pid, {
    timeout, abortSignal, outputLimit: 256 * 1024, truncateLogs: true,
  });

  async function readRegion(opts, prelaunch) {
    const { bundle, out } = opts;
    if (out) outputAvailable(out);
    const available = regionClaim(bundle);
    const attempt = async operation => {
      try { return await operation(); }
      catch (error) {
        if (/^(?:LEASE|CANCELLED|OWNER_UNVERIFIED)/.test(error.kind ?? '')) throw error;
        available();
      }
    };
    let app, fallbacks;
    if (device.ios) {
      const installed = await attempt(() => device.installed(bundle, { targetedIOS: true }));
      const pidOf = async () => {
        const ids = installed && await device.pids(bundle, installed, false, { bounded: true });
        if (ids?.length === 1) return ids[0];
      };
      app = await attempt(async () => {
        const pid = await pidOf();
        if (!pid) return;
        const from = async result => ((result.code === 0 || result.timedOut) && !result.truncated
          ? lastIosRegionLog(result.stdout, pid) : undefined);
        const early = prelaunch?.pid === pid && await from(await prelaunch.capture);
        const marker = early || await from(await iosRegionLog(pid, 4000));
        if (await pidOf() === pid) return marker;
      });
      fallbacks = iosRegionFallbacks(async (key, domain) => commandText(await invoke('ideviceinfo',
        ['-s', '-u', lease.target, ...(domain ? ['-q', domain] : []), '-k', key], { timeout: 3000, outputLimit: 4096 })), 'ios:lockdown');
    } else {
      const adb = (args, timeout) => device.adb(args, { timeout, outputLimit: 256 * 1024 });
      const shell = (args, timeout) => adb(['shell', args.map(shellQuote).join(' ')], timeout);
      const pidOf = async () => {
        const ids = await device.pids(bundle);
        if (ids.length === 1) return ids[0];
      };
      app = await attempt(async () => {
        const pid = await pidOf();
        if (!pid) return;
        const since = await androidRegionSince(shell, bundle, pid);
        return androidRegionLog(adb, async () => await pidOf() === pid ? pid : undefined, available, since);
      });
      fallbacks = androidRegionFallbacks(shell);
    }
    const summary = { device: id, ...await regionSummary({ bundle, expected: opts['expect-region'], app,
      appSource: device.ios ? 'ios:pid-syslog:TTK_REGION' : 'android:pid-logcat:TTK_REGION', fallbacks, available }) };
    if (out) writeNew(out, json(summary));
    return summary;
  }

  async function testRun(opts, reclaim) {
    const completed = [];
    let step = 'artifact', storageGuard;
    const record = async (action, params) => {
      step = action;
      checkLease();
      // Keep one bound XCTest runner for the iOS sequence; the outer action closes it.
      const result = await guarded[action](params, !reclaim && device.ios);
      completed.push({ action, result });
      return result;
    };
    try {
      const { bundle, artifact } = opts, sha256 = await device.hash(artifact);
      if (opts.sha256 && opts.sha256 !== sha256) fail('ARTIFACT_MISMATCH', 'one-shot artifact SHA-256 mismatch');
      const candidate = await device.artifact(artifact, reclaim);
      if (candidate.bundle !== bundle || protectedIdentity(bundle, candidate.name)) fail('PROTECTED_APP', 'one-shot target must be an owned non-account build');
      const row = registryRow(bundle);
      if (!row || (reclaim ? row.replacement?.owner !== context.project : row.project !== context.project || row.replacement)) {
        fail('WRONG_OWNER', 'one-shot requires a registered own app or the original owner of an active loan');
      }
      const app = { bundle, name: candidate.name };
      const card = opts['approved-card'] && { 'approved-card': opts['approved-card'] };
      const alerts = Object.fromEntries(alertOptions.filter(k => opts[k]).map(k => [k, opts[k]]));
      const checks = runChecks.filter(k => opts[k]).map(k => [k, interactionCheck(k, opts[k])]);
      let tap;
      if (opts.tap) {
        const xy = /^(\d{1,5}),(\d{1,5})$/.exec(opts.tap), selector = /^(text|desc|id):(.+)$/.exec(opts.tap);
        if (!xy && !selector) fail('USAGE', '--tap accepts X,Y or id:/text:/desc:VALUE');
        tap = xy ? { x: xy[1], y: xy[2] } : { ['element-' + selector[1]]: selector[2] };
      }
      if (opts['fresh-container'] && (removalForbidden(bundle) || protectedIdentity(bundle, row.name, row.project))) {
        fail('FRESH_CONTAINER_FORBIDDEN', 'fresh-container cannot remove this device or app registration');
      }
      step = 'app-storage';
      storageGuard = await preTestStorage(bundle);
      if (reclaim) {
        await record('prepare-reclaim', { ...app, ...card, sha256, version: candidate.version,
          'owner-attests-release': opts['owner-attests-release'],
          'loan-window-ended-at': opts['owner-attests-release'] ? undefined : row.replacement.loanWindowEndsAt, reason: 'Original owner reclaim of released test slot' });
        await record('terminate', { bundle, name: row.name, ...card, 'reclaim-for': context.project });
      }
      await record('install', { ...app, ...card, artifact, sha256, ...alerts, 'fresh-container': opts['fresh-container'],
        ...(reclaim && { 'reclaim-for': context.project }) });
      if (device.ios) await record('verify-developer', { ...app, ...alerts });
      const abort = new AbortController();
      let capture, region;
      try {
        if (opts['region-check'] && device.ios) {
          regionClaim(bundle);
          // Startup-only markers may predate the launch readback. Filter by
          // marker at the relay and accept only the subsequently verified PID.
          capture = iosRegionLog(undefined, 15_000, abort.signal).catch(() => ({ code: null }));
        }
        const launched = await record('launch', { ...app, ...alerts, [storageSnapshot]: storageGuard, [skipStorageCleanup]: reclaim });
        if (opts['region-check']) {
          step = 'region';
          checkLease();
          region = await readRegion(opts, capture && launched.pids?.length === 1 ? { pid: launched.pids[0], capture } : undefined);
          completed.push({ action: 'region', result: region });
        }
      } finally { abort.abort(); await capture; }
      if (tap) await record('tap', { ...app, ...alerts, ...tap });
      for (const [action, params] of checks) await record(action, { ...app, ...alerts, ...params });
      if (opts.screenshot) await record('screenshot', { ...app, out: opts.screenshot });
      if (opts.terminate) await record('terminate', app);
      return { device: id, bundle, sha256, completed, storageGuard, ...(region && { region }) };
    } catch (error) {
      fail(error.kind ?? 'STEP_FAILED', error.message, { step, completed, evidence: error.details, ...(storageGuard && { storageGuard }) });
    }
  }

  const interactions = interactionActions({ id, device, owned, isAccountHost, iosWda, approvedUiRead, approvedUiFocus, approvedUiInput,
    fail, outputAvailable, checkLease, boundWda, observeWda, unicodeText: device.unicodeText, capture: async (out, verify, bound) => {
      let png;
      if (bound) png = await wdaShot(bound.backend, bound.bundle, bound.pid);
      else {
        const result = await device.screenshot(false, { retry: false });
        requireResult(result, 'interaction screenshot');
        await verify();
        png = result.stdout;
      }
      screenCapture(png); writeNew(out, png);
      return path.resolve(out);
    } });
  const observations = observabilityActions({ id, profile, lease, checkLease, native, fds });
  async function prepareStoppedRunner(opts, prepare) {
    if (!device.ios || device.legacy || !nativeDisplayScale || !profile.wda) {
      fail('WDA_UNAVAILABLE', 'runner preparation and cleanup require modern iOS WDA with native display calibration');
    }
    if (!bundlePattern.test(opts.bundle ?? '') || !bundlePattern.test(opts['wda-bundle'] ?? '') || opts['wda-bundle'] === opts.bundle) {
      fail('USAGE', 'specify the exact target --bundle and distinct --wda-bundle');
    }
    const rawCandidate = opts['prepared-raw'] === true;
    if (rawCandidate && opts['wda-bundle'] !== scopedRunnerBundle) {
      fail('USAGE', '--prepared-raw requires the exact iPhone 11 candidate --wda-bundle');
    }
    const row = readRegistryApp(opts.bundle);
    const targetRegistration = launchRegistration(row);
    if (!targetRegistration || row.project !== context.project) fail('OWNER_UNVERIFIED', 'runner preparation and cleanup require an ordinary project-owned target');
    const target = await owned({ ...opts, dvt: true }, 'screenshot');
    const requireStopped = async () => {
      if ((await wdaPids(target, true)).length) {
        fail('FOREGROUND_MISMATCH', 'stop the target before runner preparation or deferred cleanup', { phase: 'foreground-readback', tapped: false });
      }
      if (JSON.stringify(launchRegistration(readRegistryApp(target.bundle))) !== JSON.stringify(targetRegistration)) {
        fail('OWNER_UNVERIFIED', 'target registration changed during runner preparation or cleanup');
      }
    };
    await requireStopped();
    if (prepare) cache.prepareRunner(opts['wda-bundle']);
    const selected = await selectIosRunner(opts, target.bundle, undefined, { fresh: true, rawCandidate });
    const { wda, runner } = selected;
    if (!validXctest(wda)) fail('INFRA', 'runner lookup did not verify XCTest launch metadata', {
      phase: 'inventory', subject: 'runner', reasonCode: 'WDA_XCTEST_METADATA_UNVERIFIED',
    });
    await requireStopped();
    const runnerCleanup = await reapRunnerDispatch(selected, { fresh: true, requireStopped: true });
    await requireStopped();
    verifyRunnerRegistration(runner);
    const verifiedAtMs = Date.now();
    if (prepare) cache.prepareRunner(runner.bundle, { app: wda, registration: runner, targetRegistration, verifiedAtMs });
    return { status: 'PASS', phase: prepare ? 'inventory' : 'runner-cleanup',
      runner: { bundle: wda.bundle, name: wda.name, version: wda.version, url: wda.url }, runnerPids: runnerCleanup.pids,
      runnerCleanup, target: target.bundle, targetStopped: true, verifiedAt: new Date(verifiedAtMs).toISOString(), tapped: false };
  }

  const actions = {
    'reprove-own-build': opts => reinstallOwnBuild(opts, false),
    'fresh-container-reinstall': opts => reinstallOwnBuild(opts, true),
    ...interactions,
    'wda-prepare': opts => prepareStoppedRunner(opts, true),
    'wda-cleanup': opts => prepareStoppedRunner(opts, false),
    'wda-status': async opts => {
      if (opts['require-prepared-runner'] && (!opts.bundle || !opts.calibrate || opts['reuse-only']
        || !bundlePattern.test(opts['wda-bundle'] ?? '') || opts['wda-bundle'] === opts.bundle || preparedIdleFree)) {
        fail('USAGE', '--require-prepared-runner requires standalone managed --calibrate with --bundle and exact --wda-bundle');
      }
      if (opts.bundle !== undefined) {
        if (!opts.calibrate || !nativeDisplayScale || opts['reuse-only']) {
          fail('USAGE', '--bundle requires managed --calibrate on a device with native display calibration');
        }
        const app = await owned({ ...opts, [foregroundCalibration]: true }, 'screenshot');
        if (preparedIdleFree) {
          const readiness = await preparedGuard(app, { calibrate: true });
          return { status: 'PASS', sessionBound: true, bundle: app.bundle, pid: preparedIdleFree.pid, foreground: true, tapped: false, readiness };
        }
        if (opts['require-prepared-runner']) {
          const reads = [];
          try {
            const pid = await readPreparedAppPid(app, reads);
            const rawTarget = opts[preparedRawTarget];
            const selection = await selectIosRunner(opts, app.bundle, undefined, { preparedTarget: app, rawCandidate: !!rawTarget });
            const backend = await iosWda(opts, app.bundle, undefined, false, { deferCalibration: true, selection });
            const view = await preparedPointReadback(app, backend, { readOnly: true, rawTarget }, reads);
            if (view.status !== 'PASS') fail(view.status, 'foreground calibration refused; no input sent', {
              reasonCode: view.reasonCode, stage: view.stage, endpoint: view.endpoint,
              foregroundReadbacks: view.readiness.foregroundReadbacks, tapped: false,
            });
            checkLaunchRegistration(app);
            return { status: 'PASS', sessionBound: true, bundle: app.bundle, pid, foreground: true, tapped: false,
              runnerIdentitySource: selection.runnerIdentitySource, runnerPid: backend.dispatchPid, readiness: view.readiness };
          } catch (error) {
            error.details = { ...error.details, foregroundReadbacks: error.details?.foregroundReadbacks ?? reads, tapped: false };
            throw error;
          }
        }
        checkLaunchRegistration(app);
        const pids = await wdaPids(app, true);
        if (pids.length !== 1 || app.verifiedLaunchPid && pids[0] !== app.verifiedLaunchPid) {
          fail('FOREGROUND_MISMATCH', 'calibration requires a unique process matching the verified app identity', {
            stage: 'foreground-readback', ...(app.verifiedLaunchPid && { reasonCode: 'CALIBRATION_LAUNCH_PID_CHANGED' }), tapped: false,
          });
        }
        const backend = await iosWda(opts, app.bundle, undefined, false, { deferCalibration: true });
        const view = await backend('tap', { bundle: app.bundle, name: app.name, pid: pids[0], kind: 'point',
          readOnly: true, nativeDisplay: await readNativeDisplay() });
        if (view.status !== 'PASS') fail(view.status, 'foreground calibration refused; no input sent', {
          ...(view.reasonCode && { reasonCode: view.reasonCode }), ...(view.stage && { stage: view.stage }),
          ...(view.lastReadback && { lastReadback: view.lastReadback }), ...iosForegroundEvidence(view), tapped: false,
        });
        checkLaunchRegistration(app);
        return { status: 'PASS', sessionBound: true, bundle: app.bundle, pid: pids[0], foreground: true, tapped: false, readiness: view.readiness };
      }
      if (opts.calibrate && !opts['reuse-only']) fail('USAGE', '--calibrate requires --bundle or --reuse-only');
      if (opts['reuse-only']) {
        const session = opts['wda-session'];
        if (session !== undefined && !namePattern.test(session)) fail('USAGE', 'invalid WDA session id');
        const selected = await selectIosRunner(opts);
        const runnerProcessCount = (await wdaPids(selected.wda, true)).length;
        const view = await wdaHelper(selected, session ?? '', { runnerProcessCount })('observe', { op: 'status', bundle: 'auto', calibrate: opts.calibrate });
        if (view.status !== 'PASS') fail(view.status, view.reason ?? 'could not verify the existing WDA session', { ...view, runnerProcessCount });
        const { session: active } = view;
        if (!namePattern.test(active ?? '')) fail('WDA_SESSION_UNAVAILABLE', 'WDA did not return a reusable session');
        return { status: 'PASS', sessionBound: true, reusableSession: { session: active, bundle: selected.wda.bundle },
          ...(opts.calibrate && { readiness: view.readiness }) };
      }
      const alreadyBound = !!runnerBackend;
      const backend = await iosWda(opts);
      let readiness = backend.bindingReadiness;
      if (alreadyBound) {
        const view = await backend('tap', { checkBinding: true, bundle: 'auto' });
        if (view.status !== 'PASS') fail('WDA_SESSION_UNAVAILABLE', 'WDA session settings could not be verified');
        readiness = view.readiness;
      }
      return { status: 'PASS', sessionBound: true, readiness, bindingReadiness: backend.bindingReadiness,
        ...(reusableSession && { reusableSession }), ...(backend.recovery && { recovery: backend.recovery }) };
    },
    ...observations,
    crashes: async opts => {
      if (!opts['include-system']) {
        if (opts.until || opts.pid || opts['approved-card'] || opts['task-dir']) fail('USAGE', 'system-crash options require --include-system');
        return observations.crashes(opts);
      }
      if (!device.ios) fail('USAGE', '--include-system is iOS-only');
      systemCrashWindow(opts);
      const out = uiOutput(opts.out, uiTaskDirectory(opts, context.task));
      const app = await owned(opts, 'crashes');
      checkLifecycleClaim(app);
      return observations.crashes({ ...opts, out }, () => checkLifecycleClaim(app));
    },
    reboot: async () => {
      if (!['iphone11', 'iphone8', 's21'].includes(id) || profile.forbiddenActions?.includes('reboot')) fail('DEVICE_FORBIDDEN', 'reboot unavailable on this device');
      const receipt = { device: id, ...await waitForReboot({ ios, read: device.bootObservation, checkLease, fail,
        dispatch: async () => { requireResult(await device.reboot(), 'device reboot'); } }) };
      let issue;
      if (ios) {
        try { receipt.lock = await device.screen(); }
        catch (error) {
          if (/^(LEASE|CANCELLED)/.test(error.kind)) throw error;
          receipt.lock = { locked: UNKNOWN, unlockedSinceBoot: UNKNOWN };
        }
        if (receipt.lock.locked === true || receipt.lock.unlockedSinceBoot === false) {
          issue = new DeviceError('NEEDS_HUMAN', 'needs human: enter the passcode on the iPhone for first unlock after reboot; no passcode was attempted');
        } else if (receipt.lock.locked !== false || receipt.lock.unlockedSinceBoot !== true) {
          issue = new DeviceError('READINESS_UNVERIFIED', 'first unlock not verified after reboot; check the iPhone and enter its passcode in person if prompted');
        }
      } else {
        try { receipt.screenReadiness = await androidScreenReady(); }
        catch (error) {
          if (/^(LEASE|CANCELLED)/.test(error.kind)) throw error;
          receipt.screenReadiness = error.details?.screenReadiness;
          issue = error.kind === 'SCREEN_LOCKED_SECURE'
            ? new DeviceError('NEEDS_HUMAN', 'needs human: unlock the Android device in person after reboot') : error;
        }
        receipt.lock = receipt.screenReadiness?.after ?? {};
      }
      // Do not start a runner or enter Settings on a data-protected iPhone.
      const readiness = await safe({}, !ios || !issue);
      receipt.radios = Object.fromEntries(radioFields.map(field => [field, readiness.fields[field]]));
      if (readiness.warnings) receipt.radioWarnings = readiness.warnings;
      receipt.ready = !issue;
      if (issue) fail(issue.kind, issue.message, { ...receipt, message: issue.message });
      return receipt;
    },
    uninstall: async opts => {
      const { bundle, name } = opts;
      const card = opts['approved-card'];
      const s21Card = s21FreshSlot(bundle) && namePattern.test(card ?? '');
      if (!bundlePattern.test(bundle ?? '') || removalForbidden(bundle) && !s21Card) fail('UNINSTALL_FORBIDDEN', 'uninstall forbidden for this device or bundle');
      const row = registryRow(bundle);
      if (s21Card && row?.project !== context.project) fail('UNINSTALL_FORBIDDEN', 'S21 removal requires a registration owned by the lease project');
      const s21Mode = s21Card ? row.s21FreshInstall ? 'fresh' : 'existing' : undefined;
      const s21Fresh = s21Mode === 'fresh';
      if (s21Fresh && (row.task !== context.task || row.s21FreshInstall.cardId !== card)) {
        fail('UNINSTALL_FORBIDDEN', 'S21 removal requires the current task’s card-pinned test install');
      }
      if (!row || !textLine(name) || row.name !== name && !ownedNameAliases(bundle, row).includes(name)) {
        fail('OWNER_UNVERIFIED', 'uninstall requires the exact registered app');
      }
      if (row.replacement || row.reclaim) fail('TRANSFER_REQUIRED', 'settle the registered replacement or use the owner reclaim path before uninstall');
      const alias = profile.appRegistryNameAliases?.[bundle]?.[row.name];
      if (s21Mode === 'existing') {
        if (alias) fail('UNINSTALL_FORBIDDEN', 'existing S21 removal is not allowed for a legacy account registration');
        await requireS21ExistingUninstall(bundle, card);
      }
      const account = profile.accountBundleNames?.includes(bundle) && protectedIdentity(bundle, name, row.project);
      if (!s21Mode && !account && profile.protectedApps.includes(bundle)) fail('UNINSTALL_FORBIDDEN', 'profile forbids removal of this app');
      const protectedWipe = s21Fresh || account || matchesProtectedBundle(bundle);
      if (!s21Mode && (protectedWipe || row.project !== context.project || card)) {
        if (!namePattern.test(card ?? '')) fail('PROTECTED_APP', 'an answered deviceUninstall card is required');
        const approval = await readCardApproval(path.join(root, 'board'), { cardId: card, project: context.project, device: id, bundle });
        const error = approval.error || approval.refusal({ uninstall: true });
        if (error) fail('PROTECTED_APP', error);
      }
      const app = await device.installed(bundle, { fresh: true });
      if (!app) fail('APP_MISSING', 'registered app is absent');
      if (s21Fresh) {
        if (app.split || app.sha256 !== row.s21FreshInstall.sha256) fail('ARTIFACT_MISMATCH', 'installed S21 APK differs from its test install receipt');
        requireS21Pin(await readS21Card(bundle, card), app.sha256);
      }
      runLocal('bash', [path.join(here, 'device-app-guard.sh'), '--device', id, '--bundle', bundle, '--project', row.project,
        '--expect-name', row.name, '--actual-name', app.name === alias ? row.name : app.name, '--actual-version', app.version],
      { env: { ...process.env, DEVICE_APP_RES: res } });
      if (protectedWipe) {
        await verifyWipeBackup(opts, app);
      }
      return removeVerified(row, app, { card, s21Mode });
    },
    'run-test': opts => testRun(opts, false),
    'reclaim-run': opts => testRun(opts, true),
    apps: async opts => {
      if (!opts['by-size']) fail('USAGE', 'use apps --by-size');
      return storageInventory();
    },
    storage: async () => ({ device: id, storage: await storageView() }),
    'app-storage': opts => appStorageView(opts.bundle),
    info: async () => {
      const radio = radioView(radios.state(), expectedRadios);
      if (radio.observation?.source === 'manual') console.error(`res device: ${radio.observation.message}`);
      return { device: id, profile, leaseStart: lease.start, leaseGeneration: lease.generation, observed: await device.connected(), storage: await storageView(), radio };
    },
    preflight: async opts => {
      const view = { device: id, host: profile.host, lease: 'held', leaseStart: lease.start };
      try {
        if (opts['approved-card'] && (device.ios ? !opts.wake : !opts.bundle || !opts.name || opts.wake)) {
          fail('USAGE', '--approved-card on preflight requires iOS --wake or a read-only check of the exact Android app');
        }
        if (opts.out && !opts.wake) fail('USAGE', 'preflight --out requires --wake');
        if (opts.out) outputAvailable(opts.out);
        if (opts['offline-ok'] && !opts.wake) fail('USAGE', 'preflight --offline-ok requires --wake');
        const wakeApp = device.ios && opts.wake ? await owned(opts, 'wake') : null;
        view.transport = await device.connected();
        view.storage = await storageView();
        if (!device.ios && view.transport !== 'device') fail('TRANSPORT', 'Android device did not report ready USB transport');
        const evidence = observed(opts.observe, device.ios);
        if (device.ios && Object.keys(radioEvidence(evidence.fields)).length) {
          checkLease();
          radios.observe(evidence.fields, evidence.source, evidence.observedAt);
        }
        let app;
        if (opts.bundle || opts.name) {
          app = wakeApp ?? await owned(opts, 'preflight');
          view.ownership = { verified: true, bundle: app.bundle, version: app.version };
          if (!opts.wake) await trustPreflight(app, 'preflight');
        }
        view.volume = profile.volume;
        if (opts.thermal) {
          view.thermal = await device.thermal();
          if (view.thermal.ready !== true) fail('THERMAL_GATE', 'thermal gate exceeded or unverified');
        }
        if (opts.wake) view.screen = await wake(opts, false, wakeApp);
        else if (device.legacy) {
          const { state, bytes, capture } = await legacyScreen();
          view.screen = state;
          await checkIosPermissionFrame(opts, state, app, capture?.image === 'visible' && bytes);
        } else view.screen = await device.screen();
        if (opts.bundle && evidence.fields?.foregroundBundle === opts.bundle && evidence.fields.foregroundActive === true) {
          view.foreground = opts.bundle;
        }
        if (device.legacy) legacyUnlockRequired(view.screen, { screen: view.screen });
        if (view.screen.locked === true) human(`请点亮并解锁 ${id}，停在主屏幕。`);
        view.ready = view.screen.locked === false || view.foreground === opts.bundle && !!opts.bundle ? true : UNKNOWN;
        if (view.ready !== true) fail('UNLOCK_UNVERIFIED', 'finish the wake step and verify foreground before running dependent steps');
        return view;
      } catch (error) {
        fail(error.kind ?? 'PREFLIGHT_FAILED', error.message, { ...view, ...error.details, ready: false });
      }
    },
    'screen-state': async opts => device.legacy ? legacyScreenState(opts)
      : ({ ...(await device.screen()), ...(opts.out && { capture: await shot(opts.out) }) }),
    'ensure-unlocked': async opts => {
      if (device.legacy) return opts.bundle || opts.name ? wake(opts, true) : legacyScreenState(opts, true);
      const state = await device.screen();
      if (state.locked === false && (state.screen === 'on' || device.ios && !opts.bundle)) return state;
      return wake(opts, true);
    },
    wake: opts => wake(opts, false),
    'verify-wake-helper': async opts => {
      if (!device.legacy) fail('DEVICE_UNSUPPORTED', 'wake helper verification requires a legacy iOS DVT device');
      const app = await owned(opts, 'verify-wake-helper');
      checkWakeHelperClaim(app);
      return { bundle: app.bundle, name: app.name, version: app.version, registeredVersion: app.wakeHelperClaim.version,
        metadata: app.incomplete ? 'legacy-version-fields-missing' : 'complete', installProof: false };
    },
    screenrecord: async opts => {
      if (device.ios) fail('DEVICE_UNSUPPORTED', 'screenrecord supports Android only');
      if (!/^[1-9][0-9]{0,2}$/.test(opts.seconds ?? '') || Number(opts.seconds) > 180) fail('USAGE', '--seconds must be 1–180');
      if (!opts.out?.endsWith('.mp4')) fail('USAGE', 'screenrecord requires a new --out FILE.mp4');
      taskOutputAvailable(opts.out);
      taskOutputAvailable(opts.out + '.receipt.json');
      if (!opts.name) opts.name = registryRow(opts.bundle)?.name;
      let decision;
      const app = await owned(opts, 'screenrecord', undefined, value => { decision = value; });
      return recordAndroidScreen({ device, bundle: opts.bundle, seconds: Number(opts.seconds), out: path.resolve(opts.out),
        card: opts['approved-card'], installedSha256: app.sha256, lease, checkLease,
        keepOnForegroundLost: decision.scope.screenRecordKeepOnForegroundLost === true,
        fail, writeNew, screenIssue: androidScreenIssue, root, deviceId: id, project: context.project, task: context.task,
        withRecoveryLock: action => lock('screenrecord-recovery-' + id, checkLease, action, { label: 'screenrecord-recovery' }),
        checkAppRunning: async () => {
          if (!(await device.pids(opts.bundle, app)).length) fail('APP_NOT_RUNNING', 'launch the exact approved app before recording');
        } });
    },
    'play-file': async opts => {
      if (!['s21', 'iphone11'].includes(id)) fail('DEVICE_UNSUPPORTED', 'play-file supports s21 and iphone11');
      const { player } = opts;
      return playFiles({ id, device, opts, out: newTaskDirectory(opts.out, context.task), lease, fail, checkLease,
        beginCleanup: checkLease.beginCleanup, screenReady: androidScreenReady,
        tap: point => approvedUiInput(['tap', ...point.map(String)], 'player prompt'),
        note: button => logAccountAction('play-file', player, undefined, ` prompt button=${JSON.stringify(masked(button))}`) });
    },
    screenshot: async opts => {
      if (opts.dvt && (!device.ios || opts.wda || wdaOptions.some(name => opts[name] !== undefined))) {
        fail('USAGE', '--dvt is iOS-only and conflicts with WDA options');
      }
      if (opts['no-input'] && (!device.ios || !opts.bundle || opts.wda || wdaOptions.some(name => opts[name] !== undefined))) {
        fail('USAGE', '--no-input screenshot requires a scoped iOS app and no WDA options');
      }
      if (opts.wake && (!device.ios || !opts.bundle || opts['no-input'])) {
        fail('USAGE', '--wake screenshot requires a scoped iOS app and conflicts with --no-input');
      }
      const approvedAndroid = !device.ios && (!!opts['approved-card'] || isAccountHost(opts.bundle, opts.name));
      if (opts['task-dir'] && (!opts.dvt || !opts['no-input'])) fail('USAGE', '--task-dir requires --dvt --no-input');
      if (opts.dvt) opts.out = dvtOutput(opts);
      else (approvedAndroid ? taskOutputAvailable : outputAvailable)(opts.out);
      const scoped = opts.bundle || opts.name || opts['approved-card'];
      const app = scoped ? await owned(opts, 'screenshot') : undefined;
      let pid;
      if (app) {
        if (!device.ios || opts.wake || opts['wda-session'] === undefined) {
          const pids = device.ios ? await screenshotPids(app) : await device.pids(opts.bundle, app);
          if (!pids.length) fail('APP_NOT_RUNNING', 'launch the exact owned app before capture');
          if (pids.length === 1) [pid] = pids;
        }
        checkLaunchOnlyClaim(app);
      }
      if (opts.wake && !pid) fail('APP_NOT_RUNNING', '--wake requires one running process for the owned app');
      const wake = opts.wake ? { bundle: app.bundle, pid, method: 'already-visible' } : undefined;
      if (opts.dvt) {
        checkLaunchRegistration(app);
        if ((app?.verifiedLaunchPid && pid !== app.verifiedLaunchPid)
          || (opts[preparedCapturePid] !== undefined && pid !== opts[preparedCapturePid])) {
          fail('FOREGROUND_MISMATCH', 'capture requires the exact app launch PID');
        }
        const capture = await iosDvtScreenshot(opts, app, pid, wake);
        checkLaunchRegistration(app);
        return { ...capture, ...(wake && { wake }) };
      }
      if (opts['no-input']) {
        if (!pid) fail('APP_NOT_RUNNING', 'zero-input capture requires one owned app process');
        const legacy = device.legacy && await legacyScreen();
        const screen = legacy ? legacy.state : await device.screen();
        if (screen.locked !== false || !legacy && screen.unlockedSinceBoot !== true) {
          fail('SCREEN_LOCKED', 'zero-input capture requires an unlocked device', { screen });
        }
        const capture = !legacy && await shot(opts.out, false);
        checkLease();
        checkLaunchOnlyClaim(app);
        const pids = await screenshotPids(app);
        if (pids.length !== 1 || pids[0] !== pid) fail('APP_NOT_RUNNING', 'owned app process changed during zero-input capture');
        return { ...(legacy ? legacyCapture(opts, legacy).capture : capture), source: 'dvt', noInput: true, pids, foreground: UNKNOWN,
          foregroundSource: device.legacy ? 'dvt-process' : 'coredevice-process', screen };
      }
      if (device.ios) return { ...await iosScreenshot(opts, app, pid, wake), ...(wake && { wake }) };
      const screenReadiness = await androidScreenReady(sharedRead);
      let screenBeforeScreenshot = screenReadiness.after;
      if (approvedAndroid) {
        const foreground = await device.foreground(opts.bundle);
        screenBeforeScreenshot = await readAndroidScreen();
        const evidence = { screenReadiness, screenBeforeScreenshot };
        const issue = androidScreenIssue(screenBeforeScreenshot);
        if (issue) fail(issue.kind, issue.message, evidence);
        if (foreground !== true) fail('FOREGROUND_MISMATCH', 'the Android package was not verified in the foreground', evidence);
      }
      try {
        return { ...await shot(opts.out), screenReadiness, screenBeforeScreenshot };
      } catch (error) {
        if (/^(?:LEASE|CANCELLED)/.test(error.kind ?? '')) throw error;
        fail(error.kind ?? 'FAILED', error.message, { ...error.details, screenReadiness, screenBeforeScreenshot });
      }
    },
    terminate: async opts => {
      if (opts['yield-cleanup']) {
        if (!device.ios || device.legacy || !bundlePattern.test(opts.bundle ?? '') || opts['approved-card']
          || opts['unattended-proof'] || opts['replace-approved-by'] || opts['reclaim-for']) {
          fail('USAGE', 'yield cleanup only stops an ordinary project-owned modern iOS app');
        }
        const row = readRegistryApp(opts.bundle), registration = launchRegistration(row);
        if (!registration || row.project !== context.project) fail('OWNER_UNVERIFIED', 'yield cleanup requires ordinary project ownership');
        const app = await owned(opts, 'terminate');
        if (JSON.stringify(launchRegistration(readRegistryApp(app.bundle))) !== JSON.stringify(registration)) {
          fail('OWNER_UNVERIFIED', 'target registration changed before yield cleanup');
        }
        return stop(opts, app);
      }
      return opts['replace-approved-by'] || opts['reclaim-for'] ? stopLoan(opts) : stop(opts, await owned(opts, 'terminate'));
    },
    launch: opts => launchTest(opts, 'launch'),
    'open-url': async opts => {
      if (id === 'ipad-air') fail('DEVICE_FORBIDDEN', `${id} is forbidden for open-url`);
      if (device.ios && opts.receipt) fail('USAGE', '--receipt is supported for Android open-url');
      if (opts['dvt-url-argument'] && !device.legacy) fail('USAGE', '--dvt-url-argument requires legacy iOS DVT');
      if (opts.receipt) taskOutputAvailable(opts.receipt);
      const app = await owned(opts, 'open-url');
      if (app.urlClaim) {
        const scheme = ownedUrlScheme(opts.url);
        if (!scheme) fail('USAGE', 'open-url requires a valid URL with an allowed scheme');
        if (device.ios) {
          if (!app.urlClaim.urlSchemes?.includes(scheme) && !(await device.iosUrlSchemes(opts.bundle)).includes(scheme)) {
            fail('URL_SCHEME_UNVERIFIED', 'URL scheme is not declared or registered for this iOS bundle');
          }
        }
      }
      if (device.ios) {
        if (device.legacy) {
          // DVT can pass argv, but cannot deliver an iOS URL-open event.
          if (!opts['dvt-url-argument']) fail('DVT_URL_UNSUPPORTED', 'legacy iOS DVT cannot deliver a system URL; do not retry this command', {
            remedy: 'Use an owned non-account test app that handles --res-open-url and opt in with --dvt-url-argument, or use a supported CoreDevice target.',
          });
          if (!app.urlClaim || app.urlClaim.replacement || opts['approved-card'] || protectedIdentity(app.bundle, app.name)) {
            fail('PROTECTED_APP', 'DVT URL launch arguments require an owned non-account test app');
          }
        }
        await trustPreflight(app, 'open-url', opts);
        if (device.legacy && (await device.pids(app.bundle, app)).length) {
          fail('APP_ALREADY_RUNNING', 'DVT URL arguments require a cold app process; stop the exact owned app before retrying');
        }
        if (app.urlClaim) checkUrlClaim(app);
        return launch(opts, app);
      }
      const intent = ['-a', 'android.intent.action.VIEW', '-d', opts.url, '-p', opts.bundle];
      let component;
      if (app.urlClaim) {
        // Resolve the exact URI as a default VIEW intent, then pin the same-package activity.
        const query = await device.shellResult(['cmd', 'package', 'resolve-activity', '--brief', '--query-flags',
          '65536', '--user', '0', ...intent], { privateValues: [opts.url] });
        component = !androidCommandRejected(query) && androidResolvedComponent(query.stdout.toString(), opts.bundle);
        if (!component) fail('URL_SCHEME_UNVERIFIED', 'no unique URL handler in this Android package and user 0');
      }
      const runClock = opts.receipt ? app.s21FreshInstall ? await androidRunClock() : { since: await androidClock() } : undefined;
      const waitForRoute = !!app.urlClaim || !(await device.pids(opts.bundle, app)).length;
      if (app.urlClaim) checkUrlClaim(app);
      const result = await device.shellResult(['am', 'start', '-W', '--user', '0', ...intent,
        ...(component ? ['-n', component] : [])],
        { operation: true, privateValues: [opts.url] });
      const output = requireResult(result, 'Android open-url');
      if (app.urlClaim && androidCommandRejected(result)) {
        fail('LAUNCH_UNVERIFIED', 'Android rejected the owned app URL', result.failureDetails());
      }
      if (!/^Status:\s+ok\s*$/mi.test(output) || /^(?:Error:|Exception occurred)/m.test(output)) {
        fail('LAUNCH_UNVERIFIED', 'Android did not confirm opening the approved URL');
      }
      const observation = waitForRoute ? await device.launchForeground(opts.bundle, { openUrl: true }) : undefined;
      const pids = !observation || observation.foreground === true ? await device.pids(opts.bundle, app) : [];
      const foreground = observation ? observation.foreground : pids.length && await device.foreground(opts.bundle);
      if (app.urlClaim && foreground === true && !pids.length) {
        fail('LAUNCH_UNVERIFIED', 'owned app PID absent after opening URL', observation);
      }
      if (!pids.length || foreground !== true) {
        const evidence = observation ?? await device.launchForeground(opts.bundle, { wait: false, openUrl: true });
        const readback = androidFocusSummary(evidence.focus);
        const lastComplete = evidence.lastCompleteFocus ? `; last complete: ${androidFocusSummary(evidence.lastCompleteFocus)}` : '';
        if (app.urlClaim) fail('FOREGROUND_MISMATCH', `the owned package is not verified in the foreground (${readback}${lastComplete})`, evidence);
        const dir = opts.receipt ? path.dirname(path.resolve(opts.receipt)) : process.cwd();
        const out = path.join(dir, 'android-open-url-' + randomUUID() + '.png');
        try {
          taskOutputAvailable(out);
          evidence.screenBeforeScreenshot = await readAndroidScreen();
          const screenIssue = androidScreenIssue(evidence.screenBeforeScreenshot);
          if (screenIssue) throw screenIssue;
          evidence.screenshot = await shot(out, false, { timeout: 5000, retry: false });
        } catch (error) {
          if (/^(?:LEASE|CANCELLED)/.test(error.kind ?? '')) throw error;
          evidence.screenshot = { status: UNKNOWN, reason: error.kind ?? 'FAILED' };
        }
        const screenshot = evidence.screenshot.out ?? UNKNOWN;
        fail('FOREGROUND_MISMATCH', `the approved package is not verified in the foreground (${readback}${lastComplete}); screenshot: ${screenshot}`, evidence);
      }
      const receipt = { bundle: opts.bundle, installedVersion: app.version, pids, foreground: true, ...timestamp(),
        ...(runClock && { ...runClock, device: id, project: context.project, task: context.task, leaseStart: lease.start,
          card: opts['approved-card'] }) };
      if (opts.receipt) writeNew(opts.receipt, json(receipt));
      return receipt;
    },
    dumpsys: async opts => {
      taskOutputAvailable(opts.out);
      const commands = {
        activity: ['activity', '-p', opts.bundle, 'activities'],
        package: ['package', opts.bundle],
        meminfo: ['meminfo', '--package', opts.bundle],
        audio: ['audio'],
        'media.audio_flinger': ['media.audio_flinger'],
      };
      if (device.ios || !Object.hasOwn(commands, opts.service)) fail('USAGE', 'select an allowed Android dumpsys service');
      const app = await owned(opts, 'dumpsys');
      const audio = opts.service === 'audio' || opts.service === 'media.audio_flinger';
      const pids = audio ? await device.pids(opts.bundle, app, true) : [];
      if (audio && !pids.length) fail('APP_NOT_RUNNING', 'no app PID to match against audio diagnostics');
      const output = await device.shell(['dumpsys', ...commands[opts.service]], 'Android dumpsys', { operation: true });
      if (!output || /^(?:Permission Denial|Can.t find service|Error:|Unknown argument)/im.test(output)) {
        fail('DUMP_UNVERIFIED', 'Android did not return the requested diagnostic');
      }
      const evidence = audio ? audioEvidence(output, opts.bundle, pids) : output;
      writeNew(opts.out, masked(evidence) + '\n');
      return { bundle: opts.bundle, service: opts.service, out: path.resolve(opts.out),
        ...(audio && { pids, evidence: evidence ? 'matched' : UNKNOWN }) };
    },
    'dismiss-debug-dialog': async opts => {
      if (device.ios) fail('USAGE', 'debug-dialog dismissal is Android-only');
      const base = path.resolve(opts.out ?? ('debug-dialog-' + randomUUID()));
      const evidence = { before: base + '-before.xml', after: base + '-after.xml', screenshot: base + '-after.png' };
      const confirmationBefore = base + '-confirmation-before.xml', confirmationAfter = base + '-confirmation-after.xml';
      for (const file of [...Object.values(evidence), confirmationBefore, confirmationAfter]) taskOutputAvailable(file);
      await owned(opts, 'dismiss-debug-dialog');
      const card = protectedIdentity(opts.bundle, opts.name) ? opts['approved-card'] : undefined;
      let ignoreForeverTapped = false, confirmed = false;
      const dump = async () => {
        try { return await device.debugDialog(opts.bundle); }
        catch (error) {
          if (error.kind === 'DEBUG_DIALOG_DUMP_UNAVAILABLE') {
            error.details = { ...error.details, ignoreForeverTapped, confirmed };
          }
          throw error;
        }
      };
      const confirmationPending = paths => {
        fail('DEBUG_DIALOG_CONFIRMATION_PENDING', 'ignore confirmation is visible; no confirmation button was tapped',
          { ignoreForeverTapped, evidence: paths });
      };
      const validCenter = center => Array.isArray(center) && center.length === 2
        && center.every(value => Number.isSafeInteger(value) && value > 0);
      const dialogFocus = async (observed, { requireWindow = false, allowOwnedRoot = false } = {}) => {
        if (observed.foreignDialog) return false;
        const { current, app, otherDisplay } = await device.focus();
        const foreign = owner => (owner?.user != null && owner.user !== 0)
          || (owner?.packageName && owner.packageName !== opts.bundle);
        if (otherDisplay || (current ?? app)?.ambiguous || foreign(current ?? app)) return false;
        if (current?.user === 0 && current.packageName === opts.bundle) return true;
        return !requireWindow && (observed.ownedDialog || allowOwnedRoot && observed.ownedRoot);
      };
      const tap = async (center, button) => {
        await device.shell(['input', 'tap', ...center], 'Android debug-dialog ' + button, { operation: true });
        logAccountAction('dismiss-debug-dialog-tap', opts.bundle, card, ` button=${button} executed-at=${executedAt}`, false);
      };
      const before = await dump();
      if (!await dialogFocus(before, { allowOwnedRoot: before.confirmationPresent })) {
        fail('FOREGROUND_MISMATCH', 'the approved Android app does not own the focus or debug dialog');
      }
      writeNew(evidence.before, before.dump + '\n');
      if (before.confirmationPresent) confirmationPending({ before: evidence.before });
      if (!before.ownedDialog || !validCenter(before.center)) {
        fail('DEBUG_DIALOG_NO_MATCH', 'no unambiguous supported debug dialog with an IGNORE FOREVER button', { before: evidence.before });
      }
      const current = await dump();
      if (current.confirmationPresent && !current.foreignDialog) {
        writeNew(confirmationBefore, current.dump + '\n');
        confirmationPending({ before: evidence.before, confirmationBefore });
      }
      if (!current.ownedDialog || current.center?.length !== 2 || !before.center.every((value, i) => value === current.center[i])
        || !await dialogFocus(current)) {
        fail('FOREGROUND_MISMATCH', 'the approved dialog changed or lost focus before the tap', { before: evidence.before });
      }
      await tap(before.center, 'IGNORE_FOREVER');
      ignoreForeverTapped = true;
      const after = await dump();
      writeNew(evidence.after, after.dump + '\n');
      const paths = { before: evidence.before, after: evidence.after };
      let readback = after;
      if (after.confirmationPresent) {
        if (!await dialogFocus(after, { requireWindow: true })) {
          fail('DEBUG_DIALOG_UNVERIFIED', 'the approved Android app does not own the confirmation or focus', { evidence: paths });
        }
        if (after.attempts !== 1 || !validCenter(after.confirmationCenter)) confirmationPending(paths);
        const prompt = await dump();
        writeNew(confirmationBefore, prompt.dump + '\n');
        paths.confirmationBefore = confirmationBefore;
        if (prompt.attempts !== 1 || !validCenter(prompt.confirmationCenter)
          || !after.confirmationCenter.every((value, i) => value === prompt.confirmationCenter[i])
          || !await dialogFocus(prompt, { requireWindow: true })) {
          fail('DEBUG_DIALOG_UNVERIFIED', 'the confirmation changed or lost focus before the tap', { evidence: paths });
        }
        await tap(prompt.confirmationCenter, 'CONFIRM');
        confirmed = true;
        readback = await dump();
        writeNew(confirmationAfter, readback.dump + '\n');
        paths.confirmationAfter = confirmationAfter;
      }
      const focusVerified = observed => dialogFocus(observed, { requireWindow: confirmed, allowOwnedRoot: true });
      if (await focusVerified(readback) !== true) {
        fail('DEBUG_DIALOG_UNVERIFIED', 'the approved Android app lost focus after the tap', { evidence: paths });
      }
      const capture = await device.screenshot(false);
      requireResult(capture, 'debug-dialog screenshot');
      const captureReadback = await dump();
      if (await focusVerified(captureReadback) !== true) {
        fail('DEBUG_DIALOG_UNVERIFIED', 'the approved Android app lost focus during capture', { evidence: paths });
      }
      if (!confirmed && captureReadback.confirmationPresent) {
        writeNew(confirmationBefore, captureReadback.dump + '\n');
        confirmationPending({ ...paths, confirmationBefore });
      }
      const image = screenCapture(capture.stdout);
      writeNew(evidence.screenshot, capture.stdout);
      paths.screenshot = evidence.screenshot;
      if ([readback, captureReadback].some(observed => observed.titlePresent
        || observed.confirmationPresent || confirmed && observed.confirmButtonPresent)) {
        fail('DEBUG_DIALOG_UNVERIFIED', 'a debug dialog remained after dismissal', { evidence: paths });
      }
      return { bundle: opts.bundle, dismissed: true, button: 'IGNORE FOREVER', ...(confirmed && { confirmed }),
        evidence: paths, capture: image };
    },
    'ui-dump': async opts => {
      const out = uiOutput(opts.out, uiTaskDirectory(opts, context.task));
      if (device.ios) {
        if (opts['approved-card'] || protectedIdentity(opts.bundle, opts.name)) {
          fail('PROTECTED_APP', 'iOS ui-dump requires an owned non-account test app');
        }
        const app = await owned(opts, 'ui-dump');
        const warm = opts['wda-session'] !== undefined;
        // A tree read dispatches no coordinates and needs no display calibration.
        const backend = warm ? await boundWda(opts, app.bundle)
          : await iosWda(opts, app.bundle, undefined, false, { screenshotOnly: true });
        const claim = ownPermissionClaim(app);
        const name = ownedNameAliases(app.bundle, claim).includes(app.name) ? iosAlertDisplayName(app.name, app.version) : undefined;
        // Explicit warm observation retains its shared read-only contract.
        const launched = !warm && springboardLagLaunch(app, claim);
        const live = launched && await wdaPids(app, true);
        const pid = live?.length === 1 && live[0] === launched.pid ? launched.pid : undefined;
        const { hierarchy, ...view } = await observeWda(backend, 'tree', app.bundle, pid, name,
          { allowSpringboardLag: pid !== undefined, ownedNames: [app.name, claim?.name, name].filter(Boolean) });
        if (!Array.isArray(hierarchy) || !hierarchy.length) fail('UI_DUMP_UNAVAILABLE', 'missing owned WDA tree');
        writeNew(out, json({ bundle: app.bundle, hierarchy }));
        return { bundle: app.bundle, out, foreground: true, source: warm ? 'bound-wda' : 'wda', ...iosForegroundEvidence(view) };
      }
      const { labels, approved } = await approvedUiGrant(opts, 'ui-dump');
      const view = await approvedUiRead(opts.bundle, approved ? 'ui-dump' : 'ui-owned-dump', { labels }, undefined, !approved);
      logAccountAction('ui-dump', opts.bundle, approved ? opts['approved-card'] : undefined);
      writeNew(out, view.dump + '\n');
      return { bundle: opts.bundle, out, foreground: true, ...(!approved && { hierarchyInfo: view.hierarchyInfo, screenReadiness: view.screenReadiness }) };
    },
    tap: async opts => {
      if (opts[preparedRawTarget]) {
        const { kind, value } = opts[preparedRawTarget];
        return iosTap(opts, kind, value);
      }
      if (opts.target !== undefined) {
        if (['x', 'y', 'element-text', 'element-desc', 'element-id'].some(key => opts[key] !== undefined)) {
          fail('USAGE', '--target cannot be combined with another tap selector');
        }
        const selector = /^(text|desc|id):(.+)$/.exec(opts.target);
        const point = /^point:(\d{1,5}),(\d{1,5})$/.exec(opts.target);
        if (selector) opts = { ...opts, ['element-' + selector[1]]: selector[2] };
        else if (point) opts = { ...opts, x: point[1], y: point[2] };
        else fail('USAGE', '--target needs text:/desc:/id:VALUE or point:X,Y');
      }
      const kinds = ['text', 'desc', 'id'].filter(kind => opts['element-' + kind] !== undefined);
      const pointTap = opts.x !== undefined || opts.y !== undefined;
      if (pointTap ? kinds.length || opts['row-text'] || ![opts.x, opts.y].every(v => /^\d{1,5}$/.test(v ?? '')) : kinds.length !== 1) {
        fail('USAGE', 'tap needs one element selector or both --x and --y');
      }
      const kind = pointTap ? 'point' : kinds[0], value = pointTap ? opts.x + ',' + opts.y : opts['element-' + kind], row = opts['row-text'];
      if (value.includes('@row:') || row?.includes('@row:')) fail('USAGE', 'use --row-text for the row anchor');
      if (device.ios) return iosTap(opts, kind, value);
      const account = !!opts['approved-card'] && protectedIdentity(opts.bundle, opts.name);
      if (account && pointTap) fail('PROTECTED_APP', 'account apps require card-scoped element selectors');
      const uiSelector = kind + ':' + value + (row === undefined ? '' : '@row:' + row);
      const dir = (account || opts['task-dir'] || process.env.CODEX_WORKER_TASK_DIR) && uiTaskDirectory(opts, context.task);
      const { labels } = await approvedUiGrant({ ...opts, uiSelector }, 'tap');
      const alerts = [];
      const drain = async () => {
        if (!opts['no-auto-alerts']) await drainAndroid(opts, { bundle: opts.bundle, name: profile.appRegistryNameAliases?.[opts.bundle]?.[opts.name] ?? opts.name }, alerts);
      };
      await drain();
      const postInput = async () => {
        try {
          await drain();
          return await approvedUiFocus(opts.bundle);
        } catch (error) {
          fail(error.kind ?? 'TAP_UNVERIFIED', error.message, { ...error.details, tapped: true });
        }
      };
      if (pointTap) {
        const window = await approvedUiFocus(opts.bundle), point = [Number(opts.x), Number(opts.y)];
        const issue = await device.uiPoint(opts.bundle, window, point);
        if (issue) fail(issue.code, issue.reason);
        await approvedUiFocus(opts.bundle, window);
        logAccountAction('tap', opts.bundle, opts['approved-card']);
        await approvedUiInput(['tap', ...point], 'tap');
        await postInput();
        return { bundle: opts.bundle, tapped: true, foreground: true, point, alerts };
      }
      const base = dir && path.join(dir, 'device-tap-' + randomUUID());
      const screenshot = dir && uiOutput(base + '-after.png', dir), uiDump = dir && uiOutput(base + '-unresolved.xml', dir);
      const selection = { target: [kind, value, row ?? null], labels };
      const first = await approvedUiRead(opts.bundle, 'ui-tap', selection);
      if (!first.target) {
        if (uiDump) writeNew(uiDump, first.dump + '\n');
        fail('UI_TARGET_UNRESOLVED', 'no unique tappable node matched the approved selector', { uiDump, matches: first.matches, reason: first.reason });
      }
      const tapTarget = await stableUiTarget(opts.bundle, 'ui-tap', selection, first, dir, dump => {
        if (uiDump) writeNew(uiDump, dump + '\n');
        return { uiDump };
      });
      logAccountAction('tap', opts.bundle, opts['approved-card']);
      await approvedUiInput(['tap', ...tapTarget.point], 'tap');
      const window = await postInput();
      const after = await postUiTarget(opts.bundle, 'ui-tap', selection, window);
      if (!screenshot) return { bundle: opts.bundle, tapped: true, foreground: true, window, ...tapTarget, ...boundsReceipt(first.target, after), alerts };
      const capture = await device.screenshot(false, { retry: false });
      requireResult(capture, 'post-tap screenshot');
      await approvedUiFocus(opts.bundle, window);
      const image = screenCapture(capture.stdout);
      writeNew(screenshot, capture.stdout);
      return { bundle: opts.bundle, tapped: true, foreground: true, window, screenshot, capture: image, alerts,
        ...tapTarget, ...boundsReceipt(first.target, after) };
    },
    alert: async opts => {
      if ([opts.accept, opts.dismiss, opts.button].filter(Boolean).length !== 1) fail('USAGE', 'choose --accept, --dismiss or --button LABEL');
      const transfer = opts['transfer-approved-by'] !== undefined;
      if (transfer ? !namePattern.test(opts['transfer-approved-by']) || !opts.reason || opts.dismiss || opts['approved-card'] || opts.out
        : opts.reason !== undefined) {
        fail('USAGE', 'alert transfer requires --transfer-approved-by OWNER and --reason TEXT with --accept or --button, without --approved-card or --out');
      }
      const ownDvtPermission = pinnedDvt && !transfer && !opts['approved-card'] && !opts.dismiss && !opts.out
        && !protectedIdentity(opts.bundle, opts.name);
      if (pinnedDvt && !transfer && !ownDvtPermission
        && (!opts['approved-card'] || protectedIdentity(opts.bundle, opts.name))) {
        fail('PROTECTED_APP', 'iPhone 8 alert handling requires a card-pinned test app or an exact own-app permission grant');
      }
      let grant;
      const app = await owned(opts, 'alert', undefined, decision => { grant = decision?.scope.alerts; });
      if (ownDvtPermission) {
        app.ownDvtPermissionClaim = ownPermissionClaim(app);
        if (!app.ownDvtPermissionClaim) fail('OWNER_UNVERIFIED', 'iPhone 8 permission grant requires an ordinary same-project app registration');
      }
      if (pinnedDvt) app.dvtAlertGrant = grant;
      if (!device.ios) {
        const alerts = [];
        const seen = await drainAndroid(opts, app, alerts, undefined, true);
        if (transfer && !alerts.length) fail('ALERT_NOT_FOUND', 'no matching system permission alert was handled');
        if (!alerts.length && seen.foreground !== true) fail('FOREGROUND_MISMATCH', 'expected owned app or its permission prompt');
        return { bundle: app.bundle, alerts };
      }
      const runners = profile.wda ? registeredRunners() : [];
      if (!runners.some(row => row.bundle !== app.bundle)) {
        fail('ALERT_CHANNEL_UNAVAILABLE', 'no registered WDA runner distinct from the target; no alert was read or tapped', {
          reasonCode: 'NO_REGISTERED_WDA_RUNNER',
          remedy: 'Do not retry alert until the rules owner confirms a compatible runner is installed and registered for this device.',
          nextCommand: `res device-app list --device ${id}`,
        });
      }
      const scoped = transfer || !!(app.borrowedAlertProof || app.ownDvtPermissionClaim);
      // M-Staff's feed never settles. Reading its tree to look for an alert can
      // stall WDA and the app, so --accept and --dismiss use system state alone.
      const systemPromptOnly = id === 'iphone11' && app.bundle === mStaffBundle && (opts.accept === true || opts.dismiss === true) && !scoped;
      let alerts, seen;
      try {
        const wda = await iosWda(opts, app.bundle, runners, scoped, { deferCalibration: id === 'iphone11' });
        const pids = scoped && !app.ownDvtPermissionClaim ? [] : await wdaPids(app);
        if (!scoped && pids.length !== 1) fail('FOREGROUND_MISMATCH', 'cannot verify a unique process for the approved installed app');
        // Legacy exact-permission handling can work with SpringBoard alone even
        // after the test process exits. Only the expanded path needs a live PID.
        alerts = iosAlerts(opts, app, pids.length === 1 ? pids[0] : null, wda, undefined, { systemPromptOnly });
        seen = await alerts.drain(true);
      } catch (error) {
        if (error.kind === 'FOREGROUND_MISMATCH' && !error.details?.handled?.length) error.details = { ...error.details, nextStep: screenNextStep };
        const { details } = error;
        const clearance = details?.clearance;
        if ([details, details?.firstReadback, { reasonCode: clearance?.wdaReason }, { reasonCode: clearance?.retryReason }].some(wdaReadTimedOut)) {
          // The runner's final state is recorded after this command closes it.
          error.details = { ...details, abandonedRead: { runner: UNKNOWN, app: 'MAY_STILL_BE_BUSY',
            nextStep: 'Do not send a link or input to this app process yet; relaunch the app first.' } };
        }
        throw error;
      }
      if (scoped && !alerts.handled.length) fail('ALERT_NOT_FOUND', 'no matching system permission alert was handled');
      const result = { bundle: app.bundle, alerts: alerts.handled, approvedCard: opts['approved-card'] };
      // Any handled M-Staff prompt can open a system page, such as contacts access.
      const handledMStaff = id === 'iphone11' && app.bundle === mStaffBundle && !scoped && alerts.handled.length > 0;
      if (!systemPromptOnly && !handledMStaff) return result;
      const listed = seen?.foregroundReadback?.alert;
      let clear = listed?.source === 'wda-apps-list' && listed.present === false, systemPage, reasonCode = 'SPRINGBOARD_ACTIVE_WITHOUT_ALERT';
      try { systemPage = await readIosSystemPage(); }
      catch (error) {
        if (/^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '')) throw error;
        if (clear) reasonCode = 'SYSTEM_PAGE_READ_FAILED';
        clear = false;
      }
      // The active-app list alone is one signal. While the page's process runs,
      // also require a frame that positively shows the app's own surface.
      if (clear && systemPage && systemPage.screen !== 'CLEAR') {
        clear = false;
        reasonCode = 'SYSTEM_PAGE_NOT_RULED_OUT';
      }
      const proof = { alertReadback: clear ? 'NO_SYSTEM_PROMPT' : UNKNOWN,
        alertObservation: { source: 'wda-apps-list', ...(listed?.endpoint && { alertEndpoint: listed.endpoint }), inAppAlerts: 'NOT_CHECKED' },
        ...(!clear && { ...seen, ...(systemPage && { systemPage }) }) };
      if (clear) return { ...result, ...proof };
      // An accepted prompt stays accepted, but say what may have followed it.
      if (alerts.handled.length) return { ...result, ...proof, nextStep: screenNextStep };
      if (systemPage?.screen === 'SHOWN') refuseSystemPage(systemPage, { handled: [], ...proof });
      fail('ALERT_READBACK_UNVERIFIED', 'no prompt was handled and the screen is not proven clear', {
        handled: [], ...proof, reasonCode, noInput: true, nextStep: screenNextStep });
    },
    text: async opts => {
      if (opts.selector) {
        if (opts.submit) fail('USAGE', 'use press --key enter after selector-based text');
        return interactions.text(opts);
      }
      if (!opts.value) fail('USAGE', 'text requires --value');
      if (device.ios) {
        if (opts.submit) fail('USAGE', 'iOS text does not submit');
        return iosTap(opts, 'type', opts.value);
      }
      const { labels, field, approved } = await approvedUiGrant(opts, 'text');
      if (opts.submit && protectedIdentity(opts.bundle, opts.name) && !approved) {
        fail('PROTECTED_APP', 'submitting text in an account app requires explicit card scope');
      }
      // Android input text uses the virtual keyboard and interprets literal %s as a space.
      if (!/^[ -~]+$/.test(opts.value) || opts.value.includes('%s')) {
        fail('TEXT_UNSUPPORTED', 'Android text requires printable ASCII without a literal %s sequence');
      }
      const dir = (approved || opts['task-dir'] || process.env.CODEX_WORKER_TASK_DIR) && uiTaskDirectory(opts, context.task);
      const selection = { target: field ? parseUiSelector(field) : ['id', null, null], labels };
      const first = await approvedUiRead(opts.bundle, 'ui-field', selection);
      if (!first.target) fail('UI_FIELD_UNVERIFIED', 'the focused editable field does not match the approved field');
      await stableUiTarget(opts.bundle, 'ui-field', selection, first, dir);
      logAccountAction('text', opts.bundle, opts['approved-card']);
      await approvedUiInput(['text', opts.value], 'text input');
      const after = await approvedUiRead(opts.bundle, 'ui-field', selection, first.window);
      if (!after.target || !sameFieldAfterText(first.target, after.target)) {
        fail('UI_FIELD_UNVERIFIED', 'the original editable field could not be reverified after text input', boundsReceipt(first.target, after.target));
      }
      let afterSubmit;
      if (opts.submit) {
        await stableUiTarget(opts.bundle, 'ui-field', selection, after, dir);
        await approvedUiInput(['keyevent', 'KEYCODE_ENTER'], 'text submit');
        const window = await approvedUiFocus(opts.bundle);
        afterSubmit = boundsReceipt(after.target, await postUiTarget(opts.bundle, 'ui-field', selection, window));
      }
      return { bundle: opts.bundle, textSent: true, foreground: true, submitted: !!opts.submit,
        ...boundsReceipt(first.target, after.target), ...(afterSubmit && { afterSubmit }) };
    },
    keyevent: async opts => {
      if (device.ios) fail('USAGE', 'keyevent is Android-only');
      if (opts.key === 'POWER') {
        const before = (await device.screen()).screen;
        if (before === 'off-or-dozing') return { key: opts.key, screen: before };
        if (before !== 'on') fail('KEYEVENT_UNVERIFIED', 'screen state before POWER could not be verified', { key: opts.key, observed: before });
        // Restore screen-off without toggling an already sleeping display awake.
        await device.shell(['input', 'keyevent', 'KEYCODE_SLEEP'], 'Android screen off', { operation: true });
        let observed;
        for (let attempt = 0; attempt < 5; attempt++) {
          observed = (await device.screen()).screen;
          if (observed === 'off-or-dozing') return { key: opts.key, screen: observed };
          if (attempt < 4) await delay(250);
        }
        fail('KEYEVENT_UNVERIFIED', 'screen-off outcome could not be verified', { key: opts.key, observed });
      }
      const app = await owned(opts, 'keyevent');
      if (!androidAppKeys.has(opts.key)) fail('USAGE', 'keyevent requires HOME, POWER or BACK');
      if (!(await device.pids(opts.bundle, app)).length) fail('APP_NOT_RUNNING', 'approved app is not running');
      if (opts.key === 'BACK') {
        const issue = androidScreenIssue(await readAndroidScreen());
        if (issue) throw issue;
      }
      if (await device.foreground(opts.bundle, { wait: opts.key === 'HOME' }) !== true) {
        fail('FOREGROUND_MISMATCH', `${opts.key} requires the approved app in the foreground`);
      }
      await device.shell(['input', 'keyevent', 'KEYCODE_' + opts.key], 'Android keyevent', { operation: true });
      if (opts.key === 'HOME') {
        const foreground = await device.foreground(opts.bundle, { expected: false });
        if (foreground !== false) fail('KEYEVENT_UNVERIFIED', 'HOME outcome could not be verified', { key: opts.key, observed: foreground });
        return { key: opts.key, foreground };
      }
      const foreground = await device.foreground(opts.bundle, { wait: false });
      if (foreground === UNKNOWN) fail('KEYEVENT_UNVERIFIED', 'BACK foreground could not be read back', { key: opts.key });
      return { key: opts.key, foreground };
    },
    'verify-developer': async opts => {
      if (!device.ios) return { status: 'not-applicable', platform: profile.platform };
      const result = await launchTest(opts, 'verify-developer');
      return { ...result, developer: 'approved app launch passed' };
    },
    'prepare-replacement': async opts => {
      const { bundle, name, version, sha256 } = opts;
      if (!bundlePattern.test(bundle ?? '') || !textLine(name) || name.length > 240 || !/^.+\/\d+$/.test(version ?? '') || version.length > 240
        || !provenancePattern.test(sha256 ?? '')) {
        fail('USAGE', 'preparation requires exact bundle, name, version/build and SHA-256');
      }
      if (opts.artifact !== undefined && (!device.ios || !path.isAbsolute(opts.artifact) || path.extname(opts.artifact) !== '.ipa')) {
        fail('USAGE', 'replacement preparation --artifact needs an absolute iOS IPA path');
      }
      if (!isAccountHost(bundle) || !profile.inPlaceOnlyApps?.includes(bundle)) {
        fail('PROTECTED_APP', 'same-project preparation requires an in-place account app');
      }
      const { bundle: _, ...row } = registryRow(bundle) ?? {};
      const borrowed = device.ios && row.replacement?.phase === 'active' && row.replacement.owner !== row.project;
      if (row.project !== context.project || !borrowed && row.task !== context.task) {
        const outstanding = outstandingLoanMessage(id, bundle, row, { by: context.by, task: context.task, name, version, sha256 });
        if (outstanding) fail('WRONG_OWNER', outstanding);
        fail('WRONG_OWNER', 'same-project replacement requires the registered project and task to hold the lease');
      }
      if (row.reclaim || row.replacement && !borrowed) fail('TRANSFER_REQUIRED', 'a replacement or reclaim is already recorded for this app');
      const app = await owned({ ...opts, name: row.name }, 'prepare-replacement', borrowed ? { row, loan: row.replacement } : undefined);
      let original, artifactEquivalence;
      if (device.ios) {
        const signing = await device.signingIdentity(app);
        const identity = installedProofIdentity(app, signing);
        const proof = row.installProof;
        const verified = proof?.project === row.project && proof.task === row.task && matchesInstallProof(proof, identity)
          ? proof : undefined;
        const cached = cache.get(bundle, iosInstallIdentity(app));
        const originalSha = verified?.sha256 || borrowed && row.replacement.sha256 || cached?.sha256;
        if (!validIOSIdentity(signing, bundle) || !provenancePattern.test(originalSha ?? '')) {
          fail('ORIGINAL_UNVERIFIED', 'iOS preparation requires the signed installed identity and its recorded artifact SHA-256');
        }
        const approval = await accountApproval(opts, 'prepare-replacement', true);
        const originalAppSha = [verified, cached].find(item => item?.sha256 === originalSha)?.appSha256;
        ({ artifactEquivalence } = await approval.check(borrowed
          ? { installedSha256: originalSha, installedAppSha256: originalAppSha }
          : { restoreSha256: originalSha, restoreInstalledAppSha256: originalAppSha }));
        original = { name: app.name, version: app.version, sha256: originalSha, identity };
      } else {
        if (!app.sha256 || !app.signers.length || app.split) {
          fail('ORIGINAL_UNVERIFIED', 'original must be a verifiable signed single APK');
        }
        // Both directions must work with install -r; a versionCode increase cannot be undone that way.
        if (BigInt(app.code) !== BigInt(version.split('/').at(-1))) {
          fail('SIGNATURE_OR_VERSION', 'replacement must preserve versionCode so the original can be restored with install -r');
        }
        original = { name: app.name, version: app.version, sha256: app.sha256, signers: app.signers };
      }
      if (original.sha256 === sha256) fail('ARTIFACT_MISMATCH', 'test artifact must differ from the recorded original');
      const loan = { phase: 'pending', owner: context.project, project: context.project, task: context.task,
        name, version, sha256, approvedBy: context.project, approvedCard: opts['approved-card'], original,
        ...(borrowed && { borrowedLoan: row.replacement }) };
      checkLease();
      runLocal(process.execPath, [path.join(here, 'res/device-apps.mjs'), 'prepare-self', root,
        id, bundle, JSON.stringify(row), JSON.stringify(loan)]);
      if (device.ios) logAccountAction('prepare-replacement', bundle, opts['approved-card'],
        ` original-sha256=${original.sha256} test-sha256=${sha256}${borrowed ? ' original-owner=' + row.replacement.owner : ''}`);
      return { device: id, bundle, replacement: loan, ...(artifactEquivalence && { artifactEquivalence }) };
    },
    'prepare-reclaim': async opts => {
      const { bundle, name, version, sha256, reason } = opts;
      const { bundle: _, ...row } = registryRow(bundle) ?? {};
      const loan = row.replacement;
      const ownerAttestsRelease = opts['owner-attests-release'];
      const endedAt = opts['loan-window-ended-at'] ?? (!ownerAttestsRelease && !protectedIdentity(bundle, row.name, row.project) && loan?.loanWindowEndsAt || undefined);
      const end = loanWindowInstant(endedAt);
      if (!bundlePattern.test(bundle ?? '') || !textLine(name) || !/^.+\/\d+$/.test(version ?? '')
        || !provenancePattern.test(sha256 ?? '') || !textLine(reason) || reason.trim().length < 12
        || !!ownerAttestsRelease === !!endedAt || endedAt && (!Number.isFinite(end) || end > Date.now())) {
        fail('USAGE', 'reclaim requires name/version, pinned SHA, reason and a recorded ended window or --owner-attests-release BORROWER');
      }
      if (loan?.phase !== 'active' || loan.launchOnly || loan.owner !== context.project || row.project === context.project
        || row.reclaim || ownerAttestsRelease && ownerAttestsRelease !== row.project) {
        fail('TRANSFER_REQUIRED', 'only the recorded original owner can prepare reclaim of an active loan; name the current borrower for a release attestation');
      }
      if (endedAt && Object.hasOwn(loan, 'loanWindowEndsAt') && loanWindowInstant(loan.loanWindowEndsAt) !== end) {
        fail('TRANSFER_REQUIRED', 'loan-window-ended-at must match the loan\'s recorded window end');
      }
      if (protectedIdentity(bundle, row.name, row.project) || protectedIdentity(bundle, name)) {
        if (!profile.inPlaceOnlyApps?.includes(bundle)) fail('PROTECTED_APP', 'profile forbids reclaim for this app');
        await accountApproval(opts, 'install', true);
      } else if (endedAt && !loan.loanWindowEndsAt) {
        fail('TRANSFER_REQUIRED', 'card-free reclaim requires a recorded window end or borrower release');
      }
      const originalNotRecorded = !Object.hasOwn(loan, 'original');
      const versionFloor = originalNotRecorded
        ? await lastDeviceAppVersion(root, id, bundle, loan.owner) : loan.original?.version;
      if (!originalNotRecorded && !/^.+\/\d+$/.test(versionFloor ?? '')) {
        fail('ORIGINAL_UNVERIFIED', 'reclaim needs the recorded original version/build');
      }
      if (versionFloor && !versionAtLeast(version, versionFloor)) {
        fail('SIGNATURE_OR_VERSION', 'owner reclaim build cannot be lower than the recorded original');
      }
      const reclaim = { project: context.project, task: context.task, borrower: row.project, borrowerTask: row.task,
        name, version, sha256, ...(opts['approved-card'] && { approvedCard: opts['approved-card'] }), reason,
        ...(originalNotRecorded && { originalNote: legacyOriginalNote, originalVersionFloor: versionFloor ?? null }),
        ...(ownerAttestsRelease ? { ownerAttestsRelease } : { loanWindowEndedAt: new Date(end).toISOString() }),
        preparedAt: new Date().toISOString() };
      await updateDeviceApp(bundle, row, current => { current.reclaim = reclaim; });
      if (JSON.stringify(registryRow(bundle)?.reclaim) !== JSON.stringify(reclaim)) {
        fail('TRANSFER_REQUIRED', 'reclaim preparation registry readback failed');
      }
      logAccountAction('prepare-reclaim', bundle, reclaim.approvedCard,
        ` owner=${context.project} borrower=${row.project}${reclaimEvidence(reclaim, loan)} reason=${masked(reason)}`
        + (originalNotRecorded ? ` ${legacyOriginalNote}; version-floor=${versionFloor ?? 'none'}` : ''));
      return { device: id, bundle, reclaim };
    },
    'cancel-reclaim': async opts => {
      const { bundle } = opts;
      if (!bundlePattern.test(bundle ?? '')) fail('USAGE', 'cancellation requires an exact bundle');
      const { bundle: _, ...expected } = registryRow(bundle) ?? {};
      const reclaim = expected.reclaim;
      if (expected.replacement?.phase !== 'active' || expected.replacement.owner !== context.project
        || reclaim?.project !== context.project || reclaim.task !== context.task) {
        fail('TRANSFER_REQUIRED', 'cancel requires the original owner and the task that prepared the reclaim to hold the lease');
      }
      const app = await device.installed(bundle, { fresh: true, knownApks: registeredApks(bundle, expected), requireSigners: false });
      if (reclaimArtifactObserved(app, bundle, reclaim)) {
        fail('CANCEL_UNVERIFIED', 'the installed app matches the prepared reclaim; to finish, retry res device install with the same owner artifact, --sha256, --reclaim-for and --approved-card once the app is stopped');
      }
      const borrowerDigest = expected.replacement.sha256;
      const borrowerLabel = profile.appRegistryNameAliases?.[bundle]?.[expected.name] ?? expected.name;
      if (app?.bundle !== bundle || app.name !== borrowerLabel && app.name !== expected.name || app.version !== expected.version
        || !device.ios && (app.split || !app.sha256 || borrowerDigest && app.sha256 !== borrowerDigest)) {
        fail('CANCEL_UNVERIFIED', 'cancellation requires a fresh match to the recorded borrower app; reconcile the installed app and registry before continuing');
      }
      await updateDeviceApp(bundle, expected, current => { delete current.reclaim; });
      delete expected.reclaim;
      const { bundle: _currentBundle, ...current } = registryRow(bundle) ?? {};
      if (JSON.stringify(current) !== JSON.stringify(expected)) {
        fail('CANCEL_UNVERIFIED', 'reclaim cancellation registry readback failed');
      }
      logAccountAction('cancel-reclaim', bundle, reclaim.approvedCard, ` owner=${context.project} borrower=${expected.project}`);
      return { device: id, bundle, cancelled: true };
    },
    'replacement-status': async ({ bundle }) => {
      if (!bundlePattern.test(bundle ?? '')) fail('USAGE', 'replacement status requires an exact bundle');
      if (device.ios) fail('DEVICE_UNSUPPORTED', 'replacement status requires Android APK readback');
      const { bundle: _, ...row } = registryRow(bundle) ?? {};
      const loan = row.replacement;
      const inTask = claim => claim?.project === context.project && claim.task === context.task;
      if (!inTask(row) && !inTask(loan) && !inTask(row.reclaim) && !(loan?.owner === context.project && loan.task === context.task)) {
        fail('OWNER_UNVERIFIED', 'replacement status requires a claim, loan, or reclaim matching the current lease project and task');
      }
      const result = await replacementIdentity(bundle, row);
      const freshRow = registryRow(bundle);
      if (JSON.stringify(freshRow) !== JSON.stringify({ bundle, ...row })) fail('TRANSFER_REQUIRED', 'replacement registry changed during readback');
      return { ...result, ...(sameProjectLoan(row) && result.state === 'IDENTITY_UNVERIFIED' && { retryCommand: replacementRetry(bundle, loan) }) };
    },
    'cancel-replacement': async opts => {
      const { bundle } = opts;
      if (!bundlePattern.test(bundle ?? '')) fail('USAGE', 'cancellation requires an exact bundle');
      const { bundle: _bundle, ...row } = registryRow(bundle) ?? {};
      if (device.ios) {
        inPlaceIOS(bundle);
        const loan = row.replacement;
        const cross = row.project !== loan?.project;
        const borrower = loan?.project === context.project && loan.task === context.task;
        const owner = cross && row.project === context.project;
        if (loan?.phase !== 'pending' || loan.approvedBy !== row.project || row.reclaim || (!borrower && !owner)) {
          fail('TRANSFER_REQUIRED', 'cancellation requires the unchanged pending loan and its borrower task or registered owner');
        }
        if (row.iosInstallPending) {
          fail('IDENTITY_UNVERIFIED', 'a native install may have started; reconcile it before changing the pending loan');
        }
        if (borrower && loan.approvedCard && loan.approvedCard !== opts['approved-card']) {
          fail('PROTECTED_APP', 'cancellation requires the same --approved-card recorded at preparation');
        }
        const approval = borrower ? await accountApproval(opts, 'cancel-replacement', true) : null;
        const { app, identity } = await verifiedSlotIdentity(bundle, row);
        let recovered;
        if (loan.original?.identity) {
          if (JSON.stringify(loan.original.identity) !== JSON.stringify(identity)) {
            fail('IDENTITY_UNVERIFIED', 'installed app differs from the original recorded at preparation');
          }
        } else if (cross) {
          const proof = row.installProof;
          if (!(proof?.project === row.project && proof.task === row.task && matchesInstallProof(proof, identity))) {
            recovered = returnedIOSProof(row, app, identity, opts['install-receipt'], loanWindowInstant(loan.loanStartedAt));
            if (!recovered) fail('ORIGINAL_UNVERIFIED', 'cannot prove the original installed iOS artifact; retain the pending preparation');
          }
        } else {
          fail('ORIGINAL_UNVERIFIED', 'pending preparation has no recorded original iOS identity');
        }
        if (borrower && !loan.approvedCard) {
          if (recovered?.sha256 === loan.sha256) {
            if (recovered.cardId !== opts['approved-card']) fail('PROTECTED_APP', 'use the approved card from the corroborated install receipt');
            await approval.check({ installedSha256: recovered.sha256, installedAppSha256: recovered.appSha256, requireTestPin: true });
          } else {
            const artifact = loan.artifact && fs.existsSync(loan.artifact) ? loan.artifact : undefined;
            await accountApproval({ ...opts, artifact, sha256: loan.sha256 }, 'prepare-replacement', true);
          }
        }
        const { replacement: _pending, ...expected } = row;
        if (loan.borrowedLoan) expected.replacement = loan.borrowedLoan;
        if (recovered && !expected.returnedLoan.installProof) {
          expected.returnedLoan = { ...expected.returnedLoan, installProof: recovered };
        }
        await updateDeviceApp(bundle, row, current => {
          delete current.replacement;
          if (expected.replacement) current.replacement = expected.replacement;
          if (recovered) current.returnedLoan = expected.returnedLoan;
        });
        if (JSON.stringify(registryRow(bundle)) !== JSON.stringify({ bundle, ...expected })) {
          fail('CANCEL_UNVERIFIED', 'cancellation registry readback failed');
        }
        logAccountAction('cancel-replacement', bundle, opts['approved-card'], ' app-actions=false');
        return { device: id, bundle, state: 'CANCELLED', cancelled: true, appActions: false,
          owner: row.project, loanPhase: expected.replacement?.phase ?? null };
      }
      if (opts['install-receipt']) fail('USAGE', '--install-receipt applies only to iOS');
      const loan = sameProjectLoan(row);
      if (!loan) fail('TRANSFER_REQUIRED', 'no same-project replacement for this app and task');
      if (opts['approved-card'] !== loan.approvedCard) {
        fail('PROTECTED_APP', 'cancellation requires the same --approved-card recorded at preparation');
      }
      if (!isAccountHost(bundle) || !profile.inPlaceOnlyApps?.includes(bundle)) {
        fail('PROTECTED_APP', 'cancellation requires an Android in-place account app');
      }
      const approval = await accountApproval(opts, 'cancel-replacement', true);
      const observed = await replacementIdentity(bundle, row);
      const retryCommand = replacementRetry(bundle, loan);
      if (!observed.matches || observed.matches === 'reclaim') {
        await updateDeviceApp(bundle, row, current => { current.replacement.identityUnverified = true; });
        const identityUnverifiedRecorded = registryRow(bundle)?.replacement?.identityUnverified === true;
        fail('IDENTITY_UNVERIFIED', `installed APK matches neither recorded artifact; retry: ${retryCommand}`,
          { ...observed, state: 'IDENTITY_UNVERIFIED', identityUnverifiedRecorded, retryCommand });
      }
      const isTest = observed.matches === 'test';
      const active = loan.phase === 'active';
      const sha256 = isTest ? loan.sha256 : loan.original.sha256;
      const { name, version } = isTest ? (active ? row : loan) : loan.original;
      await approval.check(isTest ? { testSha256: sha256 } : { restoreSha256: sha256 });
      if (!isTest && loan.phase === 'pending') {
        await finishReplacement(process.execPath, [path.join(here, 'res/device-apps.mjs'), 'cancel-self', root,
          id, bundle, JSON.stringify(row)], observed);
        const { replacement: _loan, ...expected } = row;
        if (JSON.stringify(registryRow(bundle)) !== JSON.stringify({ bundle, ...expected })) {
          fail('CANCEL_UNVERIFIED', 'replacement cancellation registry readback failed', observed);
        }
      } else if (!isTest || loan.phase === 'pending') {
        await finishReplacement(res, ['device-app', 'claim', '--device', id, '--bundle', bundle, '--project', context.project,
          '--name', name, '--version', version, '--task', context.task, '--by', context.by,
          '--finish-replacement', JSON.stringify({ expected: row, previousName: loan.original.name, original: loan.original,
            approvedCard: loan.approvedCard, sha256, apkSigners: cache.getBySha(bundle, sha256)?.signers })], observed);
      } else if (loan.identityUnverified) {
        await updateDeviceApp(bundle, row, current => { delete current.replacement.identityUnverified; });
      }
      checkLease();
      const current = registryRow(bundle);
      if (current?.project !== context.project || current.task !== context.task
        || (active || isTest) && (current.name !== name || current.version !== version)
        || (isTest ? current.replacement?.phase !== 'active' || current.replacement.sha256 !== sha256 || current.replacement.identityUnverified
          : current.replacement !== undefined)) {
        fail('CANCEL_UNVERIFIED', 'replacement settlement registry readback failed', observed);
      }
      logAccountAction(isTest ? 'settle-test-installed' : 'cancel-replacement', bundle, loan.approvedCard, ` sha256=${sha256}`);
      return { ...observed, state: isTest ? 'TEST_INSTALLED' : 'CANCELLED', loanPhase: current.replacement?.phase ?? null,
        cancelled: !isTest, original: loan.original };
    },
    'borrow-installed': async opts => {
      const { bundle, reason, 'transfer-approved-by': owner } = opts;
      if (!bundlePattern.test(bundle ?? '') || !namePattern.test(owner ?? '') || (reason?.trim().length ?? 0) < 12) {
        fail('USAGE', 'borrow-installed needs the exact bundle, transfer approver and reason (at least 12 characters)');
      }
      inPlaceIOS(bundle);
      const { bundle: _, ...row } = registryRow(bundle) ?? {};
      if (!row.project || !projectView().same(owner, row.project) || row.project === context.project
        || row.returnedLoan?.borrower !== context.project || row.replacement || row.reclaim) {
        fail('TRANSFER_REQUIRED', 'borrow-installed needs the prior returned borrower and unchanged consenting owner slot, without another loan or reclaim');
      }
      const approval = await accountApproval(opts, 'borrow-installed', true);
      const { app, identity } = await verifiedSlotIdentity(bundle, row);
      const proof = returnedIOSProof(row, app, identity, opts['install-receipt']);
      if (!proof) fail('ORIGINAL_UNVERIFIED', 'the previous install proof is missing or does not match the installed iOS identity');
      const { artifactEquivalence } = await approval.check({
        installedSha256: proof.sha256, installedAppSha256: proof.appSha256, requireTestPin: true,
      });
      const replacement = { phase: 'active', launchOnly: true, owner: row.project, task: row.task, name: row.name,
        approvedBy: row.project, approvedCard: opts['approved-card'], reason: reason.trim(),
        loanStartedAt: new Date().toISOString(), loanExpiresAt: new Date(lease.deadline).toISOString(), installedProof: proof };
      const expected = { ...row, project: context.project, task: context.task, replacement };
      delete expected.returnedLoan;
      delete expected.installProof;
      delete expected.unattendedInstallProof;
      await updateDeviceApp(bundle, row, current => {
        delete current.returnedLoan;
        delete current.installProof;
        delete current.unattendedInstallProof;
        Object.assign(current, expected);
      });
      if (JSON.stringify(registryRow(bundle)) !== JSON.stringify({ bundle, ...expected })) {
        fail('TRANSFER_REQUIRED', 'launch-only loan registry readback failed');
      }
      logAccountAction('borrow-installed', bundle, opts['approved-card'], ` owner=${row.project} sha256=${proof.sha256} app-actions=false`);
      return { device: id, bundle, owner: row.project, borrower: context.project, task: context.task, launchOnly: true,
        appActions: false, sha256: proof.sha256, ...(artifactEquivalence && { artifactEquivalence }) };
    },
    'backup-apk': async opts => {
      const { bundle, out } = opts;
      if (id !== 's21' || device.ios) fail('DEVICE_UNSUPPORTED', 'APK backup is only supported on S21');
      if (!bundlePattern.test(bundle ?? '') || !out || !path.isAbsolute(out) || path.extname(out) !== '.apk') {
        fail('USAGE', 'backup-apk requires --bundle and an absolute new --out APK');
      }
      taskOutputAvailable(out);
      const row = registryRow(bundle);
      if (protectedIdentity(bundle, row?.name, row?.project) || row?.s21FreshInstall) {
        fail('PROTECTED_APP', 'APK backup is limited to ordinary registered test apps');
      }
      if (!row || row.project !== context.project || row.replacement || row.reclaim || row.returnedLoan) {
        fail('WRONG_OWNER', 'APK backup requires the registered owner and no outstanding loan');
      }
      const apk = await device.androidBackupApk(bundle, out, seen => {
        const versionName = seen.version.slice(0, seen.version.lastIndexOf('/'));
        if (seen.name !== row.name || row.version !== seen.version && row.version !== versionName) {
          fail('APP_GUARD_REFUSED', 'pulled APK label or version does not match the registered owner row');
        }
        checkLease();
        if (JSON.stringify(registryRow(bundle)) !== JSON.stringify(row)) {
          fail('APP_GUARD_REFUSED', 'APK ownership changed during backup');
        }
      });
      return { device: id, project: context.project, task: context.task, artifact: out, ...apk };
    },
    install: opts => withCoreIPA(opts, async (opts, stagedApp) => {
      if (!opts.artifact || !path.isAbsolute(opts.artifact) || opts.sha256 !== undefined && !provenancePattern.test(opts.sha256)) {
        fail('USAGE', 'install needs an absolute host-side --artifact and, if supplied, a SHA-256 digest');
      }
      if (opts.receipt) outputAvailable(opts.receipt);
      const allowed = device.ios ? ['.app', '.ipa'] : ['.apk'];
      if (!allowed.includes(path.extname(opts.artifact))) fail('USAGE', `supported install input: ${allowed.join(', ')}`);
      if (!bundlePattern.test(opts.bundle ?? '')) fail('USAGE', 'install needs --bundle');
      const installPath = stagedApp ?? opts.artifact;
      const inferred = !opts.name && await device.artifact(installPath);
      if (inferred) opts.name = inferred.name;
      const freshCard = device.ios && opts['fresh-container'] && opts['approved-card'];
      if (opts['fresh-container'] && (removalForbidden(opts.bundle) || !freshCard && protectedIdentity(opts.bundle, opts.name))) {
        fail('FRESH_CONTAINER_FORBIDDEN', 'fresh-container never removes an account app or an S21 package');
      }
      if (opts['owner-waived-restore'] && (!device.ios || !opts['fresh-container'] || !textLine(opts['waiver-reason'])
        || !opts['waiver-reason'].trim() || opts['waiver-reason'].length > 500)
        || opts['waiver-reason'] !== undefined && !opts['owner-waived-restore']) {
        fail('USAGE', 'owner-waived-restore requires an iOS fresh-container install and --waiver-reason of 1–500 characters');
      }
      const sha256 = stagedApp ? opts.sha256 : await device.hash(opts.artifact);
      const explicitPin = opts.sha256;
      if (!opts.sha256 && !opts['approved-card'] && !protectedIdentity(opts.bundle, opts.name)) opts.sha256 = sha256;
      const replacement = replacementFor(opts, explicitPin);
      if (device.ios && replacement?.loan.borrowedLoan && opts['fresh-container']) {
        fail('FRESH_CONTAINER_FORBIDDEN', 'borrower replacement requires an in-place install; no fresh-container');
      }
      // The fresh-container exception always pins the incoming build, including owner reclaims.
      let artifactEquivalence;
      const recordApproval = decision => { artifactEquivalence = decision.artifactEquivalence; };
      if (freshCard) recordApproval((await accountApproval(opts, 'install', true)).decision);
      const withInspectionReceipt = async (phase, inspect) => {
        try { return await inspect(); }
        catch (error) {
          if (device.ios || error.kind !== 'TIMEOUT') throw error;
          const self = sameProjectLoan(replacement?.row);
          const receipt = { status: 'TIMEOUT', device: id, bundle: opts.bundle, ...timestamp(),
            phase, expectedSha256: opts.sha256, artifactVerified: false, registryUpdated: false,
            ...(self && { state: 'IDENTITY_UNVERIFIED', retryCommand: replacementRetry(opts.bundle, self) }),
            ...error.details };
          if (opts.receipt) writeNew(opts.receipt, json(receipt));
          fail('TIMEOUT', `${error.message}; later steps cancelled${self ? `; retry: ${receipt.retryCommand}` : ''}`, receipt);
        }
      };
      const registration = registryRow(opts.bundle);
      const registeredNames = !replacement ? ownedNameAliases(opts.bundle, registration) : [];
      let freshApk = false;
      if (s21FreshSlot(opts.bundle)) {
        const card = await readS21Card(opts.bundle, opts['approved-card']);
        const installedForOwner = !card.s21FreshRequested && (await androidPackageQuery(
          ['pm', 'list', 'packages', '--user', '0', opts.bundle], 'Android package inventory')).split(/\r?\n/).includes('package:' + opts.bundle);
        freshApk = !installedForOwner;
        if (freshApk) {
          requireS21Pin(card, explicitPin);
          if (replacement || opts['unattended-proof'] || registration && (registration.project !== context.project
            || registration.replacement || registration.reclaim || registration.s21FreshInstall)) {
            fail('TRANSFER_REQUIRED', 'S21 fresh APK install requires an empty, unencumbered same-project slot');
          }
          const before = await androidPackageUsers(opts.bundle, true);
          if (before.some(user => user.status === 'PRESENT')) {
            fail('APP_ALREADY_INSTALLED', 'S21 fresh APK install never replaces an existing package', { packageUsers: { before } });
          }
        }
      }
      if (opts['fresh-container'] && !freshCard && registration && protectedIdentity(opts.bundle, registration.name, registration.project)) {
        fail('FRESH_CONTAINER_FORBIDDEN', 'fresh-container cannot remove a protected account registration');
      }
      // An owned claim can precede the first install, or outlive a physical removal.
      // Only fresh inventory proving absence permits replacing its name/build.
      const stale = !replacement && registration?.project === context.project && !registration.replacement && !registration.reclaim
        && !(await withInspectionReceipt('before-install', () => device.installed(opts.bundle, { fresh: true }))) ? registration : null;
      const app = await withInspectionReceipt('before-install', () => owned(opts, 'install', replacement, recordApproval, stale, freshApk));
      const previous = opts['fresh-container'] && app && registration;
      if (freshApk && app) fail('APP_ALREADY_INSTALLED', 'S21 fresh APK install never replaces an existing package');
      if (opts['fresh-container'] && !stale && !(replacement?.reclaim?.removedBorrower && !app) && (!app || !previous
        || (replacement ? !freshCard && (!replacement.reclaimFor || replacement.reclaimFor !== context.project) : previous.project !== context.project)
        || !freshCard && (protectedIdentity(opts.bundle, opts.name) || protectedIdentity(opts.bundle, app.name, previous.project) || opts['approved-card'])
        || previous.name !== app.name && !registeredNames.includes(app.name))) {
        fail('FRESH_CONTAINER_FORBIDDEN', 'fresh-container requires verified non-account installed and incoming builds; never on S21');
      }
      let original = replacement?.loan.original;
      if (id === 's21' && !device.ios && opts['backup-artifact']) {
        const backup = opts['backup-artifact'];
        if (replacement?.loan.phase !== 'pending' || replacement.restoreFor || replacement.row.project === context.project
          || protectedIdentity(opts.bundle, replacement.row.name, replacement.row.project)) {
          fail('USAGE', 'S21 install --backup-artifact requires a prepared cross-project test loan');
        }
        if (!path.isAbsolute(backup) || path.extname(backup) !== '.apk' || !fs.lstatSync(backup, { throwIfNoEntry: false })?.isFile()
          || !app || app.split || !provenancePattern.test(app.sha256 ?? '') || !app.signers.length || await device.hash(backup) !== app.sha256) {
          fail('BACKUP_REQUIRED', 'use the byte-identical single APK of the installed owner build');
        }
        original ??= { name: app.name, version: app.version, sha256: app.sha256, signers: app.signers };
        if (sha256 === original.sha256) fail('ARTIFACT_MISMATCH', 'test APK must differ from the original');
      }
      const swapEnabledAndroid = !device.ios && replacement?.loan.swapShas && !replacement.reclaimFor;
      if (swapEnabledAndroid && (app.split || !provenancePattern.test(app.sha256 ?? ''))) {
        fail('ARTIFACT_MISMATCH', 'swap-enabled Android loans require a verified single APK');
      }
      if (original && !device.ios && !replacement.reclaimFor) {
        if (app.split || (replacement.restoreFor || replacement.swap ? app.sha256 !== replacement.loan.sha256
          : app.sha256 !== original.sha256 || app.version !== original.version || app.name !== original.name)) {
          fail('ARTIFACT_MISMATCH', 'installed APK differs from the recorded replacement baseline');
        }
        if (replacement.restoreFor && (opts.sha256 !== original.sha256 || opts.name !== original.name)) {
          fail('ARTIFACT_MISMATCH', 'restore must use the exact recorded original APK');
        }
      }
      if (sha256 !== opts.sha256) fail('ARTIFACT_MISMATCH', `artifact SHA-256 mismatch (computed ${sha256})`);
      const candidate = inferred && !replacement && !previous ? inferred : await device.artifact(installPath, !!replacement || !!previous);
      const registeredAlias = registeredNames.includes(opts.name) && registeredNames.includes(candidate.name);
      if (candidate.bundle !== opts.bundle || candidate.name !== opts.name && !registeredAlias) {
        fail('ARTIFACT_MISMATCH', 'artifact ID or display name mismatch');
      }
      if (replacement?.reclaimFor && candidate.version !== replacement.reclaim.version) {
        fail('ARTIFACT_MISMATCH', 'owner artifact version differs from reclaim preparation');
      }
      if (replacement && !replacement.swap && !replacement.restoreFor && !replacement.reclaimFor && candidate.version !== replacement.loan.version) {
        fail('ARTIFACT_MISMATCH', 'artifact version differs from the recorded transfer');
      }
      if (original && replacement.restoreFor && candidate.version !== original.version) {
        fail('ARTIFACT_MISMATCH', 'artifact version differs from the recorded original');
      }
      if (opts.signer && !candidate.signers?.includes(opts.signer)) {
        fail('SIGNATURE_OR_VERSION', 'artifact signer does not match the pinned fingerprint');
      }
      if (!device.ios) {
        if (!previous && app && (!app.signers.length || app.signers.join() !== candidate.signers.join()
          || (swapEnabledAndroid || original && !replacement?.reclaimFor ? BigInt(candidate.code) !== BigInt(app.code) : BigInt(candidate.code) < BigInt(app.code)))) {
          fail('SIGNATURE_OR_VERSION', original || swapEnabledAndroid ? 'APK signer or versionCode differs from the installed APK'
            : 'APK signer differs from installed signer or versionCode would downgrade');
        }
      }
      if (previous && device.ios && !validIOSIdentity(candidate, opts.bundle)) {
        fail('SIGNATURE_OR_VERSION', 'fresh install requires a signed candidate for the exact bundle');
      }
      // Only the existing, validated cross-project owner transfer can waive its backup.
      const waiverOwner = previous && freshCard && opts['owner-waived-restore'] && opts['replace-approved-by']
        && replacement?.loan.phase === 'pending' && !replacement.restoreFor && !replacement.reclaimFor
        && replacement.row.project !== context.project && replacement.row.project === opts['replace-approved-by']
        && replacement.loan.approvedBy === opts['replace-approved-by'] ? replacement.row.project : undefined;
      const restoreWaiver = waiverOwner ? { owner: waiverOwner, ownerWaivedRestore: true, waiverReason: opts['waiver-reason'] } : undefined;
      if (restoreWaiver && !validIOSIdentity(await device.signingIdentity(app), app.bundle)) {
        fail('APP_GUARD_REFUSED', 'owner restore waiver requires a verified installed signing identity');
      }
      const wipedIdentity = previous && freshCard ? { name: app.name, bundle: app.bundle, version: app.version,
        ...(restoreWaiver ? { sha256: null, digestSource: 'owner-waived-restore' }
          : { sha256: await verifyWipeBackup(opts, app, true), digestSource: 'verified-backup-artifact' }) } : undefined;
      if (replacement && !previous && app && device.ios) {
        const installed = await device.signingIdentity(app);
        if (replacement.loan.phase === 'pending' && replacement.loan.original?.identity
          && JSON.stringify(installedProofIdentity(app, installed)) !== JSON.stringify(replacement.loan.original.identity)) {
          fail('ARTIFACT_MISMATCH', 'installed iOS identity changed after replacement preparation');
        }
        if (!validIOSIdentity(installed, opts.bundle) || installed.team !== candidate.team
          || installed.applicationId !== candidate.applicationId) {
          fail('SIGNATURE_OR_VERSION', 'installed and candidate iOS team or application-identifier prefix differ');
        }
      }
      const finishInstalledReclaim = !previous && !device.ios && replacement?.reclaimFor
        && reclaimArtifactObserved(app, opts.bundle, replacement.reclaim);
      const installSpace = !finishInstalledReclaim && await installSpacePreflight(installPath, Boolean(stagedApp));
      await trustPreflight(candidate, 'install');
      if (!stagedApp && (replacement?.swap || artifactEquivalence) && await device.hash(installPath) !== sha256) {
        fail('ARTIFACT_MISMATCH', 'artifact changed before install');
      }
      let packageUsers;
      const dvt = device.ios && device.legacy;
      const cleanupMs = dvt ? dvtInstallReconcileMs : 30_000;
      if (checkLease().deadline - Date.now() < 240_000 + cleanupMs) {
        fail('LEASE_TOO_SHORT', 'install needs a remaining four-minute command budget plus readback and cleanup time');
      }
      if (registeredNames.length && JSON.stringify(registryRow(opts.bundle)) !== JSON.stringify(registration)) {
        fail('APP_GUARD_REFUSED', 'app registration changed before install');
      }
      if (replacement) {
        if (app && (await device.pids(opts.bundle, app, true)).length) fail('APP_RUNNING', 'replacement requires the identified app to be stopped');
        const { bundle, ...current } = registryRow(opts.bundle) ?? {};
        if (JSON.stringify(current) !== JSON.stringify(replacement.row)) fail('TRANSFER_REQUIRED', 'replacement registry changed');
      } else if (device.ios && app) await stop(opts, app);
      const pregrant = !device.ios && !freshApk && !opts['no-auto-alerts'] && !replacement?.restoreFor;
      if (previous) {
        if (JSON.stringify(registryRow(opts.bundle)) !== JSON.stringify(previous)
          || JSON.stringify(await device.installed(opts.bundle, { fresh: true })) !== JSON.stringify(app)) {
          fail('APP_GUARD_REFUSED', 'installed identity or registry changed before fresh-container');
        }
        if (freshCard) {
          recordApproval((await accountApproval(opts, 'install', true)).decision);
          logAccountAction('fresh-container', opts.bundle, freshCard,
            ` previous-name=${app.name} previous-version=${app.version} previous-sha256=${wipedIdentity.sha256} digest-source=${wipedIdentity.digestSource}`
            + (restoreWaiver ? ` waiver-owner=${restoreWaiver.owner} owner-waived-restore=true waiver-reason=${restoreWaiver.waiverReason}` : ''));
          console.error(`res device: fresh-container approved-card=${freshCard} wiped-identity=${JSON.stringify(wipedIdentity)}`
            + (restoreWaiver ? ` restore-waiver=${JSON.stringify(restoreWaiver)}` : ''));
        }
        await removeVerified(previous, app, { preserveLoan: !!replacement, ...(freshCard && { card: freshCard }) });
        if (replacement?.reclaim) replacement.row.reclaim.removedBorrower = true;
      }
      if (stale && (JSON.stringify(registryRow(opts.bundle)) !== JSON.stringify(stale) || await device.installed(opts.bundle, { fresh: true }))) {
        fail('APP_GUARD_REFUSED', 'empty slot or registration changed before install');
      }
      if (finishInstalledReclaim) {
        logAccountAction('finish-installed-reclaim', opts.bundle, opts['approved-card'], ` sha256=${sha256}`);
      } else {
        cache.drop(opts.bundle, true);
        if (!device.ios) cache.remember({ ...candidate, sha256 });
        if (opts['approved-card']) {
          const mode = replacement ? ` replacement=${replacement.reclaimFor ? 'reclaim' : replacement.restoreFor ? 'restore' : 'replace'}` : '';
          logAccountAction('install', opts.bundle, opts['approved-card'], `${mode} sha256=${sha256}`);
        }
        const dvtBudget = dvt && Math.min(dvtInstallTotalMs, checkLease().deadline - Date.now() - cleanupMs);
        if (dvt && dvtBudget < 240_000) fail('LEASE_TOO_SHORT', 'remaining lease no longer covers DVT install and reconciliation');
        if (device.ios && profile.inPlaceOnlyApps?.includes(opts.bundle) && !replacement?.reclaimFor
          && (replacement?.loan.phase === 'pending' || replacement?.restoreFor || registration?.returnedLoan && !previous)) {
          // A timeout can leave the same name/version and container visible.
          // These slots can feed cancel-replacement or borrow-installed.
          // Owner reclaim keeps its prepared row intact until readback commits.
          const tracked = replacement?.row ?? registration;
          const { bundle: _bundle, ...expected } = tracked;
          const iosInstallPending = new Date().toISOString();
          const mark = row => {
            delete row.installProof;
            delete row.unattendedInstallProof;
            row.iosInstallPending = iosInstallPending;
          };
          await updateDeviceApp(opts.bundle, expected, mark);
          mark(tracked);
        }
        const progress = dvt && dvtInstallProgress(path.basename(opts.artifact));
        const installOptions = { timeout: 240_000, operation: true };
        let result;
        if (freshApk) ({ result, packageUsers } = await installS21FreshApk(opts, candidate, registration, installOptions));
        else result = !device.ios ? await device.adb(['install', '-r', ...(pregrant ? ['-g', '--user', '0'] : []), opts.artifact], installOptions)
          : dvt ? await invoke('pymobiledevice3', ['apps', 'install', '--udid', lease.target, opts.artifact],
            { timeout: dvtBudget || 240_000, progress: progress || undefined, operation: true,
              env: { TTY_COMPATIBLE: '1', TTY_INTERACTIVE: '1', PYTHONUNBUFFERED: '1', COLUMNS: '360', NO_COLOR: '1' } })
            : await device.devicectl(['install', 'app', '--device', lease.target, '--timeout', '225', installPath],
              { timeout: 240_000, stagger: true, contention: true, operation: true });
        if (dvt && result.timedOut) return reconcileDvtInstallTimeout(opts, app, candidate, result, progress);
        const output = await requireInstallResult(result, 'in-place install', installSpace);
        if (!device.ios && !/^Success\s*$/m.test(output)) fail('INSTALL_UNVERIFIED', 'ADB returned no install success');
        if (dvt && !/Installation succeed/i.test(output + '\n' + result.stderr.toString())) {
          fail('INSTALL_UNVERIFIED', 'legacy installer returned no installation receipt');
        }
      }
      const actual = await withInspectionReceipt('after-install', () => device.installed(opts.bundle, { fresh: true, includeInspection: true,
        knownApks: device.ios ? [] : [{ ...candidate, sha256 }] }));
      if (!actual || actual.bundle !== candidate.bundle || actual.name !== candidate.name || actual.version !== candidate.version
        || !device.ios && (actual.signers.join() !== candidate.signers.join() || actual.sha256 !== sha256 || (freshApk || original) && actual.split)) {
        fail('INSTALL_UNVERIFIED', 'installed app does not match the pinned artifact; later steps cancelled');
      }
      const permissions = pregrant && await androidRuntimeGrants(actual.bundle, async args => {
        const result = await device.shellResult(args, { operation: args[1] === 'grant' || args[2] === 'set' });
        return androidCommandRejected(result) ? null : result.stdout.toString();
      });
      const ipaArtifact = device.ios && path.extname(opts.artifact) === '.ipa' ? opts.artifact : undefined;
      const registeredName = registeredAlias ? registration.name : actual.name;
      const receipt = { device: id, host: profile.host, bundle: actual.bundle, name: actual.name, ...timestamp(),
        ...(registeredAlias && { registeredName }),
        ...(ipaArtifact && { artifact: ipaArtifact }),
        ...(device.ios && { installSpace }),
        ...(artifactEquivalence && { artifactEquivalence }),
        version: actual.version, sha256, ...(permissions && { permissions }), ...(previous && { freshContainer: true, previousVersion: app.version }),
        ...(wipedIdentity && { wipedIdentity }),
        ...(restoreWaiver && { restoreWaiver }),
        ...(stale && { replacedStaleRow: { project: stale.project, name: stale.name, version: stale.version } }), signers: candidate.signers ?? [], observedAt: new Date().toISOString(),
        ...(!device.ios && { inspection: actual.inspection }),
        ...(packageUsers && { androidUser: 0, packageUsers }),
        ...(opts['approved-card'] && { approvedCard: opts['approved-card'] }) };
      const recipient = replacement?.reclaimFor ?? replacement?.restoreFor ?? context.project;
      const recipientTask = replacement?.restoreFor ? replacement.loan.task : context.task;
      if (replacement) {
        receipt.replacement = { previousProject: replacement.row.project,
          previousName: replacement.reclaimFor ? replacement.row.name : app.name,
          previousVersion: replacement.reclaimFor ? replacement.row.version : app.version, project: recipient, task: recipientTask,
          approvedBy: replacement.loan.approvedBy };
        if (replacement.reclaimFor && !Object.hasOwn(replacement.loan, 'original')) {
          receipt.replacement.originalNote = legacyOriginalNote;
          receipt.replacement.originalVersionFloor = replacement.reclaim.originalVersionFloor ?? null;
        }
      }
      const claim = ['device-app', 'claim', '--device', id, '--bundle', actual.bundle, '--project', recipient,
        '--name', actual.name, '--version', actual.version, '--task', recipientTask, '--by', context.by];
      if (replacement) {
        if (replacement.restoreFor && pendingSelf(replacement.row)) {
          await finishReplacement(process.execPath, [path.join(here, 'res/device-apps.mjs'), 'restore-pending-self', root,
            id, actual.bundle, JSON.stringify(replacement.row), actual.name, actual.version], receipt);
        } else {
          await finishReplacement(res, [...claim, '--finish-replacement', JSON.stringify({
            expected: replacement.row, previousName: receipt.replacement.previousName, reclaiming: !!replacement.reclaimFor,
            approvedCard: opts['approved-card'], sha256, artifact: ipaArtifact, swapping: !!replacement.swap,
            ...(!device.ios && { apkSigners: candidate.signers }),
            original: original ?? { name: app?.name ?? replacement.row.name, version: app?.version ?? replacement.row.version, ...(!device.ios && { sha256: app?.sha256, signers: app?.signers }) },
          })], receipt);
        }
        const row = registryRow(actual.bundle);
        const active = !replacement.restoreFor && !replacement.reclaimFor;
        if (row?.project !== recipient || row.task !== recipientTask || row.name !== actual.name
          || row.version !== actual.version || row.replacement?.phase !== (active ? 'active' : undefined)
          || active && (ipaArtifact || replacement.swap) && (row.replacement.sha256 !== sha256 || row.replacement.artifact !== ipaArtifact)) {
          fail('INSTALL_UNVERIFIED', 'replacement registry readback failed', receipt);
        }
      } else {
        checkLease();
        if (freshApk) {
          const { bundle, name, version } = actual;
          const { bundle: _bundle, ...expected } = registration ?? {};
          await updateDeviceApp(bundle, registration ? expected : undefined, (_, rows) => {
            rows[bundle] = { project: recipient, task: recipientTask, name, version, at: Math.floor(Date.now() / 1000),
              s21FreshInstall: { cardId: opts['approved-card'], sha256 } };
          });
          logDeviceAppVersion(root, id, bundle, context.project, version);
        } else if (registeredAlias) {
          const { bundle, ...expected } = registration;
          await updateDeviceApp(bundle, previous ? undefined : expected, (row, rows) => {
            rows[bundle] = { ...(stale && row.urlSchemes && { urlSchemes: row.urlSchemes }),
              project: recipient, task: recipientTask, name: registeredName, observedName: actual.name,
              version: actual.version, at: Math.floor(Date.now() / 1000) };
          });
          logDeviceAppVersion(root, id, bundle, context.project, actual.version);
        } else if (stale) {
          const { bundle, ...expected } = stale;
          await updateDeviceApp(bundle, expected, row => {
            delete row.installProof;
            delete row.iosInstallPending;
            delete row.returnedLoan;
            Object.assign(row, { task: context.task, name: actual.name, version: actual.version, at: Math.floor(Date.now() / 1000) });
          });
          logDeviceAppVersion(root, id, bundle, context.project, actual.version);
        } else runLocal(res, claim);
        const registered = registryRow(actual.bundle);
        if (registered?.project !== recipient || registered.name !== registeredName || registered.version !== actual.version
          || registeredAlias && (registered.task !== recipientTask || registered.observedName !== actual.name)
          || freshApk && (registered.task !== recipientTask || registered.s21FreshInstall?.cardId !== opts['approved-card']
            || registered.s21FreshInstall?.sha256 !== sha256)) {
          fail('INSTALL_UNVERIFIED', 'installed app registration readback failed', receipt);
        }
      }
      const identity = device.ios && iosInstallIdentity(actual);
      const cleanupCapable = !replacement && !actual.split && await cleanupPackage(opts.artifact, actual.bundle, sha256);
      const appSha256 = artifactEquivalence?.find(match => match.source === 'verified-ipa' && match.ipaSha256 === sha256)?.appSha256;
      if (device.ios && (opts['approved-card'] || opts['unattended-proof'])) {
        const proof = { schema: 1, sha256, cardId: opts['approved-card'] ?? 'unattended-branch', project: recipient, task: recipientTask,
          ...(appSha256 && { appSha256 }),
          identity: installedProofIdentity(actual, await device.signingIdentity(actual)), observedAt: receipt.observedAt };
        if (!matchesInstallProof(proof, proof.identity)) fail('INSTALL_UNVERIFIED', 'installed signing/container identity could not be bound', receipt);
        const { bundle, ...expected } = registryRow(actual.bundle) ?? {};
        if (expected.project !== recipient || expected.task !== recipientTask || expected.name !== registeredName
          || expected.version !== actual.version || registeredAlias && expected.observedName !== actual.name) {
          fail('INSTALL_UNVERIFIED', 'registry changed before install proof binding', receipt);
        }
        const proofField = opts['unattended-proof'] ? 'unattendedInstallProof' : 'installProof';
        try { await updateDeviceApp(actual.bundle, expected, current => { current[proofField] = proof; }); }
        catch (error) { fail('INSTALL_UNVERIFIED', `install proof binding failed: ${error.message}`, receipt); }
        if (JSON.stringify(registryRow(actual.bundle)?.[proofField]) !== JSON.stringify(proof)) fail('INSTALL_UNVERIFIED', 'install proof registry readback failed', receipt);
        receipt.installProof = proof;
      }
      if (identity) cache.put(actual.bundle, identity, { ...actual, sha256, ...(appSha256 && { appSha256 }),
        developerSigned: candidate.developerSigned, ...(cleanupCapable && { cleanupCapable }) });
      if (!device.ios && cleanupCapable) cache.remember({ ...actual, sha256, cleanupCapable });
      if (opts.receipt) writeNew(opts.receipt, json(receipt));
      return receipt;
    }),
    'anr-trace': async opts => {
      if (!s21FreshSlot(opts.bundle) || !registryRow(opts.bundle)?.s21FreshInstall || !opts['since-receipt']) {
        fail('USAGE', 'anr-trace requires a card-pinned S21 install and --since-receipt');
      }
      taskOutputAvailable(opts.out);
      const app = await owned(opts, 'anr-trace');
      const run = readJson(opts['since-receipt']);
      const elapsed = Number(await androidClock()) - Number(run.since);
      if (run.device !== id || run.bundle !== app.bundle || !projectView().same(run.project, context.project)
        || run.task !== context.task || run.leaseStart !== lease.start || run.card !== opts['approved-card']
        || run.installedVersion !== app.version || !Array.isArray(run.pids) || run.pids.length !== 1 || !Number.isSafeInteger(run.pids[0])
        || !androidClockPattern.test(run.since ?? '') || !(elapsed >= 0 && elapsed <= 600)) {
        fail('LOG_WINDOW_UNVERIFIED', 'use a fresh S21 launch or open-url receipt from this card and lease with one PID');
      }
      let body;
      try {
        body = await readAndroidAnrTrace(async (args, timeout) => {
          const result = await device.adb(args, { timeout, outputLimit: 4 * 1024 ** 2 + 1 });
          return { code: result.code, output: result.stdout };
        }, app.bundle, { pid: run.pids[0], local: run.local });
      } catch (error) {
        if (error.kind) throw error;
        fail('ANR_TRACE_UNAVAILABLE', error.message.replace(/\bDora /g, ''));
      }
      checkLease();
      writeNew(opts.out, masked(body) + '\n');
      return { bundle: app.bundle, pid: run.pids[0], approvedCard: opts['approved-card'], out: path.resolve(opts.out) };
    },
    logs: async opts => {
      if (opts.process) {
        if (!device.ios || opts.tag || opts['since-receipt']) fail('USAGE', '--process requires live iOS lifecycle logs');
        const out = uiOutput(opts.out, uiTaskDirectory(opts, context.task));
        const timeout = seconds(opts.seconds, 7200);
        const app = await withLogPreparation(() => owned(opts, 'logs'));
        checkLifecycleClaim(app);
        if (Date.now() + timeout >= checkLease().deadline) fail('USAGE', 'log duration must fit within the current device lease');
        const result = await device.iosSystemLog({ timeout, operation: true, leaseHelper: true, truncateLogs: true, outputLimit: iosSystemLogLimit,
          systemLog: { bundle: opts.bundle, processes: opts.process }, logGrep: opts.grep });
        if (!result.timedOut && result.code !== 0) fail(diagnose(result), 'iOS system log capture failed', { exitCode: result.code });
        checkLifecycleClaim(app);
        writeNew(out, result.stdout.toString() + (result.truncated ? '[TRUNCATED: iOS syslog output omitted by retention limits]\n' : ''));
        return { source: 'bundle-filtered iOS system syslog (live)', bundle: opts.bundle, processes: opts.process, out,
          ...(result.lastWatchdogThermal && { lastWatchdogThermal: result.lastWatchdogThermal }),
          ...(result.truncated && { truncated: true, outputLimitBytes: result.outputLimitBytes }) };
      }
      if (opts['task-dir']) fail('USAGE', '--task-dir on logs requires --process');
      const approvedAndroid = !device.ios && !!opts['approved-card'];
      if (approvedAndroid) taskOutputAvailable(opts.out);
      else outputAvailable(opts.out);
      if ((opts.tag || opts['since-receipt']) && !approvedAndroid) {
        fail('USAGE', '--tag and --since-receipt require the approved Android log path');
      }
      if (opts.tag && !/^[A-Za-z0-9_.-]{1,80}$/.test(opts.tag)) fail('USAGE', 'invalid exact logcat tag');
      // Both the lease deadline and the native output budget still bound the capture.
      const timeout = seconds(opts.seconds, 7200);
      if (Date.now() + timeout >= lease.deadline) fail('USAGE', 'log duration must fit within the current device lease');
      const { app, pid } = await withLogPreparation(async () => {
        const app = await owned(opts, 'logs');
        const [pid] = await device.pids(opts.bundle, app);
        if (!pid) fail('APP_NOT_RUNNING', 'launch the exact owned app before collecting logs');
        checkLaunchOnlyClaim(app);
        return { app, pid };
      });
      const capture = { timeout, operation: true, leaseHelper: true,
        ...(opts.grep && { logGrep: opts.grep, logFormat: device.ios ? 'ios' : 'android' }) };
      let source, result, receiptSince;
      if (device.ios) {
        source = 'PID-filtered syslog; use launch --out for stderr receipts';
        result = await device.iosLog(path.basename(app.url ?? app.name, '.app'), pid,
          { ...capture, truncateLogs: true, outputLimit: 32 * 1024 * 1024 });
      } else if (approvedAndroid) {
        source = 'PID-filtered Android run-window logcat';
        let since = await androidClock();
        if (opts['since-receipt']) {
          const run = readJson(opts['since-receipt']);
          const elapsed = Number(since) - Number(run.since);
          if (run.device !== id || run.bundle !== opts.bundle || !projectView().same(run.project, context.project)
            || run.task !== context.task || run.leaseStart !== lease.start || run.card !== opts['approved-card']
            || run.installedVersion !== app.version || !Array.isArray(run.pids) || !run.pids.includes(pid)
            || !androidClockPattern.test(run.since ?? '') || !(elapsed >= 0 && elapsed <= 600)) {
            fail('LOG_WINDOW_UNVERIFIED', 'use an open-url or fresh S21 launch receipt from this card, lease and app PID within ten minutes');
          }
          receiptSince = since = run.since;
        }
        const filters = opts.tag ? ['*:S', opts.tag + ':V'] : ['*:V'];
        const args = ['logcat', `--pid=${pid}`, '-T', since, '-v', 'threadtime',
          ...(receiptSince ? ['-v', 'epoch', '-v', 'usec'] : []), ...filters];
        result = await device.adb(['shell', args.map(shellQuote).join(' ')], capture);
      } else {
        source = 'PID-filtered logcat';
        result = await device.adb(['logcat', `--pid=${pid}`, '-T', '1', '-v', 'threadtime'], capture);
      }
      const logPlatform = device.ios ? 'ios' : 'android';
      const stdout = maskDeviceTestLog(result.stdout.toString(), logPlatform, pid, masked);
      const stderr = maskDeviceTestLog(result.stderr.toString(), logPlatform, undefined, masked);
      writeNew(opts.out, '[stdout]\n' + stdout + '\n[stderr]\n' + stderr + (result.truncated
        ? '\n[TRUNCATED: iOS syslog output omitted by retention limits]\n' : ''));
      if (!result.timedOut && result.code !== 0) fail(diagnose(result), `log capture failed (exit ${result.code ?? 'unknown'})`, {
        exitCode: result.code, stdoutTail: stdout.slice(-2048), stderrTail: stderr.slice(-2048),
      });
      const coverage = receiptSince && (androidLogCoversSince(result.stdout, receiptSince) ? 'VERIFIED' : UNKNOWN);
      return { source, pid, out: path.resolve(opts.out), ...(opts.grep && { grep: opts.grep.map(value => masked(value)) }),
        ...(result.truncated && { truncated: true, outputLimitBytes: result.outputLimitBytes }),
        ...(coverage && { coverage }), ...(coverage === UNKNOWN && {
          message: 'Log coverage is UNVERIFIED: no returned line establishes coverage at the receipt start time; older entries may have rolled out.',
        }) };
    },
    region: opts => readRegion(opts),
    netroute: async opts => {
      if (opts.clear && ios) fail('DEVICE_UNSUPPORTED', 'netroute --clear is Android-only');
      const before = await routes.probe();
      const result = opts.clear ? await routes.cleanup(before, routeSnapshot.read()) : before;
      return { device: id, observedAt: new Date().toISOString(), ...result, ...routeVerdict(result.fields) };
    },
    'safe-state': safe,
    'hand-back': async opts => {
      outputAvailable(opts.receipt);
      if (!opts['state-receipt']) fail('USAGE', 'hand-back requires --state-receipt from safe-state');
      const state = readJson(opts['state-receipt']);
      const age = Date.now() - Date.parse(state.observedAt);
      if (state.device !== id || state.host !== profile.host || !projectView().same(state.project, context.project)
        || state.task !== context.task || state.leaseStart !== lease.start || state.leaseGeneration !== lease.generation
        || !(age >= 0 && age <= 120_000)) {
        fail('BASELINE_UNVERIFIED', 'hand-back needs a fresh safe-state receipt from this lease');
      }
      let cleanup = UNKNOWN, issue;
      if (opts.bundle || opts.name) {
        try { cleanup = await stop(opts, await owned(opts, 'hand-back')); }
        catch (error) { issue = error; }
      }
      checkLease();
      let radioWarnings, radioObservation, radioPending;
      try { ({ warnings: radioWarnings, observation: radioObservation, pending: radioPending } = radioView(radios.state(), expectedRadios)); }
      catch { radioWarnings = [{ kind: 'RADIO_JOURNAL_UNVERIFIED', message: 'radio journal unavailable at return' }]; }
      const release = runLocal(res, ['return', id, '--by', context.by, '--note', 'device kit hand-back; see named state receipt'],
        { forwardStderr: true, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe', fds[0]] });
      const routeRow = release.split('\n').find(line => line.startsWith('netroute\t'));
      const netroute = routeRow ? JSON.parse(routeRow.slice('netroute\t'.length)) : { verdict: UNKNOWN };
      let final = UNKNOWN;
      try {
        const observed = JSON.parse(runLocal(res, ['holder', id, '--by', context.by]));
        if (observed.state === 'free') final = 'free';
        else if (observed.state === 'held' && observed.mine === 'no') final = 'returned; another holder acquired the device';
      } catch { /* Preserve unverified lease readback in the receipt. */ }
      const receipt = { ...state, ...timestamp(), stateObservedAt: state.observedAt, returnedAt: new Date().toISOString(),
        lease: final, cleanup, netroute, radioObservation, radioWarnings, radioPending, ...(issue && { cleanupError: issue.message }) };
      writeNew(opts.receipt, json(receipt));
      if (issue || final === UNKNOWN) fail('HANDBACK_UNVERIFIED', 'lease returned; cleanup or lease readback unverified', receipt);
      return receipt;
    },
    volume: async opts => {
      if (!device.ios) return device.volume(opts.set === undefined ? undefined : Number(opts.set));
      if (opts.set !== undefined) {
        const percent = Number(opts.set);
        if (!/^\d{1,3}$/.test(opts.set) || percent > 100) fail('USAGE', 'iOS requested volume must be 0–100 percent');
        human(`如本轮测试确需修改音量，请在 ${id} 用控制中心将媒体音量调到 ${percent}%，然后回复以便读回确认。`,
          { status: 'REMOTE_VOLUME_WRITE_UNSUPPORTED' });
      }
      const field = stateValue('volume', observed(opts.observe).fields?.volume);
      if (field !== UNKNOWN) return { value: field, unit: 'percent', source: 'runner readback' };
      if (opts['app-receipt']) {
        const file = opts['app-receipt'];
        if (!fs.statSync(file).isFile() || fs.statSync(file).size > 24 * 1024 * 1024) fail('EVIDENCE_PATH', 'expected a named app receipt');
        const matches = [...fs.readFileSync(file, 'utf8').matchAll(/\boutputVolume=(0(?:\.\d+)?|1(?:\.0+)?)\b/g)];
        if (matches.length) return { value: Number(matches.at(-1)[1]), unit: 'fraction', source: 'named test-app receipt' };
      }
      return { value: UNKNOWN, status: 'REMOTE_VOLUME_READ_UNSUPPORTED', source: profile.volume };
    },
  };
  const guarded = Object.fromEntries(Object.entries(actions).map(([action, run]) => [action, async (opts, deferRunnerCleanup = false) => {
    executedAt = firstDispatch = undefined;
    let failed, result, receiptFd;
    try {
      if (['screenshot', 'ui-dump'].includes(action)) {
        const hasWdaFlag = opts.wda || wdaOptions.some(name => opts[name] !== undefined);
        if (hasWdaFlag && !device.ios) fail('USAGE', 'WDA flags apply only to iOS');
        if (opts.wda && opts['wda-session'] !== undefined) fail('USAGE', 'choose --wda or --wda-session for screenshot, not both');
        if ((opts['wda-session'] !== undefined || action === 'ui-dump' && hasWdaFlag)
          && !namePattern.test(opts['wda-session'] ?? '')) fail('USAGE', 'WDA capture requires a valid --wda-session');
      }
      if (!device.ios && ['tap', 'text', 'keyevent'].includes(action)) {
        const unsupported = wdaOptions.find(name => opts[name] !== undefined);
        if (unsupported) fail('USAGE', `--${unsupported} applies only to iOS`);
        if (opts.out) {
          (opts['approved-card'] ? taskOutputAvailable : outputAvailable)(opts.out);
          // Reserve before sending input, not after an irreversible tap or key.
          receiptFd = fs.openSync(path.resolve(opts.out), 'wx', 0o600);
        }
      } else if (device.ios && action === 'text' && opts.out) {
        fail('USAGE', '--out on text applies only to Android');
      }
      if (!['uninstall', 'install', 'reclaim-run', 'run-test'].includes(action) && !screenOff(action, opts)
        && !opts.name && bundlePattern.test(opts.bundle ?? '')) {
        const registered = registryRow(opts.bundle)?.name;
        opts.name = profile.appRegistryNameAliases?.[opts.bundle]?.[registered] ?? registered;
      }
      const output = await run(opts);
      result = { ...timestamp(), ...output };
      if (receiptFd !== undefined) fs.writeFileSync(receiptFd, json(result));
    } catch (error) {
      failed = error;
      if (action === 'wda-status') {
        const phase = wdaPhase(error.details?.stage);
        if (phase || runnerBackend) error.details = { ...error.details, ...(phase && { phase }),
          ...(runnerBackend && { wdaSessionBound: true, bindingReadiness: runnerBackend.bindingReadiness }) };
      }
      if (executedAt) error.details = { ...error.details, ...timestamp() };
      if (receiptFd !== undefined && !result) fs.writeFileSync(receiptFd, json(failureReceipt(error)));
      throw error;
    } finally {
      if (receiptFd !== undefined) fs.closeSync(receiptFd);
      if (!deferRunnerCleanup || !runnerBackend) {
        const close = closeRunner, backend = runnerBackend;
        closeRunner = runnerBackend = reusableSession = undefined;
        const recordRunner = runner => {
          if (failed?.details?.abandonedRead) failed.details = { ...failed.details, abandonedRead: { ...failed.details.abandonedRead, ...runner } };
        };
        // A runner that was already up is not ours to stop, so say it is still there.
        if (backend && !close?.startedRunner) recordRunner({ runner: 'STILL_RUNNING', runnerPid: backend.boundPid });
        if (close) {
          try {
            const cleanup = await close();
            // close() returns only after a fresh PID read shows the runner is gone.
            if (close.startedRunner) recordRunner({ runner: 'STOPPED' });
            if (cleanup && failed) failed.details = { ...failed.details, runnerCleanup: 'PASS', runnerCleanupReadback: cleanup };
            else if (cleanup && result) result.runnerCleanupReadback = cleanup;
          } catch (error) {
            if (failed) failed.details = { ...failed.details, runnerCleanup: error.details?.runnerCleanup ?? error.kind ?? UNKNOWN,
              runnerCleanupIssue: issueView(error, 'runner-cleanup') };
            else if (error.kind === 'IOS_WDA_CLEANUP_UNVERIFIED') {
              fail(error.kind, error.message, { ...(result?.tapped !== undefined && { tapped: result.tapped }),
                ...(result?.alerts && { handled: result.alerts }) });
            } else if (['launch', 'verify-developer', 'tap', 'run-test'].includes(action)) {
              result.runnerCleanupWarning = error.kind ?? UNKNOWN;
              result.runnerCleanupIssue = issueView(error, 'runner-cleanup');
            } else {
              if (action === 'wda-status' && result?.sessionBound) {
                const { status, sessionBound, foreground, tapped, readiness, bindingReadiness, recovery } = result;
                error.details = { phase: 'runner-cleanup', ...error.details,
                  wdaResult: { status, sessionBound, foreground, tapped, readiness, bindingReadiness, recovery } };
              }
              throw error;
            }
          }
        }
      }
    }
    return result;
  }]));
  return { ...guarded, finishIdleFreePlan, validatePreparedCapture: dvtOutput };
}

function stateValue(field, value) {
  if (field === 'screen') return ['on', 'off-or-dozing', 'off'].includes(value) ? value : UNKNOWN;
  if (field === 'volume') return Number.isFinite(value) && value >= 0 && value <= 100 ? value : UNKNOWN;
  return typeof value === 'boolean' ? value : UNKNOWN;
}

async function netrouteLease(id, [phase, by, project, task]) {
  const profile = Object.hasOwn(profiles, id) && profiles[id];
  if (!profile?.transport || profile.policy === 'never') return;
  if (!['take', 'return'].includes(phase) || !by || !project || task === undefined) fail('USAGE', 'invalid netroute lease hook');
  const context = { by, project, task };
  const readLease = leaseReader(id, context, profile);
  const checkLease = options => readLease({ ...options, cleanup: phase === 'return' });
  const lease = checkLease();
  checkDeviceHost(lease);
  const snapshot = netrouteSnapshot(root, id, lease.generation);
  const probe = fds => networkRoutes(platform(profile, lease.target, transport(profile, checkLease, fds)), lease.target).probe();
  if (phase === 'take') {
    if (profile.platform === 'android') {
      requireResult(await transport(profile, checkLease, [])('adb', ['start-server'], { timeout: 2500 }), 'ADB server startup');
    }
    await lock('endpoint-' + id, checkLease, async (_label, fds) => {
      const result = await probe(fds);
      checkLease();
      snapshot.save(result.fields);
      console.error(`res: ${id}: netroute at take ${routeLine(routeVerdict(result.fields))}`);
    }, { label: 'netroute-take', immediate: true });
    return;
  }
  // res return holds the same endpoint flock through the actual release.
  const result = await probe([3]);
  checkLease();
  const baseline = routeBaseline(snapshot.read());
  const verdict = routeVerdict(result.fields, baseline);
  const remediation = verdict.verdict === 'NOT_CLEAN' && routeRemedy(id, context);
  console.log('netroute\t' + JSON.stringify({ ...result, ...verdict, baseline, ...(remediation && { remediation }) }));
  console.error(`res: ${id}: netroute at return ${routeLine(verdict)}${remediation ? `; run ${remediation}; restore any remaining settings to the take baseline and retry` : ''}`);
  if (remediation) process.exitCode = 7;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === 'logs-stream' && ['start', 'stop'].includes(argv[1])) argv.splice(0, 2, `logs-stream-${argv[1]}`);
  const [verb, id, ...args] = argv;
  if (verb === 'netroute-lease') return netrouteLease(id, args);
  if (!verb || verb === '--help' || id === '--help' || args.length === 1 && args[0] === '--help'
    && (id === 'dora-ios' || id === 'dora-android')) {
    console.log('res device VERB ID [options]');
    console.log('  Set RES_DEVICE_BY/PROJECT/TASK, use launcher identity, or pass --by/--project/--task.');
    console.log('  artifact-digest PATH (local artifact, no lease required)');
    for (const [action, names] of Object.entries(options)) console.log(`  ${action} ${names.map(name => '--' + name).join(' ')}`);
    console.log(doraUsage);
    console.log(doraIosUsage);
    console.log(leaseUsage);
    console.log(doraProjectUsage);
    console.log(doraRunTestUsage);
    console.log('res device dora-pool --count 1..10 --platform android|ios [--minutes 1..240] [--idc IDC | --prefer-idc IDC (iOS only)] | --release-all');
    console.log('res device dora-cleanup dora-android|dora-ios --prior /task/prior-receipt.json --by HOLDER --project PROJECT --task TASK');
    return;
  }
  if (verb === 'artifact-digest') {
    if (!id || args.length || id.startsWith('--')) fail('USAGE', 'artifact-digest requires exactly one local artifact path');
    console.log(await artifactDigest(path.resolve(id), (exe, args, options) => capture(...deviceInvocation(exe, args), options)));
    return;
  }
  if (verb === 'dora-pool') {
    const { doraPool } = await import('./res/dora-pool.mjs');
    const result = await doraPool([id, ...args].filter(value => value !== undefined), { root, lock, emit, leaseProfiles, profiles });
    emit(result);
    if (result.status !== 'PASS') process.exitCode = 1;
    return;
  }
  if (verb === 'run-test' && ['dora-android', 'dora-ios'].includes(id)) {
    const { doraRunTest } = await import('./res/dora-run-test.mjs');
    const result = await doraRunTest(id, args, { root, lock, emit, profile: leaseProfiles[id], profiles });
    emit(result);
    if (result.status !== 'PASS') process.exitCode = 1;
    return;
  }
  if (routesDoraIos(verb, id)) {
    if (verb === 'dora-lease' && root !== path.join(os.userInfo().homedir, '.claude/orchestrator/_shared')) {
      fail('DEVICE_FORBIDDEN', 'Dora iOS leases require the shared resource registry and board');
    }
    const result = await doraLeaseCli(verb, args, { profile: leaseProfiles[id], root, lock, emit });
    emit(result);
    if (result.status !== 'PASS') process.exitCode = 1;
    return;
  }
  if (verb === 'dora-run') {
    if (!['dora-android', 'dora-ios'].includes(id)) fail('DEVICE_FORBIDDEN', 'dora-run requires a transient Dora profile');
    // Ordinary device operations do not need the Dora transport or profile checks.
    const { doraCli } = id === 'dora-ios'
      ? { doraCli: (await import('./res/dora-ios.mjs')).doraIosCli }
      : await import('./res/dora-device.mjs');
    const result = await doraCli(args, { profile: leaseProfiles[id], root,
      lock: (name, check, action) => lock(name, check, action, { label: 'dora-run' }) });
    emit(result);
    if (result.status !== 'PASS') process.exitCode = 1;
    return;
  }
  if (id === 'dora-android' || /^dora-(?:lease|status|renew|release|reconcile|cleanup)$/.test(verb)) {
    if (id === 'dora-android' && verb === 'reboot') fail('DEVICE_UNSUPPORTED', 'reboot is not supported on Dora Android');
    if (id === 'dora-android' && verb === 'screenrecord') fail('DEVICE_UNSUPPORTED', 'screenrecord is not yet supported through the Dora lease transport; no recording was started');
    if (id !== 'dora-android') fail('DEVICE_FORBIDDEN', 'Dora project lease verbs require dora-android');
    const { doraProjectCli } = await import('./res/dora-project.mjs');
    const result = await doraProjectCli(verb, args, { root, lock, emit, profile: leaseProfiles[id], profiles });
    emit(result);
    if (result.status !== 'PASS') process.exitCode = 1;
    return;
  }
  const parsed = parse(verb, args, true);
  let { by = process.env.RES_DEVICE_BY, project = process.env.RES_DEVICE_PROJECT, task = process.env.RES_DEVICE_TASK, ...opts } = parsed;
  const legacyRoute = verb === 'netroute' && task === '';
  if ((!by || !project || !task && !legacyRoute) && (process.env.CODEX_WORKER_THREAD || process.env.CODEX_THREAD_ID || process.env.TRAECLI_THREAD_ID)) {
    const { resolveTalkbackIdentity } = await import('./lib/worker-talkback.mjs');
    const worker = resolveTalkbackIdentity({ account: process.env.CODEX_WORKER_ACCOUNT, thread: process.env.CODEX_WORKER_THREAD });
    by ??= worker.name;
    project ??= worker.project;
    task ??= worker.task;
  }
  if (![by, project, ...(legacyRoute ? [] : [task])].every(value => namePattern.test(value ?? ''))) {
    fail('USAGE', 'valid --by, --project and --task are required');
  }
  if (!Object.hasOwn(profiles, id)) fail('UNKNOWN_DEVICE', 'no profile for that registered resource');
  const profile = profiles[id];
  const { resolve } = projectView();
  for (const field of ['replace-approved-by', 'reclaim-for', 'restore-for', 'owner-attests-release']) {
    if (opts[field] !== undefined) opts[field] = resolve(opts[field]);
  }
  const context = { by, project: resolve(project), task };
  const oneShot = verb === 'run-test' || verb === 'reclaim-run';
  if (!oneShot) return operate(verb, id, opts, profile, context);
  if (!profile.transport || profile.policy === 'never' || profile.forbiddenProjects?.some(name => resolve(name) === context.project)) fail('DEVICE_FORBIDDEN', 'device not qualified for this run');
  if (!bundlePattern.test(opts.bundle ?? '') || !opts.artifact || !path.isAbsolute(opts.artifact)) fail('USAGE', 'one-shot requires --bundle and an absolute --artifact');
  if (opts.screenshot) outputAvailable(opts.screenshot);
  if (opts['region-check'] && !['iphone8', 'iphone11', 's21'].includes(id)) fail('DEVICE_UNSUPPORTED', 'region requires iphone8, iphone11 or s21');
  let taken = false, takenInstance, result, issue, returned = false, step = 'take';
  let interrupted;
  const interrupt = signal => { interrupted = signal; };
  process.on('SIGTERM', interrupt); process.on('SIGINT', interrupt);
  try {
    runLocal(res, ['take', id, '--by', by, '--project', context.project, '--task', task, '--for', verb,
      '--until', '+90m', '--pid', String(process.pid)], { env: { ...process.env, TAKE_FRESH_ONLY: '1' }, timeout: 150_000 });
    taken = true;
    step = 'lease-readback';
    const read = leaseReader(id, context, profile);
    const ownedLease = read();
    takenInstance = ownedLease.radioLeaseInstance;
    if (Number(ownedLease.pid) !== process.pid) fail('LEASE_REQUIRED', 'one-shot did not acquire its own lease');
    step = 'preflight';
    result = await operate(verb, id, opts, profile, context, access => {
      if (interrupted) fail('CANCELLED', `interrupted by ${interrupted}`);
      return read(access);
    });
  } catch (error) { issue = error; }
  finally {
    try {
      const holdPath = path.join(root, 'locks', id + '.d');
      const stat = () => fs.lstatSync(holdPath, { bigint: true, throwIfNoEntry: false });
      const current = stat();
      if (takenInstance && (!current || radioLeaseInstance(current) !== takenInstance)) fail('LEASE_CHANGED', 'one-shot lease was replaced before return');
      // Take can time out after publishing the hold; never return a different PID's lease.
      if (taken || current && JSON.parse(runLocal(res, ['holder', id, '--by', by])).mine === 'yes') {
        const hold = JSON.parse(runLocal(res, ['device-lease', id, by]));
        if (Number(hold.pid) === process.pid && projectView().same(hold.project, context.project) && hold.task === task) {
          taken = true;
          takenInstance ??= current && radioLeaseInstance(current);
          const beforeReturn = stat();
          if (!beforeReturn || radioLeaseInstance(beforeReturn) !== takenInstance) fail('LEASE_CHANGED', 'one-shot lease was replaced before return');
          runLocal(res, ['return', id, '--by', by]);
          const remaining = stat();
          returned = !remaining || radioLeaseInstance(remaining) !== takenInstance;
          if (!returned) fail('RETURN_UNVERIFIED', 'lease return readback unavailable');
        } else if (taken) fail('LEASE_CHANGED', 'one-shot no longer owns this lease');
      }
    } catch (error) {
      if (!issue) { issue = error; step = 'return'; }
      else issue.details = { ...issue.details, returnError: error.message };
    } finally { process.off('SIGTERM', interrupt); process.off('SIGINT', interrupt); }
  }
  const leaseResult = { ...(taken && { leasePid: process.pid }), leaseReturned: returned };
  if (issue) fail(issue.kind ?? 'STEP_FAILED', issue.message, { ...(result && { completed: result.completed }), step, ...issue.details, ...leaseResult });
  emit({ ...result, ...leaseResult });
}

function checkDeviceHost(lease) {
  const host = os.hostname();
  if (host === 'Bytedances-Mac-mini.local' && !(process.env.RES_DIR && lease.target.startsWith('FAKE'))) fail('HOST_UNAVAILABLE', 'invoke res device on the main-mini lease authority; it forwards commands to mini2');
  // The controller keeps lease and registry checks local. An alternate
  // hostname is allowed only for scratch fixture registries.
  const controllerHost = host === 'Bytedances-Mac-mini.local' ? 'mini2' : host === 'Bytedances-Mac-mini-main.local' ? 'main-mini' : 'unqualified';
  if (controllerHost === 'unqualified' && !(process.env.RES_DIR && lease.target.startsWith('FAKE'))) {
    fail('HOST_UNAVAILABLE', 'device operations require a registered host');
  }
}

async function operate(verb, id, opts, profile, context, leased) {
  // Yielding holders may still perform the exact baseline cleanup and return.
  let cleanup = verb === 'hand-back' || verb === 'wda-cleanup' || verb === 'terminate' && opts['yield-cleanup'] || verb === 'safe-state' && Boolean(opts.restore || opts['manual-readback'])
    || verb === 'install' && Boolean(opts['restore-for']) || verb === 'netroute' && Boolean(opts.clear)
    || profile.platform === 'android' && screenOff(verb, opts);
  const readLease = leased ?? leaseReader(id, context, profile);
  const checkLease = options => readLease({ ...options, cleanup });
  // play-file removes its own files even after a waiting holder asks for the phone.
  checkLease.beginCleanup = () => { cleanup = true; };
  const lease = checkLease();
  if (!profile.transport) fail('DEVICE_UNQUALIFIED', `${id} has no qualified device backend`);
  checkDeviceHost(lease);
  const steps = verb === 'run' ? readJson(opts.plan) : null;
  let plan;
  if (verb === 'run') {
    if (!Array.isArray(steps) || !steps.length || steps.length > 30) fail('USAGE', 'plan must be a non-empty array of up to 30 steps');
    const warnings = new Set();
    plan = steps.map(step => {
      if (!Array.isArray(step) || !step.every(value => typeof value === 'string') || ['run', 'hand-back', 'run-test', 'reclaim-run'].includes(step[0])) fail('USAGE', 'invalid plan step');
      return [step[0], parse(step[0], step.slice(1), false, warning => warnings.add(warning))];
    });
    for (const warning of warnings) console.error(warning);
  }
  const idleFree = (plan ?? [[verb, opts]]).some(([, params]) => params['wda-idle-free']);
  if (idleFree) {
    const [first, launchOpts] = plan?.[0] ?? [];
    const launchFlags = ['bundle', 'name', 'approved-card', 'wda-idle-free', 'no-auto-alerts', 'wda-bundle', 'wda-name'];
    const scopedFlags = ['bundle', 'name', 'approved-card'];
    const allowed = {
      tap: [...scopedFlags, 'x', 'y', 'target', 'no-auto-alerts', 'out'],
      screenshot: [...scopedFlags, 'dvt', 'out', 'no-input', 'task-dir'],
      'wda-status': ['bundle', 'calibrate'],
      terminate: scopedFlags,
    };
    const stepsValid = plan?.slice(1).every(([action, params], index, rest) =>
      Object.hasOwn(allowed, action) && Object.keys(params).every(flag => allowed[action].includes(flag))
      && params.bundle === launchOpts.bundle
      && (action !== 'tap' || params['no-auto-alerts'] && (params.target?.startsWith('point:') || params.x !== undefined && params.y !== undefined))
      && (action !== 'wda-status' || params.calibrate)
      && (action !== 'screenshot' || params.dvt && params['no-input'])
      && (action !== 'terminate' || index === rest.length - 1));
    if (!profile.wda?.nativeDisplayScale || first !== 'launch' || !launchOpts?.['wda-idle-free'] || !launchOpts['no-auto-alerts']
      || !Object.keys(launchOpts).every(flag => launchFlags.includes(flag)) || !stepsValid) {
      fail('USAGE', '--wda-idle-free requires an iPhone 11 run plan: cold launch with --no-auto-alerts first, then same-app calibration, passive DVT screenshots or coordinate taps with --no-auto-alerts, optionally ending in terminate');
    }
  }
  const preparedRun = plan?.some(([, params]) => params['require-prepared-runner']);
  const rawRun = plan?.some(([action, params]) => action === 'tap' && params['prepared-raw']);
  if (verb === 'tap' && opts['prepared-raw'] || rawRun && !preparedRun) {
    fail('USAGE', '--prepared-raw tap requires a strict prepared WDA run plan');
  }
  if (preparedRun) {
    const [[first, calibration], [next, tap] = [], [last, capture] = []] = plan;
    const flags = (opts, allowed) => Object.keys(opts).every(key => allowed.includes(key));
    const raw = rawRun && rawTapTarget(tap?.target);
    if (idleFree || !profile.wda?.nativeDisplayScale || plan.length !== 3 || first !== 'wda-status'
      || !calibration.calibrate || !calibration['require-prepared-runner'] || !bundlePattern.test(calibration['wda-bundle'] ?? '')
      || !flags(calibration, ['bundle', 'calibrate', 'wda-bundle', 'require-prepared-runner'])
      || next !== 'tap' || tap.bundle !== calibration.bundle || !tap['no-auto-alerts']
      || (rawRun ? !raw || !tap['prepared-raw'] || id !== 'iphone11' || calibration['wda-bundle'] !== scopedRunnerBundle
        : !pointTarget.test(tap.target ?? '') && !/^(?:text|desc|id):.+$/.test(tap.target ?? ''))
      || !flags(tap, ['bundle', 'name', 'target', 'no-auto-alerts', 'prepared-raw'])
      || last !== 'screenshot' || capture.bundle !== calibration.bundle || !capture.dvt || !capture['no-input'] || !capture.out
      || !flags(capture, ['bundle', 'name', 'dvt', 'no-input', 'out', 'task-dir'])) {
      fail('USAGE', 'a prepared WDA plan requires same-app strict calibration, one tap with no auto alerts, then a passive DVT screenshot; --prepared-raw requires the iPhone 11 candidate and point:X,Y or ocr:LABEL');
    }
    if (raw) calibration[preparedRawTarget] = tap[preparedRawTarget] = raw;
    tap[foregroundCalibration] = true;
    tap['require-prepared-runner'] = true;
    capture[foregroundCalibration] = true;
    capture['require-prepared-runner'] = true;
  }
  if (plan?.some(([action, params]) => action === 'screenshot' && params.dvt && params['no-input'] && !params['task-dir'])) {
    const dir = planEvidenceDirectory(opts.plan, context.task);
    if (dir) for (const [action, params] of plan) {
      if (action === 'screenshot' && params.dvt && params['no-input'] && !params['task-dir']) params.planEvidenceDirectory = dir;
    }
  }
  const manualOnly = (plan ?? [[verb, opts]]).every(([action, params]) => action === 'safe-state' && params['manual-readback']);
  if (profile.platform === 'android' && !manualOnly) {
    // ADB may fork a persistent server. Start it before opening any lock
    // descriptors, using the same resolved tool and verified host transport.
    const start = await transport(profile, checkLease, [])('adb', ['start-server'], { timeout: 10_000 });
    if (verb !== 'netroute') requireResult(start, 'ADB server startup');
  }
  const endpoint = 'endpoint-' + id;
  const iosLogs = profile.platform === 'ios' && verb === 'logs' && !plan;
  const run = async (mode, setAction, fds) => {
    const native = transport(profile, checkLease, fds);
    let preparation;
    const withLogPreparation = iosLogs ? action => lock(endpoint, checkLease, async (_label, activeFds) => {
      // Inventory and PID proof use CoreDevice or DVT. Serialize them with
      // other active work, but pass only the endpoint and relay to syslog.
      preparation = transport(profile, checkLease, activeFds);
      try { return await action(); }
      finally { preparation = undefined; }
    }, { mode: 'mutation', label: 'logs-preflight' }) : undefined;
    const actions = controller(id, profile, context, lease, checkLease,
      (...args) => (preparation ?? native)(...args), mode === 'shared', fds, withLogPreparation);
    if (leased) return actions[verb](opts);
    if (!plan) {
      const result = await actions[verb](opts);
      emit(result);
      if (verb === 'netroute') {
        console.error(routeLine(result));
        if (opts.clear && (result.verdict !== 'CLEAN' || result.failed.length)) process.exitCode = 1;
      }
      return;
    }
    const completed = [];
    let failure, runnerCleanupReadback;
    const keepRunner = idleFree || preparedRun;
    const requireNoWaiters = (message, details) => {
      const holder = JSON.parse(runLocal(res, ['holder', id, '--by', context.by]));
      if (holder.mine !== 'yes' || holder.waiters !== 0 || holder['yield-requested'] === 'yes') fail('PREEMPTED', message, details);
    };
    try {
      if (rawRun) {
        requireNoWaiters('another holder is waiting; no tap sent', { tapped: false });
        actions.validatePreparedCapture(plan[2][1]);
      }
      for (const [action, arguments_] of plan) {
        try {
          checkLease();
          setAction(action);
          if (preparedRun && action === 'tap') requireNoWaiters('another holder is waiting; no tap sent', { tapped: false });
          if (rawRun && action === 'screenshot') {
            requireNoWaiters('another holder is waiting; no post-dispatch frame captured');
            arguments_[preparedCapturePid] = completed[0].result.pid;
          }
          const result = await actions[action](arguments_, keepRunner);
          if (action === 'netroute' && arguments_.clear && (result.verdict !== 'CLEAN' || result.failed.length)) {
            fail('NETROUTE_CLEAR_UNVERIFIED', routeLine(result), result);
          }
          completed.push({ action, result });
        } catch (error) {
          let cancelled = plan.length - completed.length - 1, postDispatchCapture;
          const pid = completed[0]?.result?.pid;
          if (preparedRun && action === 'tap' && error.kind === 'TAP_UNVERIFIED' && error.details?.tapped === UNKNOWN
            && error.details.stage === 'tap-dispatch' && error.details.endpoint === preparedTapEndpoint
            && Number.isSafeInteger(pid) && pid > 0) {
            // Preserve the ambiguous tap receipt. The only continuation is the
            // already validated passive capture, pinned to this plan's PID.
            try {
              checkLease();
              requireNoWaiters('another holder is waiting; no post-dispatch frame captured');
              setAction('screenshot');
              cancelled--;
              const capture = await actions.screenshot({ ...plan[2][1], [preparedCapturePid]: pid }, keepRunner);
              postDispatchCapture = { status: 'PASS', capture };
            } catch (captureError) {
              postDispatchCapture = { status: captureError.kind ?? UNKNOWN, reasonCode: captureError.details?.reasonCode };
            }
          }
          fail(error.kind ?? 'STEP_FAILED', error.message, { action, completed, cancelled,
            ...(error.details && { evidence: error.details }), ...(postDispatchCapture && { postDispatchCapture }) });
        }
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      if (keepRunner) {
        try {
          runnerCleanupReadback = await actions.finishIdleFreePlan();
          if (runnerCleanupReadback && failure?.details?.postDispatchCapture) {
            Object.assign(failure.details, { runnerCleanup: 'PASS', runnerCleanupReadback });
          }
        } catch (error) {
          if (!failure) fail(error.kind ?? 'WDA_UNAVAILABLE', 'managed plan runner cleanup was not verified', { ...error.details, completed });
          failure.details = { ...failure.details, runnerCleanup: error.details?.runnerCleanup ?? error.kind ?? UNKNOWN,
            runnerCleanupIssue: { status: error.kind ?? UNKNOWN, phase: error.details?.phase ?? 'runner-cleanup',
              reasonCode: error.details?.reasonCode, subject: error.details?.subject } };
        }
      }
    }
    emit({ completed, ...(keepRunner && { runnerCleanup: 'PASS', runnerCleanupReadback }) });
  };
  const execute = (mode, immediate = false) => lock(endpoint, checkLease, (setAction, endpointFds) => {
    // Syslog has its own USB service and permits just one live relay client.
    return iosLogs ? lock('ios-syslog-' + id, checkLease, (_label, fds) => run(mode, setAction, [...endpointFds, ...fds]), { label: 'logs' })
      : run(mode, setAction, endpointFds);
  }, { mode, label: verb, immediate });
  // Standalone UI actions need the active transport, not an idle endpoint.
  // Explicit ownership handoffs and whole plans still require exclusivity.
  const standaloneUi = Object.hasOwn(uiInteractionOptions, verb) || verb === 'ui-dump'
    || verb === 'alert' && !opts['transfer-approved-by'];
  let mode = 'exclusive';
  if (iosLogs) mode = 'passive';
  else if (profile.platform === 'ios' && !plan) {
    if (verb === 'wda-status' && opts['reuse-only']
      || ['screenshot', 'ui-dump', 'snapshot'].includes(verb) && opts['wda-session'] !== undefined && !opts.wda && !opts.wake) mode = 'shared';
    else if (standaloneUi || ['launch', 'screenshot', 'tap', 'text', 'wda-status'].includes(verb)
      || verb === 'terminate' && !opts['replace-approved-by'] && !opts['reclaim-for']) mode = 'mutation';
  }
  else if (profile.platform === 'android' && !plan) {
    if (['logs', 'screenrecord', 'record', 'perf'].includes(verb)) mode = 'passive';
    else if (['screenshot', 'dumpsys'].includes(verb)) mode = 'shared';
    // App mutations still perform all existing ownership and approval checks.
    // Lease/ownership handoffs and plans always take the full exclusive lock.
    else if (!cleanup && !opts['replace-approved-by'] && !opts['restore-for'] && !opts['reclaim-for']
      && (standaloneUi || ['open-url', 'launch', 'terminate', 'install', 'dismiss-debug-dialog', 'tap', 'text', 'keyevent'].includes(verb))) {
      mode = 'mutation';
    }
  }
  try { return await execute(mode); }
  catch (error) {
    if (mode !== 'shared' || verb !== 'screenshot' || error.kind !== 'EXCLUSIVE_REQUIRED') throw error;
    // Release the read lock before waiting for exclusivity. Recheck ownership
    // and readiness under the new lock before issuing any screen mutation.
    return execute('exclusive', true);
  }
}

main().catch(error => {
  console.error(error.message.startsWith('needs human:') ? error.message : `res device: ${error.message}`);
  emit(failureReceipt(error));
  process.exitCode = error.kind === 'NEEDS_HUMAN' ? 6 : error.kind === 'USAGE' ? 2 : error.kind === 'PREEMPTED' ? 75 : 1;
});
