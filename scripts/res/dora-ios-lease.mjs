import { iosPromptStop, noIosPrompt } from './dora-ios-ocr.mjs';
import fs from 'node:fs';
import { iosAlerts, iosPreGrants, watchIosAlerts } from './dora-ui.mjs';
import { maskLogText } from '../lib/nightly-audit.mjs';
import { taskDirectory } from './dora-lease-common.mjs';
import os from 'node:os';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { dora, DoraError, need, safeMessage, detail, findOccupied, matchGeneration, epoch } from './dora-common.mjs';
import { beginIosQuarantine, requireNoIosQuarantine, openIosQuarantine, foreignIosOccupation } from './dora-ios-quarantine.mjs';
import { doraDeviceLock, leaseIdentity, matchesLeaseIdentity, readDoraGrant, withLeaseOwner, writeNew } from './dora-lease-common.mjs';
import { bundlePattern, guardDoraIosApp } from './dora-ios-app.mjs';
import { checkBdc, edgeReadbackMs, edgeTimeoutFor, idPattern, installTimeoutFor, largeIpaBytes, maxInstallTimeout, runDoraIosLease, safeOutput, serialPattern, versionPattern, viewportTimeout } from './dora-ios.mjs';
import { cancelEdgeIos, doraAutoRenew, edgeTerminal, officialDora, readEdgeIos, submitEdgeIos } from './dora-official.mjs';
import { pinnedIpaUrl, preparePinnedIpa, readPinnedIpaReceipt } from './dora-ios-url.mjs';
import { expectedRegion, iosLaunchMarkers, iosRegionFallbacks, lastIosRegionLog, regionOptions, regionSummary } from './device-region.mjs';
import { snapshot } from './dora-journal.mjs';
import { idcInstallHistory, idcSelection, compareIdcSelection } from './dora-idc-health.mjs';
import { checkIosIdcOptions, forbiddenIosIdc, iosIdc, iosIdcHistory } from './dora-ios-idc.mjs';

export const leaseUsage = `res device dora-lease dora-ios --minutes 1..240 [--auto-renew-max-minutes N] --by HOLDER --project PROJECT --task TASK --ready /task/ready.json --receipt /task/release.json [--serial SERIAL] [--model MODEL] [--os VERSION] [--idc IDC | --prefer-idc IDC]
res device VERB dora-ios --session SESSION --by HOLDER --project PROJECT --task TASK [options]
  install --bundle BUNDLE --artifact /task/App.ipa --sha256 SHA256 [--approved-card LEGACY] [--diagnostic-log /task/BDC.log] [--url INTERNAL_IPA_URL --url-receipt /task/verified.json]
  install [--transport bdc-url|edge|edge-fallback] --bundle BUNDLE --artifact /task/App.ipa --sha256 SHA256 --url-file /task/ipa-url --url-receipt /task/verified.json
  dora-verify-url (without a session) --artifact /task/App.ipa --sha256 SHA256 --url-file /task/ipa-url --url-receipt /task/verified.json
  launch | terminate | get-current-app --bundle BUNDLE
  cert-info
  terminate --bundle BUNDLE --diagnostic true
  launch --bundle BUNDLE [--terminate-existing] [--env WEBVIEW_STDOUT_LOG=1] [--env OS_ACTIVITY_DT_MODE=1] [--out /task/launch.log --seconds 1..300]
  launch --bundle BUNDLE [--pre-grant camera,microphone,photos]
  launch --bundle BUNDLE --payload-url APP_DECLARED_CUSTOM_URL [--out /task/launch.log --seconds 1..300]
  launch/open-url capture may opt in to --allow-quiet-relay true; the resulting logs must still verify the launch PID.
  launch/open-url/alert --observe-seconds 1..300 watches later own-app prompts for the entire bounded window.
  launch | alert --bundle BUNDLE --alert-proof /task/prompt.json
  alert --bundle BUNDLE --accept [--alert-proof /task/prompt.json]
  alert --bundle BUNDLE --alert-proof /task/prompt.json --dismiss-apple-verification true
  tap --bundle BUNDLE --x-fraction 0.X --y-fraction 0.Y --alert-proof /task/prompt.json
  open-url --bundle BUNDLE --url APP_DECLARED_CUSTOM_URL [--terminate-existing | --cold-start true|diagnostic] [--fallback-url SAME_ROUTE_WITHOUT_QUERY] [--alert-proof /task/prompt.json] [--out /task/launch.log --seconds 1..300]
  logs --bundle BUNDLE --out /task/app.log [--seconds 1..300]
  region --bundle BUNDLE [--expect-region SG] [--out /task/region.json]
  Launch options require a compiled unattended marker or --approved-card CARD with the exact test pin; --out is app syslog, not stdout.
  screenshot --bundle BUNDLE --out /task/screen.png [--verify-viewport true]
  reboot | renew --minutes 1..240 | release`;
const unknown = 'UNVERIFIED';
const modelPattern = /^iPhone (?:[1-9]\d?)(?: (?:Plus|Pro|Pro Max|mini|Air|e))?$/;
const validModel = model => modelPattern.test(model ?? '') && model !== 'iPhone 15 Pro Max';
const validSha = sha => /^[a-f0-9]{64}$/.test(sha ?? '');
const json = data => JSON.stringify(data, null, 2) + '\n';
const unsupported = {
  record: 'Dora iOS recording is unsupported',
  screenrecord: 'Dora iOS recording is unsupported',
  'ui-dump': 'BDC has no verified bundle-bound iOS element tree',
};
const actionOptions = {
  install: ['bundle', 'artifact', 'sha256'],
  launch: ['bundle'], terminate: ['bundle'], 'get-current-app': ['bundle'], 'cert-info': [],
  'open-url': ['bundle', 'url'],
  logs: ['bundle', 'out'], region: ['bundle'],
  tap: ['bundle'], text: ['bundle', 'value'], swipe: ['bundle', 'from-x', 'from-y', 'to-x', 'to-y'], alert: ['bundle'],
  screenshot: ['bundle', 'out'], reboot: [], renew: ['minutes'], release: [],
};
const requiredOptions = {
  ...actionOptions,
  'dora-lease': [],
  'dora-cleanup': ['prior'],
  'dora-verify-url': ['artifact', 'sha256', 'url-file', 'url-receipt'],
};
const controllerVerbs = ['dora-lease', 'dora-cleanup', 'dora-verify-url'];
const duration = value => {
  need(/^(?:[1-9]\d?|1\d\d|2[0-3]\d|240)$/.test(value ?? ''), 'Dora iOS lease duration must be 1..240 minutes');
  return Number(value) * 60;
};
const validSession = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
// A task-scoped TMPDIR can exceed Darwin's sockaddr_un limit. Both ends
// use the short system temp path; the random directory and socket are private.
const socketDir = session => path.join(fs.realpathSync('/tmp'), `dios-${session}`);

const launchOptions = ['observe-seconds', 'ocr-only', 'alert-proof', 'terminate-existing', 'out', 'seconds', 'env', 'allow-quiet-relay', 'pre-grant'];
const launchEnv = new Set(['WEBVIEW_STDOUT_LOG=1', 'OS_ACTIVITY_DT_MODE=1']);
const regionExpectation = value => {
  try { return expectedRegion(value); } catch (error) { throw new DoraError(error.message); }
};
const logDuration = (value = '10') => {
  need(/^\d{1,3}$/.test(value) && Number(value) > 0 && Number(value) <= 300, 'logs require 1..300 seconds');
  return Number(value);
};
function launchSettings(opts, url) {
  const { env = [], out, seconds, 'terminate-existing': terminate } = opts;
  need(Array.isArray(env) && new Set(env).size === env.length && env.every(value => launchEnv.has(value)),
    'Dora iOS launch environment accepts WEBVIEW_STDOUT_LOG=1 and OS_ACTIVITY_DT_MODE=1 only, once each');
  need(!url || !env.length, 'BDC open-scheme cannot pass launch environment; use an env-only launch or a cold URL launch');
  need(terminate === undefined || terminate === 'true', 'invalid terminate-existing option');
  need(seconds === undefined || out, '--seconds requires --out for launch capture');
  need(opts['allow-quiet-relay'] === undefined || out && opts['allow-quiet-relay'] === 'true', '--allow-quiet-relay requires launch capture');
  const observeSeconds = opts['observe-seconds'] === undefined ? 0 : logDuration(opts['observe-seconds']);
  return { env, seconds: out ? logDuration(seconds) : 0, observeSeconds, terminate: terminate === 'true' };
}

export function checkInstallTransport({ transport, url, 'url-file': urlFile, 'url-receipt': proof }) {
  if (urlFile || transport !== undefined) {
    need([undefined, 'edge', 'bdc-url', 'edge-fallback'].includes(transport) && urlFile && proof && !url,
      'Dora install transport requires --url-file and --url-receipt, not --url');
  } else need(Boolean(url) === Boolean(proof), 'Dora URL install requires a pre-verified URL receipt');
}

function parse(verb, args, client = true) {
  const required = [...leaseIdentity, ...requiredOptions[verb], ...(client && !controllerVerbs.includes(verb) ? ['session'] : [])];
  const optional = ['approved-card', ...(verb === 'dora-lease' ? ['serial', 'model', 'os', 'idc', 'prefer-idc', 'minutes', 'auto-renew-max-minutes', 'ready', 'receipt', 'task-dir'] : verb === 'dora-cleanup' ? ['receipt', 'task-dir'] : verb === 'dora-verify-url' ? ['task-dir'] : verb === 'install' ? ['diagnostic-log', 'transport', 'url', 'url-file', 'url-receipt'] : verb === 'tap' ? ['x', 'y', 'element-id', 'element-text', 'element-desc', 'x-fraction', 'y-fraction', 'alert-proof', 'diagnostic'] : verb === 'swipe' ? ['duration-ms'] : verb === 'alert' ? ['accept', 'button', 'alert-proof', 'observe-only', 'dismiss-apple-verification', 'system-only', 'ocr-only', 'observe-seconds'] : verb === 'launch' ? [...launchOptions, 'payload-url'] : verb === 'open-url' ? [...launchOptions, 'fallback-url', 'cold-start'] : verb === 'terminate' ? ['diagnostic'] : verb === 'screenshot' ? ['verify-viewport', 'optional'] : verb === 'logs' ? ['seconds'] : verb === 'region' ? regionOptions : [])];
  const opts = Object.create(null);
  for (let i = 0; i < args.length;) {
    const flag = args[i++], name = typeof flag === 'string' && flag.startsWith('--') && flag.slice(2);
    need([...required, ...optional].includes(name) && (name === 'env' || !Object.hasOwn(opts, name)), leaseUsage);
    const next = args[i];
    const value = ['terminate-existing', 'accept'].includes(name) && (next === undefined || typeof next === 'string' && next.startsWith('--')) ? 'true' : args[i++];
    need(typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value), leaseUsage);
    if (name === 'env') (opts.env ??= []).push(value);
    else opts[name] = value;
  }
  if (['launch', 'open-url'].includes(verb)) {
    launchSettings(opts, opts.url ?? opts['payload-url']);
    iosPreGrants(opts['pre-grant']);
  }
  need(required.every(name => opts[name]) && leaseIdentity.every(name => idPattern.test(opts[name])) && opts.task !== '.' && opts.task !== '..', leaseUsage);
  if (opts.session) need(validSession(opts.session), leaseUsage);
  if (opts.minutes) duration(opts.minutes ?? '30');
  if (opts.bundle) need(bundlePattern.test(opts.bundle) && opts.bundle.length <= 255, 'invalid iOS bundle');
  if (verb === 'install') need(validSha(opts.sha256)
    && path.isAbsolute(opts.artifact), leaseUsage);
  if (verb === 'region') regionExpectation(opts['expect-region']);
  if (verb === 'install') {
    checkInstallTransport(opts);
    if (opts.url) pinnedIpaUrl(opts.url);
  }
  if (opts.serial) need(serialPattern.test(opts.serial), 'invalid Dora serial');
  if (opts.model) need(validModel(opts.model), 'Dora iOS requires a supported iPhone other than iPhone 15 Pro Max');
  if (opts.os) need(versionPattern.test(opts.os), 'Dora iOS requires a supported iOS version');
  checkIosIdcOptions(opts);
  return opts;
}

