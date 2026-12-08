import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { profiles } from './device-host.mjs';
import { dora, need, safeMessage } from './dora-common.mjs';
import { leaseIdentity, matchesLeaseIdentity, readDoraGrant, withLeaseOwner, writeNew } from './dora-lease-common.mjs';
import { bundlePattern, guardDoraIosApp } from './dora-ios-app.mjs';
import { checkBdc, idPattern, installTimeout, runDoraIosLease, safeOutput, serialPattern, versionPattern } from './dora-ios.mjs';

export const leaseUsage = `res device dora-lease dora-ios --minutes 6..30 --by HOLDER --project PROJECT --task TASK --ready /task/ready.json --receipt /task/release.json [--serial SERIAL] [--model MODEL] [--os VERSION]
res device VERB dora-ios --session SESSION --by HOLDER --project PROJECT --task TASK [options]
  install --bundle BUNDLE --artifact /task/App.ipa --sha256 SHA256 --approved-card CARD
  launch | terminate | get-current-app --bundle BUNDLE
  screenshot --bundle BUNDLE --out /task/screen.png
  reboot | renew --minutes 6..30 | release`;
const unknown = 'UNVERIFIED';
const modelPattern = /^iPhone (?:[1-9]\d?)(?: (?:Plus|Pro|Pro Max|mini|Air|e))?$/;
const validModel = model => modelPattern.test(model ?? '') && model !== 'iPhone 15 Pro Max';
const validSha = sha => /^[a-f0-9]{64}$/.test(sha ?? '');
const json = data => JSON.stringify(data, null, 2) + '\n';
const unsupported = {
  logs: 'BDC syslog is filtered by process name, not by verified iOS bundle',
  'open-url': 'BDC open-scheme cannot guarantee dispatch to the approved bundle',
  tap: 'BDC has no verified bundle-bound iOS element action',
  text: 'BDC has no verified bundle-bound iOS editable-field action',
  'ui-dump': 'BDC has no verified bundle-bound iOS element tree',
};
const actionOptions = {
  install: ['bundle', 'artifact', 'sha256', 'approved-card'],
  launch: ['bundle'], terminate: ['bundle'], 'get-current-app': ['bundle'],
  screenshot: ['bundle', 'out'], reboot: [], renew: ['minutes'], release: [],
};
const requiredOptions = {
  ...actionOptions,
  'dora-lease': ['minutes', 'ready', 'receipt'],
};
const duration = value => {
  need(/^(?:[6-9]|[12][0-9]|30)$/.test(value ?? ''), 'Dora iOS lease duration must be 6..30 minutes');
  return Number(value) * 60;
};
const validSession = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
// A task-scoped TMPDIR can exceed Darwin's sockaddr_un limit. Both ends
// use the short system temp path; the random directory and socket are private.
const socketDir = session => path.join(fs.realpathSync('/tmp'), `dios-${session}`);

function parse(verb, args, client = true) {
  const required = [...leaseIdentity, ...requiredOptions[verb], ...(client && verb !== 'dora-lease' ? ['session'] : [])];
  const optional = verb === 'dora-lease' ? ['serial', 'model', 'os'] : [];
  const opts = Object.create(null);
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]?.slice(2), value = args[i + 1];
    need(args[i]?.startsWith('--') && [...required, ...optional].includes(name) && !Object.hasOwn(opts, name)
      && typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value), leaseUsage);
    opts[name] = value;
  }
  need(required.every(name => opts[name]) && leaseIdentity.every(name => idPattern.test(opts[name])) && opts.task !== '.' && opts.task !== '..', leaseUsage);
  if (opts.session) need(validSession(opts.session), leaseUsage);
  if (opts.minutes) duration(opts.minutes);
  if (opts.bundle) need(bundlePattern.test(opts.bundle) && opts.bundle.length <= 255, 'invalid iOS bundle');
  if (verb === 'install') need(validSha(opts.sha256) && idPattern.test(opts['approved-card'])
    && path.isAbsolute(opts.artifact), leaseUsage);
  if (opts.serial) need(serialPattern.test(opts.serial), 'invalid Dora serial');
  if (opts.model) need(validModel(opts.model), 'Dora iOS requires a supported iPhone other than iPhone 15 Pro Max');
  if (opts.os) need(versionPattern.test(opts.os), 'Dora iOS requires a supported iOS version');
  return opts;
}

function taskOutput(root, task, file, extension) {
  safeOutput(file, extension);
  const taskDir = path.join(root, 'tasks', task), relative = path.relative(taskDir, file);
  need(relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative),
    'Dora iOS evidence must be written inside the current task directory');
}

