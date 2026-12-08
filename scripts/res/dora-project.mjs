import { readProjectAliases } from '../lib/project-aliases.mjs';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { dora, command, DoraError, need, safeMessage } from './dora-common.mjs';
import { leaseIdentity, matchesLeaseIdentity, withLeaseOwner, writeNew } from './dora-lease-common.mjs';
import { checkCandidateVendor, doraModelPattern, runDoraLease } from './dora-device.mjs';
import { actionOptions, bundlePattern, evidencePath, grant, idPattern, inspectProjectApk, isFixture, projectActions, shaPattern } from './dora-project-actions.mjs';
import { beginAndroidQuarantine, openAndroidQuarantine, requireNoQuarantine, requireRecoveryOwner } from './dora-android-quarantine.mjs';

import { doraObserveGeneration, doraObserveOptions, doraObserveRecord } from '../lib/device-observe-dora.mjs';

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

const leaseOptions = ['model', 'sdk', 'minutes', 'approved-card', 'bundle', 'sha256'];
const allowedOptions = {
  'dora-lease': leaseOptions,
  'dora-reconcile': ['prior', 'receipt'],
  'dora-status': [],
  'dora-release': [],
  'dora-renew': ['minutes'],
  ...actionOptions,
  ...doraObserveOptions,
};

function parse(verb, args) {
  need(Object.hasOwn(allowedOptions, verb), 'operation is not supported on Dora project leases');
  const options = Object.create(null);
  const allowed = [...leaseIdentity, ...(['dora-lease', 'dora-reconcile'].includes(verb) ? [] : ['lease']), ...allowedOptions[verb]];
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
  need(/^\d{1,2}$/.test(value ?? '') && Number(value) >= min && Number(value) <= 30, 'invalid bounded Dora lease duration');
  return Number(value) * 60;
}

export function taskDirectory(root, { project, task }, { shared = false,
  supplied = process.env.CODEX_WORKER_TASK_DIR } = {}) {
  need(project !== '_shared' && [project, task].every(value => idPattern.test(value ?? '') && !['.', '..'].includes(value)),
    'invalid Dora project or task');
  const dir = supplied || path.join(root, 'tasks', task);
  const canonicalRoot = fs.realpathSync(root);
  const alternateRoot = path.join(os.homedir(), 'code/.claude-data/orchestrator');
  const aliases = readProjectAliases(root), input = path.resolve(dir);
  const resolved = fs.realpathSync(dir);
  const matches = [path.dirname(canonicalRoot), fs.existsSync(alternateRoot) ? fs.realpathSync(alternateRoot) : alternateRoot].some(parent => {
    const projectDir = aliases.directory(project, slug => path.join(parent, slug));
    if (resolved !== path.join(projectDir, 'tasks', task)) return false;
    if (input === resolved) return true;
    // Allow only the old project-root link created by the rename, not a
    // symlink at the task level or a link from an unrelated project/root.
    return aliases.names(project).some(slug => {
      const oldDir = path.join(parent, slug);
      return slug !== aliases.resolve(project) && path.basename(projectDir) === aliases.resolve(project)
        && input === path.join(oldDir, 'tasks', task)
        && fs.lstatSync(oldDir, { throwIfNoEntry: false })?.isSymbolicLink()
        && fs.readlinkSync(oldDir) === path.basename(projectDir);
    });
  });
  const sharedMatch = (shared || project === 'orchestrator') && input === resolved && resolved === path.join(canonicalRoot, 'tasks', task);
  need((matches || sharedMatch) && fs.statSync(resolved).isDirectory(), 'worker task directory does not match the lease project and task');
  return resolved;
}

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