function taskMember(root, context, file, extension, supplied) {
  need(path.isAbsolute(file) && path.normalize(file) === file && file.endsWith(extension),
    'Dora iOS evidence needs a canonical path with the expected extension');
  const taskDir = root === path.join(os.homedir(), '.claude/orchestrator/_shared')
    ? taskDirectory(root, context, { supplied }) : path.join(root, 'tasks', context.task);
  const relative = path.relative(taskDir, file);
  need(relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative),
    'Dora iOS evidence must be written inside the current task directory');
}

function taskOutput(root, context, file, extension, supplied) {
  safeOutput(file, extension);
  taskMember(root, context, file, extension, supplied);
}

export async function approveInstall(root, project, { bundle, sha256, 'approved-card': cardId }) {
  // Local-phone protected bundle IDs are allowed on public Dora phones as
  // unattended/no-login test builds (rules 2026-12-10.1); absence before
  // install and journaled removal still apply. Apple bundles stay refused.
  need(!/^com\.apple(?:\.|$)/i.test(bundle), 'Apple iOS bundles are not eligible for transient installs');
  // Dora supplies server-side re-signing; legacy card arguments have no effect.
}

const rejected = record => ['RESIGN_FAILED', 'INSTALL_FAILED', 'COMMAND_FAILED'].includes(record.outcome);
const definiteRejection = ({ outcome, evidence }) => ['RESIGN_FAILED', 'INSTALL_FAILED'].includes(outcome)
  && Number.isInteger(evidence?.exitCode) && !evidence.inconsistent && !evidence.categories?.includes('timeout')
  && evidence.categories?.some(item => ['resign-failed', 'install-failed'].includes(item));

