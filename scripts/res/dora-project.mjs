import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { dora, command, DoraError, need, safeMessage, detail, findOccupied, matchGeneration, readInventory } from './dora-common.mjs';
import { doraDeviceLock, leaseIdentity, matchesLeaseIdentity, withLeaseOwner, writeNew, taskDirectory } from './dora-lease-common.mjs';
import { checkCandidateVendor, doraModelPattern, runDoraLease } from './dora-device.mjs';
import { actionOptions, bundlePattern, evidencePath, grant, idPattern, inputActions, inspectProjectApk, isFixture, projectActions, requireMarkerCard, shaPattern, withInputStatus } from './dora-project-actions.mjs';
import { beginAndroidQuarantine, openAndroidQuarantine, requireNoQuarantine } from './dora-android-quarantine.mjs';
import { idcInstallHistory, deviceIdc, idcSelection, compareIdcSelection } from './dora-idc-health.mjs';
import { checkIosIdcOptions } from './dora-ios-idc.mjs';
import { assertSame, snapshot } from './dora-journal.mjs';

import { doraObserveGeneration, doraObserveOptions, doraObserveRecord } from '../lib/device-observe-dora.mjs';
import { doraAutoRenew } from './dora-official.mjs';

const handlePattern = /^[a-f0-9]{32}$/;
const serialPattern = /^[A-Za-z0-9-]{4,80}$/;
const registeredResource = /^(?:device|phone|tablet)$/;
const s21 = /(?:galaxy[ _-]*)?s21(?:\b|_)|\bsm-g99[0168]/i;
const here = path.dirname(fileURLToPath(import.meta.url));
const label = 'dora-android';
const maxRequest = 16_384;
const clean = value => String(value).trim();
const writeJson = (file, data) => writeNew(file, JSON.stringify(data, null, 2) + '\n');
const boundedModel = model => typeof model === 'string' && model.length >= 2 && model.length <= 40 && doraModelPattern.test(model);

const leaseOptions = ['idc', 'prefer-idc', 'model', 'sdk', 'os', 'task-dir', 'minutes', 'auto-renew-max-minutes', 'approved-card', 'bundle', 'sha256'];
const allowedOptions = {
  'dora-lease': leaseOptions,
  'dora-reconcile': ['prior', 'receipt', 'task-dir', 'read-only'],
  'dora-cleanup': ['prior', 'receipt', 'task-dir', 'read-only'],
  'dora-status': [],
  'dora-release': [],
  'dora-renew': ['minutes'],
  ...actionOptions,
  ...doraObserveOptions,
};

function parse(verb, args) {
  need(Object.hasOwn(allowedOptions, verb), 'operation is not supported on Dora project leases');
  const options = Object.create(null);
  const allowed = [...leaseIdentity, ...(['dora-lease', 'dora-reconcile', 'dora-cleanup'].includes(verb) ? [] : ['lease']), ...allowedOptions[verb]];
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = args.slice(i, i + 2), name = flag.slice(2);
    need(flag.startsWith('--') && allowed.includes(name) && !Object.hasOwn(options, name)
      && value && value.length <= 4096 && !/[\r\n\t\0]/.test(value), 'invalid or forbidden Dora option');
    options[name] = value;
  }
  const { by, project, task, lease, ...opts } = options;
  need([by, project, task].every(value => idPattern.test(value ?? '') && !['.', '..'].includes(value)), 'Dora requires exact holder, project and task');
  return { context: { by, project, task }, lease, opts };
}

function minutes(value, min) {
  need(/^\d{1,3}$/.test(value ?? '') && Number(value) >= min && Number(value) <= 240, 'invalid bounded Dora lease duration');
  return Number(value) * 60;
}

export { taskDirectory } from './dora-lease-common.mjs';

function localSelectors(root) {
  const raw = fs.readFileSync(path.join(root, 'resources.tsv'), 'utf8');
  return new Set(raw.split(/\r?\n/).filter(line => line && !line.startsWith('#')).flatMap(line => {
    const [id, type, , selector] = line.split('\t');
    if (!registeredResource.test(type)) return [];
    return [id, selector].filter(Boolean).map(value => value.toLowerCase());
  }));
}

