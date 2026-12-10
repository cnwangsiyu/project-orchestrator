import fs from 'node:fs';
import { iosAlerts } from './dora-ui.mjs';
import { taskDirectory } from './dora-lease-common.mjs';
import os from 'node:os';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { dora, need, safeMessage, detail, findOccupied, matchGeneration } from './dora-common.mjs';
import { beginIosQuarantine, requireNoIosQuarantine, openIosQuarantine } from './dora-ios-quarantine.mjs';
import { doraDeviceLock, leaseIdentity, matchesLeaseIdentity, readDoraGrant, withLeaseOwner, writeNew } from './dora-lease-common.mjs';
import { bundlePattern, guardDoraIosApp } from './dora-ios-app.mjs';
import { checkBdc, idPattern, installTimeout, runDoraIosLease, safeOutput, serialPattern, versionPattern } from './dora-ios.mjs';
import { cancelEdgeIos, doraAutoRenew, edgeTerminal, officialDora, readEdgeIos, submitEdgeIos } from './dora-official.mjs';
import { pinnedIpaUrl, preparePinnedIpa, readPinnedIpaReceipt } from './dora-ios-url.mjs';
import { snapshot } from './dora-journal.mjs';

export const leaseUsage = `res device dora-lease dora-ios --minutes 1..240 --by HOLDER --project PROJECT --task TASK --ready /task/ready.json --receipt /task/release.json [--serial SERIAL] [--model MODEL] [--os VERSION]
res device VERB dora-ios --session SESSION --by HOLDER --project PROJECT --task TASK [options]
  install --bundle BUNDLE --artifact /task/App.ipa --sha256 SHA256 [--approved-card LEGACY]
  launch | terminate | get-current-app --bundle BUNDLE
  screenshot --bundle BUNDLE --out /task/screen.png
  reboot | renew --minutes 1..240 | release`;
const unknown = 'UNVERIFIED';
const modelPattern = /^iPhone (?:[1-9]\d?)(?: (?:Plus|Pro|Pro Max|mini|Air|e))?$/;
const validModel = model => modelPattern.test(model ?? '') && model !== 'iPhone 15 Pro Max';
const validSha = sha => /^[a-f0-9]{64}$/.test(sha ?? '');
const json = data => JSON.stringify(data, null, 2) + '\n';
const unsupported = {
  record: 'Dora iOS recording is unsupported',
  screenrecord: 'Dora iOS recording is unsupported',
  'open-url': 'BDC open-scheme cannot guarantee dispatch to the approved bundle',
  'ui-dump': 'BDC has no verified bundle-bound iOS element tree',
};
const actionOptions = {
  install: ['bundle', 'artifact', 'sha256'],
  launch: ['bundle'], terminate: ['bundle'], 'get-current-app': ['bundle'], 'cert-info': [],
  logs: ['bundle', 'out'],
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

function parse(verb, args, client = true) {
  const required = [...leaseIdentity, ...requiredOptions[verb], ...(client && !controllerVerbs.includes(verb) ? ['session'] : [])];
  const optional = ['approved-card', ...(verb === 'dora-lease' ? ['serial', 'model', 'os', 'minutes', 'auto-renew-max-minutes', 'ready', 'receipt', 'task-dir'] : verb === 'dora-cleanup' ? ['receipt', 'task-dir'] : verb === 'dora-verify-url' ? ['task-dir'] : verb === 'install' ? ['transport', 'url-file', 'url-receipt'] : verb === 'tap' ? ['x', 'y', 'element-id', 'element-text', 'element-desc'] : verb === 'swipe' ? ['duration-ms'] : verb === 'alert' ? ['button'] : verb === 'logs' ? ['seconds'] : [])];
  const opts = Object.create(null);
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]?.slice(2), value = args[i + 1];
    need(args[i]?.startsWith('--') && [...required, ...optional].includes(name) && !Object.hasOwn(opts, name)
      && typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value), leaseUsage);
    opts[name] = value;
  }
  need(required.every(name => opts[name]) && leaseIdentity.every(name => idPattern.test(opts[name])) && opts.task !== '.' && opts.task !== '..', leaseUsage);
  if (opts.session) need(validSession(opts.session), leaseUsage);
  if (opts.minutes) duration(opts.minutes ?? '30');
  if (opts.bundle) need(bundlePattern.test(opts.bundle) && opts.bundle.length <= 255, 'invalid iOS bundle');
  if (verb === 'install') need(validSha(opts.sha256)
    && path.isAbsolute(opts.artifact), leaseUsage);
  if (opts.serial) need(serialPattern.test(opts.serial), 'invalid Dora serial');
  if (opts.model) need(validModel(opts.model), 'Dora iOS requires a supported iPhone other than iPhone 15 Pro Max');
  if (opts.os) need(versionPattern.test(opts.os), 'Dora iOS requires a supported iOS version');
  return opts;
}