export async function approveInstall(root, project, { bundle, sha256, 'approved-card': cardId }) {
  const localProfiles = Object.values(profiles).filter(profile => profile.platform === 'ios');
  need(!/^com\.apple(?:\.|$)/i.test(bundle) && !localProfiles.some(profile =>
    [...profile.accountBundleNames ?? [], ...profile.inPlaceOnlyApps ?? [], ...profile.protectedApps ?? []]
      .some(id => id.toLowerCase() === bundle.toLowerCase())), 'protected iOS bundles are not eligible for transient installs');
  await readDoraGrant(path.join(root, 'board'), { cardId, project, device: 'dora-ios', bundle },
    { testSha256: sha256, transport: 'dora-resign' });
}

// Persist a stop before the first write that could leave an app on the phone.
// A hard kill leaves that stop for the owner, not a stale route to reconnect to.
function quarantine(root, serial, receiptFile) {
  const file = path.join(root, 'locks', '.device-kit-dora-ios-quarantine.json');
  const read = () => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    need(stat.isFile() && stat.size <= 4096, 'Dora iOS cleanup needs owner verification');
    return { dev: stat.dev, ino: stat.ino, text: fs.readFileSync(file, 'utf8') };
  };
  const initial = read();
  const previous = initial && JSON.parse(initial.text);
  need(!previous || previous.status === unknown && previous.scope === 'serial'
    && serialPattern.test(previous.serial) && previous.serial !== serial, 'Dora iOS cleanup needs owner verification before another lease');
  let expected = initial, pending = false;
  const check = () => need(JSON.stringify(read()) === JSON.stringify(expected), 'Dora iOS quarantine changed during the lease');
  const replace = text => {
    const temp = file + '.' + randomUUID();
    try { writeNew(temp, text); check(); fs.renameSync(temp, file); }
    finally { fs.rmSync(temp, { force: true }); }
    expected = read();
  };
  const mark = () => {
    if (pending) return check();
    const marker = json({ status: unknown, receipt: receiptFile, ...(previous && { previous: previous.receipt }) });
    if (initial) replace(marker);
    else { check(); writeNew(file, marker); expected = read(); }
    pending = true;
  };
  return {
    check, mark,
    finish(uncertain) {
      if (uncertain) { mark(); return; }
      if (!pending) return;
      check();
      if (initial) replace(initial.text);
      else {
        fs.unlinkSync(file);
        need(!read(), 'Dora iOS stop removal could not be verified');
      }
    },
  };
}

const rejected = record => ['RESIGN_FAILED', 'INSTALL_FAILED', 'COMMAND_FAILED'].includes(record.outcome);
const definiteRejection = ({ outcome, evidence }) => ['RESIGN_FAILED', 'INSTALL_FAILED'].includes(outcome)
  && Number.isInteger(evidence?.exitCode) && !evidence.inconsistent && !evidence.categories?.includes('timeout')
  && evidence.categories?.some(item => ['resign-failed', 'install-failed'].includes(item));