export function candidateGuard(root, row) {
  need(serialPattern.test(row.serial ?? '') && boundedModel(row.model) && !s21.test(row.model)
    && !/iphone|ipad/i.test(row.model) && !localSelectors(root).has(row.serial.toLowerCase()),
  'Dora excludes registered devices, S21, iPhones and iPads');
}

export async function discover(profile, opts, checkCandidate, call = dora, health = { summary: () => ({ poor: false, largeTimeouts: 0, largeSuccessAt: 0 }) }) {
  checkIosIdcOptions(opts, 'android');
  const minSdk = profile.fixture.minSdk;
  const sdk = opts.sdk === undefined ? undefined : Number(opts.sdk);
  need(!opts.os || /^\d{1,2}(?:\.\d{1,2}){0,2}$/.test(opts.os), 'invalid Android OS filter');
  need((opts.model === undefined || boundedModel(opts.model)) && (sdk === undefined
    || /^\d{2}$/.test(opts.sdk) && sdk >= minSdk && sdk <= 99), 'invalid exact Dora model or SDK filter');
  const candidates = [];
  const { devices, inventoryDrift } = await readInventory(call, { scope: 'public', label: 'Dora idle public inventory',
    args: ['--os', 'android', '--device-type', 'physical',
      '--country', profile.country, ...(opts.os ? ['--version', opts.os] : []), '--usage', 'idle', '--connect-state', 'online',
      ...(opts.model ? ['--keyword', opts.model] : [])] });
  for (const row of devices) {
    if (row?.type !== 1 || row.os !== 1 || row.sessionUsage !== 1 || row.country !== profile.country
      || !Number.isInteger(row.sdk) || row.sdk < minSdk || row.sdk > 99
      || opts.model && row.model !== opts.model || opts.os && row.version !== opts.os || sdk !== undefined && row.sdk !== sdk) continue;
    try { checkCandidate(row); checkCandidateVendor(row.manufacturer); } catch (error) {
      if (!(error instanceof DoraError)) throw error;
      continue;
    }
    const idc = deviceIdc(row.idc), selection = idcSelection(idc, health, opts);
    if (opts.idc ? idc !== opts.idc : selection.poor) continue;
    candidates.push({ ...row, idc, idcSelection: selection });
  }
  need(candidates.length, 'no eligible idle public Dora Android matches the requested filters');
  const preferred = row => /^(samsung|google|motorola|sony)$/i.test(row.manufacturer) ? 0 : 1;
  const selected = candidates.sort((a, b) => compareIdcSelection(a.idcSelection, b.idcSelection, opts['prefer-idc']) || preferred(a) - preferred(b) || a.serial.localeCompare(b.serial))[0];
  return { ...selected, ...(inventoryDrift && { inventoryDrift }) };
}

export async function stageApk(artifact, sha256, inspect = inspectProjectApk) {
  const fd = fs.openSync(artifact, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let scratch;
  try {
    const stat = fs.fstatSync(fd);
    need(stat.isFile() && stat.size > 0 && stat.size <= 1024 * 1024 * 1024, 'Dora requires a regular APK up to 1 GiB');
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'res-dora-project-'));
    const staged = path.join(scratch, 'approved.apk');
    const digest = createHash('sha256');
    let bytes = 0;
    await pipeline(fs.createReadStream('', { fd, start: 0, end: stat.size - 1, autoClose: false }), new Transform({
      transform(chunk, _, done) { bytes += chunk.length; digest.update(chunk); done(null, chunk); },
    }), fs.createWriteStream(staged, { flags: 'wx', mode: 0o400 }));
    const actualSha = digest.digest('hex');
    need(bytes === stat.size && (!sha256 || actualSha === sha256), 'Dora APK does not match the expected SHA-256');
    const metadata = await inspect(staged);
    return { ...metadata, sha256: actualSha, artifact: staged, dispose: () => fs.rmSync(scratch, { recursive: true, force: true }) };
  } catch (error) {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
    throw error;
  } finally { fs.closeSync(fd); }
}

function socketPath(generation) {
  need(handlePattern.test(generation ?? ''), 'Dora requires the active lease generation from dora-lease');
  const dir = `/tmp/res-dora-${process.getuid()}`;
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(dir);
  need(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700, 'Dora private control directory is unverified');
  return path.join(dir, generation + '.sock');
}