export function leaseActions(io, { root, serial, context, stop, assertRunning = () => {}, now = io.now ?? Date.now, taskDir,
  authorize = approveInstall, guard = guardDoraIosApp, submitEdge = submitEdgeIos, readEdge = readEdgeIos,
  cancelEdge = cancelEdgeIos, official = officialDora, pause = delay, assertCaptureClient = () => {} } = {}) {
  const { bdc, phone, gate, budget, renew, deadline, receipt, setCleanup } = io;
  const installHealth = idcInstallHistory(root, 'ios', now);
  const installed = new Map(), freshInstalls = new Set();
  let tapApp;
  const guardApp = app => guard(root, serial, { ...app, project: context.project });
  const reserve = () => 25_000 + installed.size * 110_000;
  const timeFor = (duration, extra = 0) => need(now() + reserve() + duration + extra < deadline(),
    'not enough verified lease time for the action and cleanup');
  let capturing = false;
  const captureCheck = () => {
    assertRunning();
    assertCaptureClient();
    if (now() + reserve() >= deadline()) {
      receipt.endReason = 'Dora iOS capture interrupted at the lease cleanup deadline';
      need(false, receipt.endReason);
    }
  };
  const observe = (action, cleanup = false, cap = 20_000) => {
    if (!cleanup && capturing) captureCheck();
    return phone(timeout => {
      if (!cleanup && capturing) captureCheck();
      return action(timeout);
    }, cleanup, cap);
  };
  const ownedApp = async bundle => {
    const app = installed.get(bundle);
    need(app?.verified && !rejected(app), 'bundle has no verified install from this lease');
    await authorize(root, context.project, { bundle, sha256: app.inputSha256, 'approved-card': app.card });
    await guardApp(app);
    return app;
  };
  const own = async (bundle, diagnostic = false) => {
    const app = await ownedApp(bundle);
    const observed = await observe(timeout => bdc.app(app, timeout));
    if (diagnostic) need(Object.entries(app.reported?.signer ?? {}).every(([field, value]) => observed.signer?.[field] === value),
      'BDC installed signer evidence changed since the verified install');
    tapApp = bundle;
    return app;
  };
  async function customLaunchProof(app, cardId) {
    need(app.verified && app.baselineAbsent && validSha(app.inputSha256), 'custom launch requires this lease’s verified test install');
    const sha256 = app.inputSha256;
    if (!cardId && app.unattendedMarker === 'TTK_UNATTENDED_TEST') return { source: 'compiled-unattended-marker', sha256 };
    need(idPattern.test(cardId ?? ''), 'custom launch requires the staged IPA unattended marker or an answered test-pinned --approved-card');
    await readDoraGrant(path.join(root, 'board'), { cardId, project: context.project, device: 'dora-ios', bundle: app.bundle, ios: true },
      { requireTestPin: true, installedSha256: sha256, transport: 'dora-resign' });
    return { source: 'installed-test-pin', sha256, card: cardId };
  }
  async function stopExisting(app, cardId) {
    const { bundle } = app;
    return observe(async timeout => {
      const running = await bdc.processExists(bundle, timeout);
      need(typeof running === 'boolean', 'owned process state unverified before terminate-existing');
      if (running) {
        await guardApp(app); await customLaunchProof(app, cardId); await gate();
        if (capturing) captureCheck();
        await bdc.terminate(bundle, budget(35_000));
      }
      return running;
    });
  }
  async function requireProcessAbsent(bundle, timeout) {
    need(await bdc.processExists(bundle, timeout) === false, 'owned process is not verified absent before cold launch');
    await gate();
  }
  function saveLogs(bundle, out, seconds, text) {
    taskOutput(root, context, out, '.log', taskDir);
    writeNew(out, text);
    return { bundle, out, source: 'BDC syslog filtered by the verified IPA executable name', seconds,
      level: 'provider-default', stdoutCaptured: false, bytes: Buffer.byteLength(text) };
  }
  function savePartialLogs(app, out, seconds, text) {
    text = text?.slice(0, text.lastIndexOf('\n') + 1);
    if (!text || Buffer.byteLength(text) > 24 * 1024 * 1024) {
      return { status: unknown, bytes: 0, reason: 'no bounded syslog records retained' };
    }
    try { return { ...saveLogs(app.bundle, out, seconds, text), status: 'PARTIAL' }; }
    catch { return { status: unknown, reason: 'partial syslog could not be published' }; }
  }
  async function collectLogs(app, out, seconds) {
    const { bundle } = app;
    let text, started = false, pid;
    capturing = true;
    try {
      await observe(timeout => bdc.app(app, timeout));
      const running = await observe(timeout => bdc.process(bundle, timeout));
      need(running, 'test app is not running');
      if (Number.isInteger(running) && running > 0) pid = running;
      await observe(async timeout => {
        started = true;
        text = await bdc.logs(app, seconds, timeout, { pid, assertRunning: captureCheck, onPartial: value => { text = value; } });
      }, false, seconds * 1000 + 10_000);
      const after = await observe(timeout => bdc.process(bundle, timeout));
      if (pid !== undefined && after !== pid) text = undefined;
      need(after && (pid === undefined || after === pid), 'test app stopped or changed PID during logs');
      return { ...saveLogs(bundle, out, seconds, text), ...(pid !== undefined && { pid }) };
    } catch (error) {
      if (started) error.captureEvidence = receipt.lastLogCapture = savePartialLogs(app, out, seconds, text);
      throw error;
    } finally { capturing = false; }
  }
  const launchRegions = new Map();
  const regionStream = (app, seconds, timeout) => bdc.startLogs(app, seconds, timeout, {
    liveRequired: false, assertRunning: captureCheck,
  });
  const regionProcess = (app) => observe(timeout => bdc.process(app.bundle, timeout), false, 5000);
  async function regionFromStream(app, pid, stream) {
    if (!Number.isInteger(pid) || pid <= 0) return;
    const marker = await stream.finish(pid, text => lastIosRegionLog(text, pid, 'bdc'));
    if (await regionProcess(app) === pid) return marker;
  }
  async function readLaunchRegion(app, stream, seconds) {
    const unknownCapture = { status: unknown, seconds };
    if (!stream) return unknownCapture;
    let pid, markers, status = 'VERIFIED';
    try {
      pid = await regionProcess(app);
      if (!Number.isInteger(pid) || pid <= 0) return unknownCapture;
      const select = text => iosLaunchMarkers(text, pid);
      try { markers = await stream.finish(pid, select); }
      catch {
        status = 'PARTIAL';
        markers = await stream.readPartial(pid, select);
      }
      if (await regionProcess(app) !== pid || !markers || !Object.keys(markers).length) return unknownCapture;
    } catch { return unknownCapture; }
    return { status, seconds, pid, markers };
  }
  async function withLaunchCapture(app, out, seconds, diagnostic, run, armQuiet = false, watchOptions = {}) {
    let watcher;
    const startWatch = () => {
      if (watchOptions.durationMs && !watcher) watcher = startPromptWatch(app, watchOptions.durationMs, watchOptions.proof, watchOptions.ocrOnly);
      return !!watcher;
    };
    const collectWatch = async result => {
      if (!watcher) return result;
      const watched = await watcher.done;
      const combined = { ...result, alerts: [...(result.alerts ?? []), ...watched.alerts], promptWatch: watched.promptWatch };
      if (combined.foreground === unknown) {
        const frontmost = await observe(async timeout => { try { return await bdc.foreground(app.bundle, timeout); } catch { return false; } });
        if (frontmost) { combined.foreground = true; combined.outcome = 'ACKNOWLEDGED'; }
        if (combined.coldStart && frontmost) combined.coldStart.finalForeground = true;
      }
      return combined;
    };
    if (!out) {
      capturing = !!watchOptions.durationMs;
      try { return await collectWatch(await run(() => {}, startWatch)); }
      finally { await watcher?.close(); capturing = false; }
    }
    const archiveFallback = { status: unknown, code: 'BDC_LOG_ARCHIVE_UNAVAILABLE' };
    const timing = { captureStartAt: null, dispatchAt: null };
    Object.assign(diagnostic, timing);
    let stream, text, pid, captureFailure;
    const unavailable = () => {
      captureFailure ??= timing.dispatchAt === null ? 'LOG_CAPTURE_NOT_READY' : 'LOG_CAPTURE_FAILED';
      diagnostic.captureFailure = captureFailure;
    };
    const partial = async () => {
      try { text ??= await stream?.readPartial?.(Number.isInteger(pid) ? pid : undefined); }
      catch { /* Optional scoped evidence cannot replace dispatch or lease errors. */ }
      return diagnostic.capture = { ...savePartialLogs(app, out, seconds, text), status: unknown,
        advisory: true, markers: unknown, code: captureFailure, archiveFallback,
        ...(stream?.diagnostics && { relay: stream.diagnostics }),
        ...(Number.isInteger(pid) && { candidatePid: pid }) };
    };
    capturing = true;
    try {
      await observe(async timeout => {
        try {
          stream = bdc.startLogs(app, seconds, timeout, { assertRunning: captureCheck, clock: now, armQuiet });
          const ready = await stream.ready;
          if (stream.diagnostics) diagnostic.relay = stream.diagnostics;
          if (typeof ready === 'string' && ready) diagnostic.captureStartAt = timing.captureStartAt = ready;
          else if (armQuiet && ready?.armedAt) diagnostic.captureArmedAt = timing.captureArmedAt = ready.armedAt;
          else unavailable();
        } catch { unavailable(); }
      }, false, seconds * 1000 + 60_000);
      // Dispatch still passes the original app and lease fences. A missing
      // syslog subscription only changes the evidence attached to the result.
      const result = await run(() => {
        captureCheck();
        if (!captureFailure) {
          try { if (!stream.startWindow()) unavailable(); } catch { unavailable(); }
        }
        const field = timing.dispatchAt === null ? 'dispatchAt' : 'fallbackDispatchAt';
        diagnostic[field] = timing[field] = new Date(now()).toISOString();
      }, startWatch);
      if (!captureFailure) {
        try {
          pid = await observe(timeout => bdc.process(app.bundle, timeout));
          if (!Number.isInteger(pid) || pid <= 0) unavailable();
          else {
            text = await stream.finish(pid);
            if (!text || await observe(timeout => bdc.process(app.bundle, timeout)) !== pid) unavailable();
          }
        } catch { unavailable(); }
        // Recheck ownership outside the advisory collector, including when a
        // failed BDC process probe concealed a lost registration or lease.
        captureCheck(); await gate();
        await observe(timeout => bdc.app(app, timeout));
      }
      if (captureFailure) return await collectWatch({ ...result, ...timing, capture: await partial() });
      diagnostic.capture = { ...saveLogs(app.bundle, out, seconds, text), status: 'VERIFIED', pid };
      return await collectWatch({ ...result, ...timing, capture: diagnostic.capture });
    } catch (error) {
      unavailable();
      error.captureEvidence = await partial();
      error.captureTiming ??= { ...timing, dispatched: timing.dispatchAt !== null };
      throw error;
    } finally {
      await watcher?.close();
      capturing = false;
      try { await stream?.close(); } catch { /* Capture cleanup is advisory. */ }
    }
  }
  const diagnosticLaunchFailure = (error, diagnostic) => {
    diagnostic.dispatchAcknowledged = false;
    error.launchDispatchAt = diagnostic.dispatchAt;
    if (error.bdcEvidence) diagnostic.bdc = error.bdcEvidence;
  };
  const foreground = (bundle, record) => observe(timeout => bdc.foreground(bundle, timeout, record));
  const verifiedScreens = new Map();
  const terminatedApps = new Map();
  const terminationAttempts = new Map();
  function completePng(png) {
    return Buffer.isBuffer(png) && png.length > 33 && png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      && png.subarray(-12).toString('hex') === '0000000049454e44ae426082';
  }
  function saveScreenshot(out, png) {
    need(completePng(png), 'BDC screenshot was not a complete PNG');
    assertRunning();
    writeNew(out, png);
    return { path: out, sha256: createHash('sha256').update(png).digest('hex'), bytes: png.length };
  }
  function alertPaths(proof, index = 0) {
    const base = proof.endsWith('.json') ? proof.slice(0, -5) : proof;
    const paths = index ? { proof: `${base}-${index + 1}.json`, picture: `${base}-${index + 1}.png` }
      : { proof, picture: base + '.png' };
    taskOutput(root, context, paths.proof, '.json', taskDir);
    taskOutput(root, context, paths.picture, '.png', taskDir);
    return paths;
  }
  function recordOptionalCapture(bundle, out, reason) {
    const evidence = { bundle, out, at: new Date(now()).toISOString(), status: unknown, reason, advisory: true };
    (receipt.optionalEvidence ??= []).push(evidence);
  }
  async function captureAlert(bundle, file, before, index, name) {
    timeFor(60_000);
    const { proof, picture } = alertPaths(file, index);
    const png = await observe(async timeout => { try { return await bdc.screenshot(timeout); } catch { return undefined; } });
    if (!completePng(png)) {
      recordOptionalCapture(bundle, proof, 'CAPTURE_UNAVAILABLE');
      return { advisory: true, alertReadback: 'NO_PROMPT_SEEN', reason: 'CAPTURE_UNAVAILABLE' };
    }
    const again = await observe(async timeout => {
      try { return await bdc.alert(bundle, timeout, { name }); }
      catch { return noIosPrompt('OCR_UNAVAILABLE'); }
    });
    if (JSON.stringify(before) !== JSON.stringify(again)) {
      recordOptionalCapture(bundle, proof, 'CAPTURE_CHANGED');
      return { advisory: true, alertReadback: 'NO_PROMPT_SEEN', reason: 'CAPTURE_CHANGED' };
    }
    const mask = value => maskLogText(value).text;
    const title = mask(before.text.split(/\r?\n/, 1)[0]);
    const accountAlert = ['Apple账户验证', 'Apple Account Verification'].includes(title);
    const text = accountAlert ? title + '\n[account verification body withheld]' : mask(before.text);
    const screenshot = saveScreenshot(picture, png);
    writeNew(proof, json({ bundle, at: new Date(now()).toISOString(), title, text,
      buttons: before.buttons.map(mask), screenshot }));
    return { proof, screenshot };
  }
  const handleAlerts = async (app, proof, button, allowDismiss, systemOnly = false, ocrOnly = false, options = {}) => {
    const result = await iosAlerts(bdc, app.bundle, app.name, observe, button,
      proof ? (before, _choice, index) => captureAlert(app.bundle, proof, before, options.sent?.size ?? index, app.name) : undefined,
      grant => {
        const field = grant.dismissal ? 'alertDismissals' : 'permissionGrants';
        const entry = { bundle: app.bundle, at: new Date(now()).toISOString(), ...grant };
        (receipt[field] ??= []).push(entry);
        return () => Object.assign(entry, grant);
      }, allowDismiss, { ...options, systemOnly, ocrOnly, onStep: step => (receipt.promptSteps ??= []).push({ bundle: app.bundle, ...step }) });
    if (result.alertReadback) (receipt.alertObservations ??= []).push({ bundle: app.bundle, alertReadback: result.alertReadback, advisory: true });
    return result;
  };
  function startPromptWatch(app, durationMs, proof, ocrOnly, systemOnly = false) {
    const entry = { bundle: app.bundle, startedAt: new Date(now()).toISOString(), durationMs, status: 'ACTIVE' };
    (receipt.promptWatches ??= []).push(entry);
    return watchIosAlerts((remaining, signal, sent, attempts) => handleAlerts(app, proof, undefined, false, systemOnly, ocrOnly,
      { timeoutMs: remaining, signal, sent, attempts, ...(io.promptWatchClock && { now: io.promptWatchClock }),
        ...(io.promptWatchPause && { pause: io.promptWatchPause }) }), {
      durationMs, ...(io.promptWatchClock && { now: io.promptWatchClock }), ...(io.promptWatchPause && { pause: io.promptWatchPause }),
      onStep: row => Object.assign(entry, row),
    });
  }
  async function preGrant(app, value) {
    const services = iosPreGrants(value);
    if (!services.length) return;
    const grants = [];
    const record = row => {
      const grant = { bundle: app.bundle, at: new Date(now()).toISOString(), ...row };
      (receipt.preGrants ??= []).push(grant);
      grants.push(grant);
      return grant;
    };
    const os = receipt.observed?.os;
    const major = versionPattern.test(os ?? '') ? Number(os.split('.')[0]) : undefined;
    if (major !== 17) {
      const reason = major === undefined ? 'Dora iOS version is unverified; BDC grant-privacy was not called'
        : 'BDC 1.0.0.44 grant-privacy is not supported by the kit on physical iOS 18 and later; use system prompts';
      for (const service of services) record({ service, status: 'UNSUPPORTED', readback: 'UNVERIFIED', reason });
      return grants;
    }
    timeFor(services.length * 30_000 + 60_000);
    for (const service of services) {
      await guardApp(app);
      await observe(timeout => bdc.app(app, timeout));
      const grant = record({ service, status: 'UNVERIFIED', readback: 'UNVERIFIED' });
      // The physical companion exposes grant-privacy, but no permission-state
      // readback. A command acknowledgment never substitutes for prompt checks.
      await observe(async timeout => {
        try {
          await bdc.grantPrivacy(app.bundle, service, timeout);
          grant.status = 'ACKNOWLEDGED';
        } catch (error) {
          // Only the optional command is best-effort. The surrounding provider,
          // ownership and client checks must still fail the action if lost.
          grant.failure = safeMessage(error);
          if (error.bdcEvidence) grant.bdc = error.bdcEvidence;
        }
      });
      await guardApp(app);
    }
    return grants;
  }
  const observeEdge = async app => {
    const { status, evidence } = await readEdge(serial, app.edge);
    app.edgeStatus = status;
    Object.assign(app.edgeEvidence ??= {}, evidence);
    return status;
  };
  async function cleanInstall(app, cleaning) {
    app.cleanup = unknown;
    try {
      if (app.edge) {
        let status = await observeEdge(app);
        if (cleaning && !edgeTerminal(status) && io.providerGeneration === app.edge.providerGeneration) {
          await gate(true); stop.check();
          try { await cancelEdge(app.edge.taskId); } catch { /* Read back; never resend. */ }
          status = await observeEdge(app);
        }
        if (!edgeTerminal(status) || !cleaning && status !== 'timeout') return;
      }
      if (!await observe(timeout => bdc.contains(app.bundle, timeout), cleaning)) {
        if (definiteRejection(app) || app.recovering || app.edge && app.edgeStatus !== 'succeeded') app.cleanup = 'absence verified';
        return;
      }
      if (!app.baselineAbsent) return;
      if (app.uninstallDispatched) return;
      const observed = await observe(timeout => bdc.app(app, timeout), cleaning);
      app.reported ??= observed;
      let sent = false;
      try {
        await observe(async () => {
          await guardApp(app);
          await gate(cleaning);
          stop.check();
          const timeout = budget(20_000);
          sent = true;
          app.uninstallDispatched = true;
          await bdc.uninstall(app.bundle, timeout);
        }, cleaning);
      } catch { /* Read back a possibly completed write; never resend. */ }
      if (sent && !await observe(timeout => bdc.contains(app.bundle, timeout), cleaning)) app.cleanup = 'uninstalled; absence verified';
    } catch { /* Retain quarantine on uncertain cleanup. */ }
  }
  receipt.installs = [];
  setCleanup(async () => {
    for (const app of Array.from(installed.values()).reverse()) await cleanInstall(app, true);
    if (installed.size) receipt.cleanup.apps = [...installed.values()].some(app => app.cleanup === unknown) ? unknown : 'verified';
  });
  const actions = {
    async 'cert-info'() {
      timeFor(45_000);
      await gate();
      const result = await official(['cert-info', '--serial', serial], 13_000);
      await gate();
      need(typeof result.cert_name === 'string' && result.cert_name.length > 0 && result.cert_name.length <= 240
        && !/[\x00-\x1f]/.test(result.cert_name), 'Dora iOS certificate metadata is unverified');
      return { certificateName: result.cert_name,
        increasedMemory: typeof result.increased_memory_support === 'boolean' ? result.increased_memory_support : null };
    },
    async reboot() {
      need(io.rebootSupported, 'pinned Dora iOS transport has no reboot capability');
      freshInstalls.clear();
      tapApp = undefined;
      timeFor(210_000);
      const before = await observe(timeout => bdc.bootTime(timeout));
      await gate(); await bdc.devices(budget()); await gate(); stop.check();
      const start = now();
      await bdc.reboot(budget(20_000)); // No retry after dispatch, even on a lost reply.
      let bootTime;
      while (now() - start < 180_000) {
        // While offline, check only the provider generation. Never select a new
        // serial/companion or issue BDC commands against an unverified route.
        if (await io.rebootOnline()) {
          try { await bdc.devices(budget()); } catch { await delay(1000); continue; }
          await gate();
          try { bootTime = await bdc.bootTime(budget()); } catch { bootTime = undefined; }
          await gate();
          if (bootTime > before) break;
        }
        await delay(1000);
      }
      const result = { device: 'dora-ios', restarted: unknown, ready: false, elapsedMs: now() - start,
        radios: { airplane: unknown, wifi: unknown, bluetooth: unknown, cellular: unknown } };
      if (!(bootTime > before)) return { ...result, status: 'REBOOT_UNVERIFIED', message: 'New boot not verified; do not resend reboot. A human may need to enter the first-unlock passcode.' };
      result.restarted = true; result.reachableAt = new Date(now()).toISOString();
      result.locked = await observe(async timeout => { try { return await bdc.locked(timeout); } catch { return unknown; } });
      if (result.locked !== false) return { ...result, status: result.locked === true ? 'NEEDS_HUMAN' : 'READINESS_UNVERIFIED',
        message: result.locked === true ? 'Enter the first-unlock passcode on the iPhone in person.'
          : 'First unlock unverified; a human must check the iPhone and enter its passcode if prompted.' };
      return { ...result, ready: true };
    },
    async install(opts) {
      const { bundle, artifact, sha256, 'approved-card': card, 'diagnostic-log': debugLog, transport, url: directUrl, 'url-file': urlFile, 'url-receipt': urlReceipt } = opts;
      need(!installed.has(bundle), 'each bundle can be installed only once per lease');
      checkInstallTransport(opts);
      if (debugLog) taskOutput(root, context, debugLog, '.log', taskDir);
      let url = directUrl, urlVerification;
      if (urlFile) {
        need(taskDir && [urlFile, urlReceipt, artifact].every(file => path.dirname(file) === taskDir && path.normalize(file) === file),
          'Dora URL, proof and pinned IPA must be in the active task directory');
        url = pinnedIpaUrl(snapshot(urlFile).text.trim());
      } else if (url) {
        taskMember(root, context, artifact, '.ipa', taskDir);
        taskMember(root, context, urlReceipt, '.json', taskDir);
      }
      const verifyUrl = () => readPinnedIpaReceipt(urlReceipt, { url, artifact, sha256 }, now());
      if (url) urlVerification = verifyUrl();
      const bytes = urlVerification?.bytes ?? fs.statSync(artifact, { throwIfNoEntry: false })?.size;
      const allowFallback = transport === 'edge-fallback';
      if (allowFallback) need(bytes >= largeIpaBytes, 'Dora Edge fallback mode is for IPAs of at least 512 MiB');
      const edge = allowFallback || transport === 'edge';
      if (edge) need(!debugLog && typeof io.providerGeneration === 'string' && io.providerGeneration.length > 0,
        'Dora Edge requires a verified provider generation and does not support --diagnostic-log');
      const edgeTimeoutSeconds = edge ? edgeTimeoutFor(bytes) : 0;
      const bdcBudget = debugLog ? maxInstallTimeout : installTimeoutFor(bytes, url ? 'bdc-url' : 'bdc-local');
      const installBudget = edge ? edgeTimeoutSeconds * 1000 + edgeReadbackMs : bdcBudget;
      const allowance = installBudget + (allowFallback ? bdcBudget + 90_000 : 0);
      timeFor(allowance + 90_000, 180_000);
      await authorize(root, context.project, opts);
      await guardApp({ bundle });
      const { ipa, ...metadata } = await bdc.stage(artifact, sha256);
      const base = { ...metadata, card, inputSha256: sha256, baselineAbsent: true, outcome: unknown };
      let record = { ...base, transport: edge ? 'dora-edge-resign' : url ? 'dora-url-resign' : 'dora-resign',
        ...(edge && { edge: { providerGeneration: io.providerGeneration } }) };
      async function dispatchGuard(app, required) {
        await authorize(root, context.project, opts);
        await guardApp(app);
        await gate();
        timeFor(required, 180_000);
        if (url) {
          const latest = verifyUrl();
          need(JSON.stringify(latest) === JSON.stringify(urlVerification), 'IPA verification receipt changed after staging');
          receipt.urlVerification = latest;
        }
      }
      async function runInstall(app, useEdge) {
        const startedAt = now();
        app.dispatchedAt = new Date(startedAt).toISOString();
        try {
          if (!useEdge) {
            const result = await bdc.installStaged(ipa, bdcBudget, debugLog, url);
            app.outcome = result.outcome; app.evidence = result.evidence;
            return;
          }
          app.edgeEvidence = { requestedTimeoutSeconds: edgeTimeoutSeconds, pollBudgetMs: installBudget, observedPhaseAtMs: {} };
          app.edge = { ...app.edge, taskId: await submitEdge(serial, url, edgeTimeoutSeconds) };
          stop.recordEdgeTask(bundle, app.edge);
          const started = now(), end = started + installBudget;
          do {
            await gate();
            const status = await observeEdge(app);
            app.edgeEvidence.observedPhaseAtMs[status] ??= now() - started;
            if (edgeTerminal(status)) break;
            await pause(5000);
          } while (now() + 24_000 < end);
          if (!edgeTerminal(app.edgeStatus)) app.edgeEvidence.pollDeadlineReached = true;
          need(app.edgeStatus === 'succeeded' || allowFallback && app.edgeStatus === 'timeout',
            'Dora Edge install did not reach succeeded; do not resend');
          if (app.edgeStatus === 'succeeded') app.outcome = 'CONFIRMED';
        } catch (error) {
          if (!useEdge || !edgeTerminal(app.edgeStatus) && !app.edgeEvidence?.pollDeadlineReached) {
            app.evidence = error.code === 'TIMEOUT' && error.evidence
              ? error.evidence : { categories: [error.code === 'TIMEOUT' ? 'timeout' : 'transport-error'] };
          }
          throw error;
        } finally {
          app.installElapsedMs = now() - startedAt;
          if (app.edgeStatus === 'timeout' || app.edgeEvidence?.pollDeadlineReached || app.evidence?.categories?.includes('timeout')) {
            app.installHealth = installHealth.record(receipt.idc, { outcome: 'timeout', bytes,
              transport: useEdge ? 'edge' : url ? 'bdc-url' : 'bdc-local', durationMs: app.installElapsedMs });
          }
        }
      }
      try {
        need(metadata.bundle === bundle, 'the IPA bundle does not match the requested bundle');
        need(!await observe(timeout => bdc.contains(bundle, timeout)), 'app was already installed before this lease');
        await observe(async () => {
          await dispatchGuard(record, allowance);
          stop.recordInstall?.(record);
          stop.mark();
          installed.set(bundle, record); receipt.installs.push(record);
          await runInstall(record, edge);
        });
        if (allowFallback && record.edgeStatus === 'timeout') {
          const prior = record;
          await cleanInstall(prior, false);
          need(prior.cleanup !== unknown, 'Dora Edge timeout cleanup is unverified; no fallback');
          const fallback = { ...base, transport: 'dora-url-resign', previousAttempt: prior };
          await observe(async () => {
            await dispatchGuard(fallback, bdcBudget);
            need(!await bdc.contains(bundle, budget(20_000)), 'app reappeared after Edge cleanup; no fallback');
            await gate(); stop.check();
            stop.recordFallback(fallback, prior);
            installed.set(bundle, fallback); receipt.installs[receipt.installs.indexOf(prior)] = fallback;
            record = fallback;
            await runInstall(fallback, false);
          });
        }
      } finally { fs.rmSync(ipa, { force: true }); }
      need(await observe(timeout => bdc.contains(bundle, timeout)), 'app absent after BDC install');
      record.reported = await observe(timeout => bdc.app(record, timeout));
      need(!rejected(record), 'BDC reported a failed install; later actions cancelled');
      record.verified = true;
      if (!record.installHealth) record.installHealth = installHealth.record(receipt.idc, { outcome: 'success', bytes,
        transport: record.transport === 'dora-edge-resign' ? 'edge' : url ? 'bdc-url' : 'bdc-local', durationMs: record.installElapsedMs });
      freshInstalls.add(bundle);
      tapApp = bundle;
      return { install: record };
    },
    async launch(opts) {
      iosPreGrants(opts['pre-grant']);
      const { bundle, 'alert-proof': proof, 'payload-url': url, 'approved-card': card, out,
        'region-check': checkRegion, 'region-retry': retryRegion } = opts;
      const { env: requestedEnv, seconds, observeSeconds, terminate } = launchSettings(opts, url);
      const regionSeconds = checkRegion ? (retryRegion ? 75 : 15) : 0;
      need(!checkRegion || !out && !proof && !url && !terminate, 'run-test region capture requires a plain launch');
      if (url) return actions['open-url']({ ...opts, url, 'terminate-existing': 'true' });
      if (out) taskOutput(root, context, out, '.log', taskDir);
      if (proof) alertPaths(proof);
      const custom = terminate || requestedEnv.length || seconds;
      timeFor(100_000 + (terminate ? 75_000 : 0) + (seconds ? seconds * 1000 + 60_000 : 0)
        + (Math.max(regionSeconds, observeSeconds ? Math.max(observeSeconds, 180) : 0) ? Math.max(regionSeconds, observeSeconds ? Math.max(observeSeconds, 180) : 0) * 1000 + 35_000 : 0));
      const app = await own(bundle, custom || checkRegion);
      const unattended = checkRegion && app.unattendedMarker === 'TTK_UNATTENDED_TEST';
      const env = unattended || out && app.unattendedMarker === 'TTK_UNATTENDED_TEST' && !requestedEnv.length
        ? ['OS_ACTIVITY_DT_MODE=1'] : requestedEnv;
      const ownBuild = custom || unattended ? await customLaunchProof(app, card) : undefined;
      need(!retryRegion || unattended && terminatedApps.has(bundle), 'region retry requires a verified stop of the unattended build');
      const preGrants = await preGrant(app, opts['pre-grant']);
      launchRegions.delete(bundle);
      terminatedApps.delete(bundle);
      terminationAttempts.delete(bundle);
      verifiedScreens.delete(bundle);
      freshInstalls.delete(bundle);
      tapApp = undefined;
      const diagnostics = { bundle, ...(ownBuild && { ownBuild, ...(env.length && { environment: env }) }),
        ...(preGrants && { preGrants }) };
      if (ownBuild) receipt.lastDiagnosticLaunch = diagnostics;
      else receipt.lastPlainLaunch = diagnostics;
      let regionCapture, regionArmed, regionDispatched;
      try {
        if (checkRegion) {
          await observe(async timeout => {
            try {
              regionCapture = bdc.startLogs(app, regionSeconds, timeout, {
                assertRunning: captureCheck, clock: now, armQuiet: true, readyMs: 16_000,
              });
              regionArmed = await regionCapture.ready;
            } catch { /* Missing relay evidence must not prevent a guarded launch. */ }
          }, false, regionSeconds * 1000 + 35_000);
        }
        const result = await withLaunchCapture(app, out, seconds, diagnostics, async (markDispatch, startWatch) => {
          const coldStart = terminate ? { terminateSent: await stopExisting(app, card) } : retryRegion ? {} : undefined;
          if (coldStart) diagnostics.coldStart = coldStart;
          await observe(async timeout => {
            await guardApp(app);
            if (ownBuild) await customLaunchProof(app, card);
            await gate();
            if (coldStart) {
              await requireProcessAbsent(bundle, timeout);
              coldStart.processAbsent = true;
            }
            const dispatchBudget = budget(35_000);
            markDispatch();
            if (checkRegion) {
              captureCheck();
              try { regionDispatched = regionArmed && regionCapture.startWindow(); }
              catch { /* No attributable capture window. */ }
            }
            if (!out) diagnostics.dispatchAt = new Date(now()).toISOString();
            try { await bdc.launch(bundle, dispatchBudget, env); }
            catch (error) {
              diagnosticLaunchFailure(error, diagnostics);
              throw error;
            }
            diagnostics.dispatchAcknowledged = true;
          });
          startWatch();
          return diagnostics;
        }, opts['allow-quiet-relay'] === 'true', { durationMs: Math.max(observeSeconds, proof ? 0 : seconds) * 1000, ocrOnly: opts['ocr-only'] === 'true' });
        if (proof) {
          const before = await observe(timeout => bdc.alert(bundle, timeout, { name: app.name, ocrOnly: opts['ocr-only'] === 'true' }));
          if (before.blocked) await handleAlerts(app);
          if (before.text) return { ...result, outcome: 'PROMPT_OBSERVED', prompt: await captureAlert(bundle, proof, before, 0, app.name) };
          if (before.advisory) return { ...result, outcome: 'NO_PROMPT_SEEN', alertReadback: 'NO_PROMPT_SEEN', advisory: true };
          return { ...result, outcome: 'ACKNOWLEDGED', probe: before.probe ?? 'no-alert' };
        }
        if (checkRegion) {
          const capture = await readLaunchRegion(app, regionDispatched ? regionCapture : undefined, regionSeconds);
          captureCheck();
          await gate(); await guardApp(app);
          diagnostics.capture = capture;
          result.capture = capture;
          if (capture.markers?.region) launchRegions.set(bundle, { pid: capture.pid, marker: capture.markers.region });
        }
        if (result.promptWatch) return result;
        const alerts = await handleAlerts(app, undefined, undefined, undefined, false, opts['ocr-only'] === 'true');
        return { ...result, outcome: alerts.alertReadback ?? 'ACKNOWLEDGED', ...(alerts.alertReadback && { alertReadback: alerts.alertReadback, advisory: true }), alerts };
      } finally { await regionCapture?.close(); }
    },
    async 'open-url'(opts) {
      iosPreGrants(opts['pre-grant']);
      const { bundle, url, 'fallback-url': fallback, 'alert-proof': proof, 'cold-start': coldStart, 'approved-card': card, out } = opts;
      const { seconds, observeSeconds, terminate } = launchSettings(opts, url);
      need(!terminate || !fallback && coldStart === undefined, '--terminate-existing cannot be combined with --cold-start or --fallback-url');
      if (out) taskOutput(root, context, out, '.log', taskDir);
      timeFor((fallback ? 210_000 : 120_000) + (proof ? 180_000 : 0) + (terminate ? 75_000 : 0)
        + (Math.max(seconds, observeSeconds) ? Math.max(seconds, observeSeconds, 180) * 1000 + 60_000 : 0));
      const app = await own(bundle, terminate || seconds);
      const ownBuild = terminate || seconds ? await customLaunchProof(app, card) : undefined;
      need(coldStart === undefined || ['true', 'diagnostic'].includes(coldStart) && !fallback && proof,
        'cold URL dispatch requires alert proof and cannot fall back');
      if (proof) alertPaths(proof);
      verifiedScreens.delete(bundle);
      let parsed;
      if (typeof url === 'string' && /^[a-z][a-z0-9+.-]{0,63}:\/\/[^\s\\]+$/i.test(url)) {
        try { parsed = new URL(url); } catch { /* Do not echo an invalid URL. */ }
      }
      const scheme = parsed?.protocol.slice(0, -1);
      need(parsed && parsed.hostname && !parsed.username && !parsed.password && !parsed.port && !url.includes('#')
        && !['http', 'https', 'file', 'data', 'javascript', 'tel', 'sms', 'mailto', 'facetime', 'itms', 'itms-apps', 'app-settings'].includes(scheme)
        && app.urlSchemes?.includes(scheme), 'Dora open-url requires a custom URL scheme declared by the verified IPA');
      if (fallback) need(parsed.search && fallback === url.split('?')[0],
        'Dora fallback must be the same custom URL route without its query');
      const preGrants = await preGrant(app, opts['pre-grant']);
      const diagnostics = { bundle, ...(ownBuild && { ownBuild }), ...(preGrants && { preGrants }) };
      if (ownBuild) receipt.lastDiagnosticLaunch = diagnostics;
      return withLaunchCapture(app, out, seconds, diagnostics, async (markDispatch, startWatch) => {
        let cold;
        tapApp = undefined;
        const diagnosticCold = coldStart === 'diagnostic';
        const terminateSent = terminate ? await stopExisting(app, card) : undefined;
        const dispatch = target => observe(async timeout => {
          if (!coldStart && !terminate) need(await bdc.foreground(bundle, timeout), 'the owned app is not in the foreground before URL dispatch');
          await gate();
          await guardApp(app);
          if (ownBuild) await customLaunchProof(app, card);
          await gate();
          if (terminate) {
            freshInstalls.delete(bundle);
            terminatedApps.delete(bundle);
            terminationAttempts.delete(bundle);
            await requireProcessAbsent(bundle, timeout);
            cold = { bundle, terminateSent, processAbsent: true };
            (receipt.coldUrlDispatches ??= []).push(cold);
          } else if (coldStart) {
            const attempt = terminationAttempts.get(bundle);
            const stoppedAt = diagnosticCold ? attempt?.at : terminatedApps.get(bundle);
            const freshInstall = freshInstalls.delete(bundle) && !diagnosticCold;
            terminatedApps.delete(bundle);
            terminationAttempts.delete(bundle);
            need(freshInstall || stoppedAt !== undefined && now() - stoppedAt >= 0 && now() - stoppedAt <= 120_000,
              diagnosticCold ? 'diagnostic URL dispatch requires a recent owned termination attempt from this lease'
                : 'cold URL dispatch requires a fresh install or recent verified termination from this lease');
            let processAbsent;
            if (diagnosticCold) {
              try {
                const running = await bdc.processExists(bundle, Math.min(timeout, 8_000));
                processAbsent = typeof running === 'boolean' ? !running : unknown;
              } catch { processAbsent = unknown; }
            } else {
              need(await bdc.processExists(bundle, timeout) === false, 'owned process is not verified absent before cold URL dispatch');
              processAbsent = true;
            }
            await gate();
            cold = freshInstall ? { bundle, freshInstall: true, processAbsent }
              : diagnosticCold ? { bundle, terminationAttemptAt: new Date(stoppedAt).toISOString(),
              terminationReadback: attempt.running, processAbsent }
              : { bundle, terminatedAt: new Date(stoppedAt).toISOString(), processAbsent };
            (receipt.coldUrlDispatches ??= []).push(cold);
          } else {
            freshInstalls.delete(bundle);
            terminatedApps.delete(bundle);
            terminationAttempts.delete(bundle);
          }
          const dispatchBudget = budget(35_000);
          markDispatch();
          try {
            await bdc.openUrl(bundle, target, dispatchBudget);
            if (cold) cold.dispatchAcknowledged = true;
          } catch (error) {
            if (!diagnosticCold) {
              diagnosticLaunchFailure(error, diagnostics);
              throw error;
            }
            cold.dispatchAcknowledged = false;
            cold.dispatchDiagnostic = safeMessage(error);
          }
        });
        let fallbackUsed = false;
        try { await dispatch(url); } catch (error) {
          if (!fallback || error.message !== 'BDC command did not confirm success') throw error;
          const before = await observe(timeout => bdc.alert(bundle, timeout, { name: app.name }));
          if (before.advisory || before.probe) return { ...diagnostics, scheme, outcome: 'NO_PROMPT_SEEN',
            alertReadback: 'NO_PROMPT_SEEN', advisory: true, foreground: 'UNVERIFIED', fallbackUsed: false };
          if (before.text) return { ...diagnostics, scheme, alerts: await handleAlerts(app, proof),
            outcome: 'NO_PROMPT_SEEN', alertReadback: 'NO_PROMPT_SEEN', advisory: true, foreground: 'UNVERIFIED', fallbackUsed: false };
          fallbackUsed = true;
          await dispatch(fallback);
        }
        const watching = !cold || cold.dispatchAcknowledged !== false ? startWatch() : false;
        let evidence;
        let inForeground = false, initialProbeError;
        try { inForeground = await foreground(bundle, value => { evidence = value; }); }
        catch (error) {
          initialProbeError = error.code === 'TIMEOUT' ? 'TIMEOUT' : 'UNVERIFIED';
        }
        let alerts;
        if (!inForeground && watching) return { ...diagnostics, scheme, outcome: 'NO_PROMPT_SEEN', foreground: unknown, advisory: true, ...(cold && { coldStart: cold }) };
        if (!inForeground) {
          const recovery = { bundle, initialForeground: false, ...(evidence && { initialEvidence: evidence }),
            ...(initialProbeError && { initialProbeError }) };
          (receipt.openUrlPermissionRecovery ??= []).push(recovery);
          await own(bundle);
          alerts = await handleAlerts(app, proof, undefined, false, false, opts['ocr-only'] === 'true');
          if (!alerts.length || alerts.alertReadback) return { ...diagnostics, scheme, outcome: alerts.alertReadback ?? 'NO_PROMPT_SEEN', alertReadback: alerts.alertReadback ?? 'NO_PROMPT_SEEN', advisory: true, foreground: 'UNVERIFIED', alerts };
          evidence = undefined;
          try { inForeground = await foreground(bundle, value => { evidence = value; }); }
          catch { await own(bundle); inForeground = false; }
          recovery.finalForeground = inForeground;
          if (evidence) recovery.finalEvidence = evidence;
        }
        if (!inForeground) return { ...diagnostics, scheme, outcome: 'NO_PROMPT_SEEN', alertReadback: 'NO_PROMPT_SEEN', advisory: true, foreground: 'UNVERIFIED', alerts };
        need(inForeground, 'the owned app was not verified in the foreground after URL dispatch');
        if (cold) cold.finalForeground = true;
        if (cold) diagnostics.coldStart = cold;
        return { ...diagnostics, scheme, outcome: 'ACKNOWLEDGED', foreground: true, evidence,
          ...(alerts && { alerts }), ...(fallback && { fallbackUsed }) };
      }, opts['allow-quiet-relay'] === 'true', { durationMs: Math.max(seconds, observeSeconds) * 1000, proof, ocrOnly: opts['ocr-only'] === 'true' });
    },
    async terminate({ bundle, diagnostic }) {
      timeFor(100_000);
      const app = await own(bundle);
      need(diagnostic === undefined || diagnostic === 'true', 'invalid terminate diagnostic option');
      freshInstalls.delete(bundle);
      tapApp = undefined;
      terminatedApps.delete(bundle);
      terminationAttempts.delete(bundle);
      verifiedScreens.delete(bundle);
      if (diagnostic) {
        const outcome = { bundle, at: now(), dispatched: false, running: unknown };
        await observe(async timeout => {
          await guardApp(app);
          await gate();
          const dispatchBudget = budget(35_000);
          try { await bdc.terminate(bundle, dispatchBudget); outcome.dispatched = true; }
          catch (error) { outcome.dispatchDiagnostic = safeMessage(error); }
          await gate();
          try {
            const running = await bdc.processExists(bundle, Math.min(timeout, 8_000));
            if (typeof running === 'boolean') outcome.running = running;
          } catch (error) { outcome.readbackDiagnostic = safeMessage(error); }
        });
        terminationAttempts.set(bundle, outcome);
        if (outcome.running === false) terminatedApps.set(bundle, now());
        (receipt.terminationDiagnostics ??= []).push(outcome);
        return { ...outcome, outcome: outcome.running === false ? 'PROCESS_ABSENT' : 'DIAGNOSTIC' };
      }
      await observe(async () => { await guardApp(app); await gate(); await bdc.terminate(bundle, budget(35_000)); });
      need(await observe(timeout => bdc.processExists(bundle, timeout)) === false, 'terminated app process absence unverified');
      terminatedApps.set(bundle, now());
      return { bundle, running: false };
    },
    async 'get-current-app'({ bundle }) {
      timeFor(60_000);
      await own(bundle);
      let evidence;
      let frontmost;
      try { frontmost = await foreground(bundle, value => { evidence = value; }); }
      catch (error) {
        if (!receipt.alertObservations?.some(row => row.bundle === bundle && row.advisory)) throw error;
        await own(bundle); frontmost = false;
      }
      if (!frontmost && receipt.alertObservations?.some(row => row.bundle === bundle && row.advisory)) {
        need(await observe(timeout => bdc.processExists(bundle, timeout)), 'the approved app is not running');
        return { bundle, running: true, foreground: 'UNVERIFIED', alertReadback: 'NO_PROMPT_SEEN', advisory: true };
      }
      need(frontmost, 'the approved app is not in the foreground');
      return { bundle, foreground: true, evidence };
    },
    async screenshot({ bundle, out, 'verify-viewport': verifyViewport, optional }) {
      taskOutput(root, context, out, '.png', taskDir);
      need(verifyViewport === undefined || verifyViewport === 'true', 'invalid screenshot viewport option');
      need(optional === undefined || optional === 'true', 'invalid optional screenshot option');
      timeFor(120_000);
      await own(bundle);
      let viewport;
      if (verifyViewport) await observe(async timeout => {
        try { viewport = await bdc.viewport(bundle, Math.min(timeout, viewportTimeout)); }
        catch { /* Leave fallback unavailable when viewport could not be verified. */ }
      });
      let png;
      if (optional) {
        let reason = 'FOREGROUND_UNVERIFIED';
        const advisory = () => {
          verifiedScreens.delete(bundle);
          recordOptionalCapture(bundle, out, reason);
          return { bundle, out, outcome: 'EVIDENCE_UNVERIFIED', advisory: true, screenshot: { status: unknown, reason } };
        };
        png = await observe(async timeout => {
          let frontmost;
          try { frontmost = await bdc.foreground(bundle, timeout); }
          catch { return undefined; }
          if (!frontmost) return undefined;
          await gate();
          try { return await bdc.screenshot(budget(20_000)); }
          catch { reason = 'CAPTURE_UNAVAILABLE'; return undefined; }
        });
        if (!png) return advisory();
        const after = await observe(async timeout => {
          try { return await bdc.foreground(bundle, timeout); }
          catch { return false; }
        });
        if (!after) { reason = 'FOREGROUND_CHANGED'; return advisory(); }
        if (!completePng(png)) { reason = 'CAPTURE_UNVERIFIED'; return advisory(); }
      } else {
        png = await observe(async timeout => {
          need(await bdc.foreground(bundle, timeout), 'the approved app is not in the foreground');
          await gate();
          return bdc.screenshot(budget(20_000));
        });
        need(await foreground(bundle), 'the approved app left the foreground during capture');
      }
      const screenshot = saveScreenshot(out, png);
      verifiedScreens.delete(bundle);
      if (viewport) {
        const scale = png.readUInt32BE(16) / viewport.width;
        if ([1, 2, 3].includes(scale) && png.readUInt32BE(20) === viewport.height * scale) {
          verifiedScreens.set(bundle, { ...viewport, at: now(), sha256: screenshot.sha256 });
          return { bundle, screenshot, viewport: { ...viewport, scale } };
        }
      }
      return { bundle, screenshot };
    },
    async region({ bundle, out, 'expect-region': expect, 'launch-only': launchOnly }) {
      const expected = regionExpectation(expect);
      if (out) taskOutput(root, context, out, '.json', taskDir);
      timeFor(60_000);
      const app = await ownedApp(bundle);
      const available = async () => { assertRunning(); await gate(); await guardApp(app); };
      const startup = launchRegions.get(bundle);
      launchRegions.delete(bundle);
      let marker;
      try {
        await observe(timeout => bdc.app(app, timeout), false, 5000);
        const pid = await regionProcess(app);
        if (Number.isInteger(pid) && pid > 0) {
          if (startup?.pid === pid) marker = startup.marker;
          else if (!launchOnly) await observe(async timeout => {
            const stream = regionStream(app, 4, timeout);
            try { marker = await regionFromStream(app, pid, stream); }
            finally { await stream.close(); }
          }, false, 10_000);
        }
      } catch { await available(); }
      const result = { device: 'dora-ios', ...await regionSummary({ bundle, expected, app: marker, available,
        appSource: 'ios:bdc-pid-syslog:TTK_REGION', fallbacks: iosRegionFallbacks(key =>
          observe(timeout => bdc.regionValue(key, timeout), false, 5000), 'ios:bdc-deviceinfo') }) };
      if (out) writeNew(out, json(result));
      return result;
    },
    async logs({ bundle, out, seconds }) {
      taskOutput(root, context, out, '.log', taskDir);
      const duration = logDuration(seconds);
      timeFor(duration * 1000 + 60_000);
      return collectLogs(await ownedApp(bundle), out, duration);
    },
    async alert({ bundle, button, accept, 'alert-proof': proof, 'observe-only': observeOnly, 'dismiss-apple-verification': dismissApple, 'system-only': systemOnly, 'ocr-only': ocrOnly, 'observe-seconds': observation }) {
      const watchSeconds = observation === undefined ? 0 : logDuration(observation);
      need(!watchSeconds || observeOnly === undefined && dismissApple === undefined && button === undefined, 'prompt observation cannot name a button or use observe-only/dismissal');
      need(ocrOnly === undefined || ocrOnly === 'true', 'invalid OCR alert option');
      need(systemOnly === undefined || systemOnly === 'true' && dismissApple === undefined, 'invalid system-only alert option');
      need(accept === undefined || accept === 'true' && !button && observeOnly === undefined && dismissApple === undefined,
        'Dora iOS --accept cannot be combined with a named button, observation or dismissal');
      const app = await own(bundle);
      timeFor(120_000 + (watchSeconds ? Math.max(watchSeconds, 180) * 1000 : 0));
      if (proof) alertPaths(proof);
      need(dismissApple === undefined || dismissApple === 'true' && proof && !button && observeOnly === undefined,
        'Apple verification dismissal requires an evidence path and no explicit button');
      if (observeOnly !== undefined) {
        need(observeOnly === 'true' && proof && !button, 'observe-only alert requires an evidence path and no named button');
        const before = await observe(async timeout => {
          let result;
          try { result = await bdc.alert(bundle, timeout, { name: app.name, systemOnly: systemOnly === 'true', ocrOnly: ocrOnly === 'true' }); }
          catch { result = { probe: 'unavailable' }; }
          if (result.probe) {
            try { return bdc.alertOcr ? await bdc.alertOcr(bundle, timeout, app.name) : noIosPrompt('OCR_UNAVAILABLE'); }
            catch { return noIosPrompt('OCR_UNAVAILABLE'); }
          }
          return result;
        });
        const stopped = before.blocked ?? iosPromptStop(before);
        if (['payment', 'destructive', 'credential'].includes(stopped)) {
          const error = new DoraError('Dora iOS prompt stopped: ' + stopped); throw error;
        }
        if (before.advisory) {
          (receipt.alertObservations ??= []).push({ bundle, alertReadback: 'NO_PROMPT_SEEN', advisory: true });
          return { bundle, outcome: 'NO_PROMPT_SEEN', alertReadback: 'NO_PROMPT_SEEN', advisory: true };
        }
        return { bundle, ...(systemOnly && { scope: 'system-alert' }), ...(before.text && { prompt: await captureAlert(bundle, proof, before, 0, app.name) }) };
      }
      if (watchSeconds) {
        capturing = true;
        const watcher = startPromptWatch(app, watchSeconds * 1000, proof, ocrOnly === 'true', systemOnly === 'true');
        try { return { bundle, ...(systemOnly && { scope: 'system-alert' }), ...await watcher.done }; }
        finally { await watcher.close(); capturing = false; }
      }
      const alerts = await handleAlerts(app, proof, button, dismissApple === 'true', systemOnly === 'true', ocrOnly === 'true');
      return { bundle, ...(systemOnly && { scope: 'system-alert' }), ...(alerts.alertReadback && { alertReadback: alerts.alertReadback, outcome: alerts.alertReadback, advisory: true }), alerts };
    },
    async tap(opts) {
      const { bundle, 'alert-proof': proof, diagnostic } = opts;
      need(diagnostic === undefined || diagnostic === 'true' && proof, 'tap diagnostics require alert proof');
      if (proof) alertPaths(proof);
      timeFor(150_000);
      const timing = { stagesMs: {} };
      (receipt.tapEvidence ??= []).push(timing);
      const step = async (name, action) => {
        const started = performance.now();
        try { return await action(); } finally { timing.stagesMs[name] = Math.round(performance.now() - started); }
      };
      const app = await step('ownedApp', () => tapApp === bundle ? installed.get(bundle) : ownedApp(bundle));
      need(app?.verified, 'bundle has no verified install from this lease');
      const tapLease = io.tapLease ?? gate;
      const recover = async (error, point) => {
        tapApp = undefined;
        timing.tapDiagnostic = safeMessage(error);
        const before = await step('alertRecovery', () => observe(timeout => bdc.alert(bundle, timeout, { name: app.name })));
        const result = { bundle, tapped: false, ...(point && { point, dispatch: unknown }), diagnostic: timing.tapDiagnostic };
        if (before.text && proof) return { ...result, prompt: await captureAlert(bundle, proof, before, 0, app.name) };
        if (before.text) return { ...result, alerts: await handleAlerts(app) };
        if (diagnostic) return result;
        throw error;
      };
      const exactForeground = async name => {
        try { return await step(name, () => bdc.foreground(bundle, budget(12_000))); }
        catch (error) { timing.foregroundError = safeMessage(error); return false; }
      };
      const prior = verifiedScreens.get(bundle);
      verifiedScreens.delete(bundle);
      const cached = prior && now() - prior.at >= 0 && now() - prior.at <= 120_000 ? prior : undefined;
      await step('leaseBefore', tapLease);
      const fencedAt = performance.now();
      if (tapApp !== bundle) {
        await step('appIdentity', () => bdc.app(app, budget(20_000)));
        tapApp = bundle;
      }
      let point;
      try { point = await step('geometry', () => bdc.point(bundle, opts, budget(20_000), cached,
        e => Object.assign(timing, e), true)); }
      catch (error) {
        if (!diagnostic || error.code !== 'TIMEOUT' && error.message !== 'BDC did not verify one full-screen portrait application viewport') throw error;
        return { bundle, tapped: false, diagnostic: 'target geometry unverified; no tap sent' };
      }
      if (timing.viewportSource === 'verified-screenshot') timing.screenshotSha256 = cached.sha256;
      if (performance.now() - fencedAt >= 2000) await step('leaseRefresh', tapLease);
      if (!await exactForeground('foregroundDispatch')) return recover(new DoraError('test app is not in the foreground'));
      assertRunning();
      try { await step('bdcTap', () => bdc.tap(bundle, point, budget(20_000))); }
      catch (error) { return recover(error, point); }
      finally { timing.bdcTapMs = timing.stagesMs.bdcTap; }
      assertRunning();
      return { bundle, tapped: true, point, foregroundBefore: true, ...(proof ? {} : { alerts: [] }) };
    },
    async text({ bundle, value }) {
      const app = await own(bundle);
      timeFor(120_000);
      need(typeof value === 'string' && value.length <= 1024 && !/[\x00-\x1f]/.test(value), 'invalid test text');
      await handleAlerts(app);
      need(await foreground(bundle), 'test app is not in the foreground');
      await observe(timeout => bdc.type(bundle, value, timeout));
      need(await foreground(bundle), 'test app left the foreground after text');
      return { bundle, textSent: true, submitted: false };
    },
    async swipe(opts) {
      const { bundle } = opts, app = await own(bundle);
      timeFor(150_000);
      const points = ['from-x', 'from-y', 'to-x', 'to-y'].map(name => opts[name]);
      need(points.every(value => /^\d{1,5}$/.test(value ?? '')), 'invalid swipe coordinates');
      const duration = opts['duration-ms'] ?? '300';
      need(/^\d{1,4}$/.test(duration) && Number(duration) > 0 && Number(duration) <= 5000, 'invalid swipe duration');
      await handleAlerts(app);
      need(await foreground(bundle), 'test app is not in the foreground');
      await observe(timeout => bdc.swipe(bundle, points, Number(duration) / 1000, timeout));
      const alerts = await handleAlerts(app);
      need(await foreground(bundle), 'test app left the foreground after swipe');
      return { bundle, swiped: true, alerts };
    },
    async renew({ minutes }) { return { deadline: new Date(await renew(duration(minutes))).toISOString() }; },
  };
  const recover = async records => {
    for (const record of records) {
      await approveInstall(root, context.project, record);
      await guardApp(record);
      installed.set(record.bundle, { ...record, recovering: true });
      receipt.installs.push(installed.get(record.bundle));
    }
    await gate();
  };
  return { actions, reserve, recover };
}