export function leaseActions(io, { root, serial, context, stop, assertRunning, now = Date.now,
  authorize = approveInstall, guard = guardDoraIosApp } = {}) {
  const { bdc, phone, gate, budget, renew, deadline, receipt, setCleanup } = io;
  const installed = new Map();
  const guardApp = app => guard(root, serial, { ...app, project: context.project });
  const reserve = () => 25_000 + installed.size * 110_000;
  const timeFor = (duration, extra = 0) => need(now() + reserve() + duration + extra < deadline(),
    'not enough verified lease time for the action and cleanup');
  const observe = (action, cleanup = false, cap = 20_000) => phone(action, cleanup, cap);
  const own = async bundle => {
    const app = installed.get(bundle);
    need(app?.verified && !rejected(app), 'bundle has no verified install from this lease');
    await authorize(root, context.project, { bundle, sha256: app.inputSha256, 'approved-card': app.card });
    await guardApp(app);
    await observe(timeout => bdc.app(app, timeout));
    return app;
  };
  const foreground = (bundle, record) => observe(timeout => bdc.foreground(bundle, timeout, record));
  receipt.installs = [];
  setCleanup(async () => {
    for (const app of Array.from(installed.values()).reverse()) {
      app.cleanup = unknown;
      try {
        if (!await observe(timeout => bdc.contains(app.bundle, timeout), true)) {
          if (definiteRejection(app)) app.cleanup = 'absence verified';
          continue;
        }
        if (!app.baselineAbsent) continue;
        const observed = await observe(timeout => bdc.app(app, timeout), true);
        app.reported ??= observed;
        let sent = false;
        try {
          await observe(async () => {
            await guardApp(app);
            await gate(true);
            stop.check();
            sent = true;
            await bdc.uninstall(app.bundle, budget(20_000));
          }, true);
        } catch { /* Read back a possibly completed write; never resend. */ }
        if (sent && !await observe(timeout => bdc.contains(app.bundle, timeout), true)) app.cleanup = 'uninstalled; absence verified';
      } catch { /* Continue with other bundles, retaining this quarantine. */ }
    }
    if (installed.size) receipt.cleanup.apps = [...installed.values()].some(app => app.cleanup === unknown) ? unknown : 'verified';
  });
  const actions = {
    async reboot() {
      need(io.rebootSupported, 'pinned Dora iOS transport has no reboot capability');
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
      const { bundle, artifact, sha256, 'approved-card': card } = opts;
      need(!installed.has(bundle), 'each bundle can be installed only once per lease');
      timeFor(installTimeout + 90_000, 180_000);
      await authorize(root, context.project, opts);
      await guardApp({ bundle });
      const { ipa, ...metadata } = await bdc.stage(artifact, sha256);
      const record = { ...metadata, card, inputSha256: sha256, transport: 'dora-resign', baselineAbsent: true, outcome: unknown };
      try {
        need(metadata.bundle === bundle, 'the IPA bundle does not match the card scope');
        need(!await observe(timeout => bdc.contains(bundle, timeout)), 'app was already installed before this lease');
        await observe(async () => {
          await authorize(root, context.project, opts);
          await guardApp(record);
          await gate();
          timeFor(installTimeout, 180_000);
          stop.mark();
          installed.set(bundle, record); receipt.installs.push(record);
          try {
            const result = await bdc.installStaged(ipa, installTimeout);
            record.outcome = result.outcome; record.evidence = result.evidence;
          } catch (error) {
            record.evidence = { categories: [error.code === 'TIMEOUT' ? 'timeout' : 'transport-error'] };
            throw error;
          }
        });
      } finally { fs.rmSync(ipa, { force: true }); }
      need(await observe(timeout => bdc.contains(bundle, timeout)), 'app absent after BDC install');
      record.reported = await observe(timeout => bdc.app(record, timeout));
      need(!rejected(record), 'BDC reported a failed install; later actions cancelled');
      record.verified = true;
      return { install: record };
    },
    async launch({ bundle }) {
      timeFor(100_000);
      const app = await own(bundle);
      await observe(async () => { await guardApp(app); await gate(); await bdc.launch(bundle, budget(35_000)); });
      return { bundle, outcome: 'ACKNOWLEDGED' };
    },
    async terminate({ bundle }) {
      timeFor(100_000);
      const app = await own(bundle);
      await observe(async () => { await guardApp(app); await gate(); await bdc.terminate(bundle, budget(35_000)); });
      need(!await observe(timeout => bdc.processExists(bundle, timeout)), 'terminated app process still present');
      return { bundle, running: false };
    },
    async 'get-current-app'({ bundle }) {
      timeFor(60_000);
      await own(bundle);
      let evidence;
      need(await foreground(bundle, value => { evidence = value; }), 'the approved app is not in the foreground');
      return { bundle, foreground: true, evidence };
    },
    async screenshot({ bundle, out }) {
      taskOutput(root, context.task, out, '.png');
      timeFor(120_000);
      await own(bundle);
      const png = await observe(async timeout => {
        need(await bdc.foreground(bundle, timeout), 'the approved app is not in the foreground');
        await gate();
        return bdc.screenshot(budget(20_000));
      });
      need(await foreground(bundle), 'the approved app left the foreground during capture');
      need(Buffer.isBuffer(png) && png.length > 33 && png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
        && png.subarray(-12).toString('hex') === '0000000049454e44ae426082', 'BDC screenshot was not a complete PNG');
      assertRunning(); writeNew(out, png);
      return { bundle, screenshot: { path: out, sha256: createHash('sha256').update(png).digest('hex'), bytes: png.length } };
    },
    async renew({ minutes }) { return { deadline: new Date(await renew(duration(minutes))).toISOString() }; },
  };
  return { actions, reserve };
}

const reply = (socket, result) => { if (!socket.destroyed) socket.end(json(result)); };
const failure = error => ({ status: 'FAILED', failure: safeMessage(error) });

