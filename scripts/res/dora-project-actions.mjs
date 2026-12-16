import fs from 'node:fs';
import { androidAlerts, parseDoraUi, hierarchyFailure, readHierarchy } from './dora-ui.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseUiSelector, readDoraAndroidMarkerCard } from '../board/card-approval.mjs';
import { writeNew } from './dora-lease-common.mjs';
import { maskLogText } from '../lib/nightly-audit.mjs';
import { androidCommandRejected, androidLauncherComponent, androidProcessIds, androidResolvedComponent, platform, shellQuote } from './device-platform.mjs';
import { ownedUrlScheme } from './device-url.mjs';
import { command, DoraError, need, safeMessage } from './dora-common.mjs';
import { readAndroidAnrTrace } from './dora-android-anr.mjs';

export const shaPattern = /^[a-f0-9]{64}$/;
export const idPattern = /^[A-Za-z0-9._-]{1,120}$/;
export const bundlePattern = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
export const actionOptions = {
  install: ['bundle', 'name', 'approved-card', 'artifact', 'sha256', 'receipt', 'coverage-reference', 'coverage-reference-sha'],
  launch: ['bundle', 'name', 'approved-card', 'log-out', 'anr-out', 'observe-seconds'],
  terminate: ['bundle', 'name', 'approved-card'],
  'open-url': ['bundle', 'name', 'approved-card', 'url', 'receipt'],
  keyevent: ['bundle', 'name', 'approved-card', 'key'],
  'ui-dump': ['bundle', 'name', 'approved-card', 'out', 'task-dir'],
  tap: ['bundle', 'name', 'approved-card', 'element-text', 'element-desc', 'element-id', 'row-text', 'task-dir', 'x', 'y', 'transport'],
  text: ['bundle', 'name', 'approved-card', 'value', 'element-id', 'task-dir', 'transport'],
  swipe: ['bundle', 'name', 'approved-card', 'from-x', 'from-y', 'to-x', 'to-y', 'duration-ms', 'transport'],
  alert: ['bundle', 'name', 'approved-card', 'button'],
  screenshot: ['bundle', 'name', 'approved-card', 'out', 'transport'],
  logs: ['bundle', 'name', 'approved-card', 'out', 'tag'],
  'anr-traces': ['bundle', 'approved-card', 'out'],
  dumpsys: ['bundle', 'name', 'approved-card', 'out', 'service'],
};
const parser = fileURLToPath(new URL('./device-debug-dialog.py', import.meta.url));
const activityPattern = /^[A-Za-z0-9_.$]+$/;
const clockPattern = /^\d{10}\.\d{3,9}$/;
const sensitive = /(?:pass(?:word|phrase|code)|(?:^|[^a-z])(?:pin|otp|2fa|mfa)(?:$|[^a-z])|secret|token|api[_ -]?key|credential|session[_ -]?id|sign[_ -]?in|log[_ -]?in|account|e[_ -]?mail|user[_ -]?name|phone|verification)/i;
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const safeText = value => /^[A-Za-z][A-Za-z0-9 .,'!?_-]{0,63}$/.test(value ?? '')
  && !sensitive.test(value) && !/\d{4}|[a-z0-9_-]{20}/i.test(value)
  && value.split(/\s+/).every(word => !(/[0-9]/.test(word) && /[a-z]/i.test(word)));
const masked = value => maskLogText(value).text.split(/\r?\n/).map(line => sensitive.test(line) ? '[MASKED LINE]' : line).join('\n');

export function coverageReferenceOptions(opts) {
  const artifact = opts['coverage-reference'], sha256 = opts['coverage-reference-sha'];
  if (artifact === undefined && sha256 === undefined) return;
  need(path.isAbsolute(artifact ?? '') && artifact.endsWith('.apk') && shaPattern.test(sha256 ?? ''),
    'coverage requires --coverage-reference /absolute/approved.apk and --coverage-reference-sha SHA256');
  return { artifact, sha256 };
}

export function isFixture(profile, bundle, sha256, cardId) {
  return bundle === profile.fixture.bundle && sha256 === profile.fixture.signedSha256;
}

// Kept as a compatibility entry point: old card arguments are deliberately ignored.
export async function grant(board, context, bundle, cardId, request = {}) {
  need(bundlePattern.test(bundle ?? '') && bundle.length <= 255, 'Dora requires a valid project package');
  return { scope: { doraRenew: true, textField: request.textField }, selectors: request.selector ? [request.selector] : [] };
}

export async function requireMarkerCard(board, context, bundle, sha256, cardId) {
  need(await readDoraAndroidMarkerCard(board, { ...context, bundle, sha256, cardId, device: 'dora-android' }),
    'Dora marker exception requires an answered, approved rules-owner --approved-card pinned to this Dora Android package and APK SHA-256');
}

export function evidencePath(dir, file) {
  need(typeof file === 'string' && path.isAbsolute(file), 'Dora evidence requires an absolute, new task output path');
  const parent = fs.realpathSync(path.dirname(file));
  const relative = path.relative(dir, parent);
  const destination = path.join(parent, path.basename(file));
  need(relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    && destination === file && !fs.lstatSync(destination, { throwIfNoEntry: false }),
  'Dora evidence must be a new file in the lease task directory');
  return destination;
}

function capturePng(png) {
  need(png.length > 33 && png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    && png.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex')), 'Dora screenshot is not a complete PNG');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20), bytes: png.length };
}

export async function inspectProjectApk(artifact) {
  // The common Android inspector verifies existing signatures. This never signs.
  const metadata = platform({ platform: 'android' }, '', async (exe, args, opts) => {
    need(exe === 'sh' && args[2] === 'inspect-apk', 'unexpected APK inspection command');
    const { code, output, stderr } = await command(exe, args, 'Dora APK metadata', { timeout: opts.timeout, captureStderr: true });
    need(code === 0, 'Dora APK signature or manifest verification failed');
    return { code, stdout: output, stderr };
  });
  return metadata.artifact(artifact);
}

const failProbe = (message, details) => { throw Object.assign(new DoraError(message), { doraEvidence: details }); };

async function probe(stage, run) {
  try { return await run(); }
  catch (error) {
    if (error instanceof DoraError) error.doraEvidence ??= { stage, outcome: error.code === 'TIMEOUT' ? 'TIMEOUT' : 'UNVERIFIED' };
    throw error;
  }
}

const windowTransportMs = 10_000;
const splitWindowsTransportMs = 25_000;

export function projectActions({ profile, context, board, dir, stage, approveInstall, ops, readApproval, ui: injectedUi }) {
  const raw = async (args, timeout, operation = false, beforeDispatch) => {
    const { code, output, stderr } = await ops.device(args, timeout, { packageReply: true, operation, beforeDispatch });
    return { code, stdout: output, stderr };
  };
  const shell = (args, timeout, operation, beforeDispatch) =>
    raw(['shell', args.map(shellQuote).join(' ')], timeout, operation, beforeDispatch);
  const ui = injectedUi ?? platform({ platform: 'android' }, 'private', async (exe, args) => {
    const kind = /^'dumpsys' 'window' '(-a|displays|windows)'$/.exec(args[3])?.[1];
    need(exe === 'adb' && args[0] === '-s' && args[1] === 'private' && args[2] === 'shell' && kind,
      'unexpected Dora UI transport');
    return probe(`window-geometry:${kind}`, async () => {
      try {
        // One UI's split window list can outlast the usual ADB wall-clock cap.
        // Allow more time for its reply, not for the WindowManager service.
        const result = await shell(['dumpsys', '-t', '5', 'window', kind],
          kind === 'windows' ? splitWindowsTransportMs : windowTransportMs);
        // dumpsys can report a service timeout after emitting a partial dump.
        const expired = /^\s*(?:\*{3} SERVICE 'window' )?DUMP TIMEOUT\b/m;
        return { ...result, timedOut: expired.test(result.stdout.toString()) || expired.test(result.stderr.toString()) };
      } catch (error) {
        // The broad -a probe on One UI can exceed even the transport cap.
        // The shared window guard already has a checked split-read fallback.
        if (kind !== '-a' || !(error instanceof DoraError) || error.code !== 'TIMEOUT') throw error;
        return { code: 1, timedOut: true };
      }
    });
  });
  const readView = async (bundle, mode, selection, sameWindow, retry) => {
    const window = await probe('uiautomator-foreground-before', () => ops.foreground(bundle, true, sameWindow));
    const data = await readHierarchy(() => probe('uiautomator-dump', () => ops.device(['shell', '-tt', 'uiautomator dump /dev/tty'], 18_000)), retry);
    const parsed = spawnSync('python3', ['-I', '-B', parser, bundle, mode, JSON.stringify(selection)],
      { input: data, timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
    if (parsed.status !== 0) {
      const outcome = parsed.error?.code === 'ETIMEDOUT' ? 'TIMEOUT' : hierarchyFailure(data);
      failProbe('Dora UIAutomator hierarchy could not be verified', {
        stage: 'uiautomator-parse', outcome, ...(parsed.status !== null && { exit: parsed.status }),
      });
    }
    const view = JSON.parse(parsed.stdout);
    need(view.ownedRoot === true, 'Dora hierarchy is not owned by the approved app');
    await probe('uiautomator-foreground-after', () => ops.foreground(bundle, true, window));
    return { ...view, window };
  };
  const stable = async (bundle, mode, selection, first, retry) => {
    need(first.target, 'Dora UI selector did not resolve to a unique safe node');
    await delay(300);
    const after = await readView(bundle, mode, selection, first.window, retry);
    need(equal(after.target, first.target), 'Dora UI target changed before input');
    const [l, t, r, b] = after.target.bounds;
    const point = [Math.floor((l + r) / 2), Math.floor((t + b) / 2)];
    const issue = await ui.uiPoint(bundle, first.window, point);
    if (issue) failProbe(`Dora input window refused: ${issue.code}${issue.reason ? ` (${issue.reason})` : ''}`, {
      stage: 'window-geometry', outcome: issue.code, ...(issue.reason && { reason: issue.reason }),
      ...(issue.coveringWindow && { coveringWindow: issue.coveringWindow }),
    });
    return point;
  };
  const input = async (args, beforeDispatch) => {
    const result = await probe(`input-${args[0]}`, () => shell(['input', ...args], 8000, true, beforeDispatch));
    need(!androidCommandRejected(result), 'Dora Android input was rejected');
  };
  const pid = async bundle => {
    const p = await ops.shell('pidof', '-s', bundle);
    need(/^[1-9]\d*$/.test(p), 'Dora app PID is unverified');
    return p;
  };
  const shot = async (bundle, out, window, native = false) => {
    window = await ops.foreground(bundle, true, window);
    const png = native ? await probe('dora-native-screen', () => ops.nativeScreen())
      : await probe('screencap', () => ops.device(['exec-out', 'screencap', '-p'], 15_000, { operation: true }));
    await ops.foreground(bundle, true, window);
    const capture = capturePng(png);
    await ops.checkpoint();
    writeNew(out, png);
    return { out, ...capture };
  };
  const runs = new Map();
  const captureLogs = async (bundle, run, out, tag) => {
    need(tag === undefined || /^[A-Za-z0-9_.-]{1,80}$/.test(tag), 'invalid exact Dora logcat tag');
    const process = await pid(bundle);
    need(run?.pid === process, 'Dora logs require a launch in this lease and an unchanged app PID');
    const output = await ops.device(['logcat', '-d', `--pid=${process}`, '-T', run.since, '-v', 'threadtime',
      ...(tag ? [`${tag}:V`, '*:S'] : ['*:V'])], 120_000, { operation: true });
    need(await pid(bundle) === process, 'Dora app PID changed during log capture');
    const lines = output.toString().split(/\r?\n/).filter(line => /^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+(\d+)\s+\d+\s+[VDIWEFA]\s/.exec(line)?.[1] === process);
    await ops.checkpoint();
    writeNew(out, masked(lines.join('\n')) + '\n');
    return { out, pid: process, lines: lines.length, source: 'PID-filtered Android run-window logcat' };
  };
  const captureAnr = async (bundle, run, out) => {
    const body = await readAndroidAnrTrace(ops.device, bundle, run);
    await ops.checkpoint();
    writeNew(out, masked(body) + '\n');
    return { out, pid: run.pid, since: run.since, source: 'package/PID-filtered Android ANR trace' };
  };
  const base = (action, bundle, approvedCard) => ({ action, device: 'dora-android', project: context.project,
    task: context.task, generation: context.generation, bundle, approvedCard, observedAt: new Date().toISOString() });

  return async (action, opts) => {
    const { bundle, 'approved-card': cardId } = opts;
    let name = opts.name;
    need(Object.hasOwn(actionOptions, action) && Object.entries(opts).every(([k, value]) => actionOptions[action].includes(k)
      && typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\r\n\t\0]/.test(value)), 'invalid or forbidden Dora action options');
    need(opts.transport === undefined || opts.transport === 'native', 'unsupported Dora Android transport');
    const native = opts.transport === 'native';
    const dispatch = native ? (args, before) => probe(`dora-native-${args[0]}`, () => ops.nativeInput(args, before)) : input;
    const delivery = native ? { transport: 'native', deliveryStatus: 'sent', inputAcknowledged: false } : {};
    need(bundlePattern.test(bundle ?? '') && (!name || name.length <= 240), 'Dora requires a valid app package');
    if (opts['task-dir']) need(fs.realpathSync(opts['task-dir']) === dir, 'Dora evidence directory does not match the lease task');
    const out = opts.out ? evidencePath(dir, opts.out) : undefined;
    const receiptPath = opts.receipt ? evidencePath(dir, opts.receipt) : undefined;
    const writeReceipt = result => {
      if (receiptPath) writeNew(receiptPath, JSON.stringify(result, null, 2) + '\n');
      return result;
    };
    if (action === 'install') {
      need((!opts.sha256 || shaPattern.test(opts.sha256)) && path.isAbsolute(opts.artifact ?? '') && opts.artifact.endsWith('.apk'),
        'Dora install requires a signed APK and pinned SHA-256');
      await grant(board, context, bundle, cardId, { testSha256: opts.sha256 }, readApproval);
      if (bundle === profile.fixture.bundle && opts.sha256) need(isFixture(profile, bundle, opts.sha256, cardId),
        'Dora fixture card permits only the existing blank fixture');
      const reference = coverageReferenceOptions(opts);
      const candidate = await stage(opts.artifact, opts.sha256);
      try {
        name ??= candidate.name;
        need(candidate.bundle === bundle && candidate.name === name && (!opts.sha256 || candidate.sha256 === opts.sha256),
          'Dora signed APK metadata differs from the requested package, name or SHA-256');
        const proof = await approveInstall(candidate, reference, { board, context, cardId });
        await grant(board, context, bundle, cardId, { testSha256: opts.sha256 }, readApproval);
        const result = await ops.install({ ...candidate, cardId, ...proof }, proof?.markerException
          ? () => requireMarkerCard(board, context, bundle, candidate.sha256, cardId) : undefined);
        await ops.checkpoint();
        return writeReceipt({ ...base(action, bundle, cardId), ...result, ...proof, name, version: candidate.version, signers: candidate.signers });
      } finally { candidate.dispose(); }
    }

    let request = {}, selector;
    if (action === 'tap') {
      const kinds = ['text', 'desc', 'id'].filter(kind => opts[`element-${kind}`]);
      const coordinates = opts.x !== undefined || opts.y !== undefined;
      need(coordinates ? kinds.length === 0 && [opts.x, opts.y].every(value => /^\d{1,5}$/.test(value ?? '')) : kinds.length === 1, 'Dora tap requires one selector or x/y coordinates');
      if (!coordinates) {
      const value = opts[`element-${kinds[0]}`], row = opts['row-text'];
      need(!value.includes('@row:') && !row?.includes('@row:') && !sensitive.test(value) && (!row || !sensitive.test(row)),
        'Dora refuses login and account UI selectors');
      selector = `${kinds[0]}:${value}${row ? `@row:${row}` : ''}`;
      request = { selector };
      }
    } else if (action === 'text') {
      need(safeText(opts.value), 'Dora only accepts short, clearly non-credential test text; use a registered device for login tests');
      request = { text: opts.value };
    } else if (action === 'open-url') {
      let url;
      try { url = new URL(opts.url); } catch { /* Refuse below without printing the URL. */ }
      need(url && ownedUrlScheme(opts.url) && !url.username && !url.password && !sensitive.test(decodeURIComponent(opts.url)),
        'Dora requires a non-login app URL without account data');
      request = { url: opts.url };
    } else if (action === 'keyevent') {
      need(['HOME', 'BACK', 'POWER'].includes(opts.key), 'Dora keyevent requires card-pinned HOME, BACK or POWER');
      request = { key: opts.key };
    }
    if (action === 'alert') need(opts.button === undefined, 'Android alert --button is unsupported; automatic alerts choose the strongest supported grant');
    if (['ui-dump', 'screenshot', 'logs', 'dumpsys', 'anr-traces'].includes(action)) need(out, 'Dora action requires --out');
    await grant(board, context, bundle, cardId, request, readApproval);
    // Budget before touching the transport. Every native mutation and every
    // evidence write also has a fresh provider-generation check.
    const retry = { available: true }; // At most one extra hierarchy read per action.
    const logOut = opts['log-out'] && evidencePath(dir, opts['log-out']);
    const anrOut = opts['anr-out'] && evidencePath(dir, opts['anr-out']);
    const launchCapture = logOut || anrOut;
    const observation = opts['observe-seconds'];
    need((!logOut || logOut !== anrOut) && (observation === undefined || launchCapture
      && /^\d{1,2}$/.test(observation) && Number(observation) <= 60), 'Dora launch evidence needs distinct outputs and 0..60 observation seconds');
    const observeMs = Number(observation ?? 15) * 1000;
    ops.assertBudget(launchCapture ? 100_000 + observeMs + (logOut ? 120_000 : 0) + (anrOut ? 40_000 : 0)
      : ['tap', 'text'].includes(action) ? 155_000 + splitWindowsTransportMs - windowTransportMs
      : action === 'ui-dump' ? 90_000 : action === 'logs' ? 170_000 : 65_000);
    const app = await ops.verify(bundle);
    const { markerException } = app;
    const recheckMarker = markerException ? async () => {
      need(cardId === markerException, 'Dora marker exception requires the same --approved-card used at install');
      await requireMarkerCard(board, context, bundle, app.sha256, cardId);
    } : undefined;
    if (markerException) {
      need(['launch', 'open-url', 'logs', 'anr-traces'].includes(action), 'Dora marker exception allows only launch, deeplink and launch evidence');
      await recheckMarker();
    } else need(action !== 'anr-traces' && !launchCapture, 'Dora launch evidence options require the card-pinned marker exception');
    name ??= app.name;
    need(app.name === name, 'Dora app name differs from the install claim');
    const recheck = () => grant(board, context, bundle, cardId,
      { ...request, textField: opts['element-id'] ? 'id:' + opts['element-id'] : undefined }, readApproval);
    const decision = await recheck();
    const labels = decision.selectors.map(parseUiSelector);
    if (['tap', 'swipe'].includes(action)) await androidAlerts(ops, bundle, name, retry);
    let result;
    if (action === 'launch' || action === 'open-url') {
      const intent = action === 'launch' ? ['-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-p', bundle]
        : ['-a', 'android.intent.action.VIEW', '-d', opts.url, '-p', bundle];
      const fixture = action === 'launch' && isFixture(profile, bundle, app.sha256, cardId);
      const resolved = fixture ? null : await shell(['cmd', 'package', 'resolve-activity', '--brief', '--query-flags', '65536', '--user', '0', ...intent]);
      let component = fixture ? `${bundle}/${profile.fixture.activity}`
        : !androidCommandRejected(resolved) && androidResolvedComponent(resolved.stdout.toString(), bundle);
      if (!component && !fixture && action === 'launch') {
        const listed = await shell(['cmd', 'package', 'query-activities', '--brief', '--user', '0', ...intent]);
        component = !androidCommandRejected(listed) && androidLauncherComponent(listed.stdout.toString(), bundle);
      }
      need(component && activityPattern.test(component.split('/')[1]), 'Dora could not resolve a unique approved app activity');
      await ops.prepareScreen(markerException ? { wake: false } : undefined);
      const clock = await ops.shell('date', markerException ? '+%s.%N|%Y-%m-%d %H:%M:%S' : '+%s.%N');
      const [since, local] = markerException ? clock.split('|') : [clock];
      need(clockPattern.test(since) && (!markerException || /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(local)), 'Dora Android log window clock is unverified');
      const attempt = markerException ? { since, local } : { since };
      let launchError;
      try {
        let started;
        try {
          started = await shell(['am', 'start', '-W', '--user', '0', ...(fixture ? [] : intent), '-n', component], 20_000, true,
            recheckMarker && (async () => { await recheckMarker(); runs.set(bundle, attempt); }));
        } finally {
          if (markerException && runs.get(bundle) === attempt) {
            try { attempt.pid = await pid(bundle); } catch { /* No attributed evidence without a verified PID. */ }
          }
        }
        need(!androidCommandRejected(started) && /^Status:\s+ok\s*$/m.test(started.stdout.toString()), 'Dora app launch was not confirmed');
        let alerts = markerException ? 'skipped (marker exception)' : undefined;
        if (!markerException) {
          try { alerts = await androidAlerts(ops, bundle, name, retry); }
          catch (error) {
            if (!/UI observation could not be parsed/.test(error?.message ?? '')) throw error;
            alerts = 'UNVERIFIED';
          }
        }
        const window = await ops.foreground(bundle, true);
        const process = await pid(bundle);
        if (attempt.pid) need(process === attempt.pid, 'Dora app PID changed during launch');
        attempt.pid = process;
        runs.set(bundle, attempt);
        result = { foreground: true, window, pids: [process], since, alerts };
      } catch (error) { launchError = error; }
      if (launchCapture && runs.get(bundle) === attempt) {
        // Capture before returning failure: the controller closes the lease on a failed launch.
        if (attempt.pid && observeMs) await delay(observeMs);
        const evidence = { markerException, stage: 'launch-evidence', since, ...(attempt.pid && { pid: attempt.pid }) };
        for (const [field, output, capture] of [['logcat', logOut, captureLogs], ['anrTrace', anrOut, captureAnr]]) {
          if (!output) continue;
          try {
            need(attempt.pid, 'Dora launch has no verified PID');
            await ops.verify(bundle);
            await recheckMarker();
            evidence[field] = { status: 'PASS', ...await capture(bundle, attempt, output) };
          } catch (error) {
            evidence[field] = { status: 'UNVERIFIED', reason: safeMessage(error) };
          }
        }
        if (launchError instanceof DoraError) launchError.doraEvidence = { ...launchError.doraEvidence, ...evidence };
        if (result) result.evidence = evidence;
      }
      if (launchError) throw launchError;
    } else if (action === 'terminate') {
      const stopped = await shell(['am', 'force-stop', '--user', '0', bundle], 8000, true);
      need(!androidCommandRejected(stopped), 'Dora app termination was rejected');
      const processes = await ops.shell('ps', '-A', '-o', 'PID,NAME');
      need(!androidProcessIds(processes, bundle).length, 'Dora app process still present after termination');
      runs.delete(bundle);
      result = { stopped: true, pids: [] };
    } else if (action === 'alert') {
      result = { alerts: await androidAlerts(ops, bundle, name, retry) };
    } else if (action === 'ui-dump') {
      const view = await readView(bundle, 'ui-dump', { labels }, undefined, retry);
      await ops.checkpoint();
      writeNew(out, view.dump + '\n');
      result = { out, foreground: true };
    } else if (action === 'swipe' || action === 'tap' && opts.x !== undefined) {
      const coordinates = action === 'tap' ? [opts.x, opts.y] : ['from-x', 'from-y', 'to-x', 'to-y'].map(field => opts[field]);
      need(coordinates.every(value => /^\d{1,5}$/.test(value ?? '')), 'Dora requires bounded coordinates');
      const window = await ops.foreground(bundle, true);
      for (let i = 0; i < coordinates.length; i += 2) {
        need(!await ui.uiPoint(bundle, window, coordinates.slice(i, i + 2).map(Number)), 'Dora input point is outside the owned app');
      }
      const duration = opts['duration-ms'] ?? '300';
      need(/^\d{1,4}$/.test(duration) && Number(duration) > 0 && Number(duration) <= 5000, 'invalid swipe duration');
      await dispatch([action, ...coordinates, ...(action === 'swipe' ? [duration] : [])]);
      await ops.foreground(bundle, true);
      result = { ...(!native && { [action === 'tap' ? 'tapped' : 'swiped']: true }), ...delivery, foreground: true };
    } else if (action === 'tap' || action === 'text') {
      const fixtureProbe = action === 'tap' && isFixture(profile, bundle, app.sha256, cardId) && selector === 'text:Dora Trial Fixture';
      const mode = action === 'text' ? 'ui-field' : fixtureProbe ? 'ui-fixture-tap' : 'ui-tap';
      let field = action === 'text' && decision.scope.textField;
      if (action === 'text' && !field) {
        await ops.foreground(bundle, true);
        const xml = await ops.device(['shell', '-tt', 'uiautomator dump /dev/tty'], 18_000);
        field = parseDoraUi('focused', bundle, name, xml).field;
      }
      if (action === 'text') need(field && !sensitive.test(field), 'Dora refuses account data entry fields');
      const target = fixtureProbe ? ['text', 'Dora Trial Fixture\nR-DORA-A93C', null] : parseUiSelector(field || selector);
      const selection = { target, labels };
      const first = await readView(bundle, mode, selection, undefined, retry);
      const point = await stable(bundle, mode, selection, first, retry);
      await ops.foreground(bundle, true, first.window);
      const beforeDispatch = async () => {
        const current = await recheck();
        if (field && current.scope.textField) need(current.scope.textField === field, 'Dora text field changed before input');
      };
      if (action === 'tap') {
        await dispatch(['tap', ...point], beforeDispatch);
        try {
          const capture = await probe('post-tap-screenshot', () => shot(bundle,
            evidencePath(dir, path.join(dir, `dora-tap-${randomUUID()}.png`)), first.window, native));
          result = { ...(!native && { tapped: true }), ...delivery, foreground: true, bounds: first.target.bounds, capture };
        } catch (error) {
          if (error instanceof DoraError) error.doraEvidence = { ...error.doraEvidence, tapDispatch: native ? 'SENT' : 'INPUT_CONFIRMED' };
          throw error;
        }
      } else {
        await dispatch(['text', native ? opts.value : opts.value.replaceAll(' ', '%s')], beforeDispatch);
        const after = await readView(bundle, mode, selection, first.window, retry);
        const [l, t, r, b] = first.target.bounds, [l2, t2, r2, b2] = after.target?.bounds ?? [];
        need(after.target && equal(after.target.node, first.target.node) && l === l2 && t === t2 && b === b2 && r2 <= r && r2 > l2,
          'Dora editable field could not be reverified after input');
        result = { textSent: true, ...delivery, foreground: true, submitted: false, bounds: first.target.bounds, afterBounds: after.target.bounds };
      }
    } else if (action === 'screenshot') {
      result = { ...await shot(bundle, out, undefined, native), ...(native && { transport: 'native' }), foreground: true };
    } else if (action === 'keyevent') {
      const before = await ops.foreground(bundle, true);
      if (opts.key === 'POWER') ops.markPower(await ops.screenState());
      await input(['keyevent', `KEYCODE_${opts.key}`]);
      if (opts.key === 'POWER') {
        const state = await ops.screenState();
        need(state.screen === 'off-or-dozing', 'Dora POWER screen-off readback is unverified');
        result = { key: opts.key, screen: state.screen };
      } else if (opts.key === 'BACK') {
        result = { key: opts.key, foreground: true, window: await ops.foreground(bundle, true) };
      } else {
        const window = await ops.dump('keyeventWindow', 'window', 'displays');
        need(window.outcome === 'PASS' && /^\s*mCurrentFocus=Window\{(?!null)[^{}\n]+\}/m.test(window.output)
          && !window.output.split('\n').some(line => line.trim().startsWith(`mCurrentFocus=Window{${before} `)
            || line.includes(` u0 ${bundle}/`)), 'Dora HOME navigation readback is unverified');
        result = { key: opts.key, foreground: false };
      }
    } else if (action === 'anr-traces') {
      result = await captureAnr(bundle, runs.get(bundle), out);
    } else if (action === 'logs') {
      result = await captureLogs(bundle, runs.get(bundle), out, opts.tag);
    } else {
      const services = { activity: ['activity', '-p', bundle, 'activities'], package: ['package', bundle], meminfo: ['meminfo', '--package', bundle] };
      need(Object.hasOwn(services, opts.service), 'Dora dumpsys accepts only package-scoped activity, package or meminfo');
      const args = ['dumpsys', '-t', '5', ...services[opts.service]];
      const dump = await shell(args, 12_000, true);
      const body = dump.stdout.toString();
      need(!androidCommandRejected(dump) && !/DUMP TIMEOUT|dump timed out|permission denial|can.t find service/i.test(body)
        && body.includes(bundle), 'Dora package-scoped dump did not return verified evidence');
      await ops.checkpoint();
      writeNew(out, masked(body));
      result = { out, service: opts.service };
    }
    if (['tap', 'swipe'].includes(action)) result.alerts = await androidAlerts(ops, bundle, name, retry);
    await ops.checkpoint();
    return writeReceipt({ ...base(action, bundle, cardId), ...result, ...(markerException && { markerException }) });
  };
}