// These can fail while the phone and the app are still ours. The controller
// proves both again before it keeps the lease.
const recoverableVerbs = new Set([...inputActions, 'ui-dump', 'screenshot', 'alert', 'logs-stream-start', 'logs-stream-stop']);

function transmit(socket, message) { socket.end(JSON.stringify(message) + '\n'); }

// A single owner process holds the host lock and private ADB for the entire
// generation. The socket exposes only typed, app-scoped verbs, never ADB.
export async function serveProjectLease({ socketFile, context, ops, execute, authorizeRenew, assertRunning, publish, finalized, autoRenew }) {
  let close, busy = false, closing = false, interrupted, server, launchFailure, drainDeadline;
  const failureReply = error => ({ status: 'FAILED', failure: safeMessage(error),
    ...(error instanceof DoraError && error.doraEvidence && { failureDetails: error.doraEvidence }) });
  const complete = new Promise((resolve, reject) => { close = error => error ? reject(error) : resolve(); });
  const halt = error => {
    if (closing) return;
    closing = true;
    server.close();
    close(error);
  };
  const stillOurs = async (error, bundle) => {
    if (error?.endsLease || !(error instanceof DoraError || error?.syscall)) return false;
    try {
      assertRunning();
      await (bundle ? ops.verify(bundle) : ops.checkpoint());
      assertRunning();
      return !interrupted;
    } catch (lost) {
      if (error instanceof DoraError) error.doraEvidence = { ...error.doraEvidence, leaseCheck: safeMessage(lost) };
      return false;
    }
  };
  const run = async (socket, line) => {
    let request;
    try { request = JSON.parse(line); } catch { return transmit(socket, { status: 'FAILED', failure: 'invalid Dora request' }); }
    const { verb, generation, ...opts } = request?.options ?? {};
    const refuse = failure => transmit(socket, { status: 'FAILED', failure, ...(inputActions.has(verb) && { inputStatus: 'NOT_SENT' }) });
    if (closing || busy || generation !== context.generation || !matchesLeaseIdentity(request?.context, context)
      || !Object.hasOwn(allowedOptions, verb) || ['dora-lease', 'dora-reconcile', 'dora-cleanup'].includes(verb)) {
      return refuse('Dora lease is busy, unavailable or did not match its exact owner');
    }
    if (launchFailure && !['logs-stream-stop', 'dora-release'].includes(verb)) {
      return refuse('Dora launch failed; only stream stop and lease release are available');
    }
    busy = true;
    let result;
    try {
      if (verb === 'dora-release') {
        if (Object.keys(opts).length) return transmit(socket, { status: 'FAILED', failure: 'invalid Dora release options' });
        halt(interrupted ?? launchFailure);
        const receipt = await finalized;
        if (receipt.status !== 'UNVERIFIED' && receipt.cleanup?.release === 'generation absent' && launchFailure) {
          const { status: runStatus, failure: runFailure, ...cleanup } = receipt;
          return transmit(socket, { ...cleanup, status: 'PASS', runStatus, runFailure });
        }
        return transmit(socket, receipt);
      }
      assertRunning();
      if (verb === 'dora-status') {
        need(!Object.keys(opts).length, 'invalid Dora status options');
        await ops.checkpoint();
        result = leaseEvidence(context, ops);
      } else if (verb === 'dora-renew') {
        need(Object.keys(opts).length === 1, 'invalid Dora renewal options');
        const seconds = minutes(opts.minutes, 1);
        if (autoRenew) need(ops.deadline() + seconds * 1000 + 15_000 <= autoRenew.deadline,
          'Dora renewal would exceed the requested total cap');
        await authorizeRenew();
        ops.assertBudget();
        await ops.renew(seconds);
        result = leaseEvidence(context, ops);
      } else {
        result = await execute(verb, opts);
      }
      if (result?.status && result.status !== 'PASS') throw new DoraError(result.failure ?? 'Dora action failed; closing lease');
      if (interrupted) throw interrupted;
      transmit(socket, { status: 'PASS', ...result });
    } catch (error) {
      if (!interrupted && verb === 'launch') {
        // Fail the launch immediately but give the exact owner a bounded
        // cleanup-only window so queued test actions cannot run.
        launchFailure = error;
        drainDeadline = Date.now() + 90_000;
        return transmit(socket, failureReply(error));
      }
      if (!interrupted && launchFailure && verb === 'logs-stream-stop') return transmit(socket, failureReply(error));
      const inputStatus = inputActions.has(verb) ? error?.doraEvidence?.inputStatus ?? result?.inputStatus ?? 'NOT_SENT' : undefined;
      const recoverable = !launchFailure && recoverableVerbs.has(verb);
      if (recoverable && !interrupted && await stillOurs(error, opts.bundle)) {
        return transmit(socket, { ...failureReply(error), ...(inputStatus && { inputStatus }), leaseState: 'KEPT',
          generation: context.generation, expiresAt: new Date(ops.deadline()).toISOString() });
      }
      const failure = interrupted ?? launchFailure ?? error;
      halt(inputStatus ? withInputStatus(failure, inputStatus) : failure);
      transmit(socket, { ...await finalized, ...(inputStatus && { inputStatus }), ...(recoverable && { leaseState: 'ENDED' }) });
    } finally { busy = false; }
  };
  server = net.createServer({ allowHalfOpen: true }, socket => {
    socket.on('error', () => {});
    const timer = setTimeout(() => socket.destroy(), 5000);
    let chunks = '', seen = false;
    socket.on('close', () => clearTimeout(timer));
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      if (seen || Buffer.byteLength(chunks) + Buffer.byteLength(chunk) > maxRequest) { socket.destroy(); return; }
      chunks += chunk;
      if (chunks.endsWith('\n')) {
        seen = true;
        clearTimeout(timer);
        void run(socket, chunks);
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketFile, resolve);
  });
  const monitor = setInterval(async () => {
    try { assertRunning(); }
    catch (error) { interrupted = error; if (!busy) halt(error); }
    if (closing || busy) return;
    if (ops.remaining() <= ops.reserve() || launchFailure && Date.now() >= drainDeadline) { halt(interrupted ?? launchFailure); return; }
    if (launchFailure) return; // Never renew a cleanup-only generation.
    const seconds = autoRenew && doraAutoRenew(autoRenew.deadline, autoRenew.seconds, ops.deadline(), ops.reserve());
    if (!seconds) return;
    busy = true;
    try {
      await authorizeRenew();
      await ops.renew(seconds);
      assertRunning();
    } catch (error) { halt(error); }
    finally { busy = false; }
  }, 250);
  try {
    fs.chmodSync(socketFile, 0o600);
    publish(leaseEvidence(context, ops));
    await complete;
  } finally {
    clearInterval(monitor);
    if (!closing) server.close();
  }
}