const reply = (socket, result) => { if (!socket.destroyed) socket.end(json(result)); };
const failure = error => ({ status: 'FAILED', failure: safeMessage(error),
  ...error.captureTiming, ...(error.code && error.captureTiming && { code: error.code }),
  ...(error.captureEvidence && { capture: error.captureEvidence }),
  ...(error.bdcEvidence && { bdc: error.bdcEvidence }),
  ...(!error.captureTiming && error.launchDispatchAt && { dispatchAt: error.launchDispatchAt, dispatched: true }) });

async function serve(io, { root, serial, context, stop, assertRunning, taskDir, readyFile, receiptFile, checkpoint, autoRenew, emit = () => {} }) {
  let captureClient;
  const assertCaptureClient = () => need(!captureClient?.destroyed, 'Dora iOS capture interrupted by client disconnect');
  const { actions, reserve } = leaseActions(io, { root, serial, context, stop, assertRunning, taskDir, assertCaptureClient });
  const session = randomUUID(), dir = socketDir(session), endpoint = path.join(dir, 's');
  fs.mkdirSync(dir, { mode: 0o700 });
  const clients = new Set();
  let busy = false, stopping = false, releaseClient, timer, settled;
  const done = new Promise(resolve => { settled = resolve; });
  const finish = result => { stopping = true; settled(result); };
  const server = net.createServer(socket => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => {});
    if (stopping || clients.size > 8) { reply(socket, { status: 'BUSY' }); return; }
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => socket.destroy());
    let input = '';
    const receive = async chunk => {
      input += chunk;
      if (input.length > 16_384) { socket.destroy(); return; }
      if (!input.includes('\n')) return;
      socket.off('data', receive);
      socket.setTimeout(0);
      let action, opts;
      try {
        const body = JSON.parse(input);
        action = body.action;
        need(Object.hasOwn(actionOptions, action) && Array.isArray(body.args), 'invalid Dora iOS action');
        opts = parse(action, body.args, false);
        need(matchesLeaseIdentity(opts, context, root), 'Dora iOS lease holder, project or task does not match');
      } catch (error) { reply(socket, failure(error)); return; }
      if (busy || stopping) { reply(socket, { status: 'BUSY' }); return; }
      busy = true;
      try {
        assertRunning();
        if (action === 'release') { releaseClient = socket; finish(true); return; }
        if (action === 'region' || opts.out && ['launch', 'open-url', 'logs'].includes(action)
            || opts['observe-seconds'] && ['launch', 'open-url', 'alert'].includes(action)) captureClient = socket;
        const result = action === 'renew' && autoRenew
          ? { deadline: new Date(await io.renew(duration(opts.minutes), autoRenew.deadline)).toISOString() }
          : await actions[action](opts);
        io.receipt.lastAction = action;
        reply(socket, { status: 'PASS', action, ...result });
      } catch (error) {
        io.receipt.failure = safeMessage(error);
        const partialReceipt = checkpoint(io.receipt, action);
        reply(socket, { ...failure(error), action, releaseReceipt: receiptFile, ...(partialReceipt && { partialReceipt }) });
        finish(false);
      } finally { busy = false; captureClient = undefined; }
    };
    socket.on('data', receive);
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
    fs.chmodSync(endpoint, 0o600);
    assertRunning();
    const ready = { status: 'READY', session, deadline: new Date(io.deadline()).toISOString(),
      model: io.receipt.model, os: io.receipt.os, idc: io.receipt.idc, idcSelection: io.receipt.idcSelection, receipt: receiptFile, ...context };
    writeNew(readyFile, json(ready));
    emit(ready);
    timer = setInterval(async () => {
      if (busy || stopping) return;
      try { assertRunning(); }
      catch { io.receipt.endReason = 'lease owner exited or interrupted'; finish(false); return; }
      if ((io.now ?? Date.now)() + reserve() >= io.deadline()) {
        io.receipt.endReason = 'automatic cleanup before expiry'; finish(true); return;
      }
      const seconds = autoRenew && doraAutoRenew(autoRenew.deadline, autoRenew.seconds, io.deadline(), reserve());
      if (!seconds) return;
      busy = true;
      try {
        const deadline = new Date(await io.renew(seconds, autoRenew.deadline)).toISOString();
        (io.receipt.renewals ??= []).push({ deadline, automatic: true });
      } catch (error) { io.receipt.failure = safeMessage(error); finish(false); }
      finally { busy = false; }
    }, 500);
    const clean = await done;
    if (io.receipt.endReason || io.receipt.failure) checkpoint(io.receipt);
    return { clean, releaseClient };
  } finally {
    clearInterval(timer);
    server.close();
    for (const socket of clients) if (socket !== releaseClient && !socket.writableEnded) socket.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function selectPhones(profile, opts, root, call, history, health) {
  const localIds = fs.readFileSync(path.join(root, 'resources.tsv'), 'utf8').split(/\r?\n/)
    .map(line => line.split('\t')).filter(row => row[1] === 'device').map(row => row[3]?.toUpperCase());
  const phones = new Map();
  for (let page = 1; page <= 10; page++) {
    const result = await call('list', '--scope', 'public', '--os', 'ios', '--device-type', 'physical', '--usage', 'idle',
      '--connect-state', 'online', '--country', profile.country, '--version-min', '17', '--page-size', '100', '--page', String(page),
      ...(opts.serial ? ['--keyword', opts.serial] : []));
    for (const row of (result.devices ?? []).slice(0, 100)) {
      const idc = iosIdc(row?.idc);
      const selection = idcSelection(idc, health, opts);
      if (!serialPattern.test(row?.serial ?? '') || localIds.includes(row.serial.toUpperCase()) || row.type !== 1
        || row.os !== 2 || row.sessionUsage !== 1 || row.country !== profile.country || !validModel(row.model)
        || !versionPattern.test(row.version ?? '') || opts.serial && opts.serial !== row.serial
        || opts.model && opts.model !== row.model || opts.os && opts.os !== row.version
        || opts.idc && opts.idc !== idc || !opts.idc && selection.poor || history.denied(idc) || phones.has(row.serial)) continue;
      try { requireNoIosQuarantine(root, row.serial); } catch { continue; }
      phones.set(row.serial, { serial: row.serial, model: row.model, osVersion: row.version, idc, idcSelection: selection, readyAt: history.readyAt(idc) });
    }
    if (!(result.total > page * 100) || opts.serial && phones.has(opts.serial)) break;
  }
  need(phones.size, 'no eligible idle public Dora iPhone matched');
  const preferred = opts['prefer-idc'];
  return [...phones.values()].sort((a, b) => compareIdcSelection(a.idcSelection, b.idcSelection, preferred) || b.readyAt - a.readyAt)
    .map(({ readyAt, ...phone }) => phone);
}

export async function doraLeaseCli(verb, args, { profile, root, lock, call = dora, checkClient = checkBdc, runLease = runDoraIosLease,
  operate: oneShot, emit = () => {}, pause = delay, now = Date.now }) {
  if (Object.hasOwn(unsupported, verb)) return { status: 'UNSUPPORTED', reason: unsupported[verb] };
  const opts = parse(verb, args);
  if (verb === 'dora-verify-url') {
    const dir = taskDirectory(root, opts, { supplied: opts['task-dir'] ?? process.env.CODEX_WORKER_TASK_DIR });
    const { artifact, sha256, 'url-file': urlFile, 'url-receipt': proof } = opts;
    need([urlFile, artifact, proof].every(file => path.dirname(file) === dir && path.normalize(file) === file),
      'Dora Edge URL, IPA and proof must be in the active task directory');
    const url = pinnedIpaUrl(snapshot(urlFile).text.trim());
    const { bytes, elapsedMs } = await preparePinnedIpa(url, artifact, proof, sha256);
    return { status: 'PASS', sha256, bytes, elapsedMs, proof };
  }
  if (!controllerVerbs.includes(verb)) {
    const dir = socketDir(opts.session), endpoint = path.join(dir, 's');
    const parent = fs.lstatSync(dir, { throwIfNoEntry: false }), entry = parent && fs.lstatSync(endpoint, { throwIfNoEntry: false });
    need(parent?.isDirectory() && parent.uid === process.getuid() && !(parent.mode & 0o077)
      && entry?.isSocket() && entry.uid === process.getuid() && !(entry.mode & 0o077), 'no live private Dora iOS session');
    const send = Object.entries(opts).filter(([name]) => name !== 'session')
      .flatMap(([name, value]) => [value].flat().flatMap(item => ['--' + name, item]));
    return await new Promise((resolve, reject) => {
      const socket = net.createConnection(endpoint);
      let output = '';
      socket.setEncoding('utf8');
      socket.setTimeout(verb === 'install' ? 2 * maxInstallTimeout + edgeReadbackMs + 270_000 : 16 * 60_000, () => socket.destroy());
      socket.on('connect', () => socket.write(JSON.stringify({ action: verb, args: send }) + '\n'));
      socket.on('data', chunk => { output += chunk; if (output.length > 128_000) socket.destroy(); });
      socket.on('error', () => {});
      socket.on('close', () => {
        try { resolve(JSON.parse(output)); }
        catch { try { need(false, 'Dora iOS action reply unverified; check the lease release receipt before any retry'); } catch (error) { reject(error); } }
      });
    });
  }
  need(profile?.scope === 'card-scoped' && profile.kind === 'dora-ios' && profile.platform === 'ios'
    && profile.country === 'CN' && profile.minOsMajor === 17 && profile.screenshot === 'bdc-screenshot'
    && os.hostname() === profile.host, 'Dora iOS requires the approved main-mini executor');
  const context = Object.fromEntries(leaseIdentity.map(name => [name, opts[name]]));
  const dir = root === path.join(os.homedir(), '.claude/orchestrator/_shared') ? taskDirectory(root, context, { supplied: opts['task-dir'] ?? process.env.CODEX_WORKER_TASK_DIR }) : path.join(root, 'tasks', context.task);
  const readyFile = opts.ready ?? path.join(dir, `dora-ios-ready-${randomUUID()}.json`);
  const receiptFile = opts.receipt ?? path.join(dir, `dora-ios-receipt-${randomUUID()}.json`);
  need(readyFile !== receiptFile, 'use distinct ready and release receipt paths');
  taskOutput(root, context, readyFile, '.json', dir); taskOutput(root, context, receiptFile, '.json', dir);
  const partialFile = `${receiptFile}.partial.json`;
  if (verb === 'dora-lease') {
    need(readyFile !== partialFile, 'use distinct ready and partial receipt paths');
    taskOutput(root, context, partialFile, '.json', dir);
  }
  const seconds = verb === 'dora-cleanup' ? Math.min(1800, profile.maxLeaseSec) : duration(opts.minutes ?? '30');
  need(Number.isInteger(profile.maxLeaseSec) && seconds <= profile.maxLeaseSec, 'Dora iOS duration exceeds the profile limit');
  const totalSeconds = opts['auto-renew-max-minutes'] ? duration(opts['auto-renew-max-minutes']) : null;
  need(totalSeconds === null || !oneShot && seconds >= 600 && totalSeconds > seconds && totalSeconds <= profile.maxLeaseSec,
    'Dora auto-renew requires a controller lease of at least 10 minutes and a larger total cap within the profile limit');
  const autoRenew = totalSeconds === null ? null : { seconds, deadline: Date.now() + totalSeconds * 1000 };
  let releaseClient;
  return withLeaseOwner('Dora iOS lease owner exited or interrupted', async running => {
    let recovery;
    if (verb === 'dora-cleanup') {
      taskMember(root, context, opts.prior, '.json', dir);
      need(fs.realpathSync(path.dirname(opts.prior)) === path.dirname(opts.prior), 'Dora cleanup receipt must belong to this task');
      recovery = openIosQuarantine(root, context, opts.prior);
      need(serialPattern.test(recovery.state.serial ?? '') && validModel(recovery.state.model) && versionPattern.test(recovery.state.osVersion ?? ''), 'Dora cleanup target is unverified');
    } else checkClient(profile);
    const health = idcInstallHistory(root, 'ios', now);
    const history = iosIdcHistory(root, now), deniedHere = new Set();
    const canSelect = target => recovery || !deniedHere.has(target.idc) && !history.denied(target.idc) && (opts.idc || !health.summary(target.idc).poor);
    const targets = recovery ? [recovery.state] : await selectPhones(profile, opts, root, call, history, health);
    let firstAttempt, busy;
    const archive = receiptFile.replace(/\.json$/, '.attempt-1.json');
    const runTarget = (target, canFailover, onLock) => lock(doraDeviceLock('ios', target.serial), running, async () => {
      onLock();
      if (!canSelect(target)) return { skipped: true };
      const admission = recovery?.admissionReceipt();
      if (admission) {
        const read = async () => {
          running(); recovery.check();
          return { current: detail(await call('get', '--serial', target.serial), target.serial),
            occupied: await findOccupied(call, target.serial) };
        };
        let { current, occupied } = await read();
        let generation = recovery.state.providerGeneration;
        if (!generation && occupied) {
          const started = Date.parse(recovery.state.occupyStartedAt);
          const expires = Date.parse(recovery.state.requestedExpiresAt);
          need(Number.isFinite(started) && Number.isFinite(expires)
            && Math.abs(epoch(current.session.occupied_at) - started) <= 5000
            && Math.abs(epoch(current.session.to_release_at) - expires) <= 5000
            && matchGeneration(current, occupied, current.session.session_id),
          'unused admission occupation cannot be matched to the original request');
          generation = current.session.session_id;
        }
        const absent = () => !occupied && (current.session.usage === 1
          || current.session.usage === 2 && typeof current.session.occupier === 'string'
            && current.session.occupier.trim() && current.session.session_id !== generation);
        let released = false;
        if (generation && matchGeneration(current, occupied, generation)) {
          running(); recovery.check();
          // Dora only exposes serial release. Fence it with the exact generation
          // and OUR account's occupation immediately before this single dispatch.
          try { await call('release', '--serial', target.serial); } catch { /* Read back even a lost reply. */ }
          released = true;
          ({ current, occupied } = await read());
        }
        need(absent(), 'unused admission generation release is unverified');
        running(); recovery.check();
        return { result: recovery.reconcileAdmission(admission, receiptFile, context, {
          release: generation ? 'generation absent' : 'RELEASED-NO-ALLOCATION',
          priorGeneration: generation, releaseDispatched: released, idc: iosIdc(current.device.idc) ?? iosIdc(target.idc),
          readback: { observedAt: new Date(now()).toISOString(), usage: current.session.usage,
            accountOccupationAbsent: true, generationAbsent: true },
        }) };
      }
      let resume;
      if (recovery?.state.providerGeneration) {
        recovery.check();
        const current = detail(await call('get', '--serial', target.serial), target.serial);
        const occupied = await findOccupied(call, target.serial);
        if (matchGeneration(current, occupied, recovery.state.providerGeneration)) resume = recovery.state.providerGeneration;
        else {
          const foreign = foreignIosOccupation(current, occupied, recovery.state);
          if (foreign) {
            running();
            return { result: recovery.reconcileReleased(foreign, receiptFile, context, iosIdc(current.device.idc) ?? iosIdc(target.idc)) };
          }
          need(current.session.usage === 1 && !occupied, 'cleanup phone is in use by another occupation');
        }
      }
      checkClient(profile);
      if (!recovery) requireNoIosQuarantine(root, target.serial);
      const stop = recovery ?? beginIosQuarantine(root, target, receiptFile, context);
      const assertRunning = () => { running(); stop.check(); };
      const checkpoint = (receipt, action) => {
        if (receipt.partialReceipt) return receipt.partialReceipt;
        try {
          taskOutput(root, context, partialFile, '.json', dir);
          writeNew(partialFile, json({ ...receipt, ...context, status: 'PARTIAL', action, releaseReceipt: receiptFile }));
          receipt.partialReceipt = partialFile;
          return partialFile;
        } catch { receipt.partialReceiptStatus = unknown; }
      };
      const operate = async io => {
        if (!recovery) io.receipt.idcSelection = idcSelection(io.receipt.idc, health, opts);
        if (recovery) {
          const { recover } = leaseActions(io, { root, serial: target.serial, context, stop, assertRunning });
          await recover(recovery.state.installs);
          return true;
        }
        if (oneShot) {
          history.recordReady(io.receipt.idc);
          const { actions } = leaseActions(io, { root, serial: target.serial, context, taskDir: dir, stop, assertRunning });
          try { await oneShot((action, options) => actions[action](options), { device: 'dora-ios', ...context }); }
          catch (error) { io.receipt.failure = safeMessage(error); checkpoint(io.receipt); throw error; }
          return true;
        }
        const result = await serve(io, { root, serial: target.serial, context, stop, assertRunning, taskDir: dir, readyFile, receiptFile, checkpoint, autoRenew,
          emit: ready => { history.recordReady(ready.idc); emit(ready); } });
        releaseClient = result.releaseClient;
        return result.clean;
      };
      try {
        const admitIdc = idc => {
          if (!canSelect({ idc })) throw Object.assign(new DoraError('selected Dora iPhone IDC is temporarily unavailable'), { code: 'IDC_UNAVAILABLE' });
        };
        const receipt = await runLease({ profile, ...target, seconds, operate, resume, recordLease: stop.recordLease, admitIdc }, { call, assertRunning });
        if (!recovery && forbiddenIosIdc(receipt.admissionFailure) && iosIdc(receipt.idc)) {
          deniedHere.add(receipt.idc);
          history.recordForbidden(receipt.idc);
        }
        const uncertain = Object.values(receipt.cleanup).includes(unknown) || !!recovery && (receipt.status !== 'PASS'
          || receipt.installs?.length !== recovery.state.installs.length);
        if (uncertain) stop.mark();
        const released = ['generation absent', 'never occupied'].includes(receipt.cleanup.release)
          || receipt.outcomes?.occupy === 'NOT_DISPATCHED' && receipt.cleanup.release === undefined;
        const retry = (receipt.admissionFailure || receipt.admissionSkip === 'IDC_UNAVAILABLE')
          && receipt.status === 'FAILED' && !uncertain && released && canFailover();
        const destination = retry ? archive : receiptFile;
        const result = { ...receipt, ...(!recovery && { idcSelection: receipt.idcSelection ?? idcSelection(receipt.idc, health, opts) }), ...(firstAttempt && { previousAttempt: archive }) };
        writeNew(destination, json({ ...result, ...context, client: profile.bdc.version }));
        if (retry) stop.archiveReleased(archive);
        else stop.finish(uncertain);
        if (releaseClient) reply(releaseClient, { status: result.status, idc: result.idc, receipt: receiptFile, cleanup: result.cleanup });
        return { result, retry };
      } finally { releaseClient?.destroySoon(); }
    }, { immediate: !recovery && !opts.serial, label: 'dora-lease' });

    let considered = 0;
    for (const [index, target] of targets.entries()) {
      running();
      if (!canSelect(target)) continue;
      if (++considered > 12) break;
      let entered = false;
      const canFailover = () => !recovery && !opts.serial && !firstAttempt && considered < 12 && targets.slice(index + 1).some(canSelect);
      if (canFailover()) taskOutput(root, context, archive, '.json', dir);
      try {
        const { result, retry, skipped } = await runTarget(target, canFailover, () => { entered = true; });
        if (skipped) continue;
        if (!retry) return result;
        firstAttempt = result;
        await pause(randomInt(750, 1501));
      } catch (error) {
        // A peer can be provisioning from the same idle snapshot. Try another
        // candidate without queuing behind the peer's full lease or calling Dora.
        if (entered || recovery || opts.serial || error.kind !== 'DEVICE_BUSY') throw error;
        busy = error;
      }
    }
    if (!firstAttempt) {
      if (busy) throw busy;
      need(false, 'no eligible idle public Dora iPhone matched');
    }
    const result = { ...firstAttempt, previousAttempt: archive };
    writeNew(receiptFile, json({ ...result, ...context, client: profile.bdc.version }));
    return result;
  });
}

export const routesDoraIos = (verb, id) => id === 'dora-ios' && (controllerVerbs.includes(verb)
  || Object.hasOwn(actionOptions, verb) || Object.hasOwn(unsupported, verb));