export async function discover(profile, opts, checkCandidate, call = dora) {
  const minSdk = profile.fixture.minSdk;
  const sdk = opts.sdk === undefined ? undefined : Number(opts.sdk);
  need((opts.model === undefined || boundedModel(opts.model)) && (sdk === undefined
    || /^\d{2}$/.test(opts.sdk) && sdk >= minSdk && sdk <= 99), 'invalid exact Dora model or SDK filter');
  const candidates = [];
  for (let page = 1; page <= 10; page++) {
    const listing = await call('list', '--scope', 'public', '--os', 'android', '--device-type', 'physical',
      '--country', profile.country, '--usage', 'idle', '--connect-state', 'online', '--page', String(page), '--page-size', '24',
      ...(opts.model ? ['--keyword', opts.model] : []));
    const { devices, total, page_size: size } = listing;
    need(Array.isArray(devices) && Number.isInteger(total) && total >= 0 && listing.page === page
      && Number.isInteger(size) && size > 0 && devices.length === Math.min(size, Math.max(0, total - (page - 1) * size)),
    'Dora idle public inventory is incomplete');
    for (const row of devices) {
      if (row?.type !== 1 || row.os !== 1 || row.sessionUsage !== 1 || row.country !== profile.country
        || !Number.isInteger(row.sdk) || row.sdk < minSdk || row.sdk > 99
        || opts.model && row.model !== opts.model || sdk !== undefined && row.sdk !== sdk) continue;
      try { checkCandidate(row); checkCandidateVendor(row.manufacturer); } catch (error) {
        if (!(error instanceof DoraError)) throw error;
        continue;
      }
      candidates.push(row);
    }
    if (candidates.length || page * size >= total) break;
  }
  need(candidates.length, 'no eligible idle public Dora Android matches the requested filters');
  const preferred = row => /^(samsung|google|motorola|sony)$/i.test(row.manufacturer) ? 0 : 1;
  return candidates.sort((a, b) => preferred(a) - preferred(b) || a.serial.localeCompare(b.serial))[0];
}

async function stageApk(artifact, sha256, inspect = inspectProjectApk) {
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
    need(bytes === stat.size && digest.digest('hex') === sha256, 'Dora APK does not match the card SHA-256');
    const metadata = await inspect(staged);
    return { ...metadata, sha256, artifact: staged, dispose: () => fs.rmSync(scratch, { recursive: true, force: true }) };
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

function transmit(socket, message) { socket.end(JSON.stringify(message) + '\n'); }

// A single owner process holds the host lock and private ADB for the entire
// generation. The socket exposes only typed, card-checked verbs, never ADB.
export async function serveProjectLease({ socketFile, context, ops, execute, authorizeRenew, assertRunning, publish, finalized }) {
  let close, busy = false, closing = false, interrupted, server;
  const complete = new Promise((resolve, reject) => { close = error => error ? reject(error) : resolve(); });
  const halt = error => {
    if (closing) return;
    closing = true;
    server.close();
    close(error);
  };
  const run = async (socket, line) => {
    let request;
    try { request = JSON.parse(line); } catch { return transmit(socket, { status: 'FAILED', failure: 'invalid Dora request' }); }
    const { verb, generation, ...opts } = request?.options ?? {};
    if (closing || busy || generation !== context.generation || !matchesLeaseIdentity(request?.context, context)
      || !Object.hasOwn(allowedOptions, verb) || ['dora-lease', 'dora-reconcile'].includes(verb)) {
      return transmit(socket, { status: 'FAILED', failure: 'Dora lease is busy, unavailable or did not match its exact owner' });
    }
    busy = true;
    try {
      if (verb === 'dora-release') {
        need(!Object.keys(opts).length, 'invalid Dora release options');
        halt();
        return transmit(socket, await finalized);
      }
      assertRunning();
      let result;
      if (verb === 'dora-status') {
        need(!Object.keys(opts).length, 'invalid Dora status options');
        await ops.checkpoint();
        result = leaseEvidence(context, ops);
      } else if (verb === 'dora-renew') {
        need(Object.keys(opts).length === 1, 'invalid Dora renewal options');
        const seconds = minutes(opts.minutes, 1);
        await authorizeRenew();
        ops.assertBudget();
        await ops.renew(seconds);
        result = leaseEvidence(context, ops);
      } else {
        result = await execute(verb, opts);
      }
      if (interrupted) throw interrupted;
      transmit(socket, { status: 'PASS', ...result });
    } catch (error) {
      halt(error);
      transmit(socket, await finalized);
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
  const monitor = setInterval(() => {
    try { assertRunning(); }
    catch (error) { interrupted = error; if (!busy) halt(error); }
    if (!busy && ops.remaining() <= ops.reserve()) halt(interrupted);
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
    generation: context.generation, serial: ops.serial, model: ops.model, sdk: ops.sdk,
    expiresAt: new Date(ops.deadline()).toISOString(), leaseVerified: true };
}

export async function requestProjectLease(socketFile, request) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketFile);
    const timer = setTimeout(() => socket.destroy(new DoraError('Dora response timed out; check the lease receipt')), 31 * 60_000);
    let output = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('error', error => reject(error instanceof DoraError ? error : new DoraError('Dora lease handle is not available')));
    socket.on('data', chunk => { output += chunk; if (output.length > 1024 * 1024) socket.destroy(); });
    socket.on('close', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(output)); } catch { reject(new DoraError('Dora lease reply was not verified')); }
    });
  });
}