function leaseEvidence(context, ops) {
  return { device: label, by: context.by, task: context.task, project: context.project,
    generation: context.generation, serial: ops.serial, model: ops.model, sdk: ops.sdk, idc: ops.idc, idcSelection: ops.idcSelection,
    ...(ops.inventoryDrift && { inventoryDrift: ops.inventoryDrift }),
    expiresAt: new Date(ops.deadline()).toISOString(), leaseVerified: true };
}

export async function requestProjectLease(socketFile, request) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketFile);
    const timer = setTimeout(() => socket.destroy(new DoraError('Dora response timed out; check the lease receipt')), 31 * 60_000);
    let output = '', requestSent = false;
    const fail = error => reject(Object.assign(error, { requestSent }));
    socket.setEncoding('utf8');
    socket.on('connect', () => { requestSent = true; socket.write(JSON.stringify(request) + '\n'); });
    socket.on('error', error => fail(error instanceof DoraError ? error : new DoraError('Dora lease handle is not available')));
    socket.on('data', chunk => { output += chunk; if (output.length > 1024 * 1024) socket.destroy(); });
    socket.on('close', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(output)); } catch { fail(new DoraError('Dora lease reply was not verified')); }
    });
  });
}

export async function requireProjectRenewal() {
  // Normal project leases are bounded by the provider duration, not a card.
}

// Reserved platform/OEM namespaces are never eligible for the exception.
// The all-user absence check also refuses preloaded packages under other names.
const androidSystemPackage = /^(?:android$|com\.(?:android|google\.android|samsung\.android|sec\.android|miui|xiaomi|huawei|hihonor|oplus|oppo|coloros|oneplus|heytap|vivo|iqoo|motorola|lenovo|sonymobile|sonyericsson|qualcomm|qti|mediatek)(?:\.|$))/i;