async function serve(io, { root, serial, context, stop, assertRunning, readyFile, receiptFile }) {
  const { actions, reserve } = leaseActions(io, { root, serial, context, stop, assertRunning });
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
        const result = await actions[action](opts);
        io.receipt.lastAction = action;
        reply(socket, { status: 'PASS', action, ...result });
      } catch (error) {
        io.receipt.failure = safeMessage(error);
        reply(socket, { ...failure(error), action, releaseReceipt: receiptFile });
        finish(false);
      } finally { busy = false; }
    };
    socket.on('data', receive);
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
    fs.chmodSync(endpoint, 0o600);
    assertRunning();
    writeNew(readyFile, json({ status: 'READY', session, deadline: new Date(io.deadline()).toISOString(),
      model: io.receipt.model, os: io.receipt.os, ...context }));
    timer = setInterval(() => {
      if (busy || stopping) return;
      try {
        assertRunning();
        if (Date.now() + reserve() >= io.deadline()) { io.receipt.endReason = 'automatic cleanup before expiry'; finish(true); }
      } catch { io.receipt.endReason = 'lease owner exited or interrupted'; finish(false); }
    }, 500);
    const clean = await done;
    return { clean, releaseClient };
  } finally {
    clearInterval(timer);
    server.close();
    for (const socket of clients) if (socket !== releaseClient && !socket.writableEnded) socket.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function selectPhone(profile, opts, root, call) {
  const localIds = fs.readFileSync(path.join(root, 'resources.tsv'), 'utf8').split(/\r?\n/)
    .map(line => line.split('\t')).filter(row => row[1] === 'device').map(row => row[3]?.toUpperCase());
  const result = await call('list', '--scope', 'public', '--os', 'ios', '--device-type', 'physical', '--usage', 'idle',
    '--connect-state', 'online', '--country', profile.country, '--version-min', '17', '--page-size', '100',
    ...(opts.serial ? ['--keyword', opts.serial] : []));
  const row = result.devices?.find(row => serialPattern.test(row.serial ?? '') && !localIds.includes(row.serial.toUpperCase())
    && row.type === 1 && row.os === 2 && row.sessionUsage === 1 && row.country === profile.country && validModel(row.model)
    && versionPattern.test(row.version ?? '') && (!opts.serial || opts.serial === row.serial)
    && (!opts.model || opts.model === row.model) && (!opts.os || opts.os === row.version));
  need(row, 'no eligible idle public Dora iPhone matched');
  return { serial: row.serial, model: row.model, osVersion: row.version };
}

export async function doraLeaseCli(verb, args, { profile, root, lock, call = dora, checkClient = checkBdc, runLease = runDoraIosLease }) {
  if (Object.hasOwn(unsupported, verb)) return { status: 'UNSUPPORTED', reason: unsupported[verb] };
  const opts = parse(verb, args);
  if (verb !== 'dora-lease') {
    const dir = socketDir(opts.session), endpoint = path.join(dir, 's');
    const parent = fs.lstatSync(dir, { throwIfNoEntry: false }), entry = parent && fs.lstatSync(endpoint, { throwIfNoEntry: false });
    need(parent?.isDirectory() && parent.uid === process.getuid() && !(parent.mode & 0o077)
      && entry?.isSocket() && entry.uid === process.getuid() && !(entry.mode & 0o077), 'no live private Dora iOS session');
    const send = Object.entries(opts).filter(([name]) => name !== 'session').flatMap(([name, value]) => ['--' + name, value]);
    return await new Promise((resolve, reject) => {
      const socket = net.createConnection(endpoint);
      let output = '';
      socket.setEncoding('utf8');
      socket.setTimeout(16 * 60_000, () => socket.destroy());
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
  const { ready: readyFile, receipt: receiptFile } = opts;
  need(readyFile !== receiptFile, 'use distinct ready and release receipt paths');
  taskOutput(root, context.task, readyFile, '.json'); taskOutput(root, context.task, receiptFile, '.json');
  const seconds = duration(opts.minutes);
  need(Number.isInteger(profile.maxLeaseSec) && seconds <= profile.maxLeaseSec, 'Dora iOS duration exceeds the profile limit');
  let releaseClient;
  return withLeaseOwner('Dora iOS lease owner exited or interrupted', async running => {
    checkClient(profile);
    return await lock('dora-ios', running, async () => {
      checkClient(profile);
      const target = await selectPhone(profile, opts, root, call);
      const stop = quarantine(root, target.serial, receiptFile);
      const assertRunning = () => { running(); stop.check(); };
      const operate = async io => {
        const result = await serve(io, { root, serial: target.serial, context, stop, assertRunning, readyFile, receiptFile });
        releaseClient = result.releaseClient;
        return result.clean;
      };
      try {
        const receipt = await runLease({ profile, ...target, seconds, operate }, { call, assertRunning });
        const uncertain = Object.values(receipt.cleanup).includes(unknown);
        if (uncertain) stop.mark();
        writeNew(receiptFile, json({ ...receipt, ...context, client: profile.bdc.version }));
        stop.finish(uncertain);
        if (releaseClient) reply(releaseClient, { status: receipt.status, receipt: receiptFile, cleanup: receipt.cleanup });
        return receipt;
      } finally { releaseClient?.destroySoon(); }
    });
  });
}

export const routesDoraIos = (verb, id) => id === 'dora-ios' && (verb === 'dora-lease'
  || Object.hasOwn(actionOptions, verb) || Object.hasOwn(unsupported, verb));