export async function requireProjectRenewal(checkCard, fixture) {
  const decision = await checkCard();
  need(!fixture && decision.scope.doraRenew === true,
    'Dora renewal requires explicit project card scope and is never allowed for the blank-fixture trial');
}

function protectedPackageGuard(profiles) {
  const protectedProfiles = Object.values(profiles).filter(row => row.platform === 'android');
  return target => need(protectedProfiles.every(row => !row.protectedApps?.includes(target)
    && !row.accountBundleNames?.includes(target) && !row.protectedBundlePatterns?.some(pattern => new RegExp(pattern).test(target))),
  'Dora refuses protected or account app packages');
}

function appGuard(root, serial, project, guardPackage) {
  return async target => {
    guardPackage(target);
    const registry = path.join(root, 'device-apps.json');
    const claims = fs.existsSync(registry) ? JSON.parse(fs.readFileSync(registry, 'utf8')).devices : {};
    need(claims && typeof claims === 'object' && !Array.isArray(claims), 'Dora app-ownership registry is unverified');
    for (const device of new Set([label, serial, ...Object.keys(claims).filter(id => claims[id]?.[target])])) {
      const result = await command(process.execPath, [path.join(here, 'device-apps.mjs'), 'check', root, device, target, project], 'Dora device-app guard');
      need(result.code === 5 && clean(result.output) === 'UNREGISTERED' || result.code === 0 && clean(result.output) === 'OWNED-BY-YOU'
        && !claims[device]?.[target]?.replacement, 'Dora device-app guard refused; check ownership with both project owners');
    }
  };
}

export async function reconcileAndroid({ root, dir, context, prior, receipt, profile, profiles, assertRunning, runLease = runDoraLease }) {
  const pending = openAndroidQuarantine(root, dir, context, prior);
  const receiptPath = evidencePath(dir, receipt);
  need(receiptPath.endsWith('.json') && receiptPath !== prior, 'use a new JSON reconciliation receipt');
  const { serial, model, sdk, packages } = pending.record;
  const checkCandidate = row => {
    need(row.serial === serial && row.model === model && (row.sdk === undefined || row.sdk === sdk),
      'Dora reconciliation will only inspect the quarantined phone');
    candidateGuard(root, row);
  };
  checkCandidate({ serial, model });
  need(Number.isInteger(sdk) && sdk >= profile.fixture.minSdk && sdk <= 99, 'quarantined Android SDK is unverified');
  const check = () => { assertRunning(); pending.check(); };
  const guard = appGuard(root, serial, context.project, protectedPackageGuard(profiles));
  for (const { bundle } of packages) await guard(bundle);
  const absent = [];
  const session = { checkCandidate, guard, serve: async ops => {
    await ops.checkpoint();
    await ops.checkedUsers();
    for (const { bundle } of packages) {
      ops.assertBudget(55_000);
      await ops.assertAbsent(bundle);
      absent.push(bundle);
    }
    await ops.checkpoint();
  } };
  check();
  const result = await runLease({ profile, serial, model, sdk, seconds: Math.min(900, profile.maxLeaseSec), session }, { assertRunning: check });
  const verified = result.status === 'PASS' && result.leaseVerified === true && absent.length === packages.length
    && result.cleanup.release === 'generation absent' && result.cleanup.disconnect === 'disconnected'
    && result.cleanup.adb === 'stopped' && result.cleanup.registration === 'deregistered';
  const saved = { ...result, ...context, status: verified ? 'PASS' : 'UNVERIFIED', receipt: receiptPath,
    reconciliation: { prior, packages: absent, verifiedReadback: verified } };
  writeJson(receiptPath, saved);
  if (!verified) return saved;
  check();
  pending.clear();
  return { ...saved, quarantineCleared: true };
}