function guardSystemPackage(bundle) {
  need(!androidSystemPackage.test(bundle), 'Dora refuses Android system packages');
}

export function androidInstallGuard(profiles, { verifier = fileURLToPath(new URL('../lib/tiktok-package-verify.py', import.meta.url)) } = {}) {
  const protectedProfiles = Object.values(profiles).filter(row => row.platform === 'android');
  return async ({ bundle, artifact, sha256 }, reference, { board, context, cardId } = {}) => {
    guardSystemPackage(bundle);
    const protectedApp = protectedProfiles.some(row => row.protectedApps?.includes(bundle) || row.accountBundleNames?.includes(bundle)
      || row.protectedBundlePatterns?.some(pattern => new RegExp(pattern).test(bundle)));
    if (!reference && !protectedApp) return;
    const { code, output } = await command('python3', ['-I', verifier, '--platform', 'android', '--expected-bundle', bundle,
      '--artifact', artifact, '--report', path.join(path.dirname(artifact), 'unattended.json'),
      ...(reference ? ['--coverage-reference', reference.artifact, '--coverage-reference-sha', reference.sha256] : [])],
    'Dora unattended APK verification', { timeout: 300_000 });
    let proof;
    if (code === 0) {
      try { proof = JSON.parse(output); } catch { /* Refuse unverifiable output below. */ }
    }
    const markerRefusal = 'Dora refuses protected or account app packages without a verified unattended BuildConfig marker for this APK SHA-256';
    need(proof && !proof.error && proof.sha256 === sha256 && proof.bundle === bundle && proof.marker?.checked === true
      && typeof proof.marker.passed === 'boolean' && proof.androidBuildConfig?.checked === true
      && typeof proof.androidBuildConfig.passed === 'boolean', markerRefusal);
    const marked = proof.marker.passed === true && proof.androidBuildConfig.passed === true;
    let exception;
    if (!marked) {
      need(protectedApp && cardId && board && context, markerRefusal);
      await requireMarkerCard(board, context, bundle, sha256, cardId);
      exception = { markerException: cardId };
    }
    const coverage = proof.coverage;
    const failure = ['UNAPPROVED_REFERENCE', 'NON_SDK_INSTRUMENTATION', 'REFERENCE_SHA256_MISMATCH', 'REFERENCE_UNVERIFIED', 'SDK_FILE_MISMATCH']
      .includes(coverage?.failure) ? ` (${coverage.failure})` : '';
    need((marked ? proof.passed === true : proof.passed === false) && coverage?.checked === true && coverage.passed === true
      && Array.isArray(coverage.instrumented), `Dora refuses APK coverage instrumentation without a verified approved SDK reference${failure}`);
    if (!coverage.instrumented.length) return exception;
    need(reference && coverage.status === 'sdk-instrumented-matching-approved' && coverage.reference?.sha256 === reference.sha256,
      'Dora coverage reference proof is unverified');
    return { ...exception, coverage: coverage.status, coverageEvidence: {
      reference: { sha256: coverage.reference.sha256, bitsJobId: coverage.reference.bitsJobId },
      instrumented: coverage.instrumented,
    } };
  };
}

export function doraAndroidAppGuard(root, serial, project) {
  return async target => {
    guardSystemPackage(target);
    const registry = path.join(root, 'device-apps.json');
    if (!fs.existsSync(registry)) return;
    const state = JSON.parse(fs.readFileSync(registry, 'utf8'));
    const claims = state?.devices;
    need(state?.schema === 1 && claims && typeof claims === 'object' && !Array.isArray(claims), 'Dora app-ownership registry is unverified');
    // Claims reserve a slot on a particular phone, not the package name on
    // other phones. Dora separately proves its lease generation and APK hash.
    const claim = claims[serial]?.[target];
    if (claim === undefined) return;
    const result = await command(process.execPath, [path.join(here, 'device-apps.mjs'), 'check', root, serial, target, project], 'Dora device-app guard');
    need(result.code === 5 && clean(result.output) === 'UNREGISTERED' || result.code === 0 && clean(result.output) === 'OWNED-BY-YOU'
      && !claim?.replacement, 'Dora device-app guard refused; check ownership with both project owners');
  };
}