function taskOutput(root, context, file, extension, supplied) {
  safeOutput(file, extension);
  const taskDir = root === path.join(os.homedir(), '.claude/orchestrator/_shared')
    ? taskDirectory(root, context, { supplied }) : path.join(root, 'tasks', context.task);
  const relative = path.relative(taskDir, file);
  need(relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative),
    'Dora iOS evidence must be written inside the current task directory');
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

export function leaseActions(io, { root, serial, context, stop, assertRunning, now = Date.now, taskDir,
  authorize = approveInstall, guard = guardDoraIosApp, submitEdge = submitEdgeIos, readEdge = readEdgeIos,
  cancelEdge = cancelEdgeIos, official = officialDora, pause = delay } = {}) {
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
        if (app.edge) {
          let status = await readEdge(serial, app.edge);
          if (!edgeTerminal(status) && io.providerGeneration === app.edge.providerGeneration) {
            await gate(true); stop.check();
            try { await cancelEdge(app.edge.taskId); } catch { /* Read back; never resend. */ }
            status = await readEdge(serial, app.edge);
          }
          app.edgeStatus = status;
          if (!edgeTerminal(status)) continue;
        }
        if (!await observe(timeout => bdc.contains(app.bundle, timeout), true)) {
          if (definiteRejection(app) || app.recovering || app.edge && app.edgeStatus !== 'succeeded') app.cleanup = 'absence verified';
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
      const { bundle, artifact, sha256, 'approved-card': card, transport,
        'url-file': urlFile, 'url-receipt': urlReceipt } = opts;
      need(!installed.has(bundle), 'each bundle can be installed only once per lease');
      const edge = transport === 'edge';
      need(edge ? !!urlFile && !!urlReceipt : transport === undefined && !urlFile && !urlReceipt,
        'Dora iOS Edge requires --transport edge, --url-file and --url-receipt');
      let url, urlProof;
      if (edge) {
        need(taskDir && typeof io.providerGeneration === 'string' && io.providerGeneration.length > 0
          && [urlFile, urlReceipt, artifact].every(file => path.dirname(file) === taskDir && path.normalize(file) === file),
          'Dora Edge URL, proof and pinned IPA must be in the active task directory');
        url = pinnedIpaUrl(snapshot(urlFile).text.trim());
        urlProof = readPinnedIpaReceipt(urlReceipt, { url, artifact, sha256 }, now());
      }
      const installBudget = edge ? 220_000 : installTimeout;
      timeFor(installBudget + 90_000, 180_000);
      await authorize(root, context.project, opts);
      await guardApp({ bundle });
      const { ipa, ...metadata } = await bdc.stage(artifact, sha256);
      const record = { ...metadata, card, inputSha256: sha256, transport: edge ? 'dora-edge-resign' : 'dora-resign',
        baselineAbsent: true, outcome: unknown, ...(edge && { edge: { providerGeneration: io.providerGeneration } }) };
      try {
        need(metadata.bundle === bundle, 'the IPA bundle does not match the requested bundle');
        need(!await observe(timeout => bdc.contains(bundle, timeout)), 'app was already installed before this lease');
        await observe(async () => {
          await authorize(root, context.project, opts);
          await guardApp(record);
          await gate();
          timeFor(installBudget, 180_000);
          if (edge) {
            const latest = readPinnedIpaReceipt(urlReceipt, { url, artifact, sha256 }, now());
            need(JSON.stringify(latest) === JSON.stringify(urlProof), 'Dora Edge URL proof changed before dispatch');
          }
          stop.recordInstall?.(record);
          stop.mark();
          installed.set(bundle, record); receipt.installs.push(record);
          try {
            if (edge) {
              const end = now() + installBudget;
              record.edge = { ...record.edge, taskId: await submitEdge(serial, url) };
              stop.recordEdgeTask(bundle, record.edge);
              do {
                await gate();
                record.edgeStatus = await readEdge(serial, record.edge);
                if (edgeTerminal(record.edgeStatus)) break;
                await pause(2000);
              } while (now() + 24_000 < end);
              need(record.edgeStatus === 'succeeded', 'Dora Edge install did not reach succeeded; do not resend');
              record.outcome = 'CONFIRMED';
            } else {
              const result = await bdc.installStaged(ipa, installTimeout);
              record.outcome = result.outcome; record.evidence = result.evidence;
            }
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
      const alerts = await iosAlerts(bdc, bundle, app.name, observe);
      return { bundle, outcome: 'ACKNOWLEDGED', alerts };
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
      taskOutput(root, context, out, '.png');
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
    async logs({ bundle, out, seconds = '10' }) {
      taskOutput(root, context, out, '.log');
      need(/^\d{1,3}$/.test(seconds) && Number(seconds) > 0 && Number(seconds) <= 300, 'logs require 1..300 seconds');
      timeFor(Number(seconds) * 1000 + 60_000);
      const app = await own(bundle);
      need(await observe(timeout => bdc.processExists(bundle, timeout)), 'test app is not running');
      const text = await observe(timeout => bdc.logs(app, Number(seconds), timeout), false, Number(seconds) * 1000 + 10_000);
      need(await observe(timeout => bdc.processExists(bundle, timeout)), 'test app stopped during logs');
      writeNew(out, text);
      return { bundle, out, source: 'BDC syslog filtered by the verified IPA executable name', seconds: Number(seconds) };
    },
    async alert({ bundle, button }) {
      const app = await own(bundle);
      timeFor(120_000);
      return { bundle, alerts: await iosAlerts(bdc, bundle, app.name, observe, button) };
    },
    async tap(opts) {
      const { bundle } = opts;
      const app = await own(bundle);
      timeFor(150_000);
      await iosAlerts(bdc, bundle, app.name, observe);
      need(await foreground(bundle), 'test app is not in the foreground');
      const point = await observe(timeout => bdc.point(bundle, opts, timeout));
      need(await foreground(bundle), 'test app left the foreground before tap');
      await observe(timeout => bdc.tap(bundle, point, timeout));
      const alerts = await iosAlerts(bdc, bundle, app.name, observe);
      need(await foreground(bundle), 'test app left the foreground after tap');
      return { bundle, tapped: true, alerts };
    },
    async text({ bundle, value }) {
      const app = await own(bundle);
      timeFor(120_000);
      need(typeof value === 'string' && value.length <= 1024 && !/[\x00-\x1f]/.test(value), 'invalid test text');
      await iosAlerts(bdc, bundle, app.name, observe);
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
      await iosAlerts(bdc, bundle, app.name, observe);
      need(await foreground(bundle), 'test app is not in the foreground');
      await observe(timeout => bdc.swipe(bundle, points, Number(duration) / 1000, timeout));
      const alerts = await iosAlerts(bdc, bundle, app.name, observe);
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
const failure = error => ({ status: 'FAILED', failure: safeMessage(error) });

async function serve(io, { root, serial, context, stop, assertRunning, taskDir, readyFile, receiptFile, autoRenew, emit = () => {} }) {
  const { actions, reserve } = leaseActions(io, { root, serial, context, stop, assertRunning, taskDir });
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
        const result = action === 'renew' && autoRenew
          ? { deadline: new Date(await io.renew(duration(opts.minutes), autoRenew.deadline)).toISOString() }
          : await actions[action](opts);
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
    const ready = { status: 'READY', session, deadline: new Date(io.deadline()).toISOString(),
      model: io.receipt.model, os: io.receipt.os, receipt: receiptFile, ...context };
    writeNew(readyFile, json(ready));
    emit(ready);
    timer = setInterval(async () => {
      if (busy || stopping) return;
      try { assertRunning(); }
      catch { io.receipt.endReason = 'lease owner exited or interrupted'; finish(false); return; }
      if (Date.now() + reserve() >= io.deadline()) {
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
  const row = result.devices?.find(row => {
    try { requireNoIosQuarantine(root, row.serial); } catch { return false; }
    return serialPattern.test(row.serial ?? '') && !localIds.includes(row.serial.toUpperCase())
    && row.type === 1 && row.os === 2 && row.sessionUsage === 1 && row.country === profile.country && validModel(row.model)
    && versionPattern.test(row.version ?? '') && (!opts.serial || opts.serial === row.serial)
    && (!opts.model || opts.model === row.model) && (!opts.os || opts.os === row.version); });
  need(row, 'no eligible idle public Dora iPhone matched');
  return { serial: row.serial, model: row.model, osVersion: row.version };
}

export async function doraLeaseCli(verb, args, { profile, root, lock, call = dora, checkClient = checkBdc, runLease = runDoraIosLease, operate: oneShot, emit = () => {} }) {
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
  const dir = root === path.join(os.homedir(), '.claude/orchestrator/_shared') ? taskDirectory(root, context, { supplied: opts['task-dir'] ?? process.env.CODEX_WORKER_TASK_DIR }) : path.join(root, 'tasks', context.task);
  const readyFile = opts.ready ?? path.join(dir, `dora-ios-ready-${randomUUID()}.json`);
  const receiptFile = opts.receipt ?? path.join(dir, `dora-ios-receipt-${randomUUID()}.json`);
  need(readyFile !== receiptFile, 'use distinct ready and release receipt paths');
  taskOutput(root, context, readyFile, '.json', dir); taskOutput(root, context, receiptFile, '.json', dir);
  const seconds = verb === 'dora-cleanup' ? Math.min(1800, profile.maxLeaseSec) : duration(opts.minutes ?? '30');
  need(Number.isInteger(profile.maxLeaseSec) && seconds <= profile.maxLeaseSec, 'Dora iOS duration exceeds the profile limit');
  const totalSeconds = opts['auto-renew-max-minutes'] ? duration(opts['auto-renew-max-minutes']) : null;
  need(totalSeconds === null || !oneShot && seconds >= 600 && totalSeconds > seconds && totalSeconds <= profile.maxLeaseSec,
    'Dora auto-renew requires a controller lease of at least 10 minutes and a larger total cap within the profile limit');
  const autoRenew = totalSeconds === null ? null : { seconds, deadline: Date.now() + totalSeconds * 1000 };
  let releaseClient;
  return withLeaseOwner('Dora iOS lease owner exited or interrupted', async running => {
    checkClient(profile);
    const recovery = verb === 'dora-cleanup' ? openIosQuarantine(root, context, opts.prior) : null;
    if (recovery) {
      const relative = path.relative(dir, opts.prior);
      need(path.isAbsolute(opts.prior) && path.normalize(opts.prior) === opts.prior
        && relative && relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative)
        && fs.realpathSync(path.dirname(opts.prior)) === path.dirname(opts.prior),
      'Dora cleanup receipt must belong to this task');
      need(serialPattern.test(recovery.state.serial ?? '') && validModel(recovery.state.model) && versionPattern.test(recovery.state.osVersion ?? ''), 'Dora cleanup target is unverified');
    }
    const target = recovery ? recovery.state : await selectPhone(profile, opts, root, call);
    return await lock(doraDeviceLock('ios', target.serial), running, async () => {
      checkClient(profile);
      if (!recovery) requireNoIosQuarantine(root, target.serial);
      const stop = recovery ?? beginIosQuarantine(root, target, receiptFile, context);
      let resume;
      if (recovery?.state.providerGeneration) {
        const current = detail(await call('get', '--serial', target.serial), target.serial);
        const occupied = await findOccupied(call, target.serial);
        if (matchGeneration(current, occupied, recovery.state.providerGeneration)) resume = recovery.state.providerGeneration;
        else need(current.session.usage === 1 && !occupied, 'cleanup phone is in use by another occupation');
      }
      const assertRunning = () => { running(); stop.check(); };
      const operate = async io => {
        if (recovery) {
          const { recover } = leaseActions(io, { root, serial: target.serial, context, stop, assertRunning });
          await recover(recovery.state.installs);
          return true;
        }
        if (oneShot) {
          const { actions } = leaseActions(io, { root, serial: target.serial, context, stop, assertRunning });
          await oneShot((action, options) => actions[action](options), { device: 'dora-ios', ...context });
          return true;
        }
        const result = await serve(io, { root, serial: target.serial, context, stop, assertRunning, taskDir: dir, readyFile, receiptFile, autoRenew, emit });
        releaseClient = result.releaseClient;
        return result.clean;
      };
      try {
        const receipt = await runLease({ profile, ...target, seconds, operate, resume, recordLease: stop.recordLease }, { call, assertRunning });
        const uncertain = Object.values(receipt.cleanup).includes(unknown) || !!recovery && (receipt.status !== 'PASS'
          || receipt.installs?.length !== recovery.state.installs.length);
        if (uncertain) stop.mark();
        writeNew(receiptFile, json({ ...receipt, ...context, client: profile.bdc.version }));
        stop.finish(uncertain);
        if (releaseClient) reply(releaseClient, { status: receipt.status, receipt: receiptFile, cleanup: receipt.cleanup });
        return receipt;
      } finally { releaseClient?.destroySoon(); }
    });
  });
}

export const routesDoraIos = (verb, id) => id === 'dora-ios' && (controllerVerbs.includes(verb)
  || Object.hasOwn(actionOptions, verb) || Object.hasOwn(unsupported, verb));
