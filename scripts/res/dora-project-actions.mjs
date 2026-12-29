import fs from 'node:fs';
import { androidAlerts, hierarchyFailure, hierarchyShape, observeHierarchy, parseAndroidUi } from './dora-ui.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseUiSelector, readDoraAndroidMarkerCard } from '../board/card-approval.mjs';
import { writeNew } from './dora-lease-common.mjs';
import { maskDeviceTestLog } from './device-test-log.mjs';
import { maskLogText } from '../lib/nightly-audit.mjs';
import { androidCommandRejected, androidLauncherComponent, androidPackageProcesses, androidResolvedComponent, platform, shellQuote } from './device-platform.mjs';
import { androidRegionFallbacks, androidRegionLog, expectedRegion, regionOptions, regionSummary } from './device-region.mjs';
import { ownedUrlScheme } from './device-url.mjs';
import { command, DoraError, need, safeMessage, together } from './dora-common.mjs';
import { readAndroidAnrEvents, readAndroidAnrTrace } from './dora-android-anr.mjs';
import { defaultLogMiB } from './dora-log-retention.mjs';
import { exclusiveAppUid, mergeLogRows, startEarlyLogcat, uidLogcatArgs, uidLogRow } from './dora-android-logcat.mjs';

export const shaPattern = /^[a-f0-9]{64}$/;
export const idPattern = /^[A-Za-z0-9._-]{1,120}$/;
export const bundlePattern = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
export const actionOptions = {
  install: ['bundle', 'name', 'approved-card', 'artifact', 'sha256', 'receipt', 'coverage-reference', 'coverage-reference-sha'],
  launch: ['bundle', 'name', 'approved-card', 'log-out', 'anr-out', 'observe-seconds', 'accept-prompts'],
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
  'logs-stream-start': ['bundle', 'task-dir', 'max-mib', 'keep-tags', 'keep-uid'],
  'logs-stream-stop': ['task-dir'],
  region: ['bundle', 'approved-card', ...regionOptions],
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

export function checkDoraAndroidAppUrl(value) {
  let url;
  try { url = new URL(value); } catch { /* Refuse below without printing the URL. */ }
  need(url && ownedUrlScheme(value) && !url.username && !url.password && !sensitive.test(decodeURIComponent(value)),
    'Dora requires a non-login app URL without account data');
}

export const androidObservationSeconds = value => /^\d{1,2}$/.test(value ?? '') && Number(value) <= 60;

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

export const inputActions = new Set(['tap', 'swipe', 'text']);

// NOT_SENT: the input command never started. SENT: it returned success.
// UNKNOWN: it started, but its result was lost or refused. Only NOT_SENT is safe to repeat.
export function withInputStatus(error, inputStatus) {
  const failure = error instanceof DoraError ? error : Object.assign(new DoraError(safeMessage(error)),
    { syscall: error?.syscall, endsLease: error?.endsLease || !error?.syscall });
  failure.doraEvidence = { ...failure.doraEvidence, inputStatus };
  return failure;
}

// A page that is still opening may briefly have no focus, or change windows during capture.
const settlingFocus = new Set(['WINDOW_CHANGED', 'NO_FOCUSED_WINDOW']);
const settleMs = 15_000;

const failProbe = (message, details) => { throw Object.assign(new DoraError(message), { doraEvidence: details }); };

async function probe(stage, run) {
  try { return await run(); }
  catch (error) {
    if (error instanceof DoraError) error.doraEvidence = { stage, outcome: error.code === 'TIMEOUT' ? 'TIMEOUT' : 'UNVERIFIED', ...error.doraEvidence };
    throw error;
  }
}

const windowTransportMs = 10_000;
// Two equal readings this far apart show that a target is not moving.
const unmovedMs = 300;
// dumpsys can report a service timeout after emitting a partial dump.
const dumpExpired = ({ stdout, stderr }) => [stdout, stderr]
  .some(output => /^\s*(?:\*{3} SERVICE 'window' )?DUMP TIMEOUT\b/m.test(output.toString()));
const splitWindowsTransportMs = 25_000;

export function projectActions({ profile, context, board, dir, stage, approveInstall, ops, readApproval, ui: injectedUi }) {
  const raw = async (args, timeout, operation = false, beforeDispatch, onDispatch, options) => {
    const { code, output, stderr } = await ops.device(args, timeout, { packageReply: true, operation, beforeDispatch, onDispatch, ...options });
    return { code, stdout: output, stderr };
  };
  const shell = (args, timeout, operation, beforeDispatch, onDispatch, options) =>
    raw(['shell', args.map(shellQuote).join(' ')], timeout, operation, beforeDispatch, onDispatch, options);
  // The shared window guard, answered by `read` instead of a named ADB device.
  const windowGuard = read => injectedUi ?? platform({ platform: 'android' }, 'private', async (exe, args) => {
    const kind = /^'dumpsys' 'window' '(-a|displays|windows)'$/.exec(args[3])?.[1];
    need(exe === 'adb' && args[0] === '-s' && args[1] === 'private' && args[2] === 'shell' && kind,
      'unexpected Dora UI transport');
    return read(kind);
  });
  const liveGuard = windowGuard(kind => probe(`window-geometry:${kind}`, async () => {
      try {
        // One UI's split window list can outlast the usual ADB wall-clock cap.
        // Allow more time for its reply, not for the WindowManager service.
        const result = await shell(['dumpsys', '-t', '5', 'window', kind],
          kind === 'windows' ? splitWindowsTransportMs : windowTransportMs, false, undefined, undefined, { stage: 'window-geometry' });
        return { ...result, timedOut: dumpExpired(result) };
      } catch (error) {
        // The broad -a probe on One UI can exceed even the transport cap.
        // The shared window guard already has a checked split-read fallback.
        if (kind !== '-a' || !(error instanceof DoraError) || error.code !== 'TIMEOUT') throw error;
        return { code: 1, timedOut: true };
      }
    }));
  // Answer the guard's split reads (displays, windows, displays) from one
  // ops.inputWindow reply. Those three alone are its complete check; `-a` is only
  // another way to get them and is refused here, as when it times out.
  const readGuard = reads => {
    let displays = reads.displays;
    return windowGuard(async kind => {
      if (kind === '-a') return { code: 1, timedOut: true };
      const result = kind === 'windows' ? reads.windows : displays;
      if (kind === 'displays') displays = reads.displaysAfter;
      return { ...result, timedOut: dumpExpired(result) };
    });
  };
  // Directly before input: the same app window has focus, the screen is on and
  // unlocked, and nothing covers any of the points.
  const requireInputWindow = async (bundle, sameWindow, points, refusal) => {
    const reads = await probe('window-before-input', () => ops.inputWindow(bundle, sameWindow));
    const check = async (guard, window) => {
      for (const point of points) {
        const issue = await guard().uiPoint(bundle, window, point);
        if (issue) return issue;
      }
    };
    let issue = await check(() => readGuard(reads), reads.window);
    if (issue?.code === 'UI_WINDOW_UNVERIFIED') {
      // Not a finding, only missing data: ask the phone again the long way, then prove the focus again.
      issue = await check(() => liveGuard, reads.window);
      if (!issue) await probe('window-before-input', () => ops.foreground(bundle, true, reads.window));
    }
    if (issue) failProbe(refusal ?? `Dora input window refused: ${issue.code}${issue.reason ? ` (${issue.reason})` : ''}`, {
      stage: 'window-geometry', outcome: issue.code, ...(issue.reason && { reason: issue.reason }),
      ...(issue.coveringWindow && { coveringWindow: issue.coveringWindow }),
    });
    return reads.window;
  };
  const uiautomatorDump = () => probe('uiautomator-dump', () => ops.device(['shell', '-tt', 'uiautomator dump /dev/tty'], 18_000, { stage: 'hierarchy' }));
  const parseView = (bundle, mode, selection, data) => {
    const parsed = spawnSync('python3', ['-I', '-B', parser, bundle, mode, JSON.stringify(selection)],
      { input: data, timeout: 15_000, maxBuffer: 32 * 1024 * 1024 });
    if (parsed.status !== 0) {
      const outcome = parsed.error?.code === 'ETIMEDOUT' ? 'TIMEOUT' : hierarchyFailure(data);
      failProbe('Dora UIAutomator hierarchy could not be verified', {
        stage: 'uiautomator-parse', outcome, ...(parsed.status !== null && { exit: parsed.status }), ...hierarchyShape(data),
      });
    }
    return JSON.parse(parsed.stdout);
  };
  // The hierarchy after a focus read. The caller's next focus read closes the
  // bracket; nothing is sent in between, so one read serves both sides.
  const openView = async (bundle, mode, selection, sameWindow, retry) => {
    const window = await probe('uiautomator-foreground-before', () => ops.foreground(bundle, true, sameWindow));
    const view = await observeHierarchy(uiautomatorDump, data => parseView(bundle, mode, selection, data), retry);
    need(view.ownedRoot === true, 'Dora hierarchy is not owned by the approved app');
    return { ...view, window, at: performance.now() };
  };
  const readView = async (bundle, mode, selection, sameWindow, retry) => {
    const view = await openView(bundle, mode, selection, sameWindow, retry);
    await probe('uiautomator-foreground-after', () => ops.foreground(bundle, true, view.window));
    return view;
  };
  // Two consecutive equal readings of the target in one window. A page that was
  // still settling gets one more reading; the last two must always agree.
  const stable = async (bundle, mode, selection, first, retry) => {
    need(first.target, 'Dora UI selector did not resolve to a unique safe node');
    let before = first;
    for (let attempt = 0; attempt < 2; attempt++) {
      await delay(Math.max(0, unmovedMs - (performance.now() - before.at)));
      const after = await openView(bundle, mode, selection, first.window, retry);
      if (after.target && equal(after.target, before.target)) {
        const [l, t, r, b] = after.target.bounds;
        return { target: after.target, window: first.window, point: [Math.floor((l + r) / 2), Math.floor((t + b) / 2)] };
      }
      before = after;
    }
    throw new DoraError('Dora UI target changed before input');
  };
  const input = async (args, beforeDispatch, onDispatch, alongside) => {
    const result = await probe(`input-${args[0]}`, () => shell(['input', ...args], 8000, true, beforeDispatch, onDispatch, { alongside, stage: 'input' }));
    need(!androidCommandRejected(result), 'Dora Android input was rejected');
  };
  const processes = async bundle => {
    const output = await ops.shell('ps', '-A', '-o', 'PID,NAME');
    try {
      return androidPackageProcesses(output, bundle).sort((a, b) => Number(b.name === bundle) - Number(a.name === bundle));
    } catch { throw new DoraError('Dora app process inventory is unverified'); }
  };
  const inspectProcesses = async (bundle, run) => {
    try {
      run.active = (await processes(bundle)).filter(process => /^[A-Za-z0-9_.:]+$/.test(process.name));
      for (const process of run.active) run.seen.set(process.pid, process);
    } catch (error) {
      run.active = [];
      run.processFailure = safeMessage(error);
    }
  };
  const windowOf = async (bundle, names, expected) => sameFocus(await ops.foreground(bundle, true, expected?.window, names), expected);
  const sameFocus = (window, expected) => {
    const result = typeof window === 'string' ? { window, foreground: true } : { ...window, foreground: false };
    if (!result.window || expected && (result.window !== expected.window || result.anrProcess !== expected.anrProcess)) {
      failProbe('Dora screenshot focus changed', { stage: 'screenshot-focus', outcome: result.window ? 'WINDOW_CHANGED' : 'NO_FOCUSED_WINDOW' });
    }
    return result;
  };
  const capture = async (bundle, native = false, anrNames, recheck, beforeCapture) => {
    let current, png;
    if (native) {
      current = await windowOf(bundle, anrNames);
      png = await probe('dora-native-screen', async () => { await beforeCapture?.(); return ops.nativeScreen(); });
      await windowOf(bundle, anrNames, current);
    } else {
      await recheck?.();
      await beforeCapture?.();
      const screen = await probe('screencap', () => ops.captureScreen(bundle, undefined, anrNames));
      current = sameFocus(screen.before);
      sameFocus(screen.after, current);
      png = screen.png;
    }
    return { png, details: { ...capturePng(png), window: current.window, ...(current.anrProcess && { anrProcess: current.anrProcess }) } };
  };
  // Write only after a lease check that follows the capture.
  const keepCapture = async (out, { png, details }, recheck) => {
    await ops.checkpoint();
    await recheck?.();
    writeNew(out, png);
    return { out, ...details };
  };
  const shot = async (bundle, out, native, anrNames, recheck, beforeCapture) =>
    keepCapture(out, await capture(bundle, native, anrNames, recheck, beforeCapture), recheck);
  const hasTime = ms => { try { ops.assertBudget(ms); return true; } catch { return false; } };
  // Follow the app's focus after input. Only the observation repeats, never the input.
  // Another app's window or a system dialog fails at once.
  const afterInput = async observe => {
    const until = performance.now() + settleMs;
    for (;;) {
      try { return await observe(); }
      catch (error) {
        if (!(error instanceof DoraError) || !settlingFocus.has(error.doraEvidence?.outcome)
          || performance.now() >= until || !hasTime(30_000)) throw error;
        await delay(500);
      }
    }
  };
  const runs = new Map();
  const finishEarly = async run => {
    run.early ??= await run.stream?.finish(run.since) ?? { status: 'UNVERIFIED', rows: [] };
    return { status: run.early.status, pids: [...new Set(run.early.rows.map(row => row.pid))],
      ...(run.logcatBuffer && { logcatBuffer: run.logcatBuffer }) };
  };
  const captureLogs = async (bundle, run, out, tag, timeout = 120_000, recheck) => {
    need(tag === undefined || /^[A-Za-z0-9_.-]{1,80}$/.test(tag), 'invalid exact Dora logcat tag');
    if (run?.uid) {
      const startup = await finishEarly(run);
      const args = uidLogcatArgs(run.uid, run.since, tag);
      args.splice(1, 0, '-d');
      let replay = [], replayVerified = false;
      try {
        const reply = await ops.device(args, timeout, { packageReply: true, operation: true, beforeDispatch: recheck });
        replayVerified = reply.code === 0;
        if (replayVerified) replay = reply.output.toString().split(/\r?\n/).slice(0, -1)
          .map(line => uidLogRow(line, run.uid, run.since, tag)).filter(Boolean);
      } catch { /* Publish captured rows only after ownership and lease readback below. */ }
      await ops.verify(bundle);
      need(await ownerUid(bundle) === run.uid, 'Dora app log UID is no longer exclusive');
      await ops.checkpoint();
      await recheck?.();
      const rows = mergeLogRows(run.early.rows.filter(row => !tag || row.tag === tag), replay);
      const pids = [...new Set(rows.map(row => row.pid))];
      if (replayVerified || rows.length) {
        const scoped = rows.map(row => row.text).join('\n') + '\n';
        writeNew(out, maskDeviceTestLog(scoped, 'android', new Set(pids), masked));
        return { out, ...(run.pid && { pid: run.pid }), pids, lines: rows.length, startup,
          replay: replayVerified ? 'READ' : 'UNVERIFIED', source: 'App UID/PID-scoped Android launch logcat' };
      }
    }
    const process = run?.active.find(candidate => candidate.pid === run.pid);
    const owned = async () => process && (await processes(bundle)).some(candidate => equal(candidate, process));
    need(await owned(), 'Dora logs require a launch in this lease and a currently verified app PID');
    const output = await ops.device(['logcat', '-d', `--pid=${process.pid}`, '-T', run.since, '-v', 'threadtime',
      ...(tag ? [`${tag}:V`, '*:S'] : ['*:V'])], timeout, { operation: true, beforeDispatch: recheck });
    need(await owned(), 'Dora app PID changed during log capture');
    const text = output.toString(), rows = text.split(/\r?\n/);
    const lines = rows.filter(line => /^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+(\d+)\s+\d+\s+[VDIWEFA]\s/.exec(line)?.[1] === process.pid);
    await ops.checkpoint();
    await recheck?.();
    // Pass only complete, scoped records to the structured marker projection.
    const scoped = lines.join('\n') + (rows.at(-1) && lines.at(-1) === rows.at(-1) ? '' : '\n');
    const safe = maskDeviceTestLog(scoped, 'android', process.pid, masked);
    writeNew(out, safe.endsWith('\n') ? safe : safe + '\n');
    return { out, pid: process.pid, lines: lines.length, startup: { status: 'UNVERIFIED', pids: [] },
      source: 'PID-filtered Android run-window logcat' };
  };
  const captureAnr = async (bundle, run, out, process = run?.seen.get(run.pid), timeout, recheck) => {
    const body = await readAndroidAnrTrace(ops.device, process?.name ?? bundle, { ...run, pid: process?.pid }, timeout);
    await ops.checkpoint();
    await recheck?.();
    writeNew(out, masked(body) + '\n');
    return { out, pid: process.pid, since: run.since, source: 'package/PID-filtered Android ANR trace' };
  };
  const stop = async (bundle, recheck) => {
    const stopped = await shell(['am', 'force-stop', '--user', '0', bundle], 8000, true, recheck);
    need(!androidCommandRejected(stopped), 'Dora app termination was rejected');
    need(!(await processes(bundle)).length, 'Dora app process still present after termination');
    runs.delete(bundle);
  };
  const activity = async (bundle, url, fixture) => {
    const intent = url ? ['-a', 'android.intent.action.VIEW', '-d', url, '-p', bundle]
      : ['-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-p', bundle];
    const resolved = fixture ? null : await shell(['cmd', 'package', 'resolve-activity', '--brief', '--query-flags', '65536', '--user', '0', ...intent]);
    let component = fixture ? `${bundle}/${profile.fixture.activity}`
      : !androidCommandRejected(resolved) && androidResolvedComponent(resolved.stdout.toString(), bundle);
    if (!component && !fixture && !url) {
      const listed = await shell(['cmd', 'package', 'query-activities', '--brief', '--user', '0', ...intent]);
      component = !androidCommandRejected(listed) && androidLauncherComponent(listed.stdout.toString(), bundle);
    }
    need(component && activityPattern.test(component.split('/')[1]), 'Dora could not resolve a unique approved app activity');
    return [...(fixture ? [] : intent), '-n', component];
  };
  const launchClock = async dualClock => {
    const clock = await ops.shell('date', dualClock ? '+%s.%N|%Y-%m-%d %H:%M:%S' : '+%s.%N');
    const [since, local] = dualClock ? clock.split('|') : [clock];
    need(clockPattern.test(since) && (!dualClock || /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(local)), 'Dora Android log window clock is unverified');
    return { since, local, seen: new Map(), active: [] };
  };
  const ownerUid = async bundle => exclusiveAppUid(await ops.shell('cmd', 'package', 'list', 'packages', '--user', '0', '-U'), bundle);
  const withLaunchLogs = async (bundle, dualClock, recheck, launch) => {
    let run, uid;
    try {
      try { uid = await ownerUid(bundle); } catch { /* Legacy PID-only evidence remains available. */ }
      const logcatBuffer = uid && await ops.resizeMainLog(recheck);
      run = await launchClock(dualClock);
      if (uid) {
        run.uid = uid;
        run.logcatBuffer = logcatBuffer;
        run.stream = await startEarlyLogcat(ops.device, uid, run.since, recheck);
      }
      const atDispatch = async () => {
        await recheck?.();
        if (run.stream) {
          // Exclude the stream's setup/replay interval, including warm app logs.
          const boundary = await launchClock(dualClock);
          run.since = boundary.since;
          run.local = boundary.local;
        }
      };
      return await launch(run, atDispatch);
    } finally {
      if (run) await finishEarly(run);
      try { await ops.restoreMainLog(); } catch { /* The lease retries before release and records failure. */ }
    }
  };
  const start = (args, recheck, onDispatch) => shell(['am', 'start', '-W', '--user', '0', ...args], 20_000, true, recheck, onDispatch);
  const startOk = reply => !androidCommandRejected(reply) && /^Status:\s+ok\s*$/m.test(reply.stdout.toString());
  const startTimedOut = reply => {
    const output = reply.stdout.toString();
    const normalized = output.replace(/^Status:[ \t]+timeout[ \t]*$/im, 'Status: ok');
    return normalized !== output && startOk({ ...reply, stdout: normalized });
  };
  const sample = async (bundle, run) => {
    await ops.checkpoint();
    await inspectProcesses(bundle, run);
    run.pid = run.active[0]?.pid;
  };
  const evidenceRead = async (capture, recheck) => {
    // Never downgrade a lost generation or revoked card into missing evidence.
    await ops.checkpoint();
    await recheck?.();
    let result;
    try { result = { status: 'PASS', ...await capture() }; }
    catch (error) { result = { status: 'UNVERIFIED', reason: safeMessage(error) }; }
    await ops.checkpoint();
    await recheck?.();
    return result;
  };
  const coldStart = async (bundle, app, cardId, opts, urls, recheck) => {
    const output = suffix => evidencePath(dir, `${opts.out}${suffix}`);
    const screenshot = output('.png'), log = output('.log');
    const traces = [output('-anr-1.txt'), output('-anr-2.txt')];
    // Resolve all intents before stopping the app. Never fall back to a browser.
    const launcher = await activity(bundle, undefined, isFixture(profile, bundle, app.sha256, cardId));
    const links = [];
    for (const url of urls) links.push(await activity(bundle, url));
    await ops.prepareScreen(app.markerException ? { wake: false } : undefined);
    await stop(bundle, recheck);
    return withLaunchLogs(bundle, true, recheck, async (run, atDispatch) => {
      let dispatched = false, launch = 'CONFIRMED';
      try {
        const reply = await start(launcher, atDispatch, () => { dispatched = true; runs.set(bundle, run); });
        if (startTimedOut(reply)) launch = 'TIMED_OUT';
        else need(startOk(reply), 'Dora app launch was not confirmed');
      } catch (error) {
        if (!dispatched || error.code !== 'TIMEOUT' || error.doraEvidence) throw error;
        launch = 'TIMED_OUT'; // The exact package was dispatched; collect before the next cold start.
      }
      await sample(bundle, run);
      const first = run.active[0];
      let dispatchedLinks = 0;
      for (const link of links) {
        if (launch !== 'CONFIRMED' || !run.pid) break;
        const focus = await evidenceRead(() => windowOf(bundle), recheck);
        if (focus.status !== 'PASS') break;
        const reply = await start(link, recheck);
        need(startOk(reply), 'Dora app deeplink was not confirmed');
        dispatchedLinks++;
        await sample(bundle, run);
      }
      const until = performance.now() + Number(opts['observe-seconds']) * 1000;
      do {
        const left = until - performance.now();
        if (left > 0) await delay(Math.min(left, 5000));
        await sample(bundle, run);
      } while (performance.now() < until);
      const startup = await finishEarly(run);
      const newest = run.active[0] ?? [...run.seen.values()].at(-1);
      // Keep the initial and final primary process, including when one has exited.
      const candidates = [first, newest].filter((process, index, all) => process && all.findIndex(p => p?.pid === process.pid) === index);
      const anrNames = [...new Set([...run.seen.values()].map(process => process.name))];
      const evidence = {
        screenshot: await evidenceRead(() => shot(bundle, screenshot, false, anrNames, recheck), recheck),
        logcat: await evidenceRead(() => captureLogs(bundle, run, log, undefined, 12_000, recheck), recheck),
        anr: [],
      };
      for (const [i, process] of candidates.entries()) {
        evidence.anr.push({ ...process, events: await evidenceRead(() => readAndroidAnrEvents(ops.device, run.since, process), recheck),
          trace: await evidenceRead(() => captureAnr(bundle, run, traces[i], process, 15_000, recheck), recheck) });
      }
      return { stopped: true, launch, since: run.since, pids: [...new Set([...startup.pids, ...run.seen.keys()])], activePid: run.pid,
        ...(!run.pid && { pidStatus: 'UNVERIFIED' }),
        ...(run.processFailure && { processFailure: run.processFailure }),
        startup, deeplinks: { requested: links.length, dispatched: dispatchedLinks }, evidence };
    });
  };
  const base = (action, bundle, approvedCard) => ({ action, device: 'dora-android', project: context.project,
    task: context.task, generation: context.generation, bundle, approvedCard, observedAt: new Date().toISOString() });

  const perform = async (action, opts, urls, sent) => {
    const { bundle, 'approved-card': cardId } = opts;
    let name = opts.name;
    const cold = action === 'cold-start'; // Private to inline run-test; not in the project socket's actionOptions.
    const allowed = cold ? ['bundle', 'approved-card', 'out', 'observe-seconds'] : actionOptions[action];
    need(Array.isArray(allowed) && Object.entries(opts).every(([k, value]) => allowed.includes(k)
      && typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\r\n\t\0]/.test(value)), 'invalid or forbidden Dora action options');
    if (opts['task-dir']) need(fs.realpathSync(opts['task-dir']) === dir, 'Dora evidence directory does not match the lease task');
    if (action === 'logs-stream-stop') return { ...base(action), ...await ops.stopLogStream('requested') };
    if (action === 'logs-stream-start') {
      await grant(board, context, bundle, undefined);
      const maxMiB = opts['max-mib'] ?? String(defaultLogMiB), tags = opts['keep-tags']?.split(','), uids = opts['keep-uid']?.split(',');
      need(/^[1-9]\d?$/.test(maxMiB) && Number(maxMiB) <= defaultLogMiB, 'Dora logcat --max-mib must be 1..64');
      need(!tags || tags.length <= 32 && new Set(tags).size === tags.length && tags.every(tag => /^[A-Za-z0-9_.:/-]{1,80}$/.test(tag)),
        'Dora logcat --keep-tags requires 1..32 unique exact comma-separated tags');
      need(!uids || uids.length <= 16 && new Set(uids).size === uids.length && uids.every(uid => /^(?:0|[1-9]\d{0,8})$/.test(uid)),
        'Dora logcat --keep-uid requires 1..16 unique numeric UIDs, comma-separated');
      const filter = { ...(tags && { tags }), ...(uids && (uids.length === 1 ? { uid: uids[0] } : { uids })) };
      ops.assertBudget(100_000);
      need(!ops.hasMarkerException(), 'Dora marker exception does not permit all-buffer capture');
      await ops.verify(bundle);
      let uid;
      try { uid = await ownerUid(bundle); } catch { /* System process-start records can still identify app PIDs. */ }
      return { ...base(action, bundle), ...await ops.startLogStream({ bundle, uid, dir, filter, byteLimit: Number(maxMiB) * 2 ** 20 }) };
    }
    let expected;
    if (action === 'region') {
      try { expected = expectedRegion(opts['expect-region']); } catch (error) { throw new DoraError(error.message); }
    }
    if (cold) {
      need(opts.out && androidObservationSeconds(opts['observe-seconds']) && Array.isArray(urls) && urls.length <= 3,
        'Dora cold start needs fresh evidence paths, 0..60 observation seconds, and up to three URLs');
      for (const url of urls) checkDoraAndroidAppUrl(url);
    }
    need(opts.transport === undefined || opts.transport === 'native', 'unsupported Dora Android transport');
    const native = opts.transport === 'native';
    const mark = status => { sent.status = status; };
    // checkWindow is the last read before the input. ADB runs it beside the lease check.
    const dispatch = async (args, checkWindow, before) => {
      if (native) await probe(`dora-native-${args[0]}`, () => ops.nativeInput(args, async () => { await checkWindow(); await before?.(); }, mark));
      else await input(args, before, () => mark('UNKNOWN'), checkWindow);
      mark('SENT');
      // The page can have changed, so its observation has its own single retry.
      retry.available = hasTime(30_000);
    };
    const delivery = native ? { transport: 'native', deliveryStatus: 'sent', inputAcknowledged: false } : {};
    need(bundlePattern.test(bundle ?? '') && (!name || name.length <= 240), 'Dora requires a valid app package');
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
      checkDoraAndroidAppUrl(opts.url);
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
    // At most one extra hierarchy read before input and one after it.
    const retry = { available: true };
    const logOut = opts['log-out'] && evidencePath(dir, opts['log-out']);
    const anrOut = opts['anr-out'] && evidencePath(dir, opts['anr-out']);
    const launchCapture = logOut || anrOut;
    const observation = opts['observe-seconds'];
    const acceptPrompts = opts['accept-prompts'] ?? (action === 'launch' ? 'true' : 'false');
    need(['true', 'false'].includes(acceptPrompts), 'Dora launch --accept-prompts requires true or false');
    need((!logOut || logOut !== anrOut) && (observation === undefined || (launchCapture || cold) && androidObservationSeconds(observation)), 'Dora launch evidence needs distinct outputs and 0..60 observation seconds');
    const observeMs = Number(observation ?? 15) * 1000;
    ops.assertBudget(cold ? 200_000 + observeMs + urls.length * 60_000
      : launchCapture ? 100_000 + observeMs + (logOut ? 120_000 : 0) + (anrOut ? 40_000 : 0)
      : ['tap', 'text'].includes(action) ? 155_000 + splitWindowsTransportMs - windowTransportMs
      : action === 'ui-dump' ? 90_000 : action === 'logs' ? 170_000 : 65_000);
    // A selector tap opens its first hierarchy bracket while the app is verified.
    // This read is only used if verify passes; a refusal is repeated and reported below.
    const opening = selector && ops.foreground(bundle, true).then(window => ({ window }), error => ({ error }));
    const [app, opened] = await together(ops.verify(bundle), opening);
    const { markerException } = app;
    const recheckMarker = markerException ? async () => {
      need(cardId === markerException, 'Dora marker exception requires the same --approved-card used at install');
      await requireMarkerCard(board, context, bundle, app.sha256, cardId);
    } : undefined;
    if (markerException) {
      need(cold || ['launch', 'open-url', 'logs', 'anr-traces', 'region'].includes(action), 'Dora marker exception allows only launch, deeplink and launch evidence');
      await recheckMarker();
    } else need(action !== 'anr-traces' && !anrOut, 'Dora ANR evidence options require the card-pinned marker exception');
    name ??= app.name;
    need(app.name === name, 'Dora app name differs from the install claim');
    const recheck = () => grant(board, context, bundle, cardId,
      { ...request, textField: opts['element-id'] ? 'id:' + opts['element-id'] : undefined }, readApproval);
    const decision = await recheck();
    const labels = decision.selectors.map(parseUiSelector);
    const seen = {};
    const promptsBefore = ['tap', 'swipe'].includes(action) ? await androidAlerts(ops, bundle, name, retry, { seen }) : [];
    // `finishTap` captures the page last, when prompts are handled. `proven`: the last remote step was a lease check.
    let result, finishTap, proven = false;
    const focusAfterInput = () => afterInput(() => probe('foreground-after-input', () => ops.foreground(bundle, true)));
    if (action === 'region') {
      const run = runs.get(bundle);
      const available = async () => { await ops.checkpoint(); await recheck(); await recheckMarker?.(); };
      const currentPid = async () => {
        const matches = (await processes(bundle)).filter(process => process.name === bundle);
        const pid = matches.length === 1 && matches[0].pid;
        if (pid && run?.seen.has(pid)) return Number(pid);
      };
      const marker = await androidRegionLog((args, timeout) => raw(args, timeout, true, recheckMarker), currentPid, available, run?.since);
      result = { device: 'dora-android', ...await regionSummary({ bundle, expected, app: marker, appSource: 'android:pid-logcat:TTK_REGION',
        fallbacks: androidRegionFallbacks((args, timeout) => shell(args, timeout, true, recheckMarker)), available }) };
      if (out) writeNew(out, JSON.stringify(result, null, 2) + '\n');
    } else if (cold) {
      result = await coldStart(bundle, app, cardId, opts, urls, recheckMarker);
    } else if (action === 'launch' || action === 'open-url') {
      const args = await activity(bundle, opts.url, action === 'launch' && isFixture(profile, bundle, app.sha256, cardId));
      await ops.prepareScreen(markerException ? { wake: false } : undefined);
      result = await withLaunchLogs(bundle, markerException, recheckMarker, async (attempt, atDispatch) => {
        let result;
        let launchError;
        try {
          let started;
          try {
            started = await start(args, async () => { await ops.markLogPhase?.(bundle, action); await atDispatch(); }, () => runs.set(bundle, attempt));
          }
          finally { if (runs.get(bundle) === attempt) await sample(bundle, attempt); }
          need(startOk(started), 'Dora app launch was not confirmed');
          let alertFailure;
          let alerts = markerException ? 'skipped (marker exception)' : undefined;
          if (!markerException) {
            try { alerts = await androidAlerts(ops, bundle, name, retry, { acceptPrompts: acceptPrompts === 'true' }); }
            catch (error) {
              if (!/UI observation could not be parsed/.test(error?.message ?? '')) throw error;
              alerts = 'UNVERIFIED';
              alertFailure = error.doraEvidence;
            }
          }
          await sample(bundle, attempt);
          const window = await windowOf(bundle, [...attempt.seen.values()].map(process => process.name));
          result = { ...window, since: attempt.since, alerts, ...(alertFailure && { alertFailure }), ...(alerts?.alertReadback && { alertReadback: alerts.alertReadback }) };
        } catch (error) { launchError = error; }
        if (launchCapture && runs.get(bundle) === attempt) {
          // Preserve the launch outcome even if its optional capture also fails.
          const evidence = { markerException, stage: 'launch-evidence', since: attempt.since };
          try {
            if (observeMs) await delay(observeMs);
            await sample(bundle, attempt);
            Object.assign(evidence, { ...(attempt.pid && { pid: attempt.pid }), pids: [...attempt.seen.keys()] });
            await ops.verify(bundle);
            if (logOut) evidence.logcat = await evidenceRead(() => captureLogs(bundle, attempt, logOut, undefined, undefined, recheckMarker), recheckMarker);
            if (anrOut) evidence.anrTrace = await evidenceRead(() => captureAnr(bundle, attempt, anrOut,
              attempt.seen.get(attempt.pid) ?? [...attempt.seen.values()].at(-1), undefined, recheckMarker), recheckMarker);
          } catch (error) {
            if (!launchError) throw error;
            evidence.captureFailure = safeMessage(error);
          }
          if (launchError instanceof DoraError) launchError.doraEvidence = { ...launchError.doraEvidence, ...evidence };
          if (result) result.evidence = evidence;
        }
        if (launchError) throw launchError;
        result.startup = await finishEarly(attempt);
        result.pids = [...new Set([...result.startup.pids, ...attempt.seen.keys()])];
        result.activePid = attempt.pid;
        if (!attempt.pid) result.pidStatus = 'UNVERIFIED';
        if (attempt.processFailure) result.processFailure = attempt.processFailure;
        return result;
      });
    } else if (action === 'terminate') {
      await stop(bundle, () => ops.markLogPhase?.(bundle, action));
      result = { stopped: true, pids: [] };
    } else if (action === 'alert') {
      result = { alerts: await androidAlerts(ops, bundle, name, retry) };
    } else if (action === 'ui-dump') {
      const view = await readView(bundle, 'ui-dump', { labels }, undefined, retry);
      await ops.checkpoint();
      writeNew(out, view.dump + '\n');
      proven = true;
      result = { out, foreground: true };
    } else if (action === 'swipe' || action === 'tap' && opts.x !== undefined) {
      const coordinates = action === 'tap' ? [opts.x, opts.y] : ['from-x', 'from-y', 'to-x', 'to-y'].map(field => opts[field]);
      need(coordinates.every(value => /^\d{1,5}$/.test(value ?? '')), 'Dora requires bounded coordinates');
      const points = [];
      for (let i = 0; i < coordinates.length; i += 2) points.push(coordinates.slice(i, i + 2).map(Number));
      const duration = opts['duration-ms'] ?? '300';
      need(/^\d{1,4}$/.test(duration) && Number(duration) > 0 && Number(duration) <= 5000, 'invalid swipe duration');
      let window;
      await dispatch([action, ...coordinates, ...(action === 'swipe' ? [duration] : [])], async () => {
        window = await requireInputWindow(bundle, undefined, points, 'Dora input point is outside the owned app');
      });
      // Refuse another app or a system dialog before any prompt is handled.
      await focusAfterInput();
      result = { ...(!native && { [action === 'tap' ? 'tapped' : 'swiped']: true }), ...delivery, foreground: true };
      finishTap = async () => {
        // Look again after the prompt check: a slow page may only now have opened.
        const [, after] = await together(ops.checkpoint(), focusAfterInput());
        return { window: after, windowChanged: after !== window };
      };
    } else if (action === 'tap' || action === 'text') {
      const fixtureProbe = action === 'tap' && isFixture(profile, bundle, app.sha256, cardId) && selector === 'text:Dora Trial Fixture';
      const mode = action === 'text' ? 'ui-field' : fixtureProbe ? 'ui-fixture-tap' : 'ui-tap';
      let field = action === 'text' && decision.scope.textField;
      if (action === 'text' && !field) {
        await ops.foreground(bundle, true);
        field = (await observeHierarchy(uiautomatorDump, xml => parseAndroidUi('focused', bundle, name, xml), retry)).field;
      }
      if (action === 'text') need(field && !sensitive.test(field), 'Dora refuses account data entry fields');
      const target = fixtureProbe ? ['text', 'Dora Trial Fixture\nR-DORA-A93C', null] : parseUiSelector(field || selector);
      const selection = { target, labels };
      let first;
      if (action === 'tap' && opened?.window && !promptsBefore.length && seen.hierarchy) {
        // Nothing was sent since the prompt check read this hierarchy inside the
        // opened focus bracket, so it can be the first of the two readings.
        try {
          const view = parseView(bundle, mode, selection, seen.hierarchy);
          if (view.ownedRoot === true && view.target) first = { ...view, window: opened.window, at: seen.at };
        } catch (error) { if (!(error instanceof DoraError)) throw error; }
      }
      // Also when the target was not there yet: read the page again.
      first ??= await openView(bundle, mode, selection, undefined, retry);
      const { target: found, point } = await stable(bundle, mode, selection, first, retry);
      const checkWindow = () => requireInputWindow(bundle, first.window, [point]);
      const beforeDispatch = async () => {
        const current = await recheck();
        if (field && current.scope.textField) need(current.scope.textField === field, 'Dora text field changed before input');
      };
      if (action === 'tap') {
        await dispatch(['tap', ...point], checkWindow, beforeDispatch);
        // Refuse another app or a system dialog before any prompt is handled.
        await focusAfterInput();
        result = { ...(!native && { tapped: true }), ...delivery, foreground: true, bounds: found.bounds };
        finishTap = async () => {
          // The control can open another page of this app: capture whichever of its
          // windows now has focus, not the one that was tapped.
          const taken = await afterInput(() => probe('post-tap-screenshot', () => capture(bundle, native)));
          const saved = await keepCapture(evidencePath(dir, path.join(dir, `dora-tap-${randomUUID()}.png`)), taken);
          return { window: saved.window, windowChanged: saved.window !== first.window, capture: saved };
        };
      } else {
        await dispatch(['text', native ? opts.value : opts.value.replaceAll(' ', '%s')], checkWindow, beforeDispatch);
        const after = await readView(bundle, mode, selection, first.window, retry);
        const [l, t, r, b] = found.bounds, [l2, t2, r2, b2] = after.target?.bounds ?? [];
        need(after.target && equal(after.target.node, found.node) && l === l2 && t === t2 && b === b2 && r2 <= r && r2 > l2,
          'Dora editable field could not be reverified after input');
        result = { textSent: true, ...delivery, foreground: true, submitted: false, bounds: found.bounds, afterBounds: after.target.bounds };
      }
    } else if (action === 'screenshot') {
      result = { ...await shot(bundle, out, native, undefined, undefined, () => ops.markLogPhase?.(bundle, action)), ...(native && { transport: 'native' }), foreground: true };
      proven = true;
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
      result = await captureAnr(bundle, runs.get(bundle), out, undefined, undefined, recheckMarker);
    } else if (action === 'logs') {
      result = await captureLogs(bundle, runs.get(bundle), out, opts.tag, undefined, recheckMarker);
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
    if (['tap', 'swipe'].includes(action)) {
      try { result.alerts = await androidAlerts(ops, bundle, name, retry); }
      catch (error) {
        // Show the page anyway, so the caller need not repeat the tap.
        if (error instanceof DoraError && !error.endsLease) {
          try { error.doraEvidence = { ...error.doraEvidence, ...await finishTap() }; } catch { /* Keep the first failure. */ }
        }
        throw error;
      }
      Object.assign(result, await finishTap());
      proven = true;
    }
    if (!proven) await ops.checkpoint();
    return writeReceipt({ ...base(action, bundle, cardId), ...result, ...(markerException && { markerException }) });
  };
  return async (action, opts, urls = []) => {
    const sent = { status: 'NOT_SENT' };
    if (!inputActions.has(action)) return perform(action, opts, urls, sent);
    const endTrace = ops.startTrace?.();
    try { return { ...await perform(action, opts, urls, sent), inputStatus: sent.status, ...(endTrace && { timings: endTrace() }) }; }
    catch (error) {
      const failure = withInputStatus(error, sent.status);
      if (endTrace) failure.doraEvidence.timings = endTrace();
      throw failure;
    }
  };
}