// Provider-only reconciliation is enough for release-only quarantine, but it
// never uses idle or a different occupation as proof of app or file absence.
async function readbackAndroidRelease({ root, context, prior, receiptPath, pending, profile, check, call }) {
  const { serial, model, sdk, generation, providerGeneration, packages, stages = [] } = pending.record;
  const initial = snapshot(prior), last = JSON.parse(initial.text);
  need(last.kind === label && last.generation === generation && last.serial === serial && last.model === model && last.sdk === sdk
    && matchesLeaseIdentity(last, context, root) && last.receipt === prior && last.leaseVerified === true && typeof providerGeneration === 'string'
    && providerGeneration.length > 0, 'Dora provider-only cleanup needs the exact finalized receipt and journaled lease');
  const inventory = last.packages;
  const cleanup = { ...last.cleanup };
  const appsAbsent = cleanup.packages === 'all absent' && cleanup.packageInstall !== 'UNVERIFIED'
    && Array.isArray(inventory) && inventory.length === packages.length && packages.every(({ bundle, sha256 }) =>
      inventory.filter(app => app?.bundle === bundle && app.sha256 === sha256 && app.cleanup === 'ABSENCE_VERIFIED').length === 1);
  const stagesAbsent = cleanup.staging === 'all absent' || stages.length === 0 && cleanup.staging === undefined;
  const localClean = cleanup.adb === 'stopped' && cleanup.disconnect === 'disconnected' && cleanup.registration === 'deregistered';
  const otherUnknown = Object.entries(cleanup).some(([step, value]) => !['release', 'packages', 'staging'].includes(step) && value === 'UNVERIFIED');
  const evidence = { prior, mode: 'provider-read-only', packages: packages.map(app => app.bundle),
    appsAbsent, journaledStages: stages.length, stagesAbsent, localClean, otherUnknown };
  const verifyEvidence = () => { check(); assertSame(prior, initial); };
  verifyEvidence();
  let failure;
  try {
    const current = detail(await call('get', '--serial', serial), serial);
    need(current.device.os === 1 && current.device.device_type === 1 && current.device.model === model
      && current.device.sdk === sdk && current.device.country === profile.country, 'Dora release readback does not match the quarantined Android phone');
    const occupied = await findOccupied(call, serial);
    const otherGeneration = current.session.usage === 2 && typeof current.session.session_id === 'string'
      && current.session.session_id.length > 0 && current.session.session_id !== providerGeneration;
    const gone = !occupied && (current.session.usage === 1 && current.session.session_id !== providerGeneration || otherGeneration);
    evidence.provider = { state: gone ? (otherGeneration ? 'different occupation' : 'idle')
      : matchGeneration(current, occupied, providerGeneration) ? 'original occupation active' : 'unverified', observedAt: new Date().toISOString() };
    cleanup.release = gone ? 'generation absent' : 'UNVERIFIED';
    need(gone, 'Dora provider readback did not prove the original occupation ended');
    need(appsAbsent && stagesAbsent && localClean && !otherUnknown, 'Dora readback cannot verify prior app, staging or other cleanup without device access');
  } catch (error) {
    if (!evidence.provider) cleanup.release = 'UNVERIFIED';
    failure = safeMessage(error);
  }
  verifyEvidence();
  const saved = { status: failure ? 'UNVERIFIED' : 'PASS', kind: label, ...context, serial, model, sdk, generation,
    leaseVerified: true, cleanup, receipt: receiptPath, ...(failure && { failure }), reconciliation: { ...evidence, verifiedReadback: !failure } };
  writeJson(receiptPath, saved);
  if (failure) return saved;
  verifyEvidence();
  pending.clear();
  return { ...saved, quarantineCleared: true };
}