export async function doraProjectCli(verb, args, { root, lock, emit, profile, profiles, select = discover }) {
  const { context, lease, opts } = parse(verb, args);
  const canonicalRoot = path.join(os.homedir(), '.claude/orchestrator/_shared');
  need(os.hostname() === profile.host && fs.realpathSync(root) === fs.realpathSync(canonicalRoot),
    'Dora project leases require the main mini and its live res registry');
  if (verb === 'dora-reconcile') {
    requireRecoveryOwner();
    const dir = taskDirectory(root, context, { shared: context.project === 'dora-android' });
    need(opts.prior && opts.receipt, 'Dora reconciliation needs --prior and --receipt');
    return withLeaseOwner('Dora reconciliation owner stopped or exited', assertRunning =>
      lock(label, assertRunning, () => reconcileAndroid({ root, dir, context, prior: opts.prior,
        receipt: opts.receipt, profile, profiles, assertRunning }), { label: verb }));
  }
  if (verb !== 'dora-lease') {
    const generation = verb === 'record' && lease === undefined ? doraObserveGeneration(root, context) : lease;
    return requestProjectLease(socketPath(generation), { context, options: { verb, generation, ...opts } });
  }
  const seconds = minutes(opts.minutes, 3);
  const bundle = opts.bundle, sha256 = opts.sha256, cardId = opts['approved-card'];
  need(bundlePattern.test(bundle ?? '') && shaPattern.test(sha256 ?? ''), 'Dora lease requires an approved package and SHA-256');
  if (bundle === profile.fixture.bundle || cardId === profile.card) need(isFixture(profile, bundle, sha256, cardId), 'Dora fixture card permits only the existing blank fixture');
  const fixture = isFixture(profile, bundle, sha256, cardId);
  const dir = taskDirectory(root, context, { shared: fixture && context.project === 'dora-android' });
  const board = path.join(root, 'board');
  const checkCard = () => grant(board, context, bundle, cardId, { testSha256: sha256 });
  await checkCard();
  const generation = randomUUID().replaceAll('-', '');
  const owner = { ...context, generation };
  const socketFile = socketPath(generation);
  const receiptPath = path.join(dir, `dora-${generation}-receipt.json`);
  const guardPackage = protectedPackageGuard(profiles);
  guardPackage(bundle);
  return withLeaseOwner('Dora lease owner stopped or exited', async assertRunning => {
    return await lock(label, assertRunning, async () => {
      requireNoQuarantine(root);
      const checkCandidate = row => candidateGuard(root, row);
      const { serial, model, sdk } = await select(profile, opts, checkCandidate);
      await checkCard();
      const guard = appGuard(root, serial, context.project, guardPackage);
      await guard(bundle);
      const pending = beginAndroidQuarantine(root, receiptPath, owner, { serial, model, sdk });
      let finish;
      const finalized = new Promise(resolve => { finish = resolve; });
      const session = { checkCandidate, guard, recordInstall: pending.record, serve: async ops => {
        await ops.checkedUsers();
        await ops.checkpoint();
        const actions = projectActions({ profile, context: owner, board, dir, stage: stageApk, ops });
        const execute = (action, options) => action === 'record'
          ? doraObserveRecord(options, { dir, ops, assertRunning }) : actions(action, options);
        return serveProjectLease({ socketFile, context: owner, ops, execute, assertRunning, finalized,
          publish: row => emit({ status: 'LEASED', receipt: receiptPath, ...row }),
           authorizeRenew: () => requireProjectRenewal(checkCard, fixture) });
      } };
      let result = { status: 'UNVERIFIED', failure: 'Dora lifecycle did not return verified cleanup' };
      try {
        result = await runDoraLease({ profile, serial, model, sdk, seconds, session }, { assertRunning });
        result = { ...result, ...owner, receipt: receiptPath };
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