export async function reconcileAndroid({ root, dir, context, prior, receipt, profile, assertRunning, readOnly = false, runLease = runDoraLease, call = dora }) {
  const pending = openAndroidQuarantine(root, dir, context, prior);
  const receiptPath = evidencePath(dir, receipt);
  need(receiptPath.endsWith('.json') && receiptPath !== prior, 'use a new JSON reconciliation receipt');
  const { serial, model, sdk, packages, stages = [] } = pending.record;
  const checkCandidate = row => {
    need(row.serial === serial && row.model === model && (row.sdk === undefined || row.sdk === sdk),
      'Dora reconciliation will only inspect the quarantined phone');
    candidateGuard(root, row);
  };
  checkCandidate({ serial, model });
  need(Number.isInteger(sdk) && sdk >= profile.fixture.minSdk && sdk <= 99, 'quarantined Android SDK is unverified');
  const check = () => { assertRunning(); pending.check(); };
  const guard = doraAndroidAppGuard(root, serial, context.project);
  for (const { bundle } of packages) await guard(bundle);
  if (readOnly) return readbackAndroidRelease({ root, context, prior, receiptPath, pending, profile, check, call });
  let recovered = false, resume;
  if (pending.record.providerGeneration) {
    const current = detail(await call('get', '--serial', serial), serial);
    const occupied = await findOccupied(call, serial);
    if (matchGeneration(current, occupied, pending.record.providerGeneration)) resume = pending.record.providerGeneration;
    else need(current.session.usage === 1 && !occupied, 'cleanup phone is in use by another occupation');
  }
  const session = { checkCandidate, guard, resume, serve: async ops => {
    await ops.checkpoint();
    await ops.checkedUsers();
    await ops.recover(packages, stages);
    recovered = true;
    await ops.checkpoint();
  } };
  check();
  const result = await runLease({ profile, serial, model, sdk, seconds: Math.min(900, profile.maxLeaseSec), session }, { assertRunning: check, call });
  const verified = result.status === 'PASS' && result.leaseVerified === true && recovered && result.cleanup.packages === 'all absent'
    && (!stages.length || result.cleanup.staging === 'all absent')
    && result.cleanup.release === 'generation absent' && result.cleanup.disconnect === 'disconnected'
    && result.cleanup.adb === 'stopped' && result.cleanup.registration === 'deregistered';
  const saved = { ...result, ...context, status: verified ? 'PASS' : 'UNVERIFIED', receipt: receiptPath,
    reconciliation: { prior, packages: packages.map(app => app.bundle), verifiedReadback: verified } };
  writeJson(receiptPath, saved);
  if (!verified) return saved;
  check();
  pending.clear();
  return { ...saved, quarantineCleared: true };
}

export async function doraProjectCli(verb, args, deps) {
  try { return await projectCli(verb, args, deps); }
  catch (error) {
    if (!inputActions.has(verb)) throw error;
    // Without the controller's answer, only an undelivered request proves that nothing was sent.
    return { status: 'FAILED', failure: safeMessage(error), inputStatus: error?.requestSent ? 'UNKNOWN' : 'NOT_SENT' };
  }
}

async function projectCli(verb, args, { root, lock, emit, profile, profiles, select = discover, operate }) {
  const { context, lease, opts } = parse(verb, args);
  const canonicalRoot = path.join(os.homedir(), '.claude/orchestrator/_shared');
  need(os.hostname() === profile.host && fs.realpathSync(root) === fs.realpathSync(canonicalRoot),
    'Dora project leases require the main mini and its live res registry');
  if (['dora-reconcile', 'dora-cleanup'].includes(verb)) {
    const dir = taskDirectory(root, context, { shared: context.project === 'dora-android', supplied: opts['task-dir'] ?? process.env.CODEX_WORKER_TASK_DIR });
    need(opts.prior, 'Dora cleanup needs --prior');
    need(opts['read-only'] === undefined || opts['read-only'] === 'true', 'Dora provider-only cleanup uses --read-only true');
    opts.receipt ??= path.join(dir, 'dora-cleanup-' + randomUUID() + '.json');
    return withLeaseOwner('Dora reconciliation owner stopped or exited', assertRunning =>
      lock(doraDeviceLock('android', openAndroidQuarantine(root, dir, context, opts.prior).record.serial), assertRunning, () => reconcileAndroid({ root, dir, context, prior: opts.prior,
        receipt: opts.receipt, profile, assertRunning, readOnly: opts['read-only'] === 'true' }), { label: verb }));
  }
  if (verb !== 'dora-lease') {
    const generation = verb === 'record' && lease === undefined ? doraObserveGeneration(root, context) : lease;
    return requestProjectLease(socketPath(generation), { context, options: { verb, generation, ...opts } });
  }
  const seconds = minutes(opts.minutes ?? '30', 1);
  const totalSeconds = opts['auto-renew-max-minutes'] ? minutes(opts['auto-renew-max-minutes'], 1) : null;
  need(totalSeconds === null || !operate && seconds >= 600 && totalSeconds > seconds && totalSeconds <= profile.maxLeaseSec,
    'Dora auto-renew requires a controller lease of at least 10 minutes and a larger total cap within the profile limit');
  const autoRenew = totalSeconds === null ? null : { seconds, deadline: Date.now() + totalSeconds * 1000 };
  const bundle = opts.bundle, sha256 = opts.sha256, cardId = opts['approved-card'];
  need(!bundle || bundlePattern.test(bundle), 'invalid Dora package');
  need(!sha256 || shaPattern.test(sha256), 'invalid Dora artifact SHA-256');
  if (bundle) guardSystemPackage(bundle);
  if (bundle === profile.fixture.bundle && sha256) need(isFixture(profile, bundle, sha256), 'Dora fixture identity mismatch');
  const fixture = isFixture(profile, bundle, sha256, cardId);
  const dir = taskDirectory(root, context, { shared: fixture && context.project === 'dora-android', supplied: opts['task-dir'] ?? process.env.CODEX_WORKER_TASK_DIR });
  const board = path.join(root, 'board');
  const checkCard = async () => ({ scope: { doraRenew: true } });
  await checkCard();
  const generation = randomUUID().replaceAll('-', '');
  const owner = { ...context, generation };
  const socketFile = socketPath(generation);
  const receiptPath = path.join(dir, `dora-${generation}-receipt.json`);
  const approveInstall = androidInstallGuard(profiles);
  return withLeaseOwner('Dora lease owner stopped or exited', async assertRunning => {
    const checkCandidate = row => candidateGuard(root, row);
    checkIosIdcOptions(opts, 'android');
    const health = idcInstallHistory(root, 'android');
    const { serial, model, sdk, idc, inventoryDrift } = await select(profile, opts,
      row => { checkCandidate(row); requireNoQuarantine(root, row.serial); }, dora, health);
    const selection = idcSelection(idc, health, opts);
    const deviceLock = doraDeviceLock('android', serial);
    return await lock(deviceLock, assertRunning, async () => {
      requireNoQuarantine(root, serial);
      need(opts.idc || !health.summary(idc).poor, 'Dora Android IDC install health changed before admission');
      await checkCard();
      const guard = doraAndroidAppGuard(root, serial, context.project);
      if (bundle) await guard(bundle);
      const pending = beginAndroidQuarantine(root, receiptPath, owner, { serial, model, sdk }, { scoped: true });
      let finish;
      const finalized = new Promise(resolve => { finish = resolve; });
      const session = { checkCandidate, guard, idc, idcSelection: selection, inventoryDrift, recordInstallHealth: event => health.record(idc, event), osVersion: opts.os, recordInstall: pending.record, recordStage: pending.recordStage,
        recordLease: pending.recordLease, serve: async ops => {
        await ops.checkedUsers();
        await ops.checkpoint();
        const actions = projectActions({ profile, context: owner, board, dir, stage: stageApk, approveInstall, ops });
        const execute = (action, options, urls) => {
          if (action !== 'record') return actions(action, options, urls);
          need(!ops.hasMarkerException(), 'Dora marker exception does not permit recording');
          return doraObserveRecord(options, { dir, ops, assertRunning });
        };
        if (operate) return operate(execute, leaseEvidence(owner, ops));
        return serveProjectLease({ socketFile, context: owner, ops, execute, assertRunning, finalized,
          publish: row => emit({ status: 'LEASED', receipt: receiptPath, ...row }),
          authorizeRenew: () => requireProjectRenewal(checkCard, fixture), autoRenew });
      } };
      let result = { status: 'UNVERIFIED', failure: 'Dora lifecycle did not return verified cleanup' };
      try {
        result = await runDoraLease({ profile, serial, model, sdk, seconds, session }, { assertRunning });
        result = { ...result, idc: deviceIdc(idc), idcSelection: selection, ...owner, receipt: receiptPath };
        writeJson(receiptPath, result);
        if (result.status !== 'UNVERIFIED') {
          need(!fs.lstatSync(socketFile, { throwIfNoEntry: false }), 'Dora lease control socket was not deregistered');
          pending.clear();
        }
        return result;
      } catch (error) {
        result = { ...result, status: 'UNVERIFIED', failure: safeMessage(error) };
        return result;
      } finally { finish(result); }
    });
  });
}
