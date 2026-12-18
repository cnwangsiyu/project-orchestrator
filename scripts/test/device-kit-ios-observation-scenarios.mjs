import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

await withDeviceFixture(async ({ res, env, context, dir, app, bundle, task, lease, register, registryPath, update, pass, blocked, calls, read, setupAndroid }) => {
  if (process.platform === 'linux') {
    // Exercise the production WDA helper; only its Darwin listener probe is supplied by the fixture.
    env.PYTHONPATH = fileURLToPath(new URL('./fixtures/linux-wda/', import.meta.url));
    env.PYTHONDONTWRITEBYTECODE = '1';
  }
  const taskDir = path.join(dir, '.claude', 'orchestrator', 'tasks', task);
  fs.mkdirSync(taskDir, { recursive: true });
  const runner = 'org.example.shared.wda';
  const wda = ['--wda-session', 'FWDA', '--wda-bundle', runner];
  const home = { wdaForeground: 'com.apple.springboard', wdaDefault: 'auto', wdaForegroundPid: 150 };
  const tree = '<AppiumAUT><XCUIElementTypeApplication><XCUIElementTypeWindow width="414" height="896">' +
    '<XCUIElementTypeButton label="Record" width="50" height="40"/>' +
    '<XCUIElementTypeSecureTextField name="excluded-name" value="excluded-value"/>' +
    '</XCUIElementTypeWindow></XCUIElementTypeApplication></AppiumAUT>';
  const live = new Map();
  const start = (verb, id, ...args) => {
    const child = spawn(res, ['device', verb, id, ...context, ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const done = new Promise((resolve, reject) => {
      let stdout = '', stderr = '';
      child.stdout.on('data', bytes => { stdout += bytes; });
      child.stderr.on('data', bytes => { stderr += bytes; });
      child.on('error', reject);
      child.on('close', status => { live.delete(child); resolve({ status, stdout, stderr }); });
    });
    live.set(child, done);
    return { child, done };
  };
  const waitStarted = async (marker, done) => {
    let early;
    done.then(result => { early = result; });
    const until = Date.now() + 20_000;
    while (!fs.existsSync(marker)) {
      assert.ok(!early && Date.now() < until, early?.stderr || 'syslog did not start');
      await delay(20);
    }
  };
  const configure = name => {
    const marker = path.join(dir, name + '.start'), release = path.join(dir, name + '.release');
    update({ logStartFile: marker, logReleaseFile: release });
    return { marker, release };
  };
  const timed = callback => {
    const start = performance.now(), result = callback();
    return { ...result, ms: Math.round(performance.now() - start) };
  };
  try {
    for (const id of ['iphone8', 'iphone11']) {
      lease(id); register(id);
      update({ legacyUnlocked: true, wdaLegacy: id === 'iphone8', wdaTap: true, wdaObservation: true, wdaBundle: runner, wdaRunnerPid: 201,
        wdaCreated: true, iosPID: 200, legacyPID: 200, dvtScreenshotDelayMs: 1200, interactionXml: tree, ...home });
      const coldStart = calls().length;
      const cold = timed(() => pass('screenshot', id, '--out', path.join(dir, id + '-dvt.png')));
      assert.equal(cold.source, 'dvt');
      assert.equal(calls().slice(coldStart).filter(row => row.tool === 'pymobiledevice3' && row.args.includes('screenshot')).length, 1);
      if (id === 'iphone11') {
        const nearBlack = path.join(dir, 'home-indicator-only.png');
        // T505: 828×1792, 2,948 lit pixels in a 296×10 box at (266,1766).
        update({ dvtScreenshotDelayMs: 0, dvtPixels: { width: 828, height: 1792, lit: 2948, bright: 255, x: 266, y: 1766, span: 296 } });
        const rejected = JSON.parse(blocked('CAPTURE_BLACK', 'screenshot', id, '--out', nearBlack).stdout);
        assert.equal(rejected.details.source, 'dvt');
        assert.equal(rejected.details.hint, 'display likely asleep; use --wake');
        assert.equal(rejected.details.darkPixelsPercent.toFixed(5), '99.80132');
        assert.ok(!fs.existsSync(nearBlack));
        const retainedBlack = path.join(dir, 'no-input-black.png');
        const black = pass('screenshot', id, ...app, '--no-input', '--out', retainedBlack);
        assert.equal(black.image, 'black');
        assert.equal(black.source, 'dvt');
        assert.equal(black.foreground, 'UNVERIFIED');
        assert.ok(fs.existsSync(retainedBlack), 'zero-input captures retain best-effort black pixels');
        for (const [lit, bright] of [[100, 8], [1, 9]]) {
          update({ dvtPixels: { width: 10, height: 10, dark: 8, lit, bright } });
          blocked('CAPTURE_BLACK', 'screenshot', id, '--out', nearBlack);
        }
        update({ dvtPixels: { width: 10, height: 10, dark: 8, lit: 2, bright: 9 } });
        assert.equal(pass('screenshot', id, '--out', path.join(dir, 'dark-but-visible.png')).image, 'visible');
        update({ dvtPixels: undefined });
      }
      const registry = JSON.parse(fs.readFileSync(registryPath));
      registry.devices[id][runner] = { project: 'shared', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
      fs.writeFileSync(registryPath, JSON.stringify(registry));
      // T505: CoreDevice couldn't list apps while the prop was running. Even
      // with a registered runner, explicit DVT must never consult WDA.
      update({ coreAppsError: true, legacyInventoryAfterTimeout: 'error', dvtScreenshotDelayMs: 0 });
      const directStart = calls().length;
      const direct = pass('screenshot', id, ...app, '--dvt', '--out', path.join(dir, id + '-direct.png'));
      assert.equal(direct.source, 'dvt');
      assert.equal(direct.noInput, true);
      assert.equal(direct.foreground, 'UNVERIFIED');
      assert.deepEqual(direct.pids, [200]);
      assert.equal(fs.statSync(direct.out).mode & 0o777, 0o600);
      const directCalls = calls().slice(directStart);
      assert.ok(directCalls.some(({ tool, args }) => tool === 'pymobiledevice3' && args[0] === 'apps' && args[1] === 'query' && args[2] === bundle));
      assert.ok(!directCalls.some(({ tool, args }) => tool === 'wda' || args.includes('xcuitest')
        || tool === 'xcrun' && args[3] === 'apps' || args[0] === 'apps' && args[1] === 'list'));
      const nativeShots = directCalls.filter(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'screenshot');
      assert.equal(nativeShots.length, 1);
      if (id === 'iphone11') {
        const processChecks = directCalls.filter(({ tool, args }) => tool === 'xcrun' && args[3] === 'processes');
        assert.equal(processChecks.length, 2, 'baseline DVT must read the scoped PID before and after capture');
        assert.ok(processChecks.every(({ args }) => args.at(-2) === '--timeout' && args.at(-1) === '20'));
      }
      for (const flag of ['--userspace', '--no-mobdev2']) assert.equal(nativeShots[0].args.includes(flag), id === 'iphone11');
      const refusedStart = calls().length;
      blocked('USAGE', 'screenshot', id, ...app, '--dvt', '--wda', '--out', path.join(dir, 'mixed-direct.png'));
      blocked('EVIDENCE_PATH', 'screenshot', id, ...app, '--dvt', '--out', path.join(dir, '..', path.basename(dir) + '.png'));
      assert.equal(calls().length, refusedStart);
      update({ coreAppsError: false, legacyInventoryAfterTimeout: undefined });
      const noInputStart = calls().length;
      const native = pass('screenshot', id, ...app, '--no-input', '--out', path.join(dir, id + '-no-input.png'));
      assert.equal(native.source, 'dvt');
      assert.equal(native.noInput, true);
      assert.deepEqual(native.pids, [200]);
      assert.equal(native.foreground, 'UNVERIFIED');
      assert.equal(native.foregroundSource, id === 'iphone8' ? 'dvt-process' : 'coredevice-process');
      assert.ok(!calls().slice(noInputStart).some(row => row.tool === 'wda'
        || row.tool === 'pymobiledevice3' && row.args.includes('xcuitest')),
      'zero-input capture never binds or calls the registered WDA runner even when a foreign app is WDA frontmost');
      blocked('USAGE', 'screenshot', id, '--no-input', '--out', path.join(dir, 'unscoped.png'));
      blocked('USAGE', 'screenshot', id, ...app, '--no-input', ...wda, '--out', path.join(dir, 'mixed.png'));
      blocked('USAGE', 'tap', id, ...app, '--no-input', '--x', '1', '--y', '1');
      update({ iosPID: 0, legacyPID: 0 });
      blocked('APP_NOT_RUNNING', 'screenshot', id, ...app, '--no-input', '--out', path.join(dir, 'stopped.png'));
      update({ iosPID: 200, legacyPID: 200 });
      const warmStart = calls().length;
      const warm = timed(() => pass('screenshot', id, ...wda, '--out', path.join(dir, id + '-wda.png')));
      assert.equal(warm.source, 'bound-wda');
      assert.equal(warm.width, 1);
      assert.equal(fs.statSync(warm.out).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(warm.out).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

      update({ wdaForeground: bundle, wdaForegroundPid: 200 });
      const opts = [...app, ...wda, '--task-dir', taskDir];
      const { marker, release } = configure(id);
      const log = path.join(dir, id + '.log');
      const stream = start('logs', id, ...app, '--seconds', '90', '--out', log);
      await waitStarted(marker, stream.done);
      const status = pass('wda-status', id, '--reuse-only');
      assert.deepEqual(status.reusableSession, { session: 'FWDA', bundle: runner });
      const shot = pass('screenshot', id, ...app, ...wda, '--out', path.join(dir, id + '-overlap.png'));
      const dump = timed(() => pass('ui-dump', id, ...opts, '--out', path.join(taskDir, id + '-ui.json')));
      assert.equal(shot.source, 'bound-wda');
      assert.equal(dump.source, 'bound-wda');
      const snapshot = pass('snapshot', id, ...app, ...wda, '--out', path.join(dir, id + '-snapshot.png'));
      assert.ok(fs.existsSync(snapshot.screenshot));
      pass('screenshot', id, ...app, ...wda, '--out', path.join(dir, id + '-overlap-later.png'));
      assert.ok(live.has(stream.child), 'all WDA observations must finish during the live syslog stream');
      const hierarchy = fs.readFileSync(dump.out, 'utf8');
      assert.equal(fs.statSync(dump.out).mode & 0o777, 0o600);
      assert.match(hierarchy, /Record/);
      assert.doesNotMatch(hierarchy, /excluded-(?:name|value)/);
      const routes = calls().slice(warmStart).filter(row => row.tool === 'wda');
      assert.ok(routes.some(({ args }) => args[1] === '/screenshot'));
      assert.ok(routes.some(({ args }) => args[1] === '/source'));
      assert.ok(routes.every(({ args }) => args[0] === 'GET'), 'warm mode must not configure or create WDA state');
      assert.ok(!calls().slice(warmStart).some(({ tool, args }) => tool === 'pymobiledevice3' &&
        args[1] === 'dvt' && args[2] !== 'process-id-for-bundle-id'), 'only the legacy log startup can need a DVT PID probe');
      assert.equal(routes.filter(({ args }) => args[1] === '/screenshot').length, 4);
      fs.writeFileSync(release, '');
      const result = await stream.done;
      assert.equal(result.status, 0, result.stderr);
      assert.match(fs.readFileSync(log, 'utf8'), /fixture app syslog/);
      console.log(`observation ${id} fixture milliseconds: DVT=${cold.ms} (1200ms injected native delay) bound-screenshot=${warm.ms} bound-ui-dump=${dump.ms}`);
    }

    update({ legacyPID: 200, legacyLaunchReadback: 200, legacyBlack: true, wakeOnLaunch: true });
    const legacyStart = calls().length;
    const legacyWake = pass('screenshot', 'iphone8', ...app, '--wake', '--dvt', '--out', path.join(dir, 'legacy-wake.png'));
    assert.deepEqual(legacyWake.wake, { bundle, pid: 200, method: 'reactivate' });
    const legacyLaunch = calls().slice(legacyStart).find(({ tool, args }) => tool === 'pymobiledevice3' && args[2] === 'launch');
    assert.ok(legacyLaunch.args.includes('--no-kill-existing'));
    update({ legacyLaunchReadback: undefined });

    const id = 'iphone11', bad = path.join(dir, 'must-not-exist.png');
    const wakeArgs = ['screenshot', id, ...app, '--wake'];
    const wakeTrace = offset => calls().slice(offset).filter(({ args }) =>
      args.includes('launch') || args.includes('terminate') || args.includes('screenshot') || args.includes('/screenshot'));
    const refuseStart = calls().length;
    blocked('USAGE', 'screenshot', id, '--wake', '--out', bad);
    blocked('USAGE', ...wakeArgs, '--no-input', '--out', bad);
    lease('s21');
    blocked('USAGE', 'screenshot', 's21', ...app, '--wake', '--out', bad);
    assert.equal(calls().length, refuseStart);
    update({ dvtBlack: true, wdaBlack: true, wakeOnLaunch: true, ...home });
    const directStart = calls().length;
    const directWake = pass(...wakeArgs, '--dvt', '--out', path.join(dir, 'wake-dvt.png'));
    assert.deepEqual(directWake.wake, { bundle, pid: 200, method: 'reactivate' });
    assert.equal(directWake.source, 'dvt');
    assert.equal(directWake.image, 'visible');
    assert.equal(directWake.noInput, false);
    const directTrace = wakeTrace(directStart);
    assert.deepEqual(directTrace.map(({ tool }) => tool), ['pymobiledevice3', 'xcrun', 'pymobiledevice3']);
    assert.deepEqual(directTrace[1].args.slice(1), ['device', 'process', 'launch', '--device', 'FAKEIOS11', '--activate', bundle]);
    assert.ok([directTrace[0], directTrace[2]].every(({ args }) => args[2] === 'screenshot'));
    const wakeProcessChecks = calls().slice(directStart).filter(({ tool, args }) => tool === 'xcrun' && args[3] === 'processes');
    assert.equal(wakeProcessChecks.length, 4, 'wake must check the PID before the first frame, immediately before and after launch, and after capture');
    assert.ok(wakeProcessChecks.every(({ args }) => args.at(-2) === '--timeout' && args.at(-1) === '20'));

    update({ wdaBlack: true, ...home });
    const wdaStart = calls().length;
    const wdaWake = pass(...wakeArgs, ...wda, '--out', path.join(dir, 'wake-wda.png'));
    assert.deepEqual(wdaWake.wake, directWake.wake);
    assert.equal(wdaWake.source, 'bound-wda');
    assert.equal(wdaWake.image, 'visible');
    assert.deepEqual(wakeTrace(wdaStart).map(({ tool }) => tool), ['xcrun', 'wda']);
    assert.ok(calls().slice(wdaStart).filter(({ tool }) => tool === 'wda').every(({ args }) => args[0] === 'GET'));

    const wdaRepeat = calls().length;
    const repeated = pass(...wakeArgs, ...wda, '--out', path.join(dir, 'wake-wda-repeat.png'));
    assert.deepEqual(repeated.wake, { bundle, pid: 200, method: 'already-visible' });
    assert.deepEqual(wakeTrace(wdaRepeat).map(({ tool }) => tool), ['wda']);

    update({ wakeOnLaunch: false, iosPID: 0 });
    const stoppedStart = calls().length;
    blocked('APP_NOT_RUNNING', ...wakeArgs, '--dvt', '--out', bad);
    assert.deepEqual(wakeTrace(stoppedStart), []);
    update({ iosPID: 200, coreLaunchReadback: 201, ...home });
    const changedStart = calls().length;
    const changed = JSON.parse(blocked('WAKE_UNVERIFIED', ...wakeArgs, ...wda, '--out', bad).stdout);
    assert.equal(changed.details.expectedPid, 200);
    assert.deepEqual(changed.details.pids, [201]);
    assert.deepEqual(wakeTrace(changedStart).map(({ args }) => args[3]), ['launch']);
    assert.ok(!fs.existsSync(bad));
    update({ iosPID: 200, coreLaunchReadback: undefined, dvtPidAfterCapture: 201 });
    blocked('APP_NOT_RUNNING', ...wakeArgs, '--dvt', '--out', bad);
    assert.ok(!fs.existsSync(bad), 'post-capture PID mismatch must not publish a PNG');
    update({ iosPID: 200, dvtPidAfterCapture: undefined, dvtBlack: true });
    const blackStart = calls().length;
    const stillBlack = JSON.parse(blocked('CAPTURE_BLACK', ...wakeArgs, '--dvt', '--out', bad).stdout);
    assert.equal(wakeTrace(blackStart).filter(({ args }) => args[3] === 'launch').length, 1);
    assert.equal(stillBlack.details.hint, undefined, 'do not suggest wake after it was already tried');
    assert.ok(!fs.existsSync(bad));
    update({ dvtBlack: false });

    const receipt = pass('wda-status', id);
    assert.deepEqual(receipt.reusableSession, { session: 'FWDA', bundle: runner });
    update({ wdaCreated: false, wdaRunnerPid: 0, wdaRequireUserspace: true, iosPID: 199 });
    const coldLog = path.join(dir, 'cold-launch.log');
    const cold = configure('cold-launch');
    const stream = start('logs', id, ...app, '--seconds', '90', '--out', coldLog);
    await waitStarted(cold.marker, stream.done);
    const beforeCold = calls().length;
    const unavailable = blocked('WDA_UNAVAILABLE', 'wda-status', id, '--reuse-only');
    assert.equal(JSON.parse(unavailable.stdout).details.stage, 'runner-status');
    assert.ok(!calls().slice(beforeCold).some(({ args }) => args.includes('xcuitest')));
    update(home);
    const managedStart = calls().length;
    const managed = pass('screenshot', id, '--out', path.join(dir, 'cold-wda.png'));
    assert.equal(managed.source, 'wda');
    assert.equal(managed.image, 'visible');
    assert.equal(read().wdaRunnerPid, 0, 'managed runner is cleaned up');
    const trace = calls().slice(managedStart);
    assert.ok(trace.some(({ args }) => args.includes('xcuitest')));
    assert.ok(trace.some(({ tool, args }) => tool === 'wda' && args[1] === '/screenshot'));
    assert.ok(!trace.some(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('screenshot')));

    update({ wdaRunnerPid: 201, wdaBlack: true, dvtScreenshotDelayMs: 0 });
    const strict = JSON.parse(blocked('CAPTURE_BLACK', 'screenshot', id, '--wda', '--out', bad).stdout);
    assert.equal(strict.details.source, 'wda');
    assert.equal(strict.details.hint, 'display likely asleep; use --wake');
    assert.ok(!fs.existsSync(bad), 'explicit managed WDA must not fall back to usable DVT');
    const fallbackStart = calls().length;
    const fallback = pass('screenshot', id, '--out', path.join(dir, 'fallback.png'));
    assert.equal(fallback.source, 'dvt');
    assert.deepEqual(fallback.wdaFallback, { status: 'CAPTURE_BLACK' });
    const captures = calls().slice(fallbackStart).filter(({ args }) => args.includes('/screenshot') || args.includes('screenshot'));
    assert.deepEqual(captures.map(({ tool }) => tool), ['wda', 'pymobiledevice3']);
    update({ dvtBlack: true });
    const bothBlack = JSON.parse(blocked('CAPTURE_BLACK', 'screenshot', id, '--out', bad).stdout);
    assert.equal(bothBlack.details.source, 'dvt');
    assert.equal(bothBlack.details.wdaFallback.status, 'CAPTURE_BLACK');
    assert.ok(!fs.existsSync(bad));
    update({ wdaBlack: false, dvtBlack: false, wdaMissing: true });
    assert.equal(pass('screenshot', id, '--out', path.join(dir, 'missing-runner.png')).wdaFallback.status, 'RUNNER_MISSING');
    blocked('RUNNER_MISSING', 'screenshot', id, '--wda-bundle', runner, '--out', bad);
    update({ wdaMissing: false, wdaCreated: false, wdaRunnerPid: 0, wdaForeground: bundle, wdaForegroundPid: 200 });
    pass('terminate', id, ...app);
    assert.equal(read().iosPID, 0);
    assert.deepEqual(pass('launch', id, ...app, '--no-auto-alerts').pids, [200]);
    assert.equal(pass('screenshot', id, ...app, '--wda', '--out', path.join(dir, 'relaunched-wda.png')).source, 'wda');
    assert.equal(read().wdaRunnerPid, 0, 'the capture read back cleanup of its own runner');
    assert.equal(pass('tap', id, ...app, '--x', '20', '--y', '40', '--no-auto-alerts').tapped, true);
    assert.equal(read().wdaRunnerPid, 0, 'tap read back cleanup of its own runner');
    // R14: runner/status and source work, but app-backed window geometry stalls
    // while the owned app displays a modal. Tree reads must never request it.
    const dumpStart = calls().length;
    update({ wdaCalibrationHang: true, wdaSourceResets: 1 });
    const coldDump = timed(() => pass('ui-dump', id, ...app, '--task-dir', taskDir, '--out', path.join(taskDir, 'cold-ui.json')));
    assert.equal(coldDump.source, 'wda');
    assert.equal(read().wdaRunnerPid, 0);
    const dumpCalls = calls().slice(dumpStart).filter(row => row.tool === 'wda');
    assert.ok(!dumpCalls.some(row => row.args[1] === '/window/size'));
    assert.equal(dumpCalls.filter(row => row.args[1] === '/source').length, 2);
    assert.ok(!dumpCalls.some(row => row.args[1].endsWith('/click')));
    update({ wdaCalibrationHang: false, wdaRunnerPid: 201, wdaCreated: true, wdaSourceHang: true });
    const failedDumpStart = calls().length, failedDumpFile = path.join(taskDir, 'source-timeout.json');
    const sourceFailure = JSON.parse(blocked('UI_DUMP_UNAVAILABLE', 'ui-dump', id, ...app, ...wda,
      '--task-dir', taskDir, '--out', failedDumpFile).stdout);
    assert.equal(sourceFailure.details.reasonCode, 'ENDPOINT_TIMEOUT');
    assert.equal(sourceFailure.details.stage, 'bound-tree');
    assert.equal(sourceFailure.details.lastReadback.lastReadback.sourceAttempts.length, 2);
    assert.equal(calls().slice(failedDumpStart).filter(row => row.tool === 'wda' && row.args[1] === '/source').length, 2);
    assert.ok(!fs.existsSync(failedDumpFile));
    update({ wdaSourceHang: false, wdaRunnerPid: 0 });
    assert.ok(live.has(stream.child));
    assert.ok(!fs.existsSync(coldLog), 'terminate, launch, observation and input completed before syslog ended');
    fs.writeFileSync(cold.release, '');
    const captured = await stream.done;
    assert.equal(captured.status, 0, captured.stderr);
    assert.equal(JSON.parse(captured.stdout).pid, 199, 'relay receipt records the pre-restart PID');
    assert.match(fs.readFileSync(coldLog, 'utf8'), /fixture app syslog/);
    assert.equal(calls().filter(({ tool, args }) => tool === 'pymobiledevice3' && args[0] === 'syslog').at(-1).args[3], 'Fixture');
    console.log(`observation iphone11 fixture cold-ui-dump=${coldDump.ms}ms (managed XCTest startup)`);
    update({ wdaRunnerPid: 201 });
    const refuse = (kind, state) => {
      update({ ...home, wdaStatusBuild: undefined, wdaMissing: false, wdaLocked: false, wdaWrongSession: false,
        wdaStaleSession: false, wdaBadImage: false, wdaBlack: false, ...state });
      const offset = calls().length;
      blocked(kind, 'screenshot', id, ...wda, '--out', bad);
      assert.ok(!fs.existsSync(bad));
      assert.ok(!calls().slice(offset).some(({ tool, args }) => tool === 'pymobiledevice3' && args[1] === 'dvt'), 'no unscoped DVT fallback after an explicit binding fails');
    };
    refuse('WDA_SESSION_UNAVAILABLE', { wdaStaleSession: true });
    refuse('WDA_SESSION_UNAVAILABLE', { wdaWrongSession: true });
    refuse('RUNNER_IDENTITY_MISMATCH', { wdaStatusBuild: { bundleId: 'org.example.other' } });
    refuse('RUNNER_MISSING', { wdaMissing: true });
    refuse('FOREGROUND_MISMATCH', { wdaForeground: bundle });
    refuse('FOREGROUND_MISMATCH', { wdaLocked: true });
    refuse('UNVERIFIED_CAPTURE', { wdaBadImage: true });
    refuse('CAPTURE_BLACK', { wdaBlack: true });
    update({ wdaBlack: false, wdaForeground: bundle });
    const mismatchStart = calls().length;
    blocked('FOREGROUND_MISMATCH', 'screenshot', id, '--out', bad);
    assert.ok(!calls().slice(mismatchStart).some(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('screenshot')));
    // T505 v4: the recorder is presented but a system overlay takes focus.
    const springboard = { bundleId: 'com.apple.springboard', pid: 150 };
    const permission = { title: '“Device Fixture” Would Like to Access the Camera', message: 'Record video',
      buttons: ['Don’t Allow', 'Allow'], sourceApp: 'Device Fixture', sourceOnly: true, sheet: true,
      activeApps: [springboard, { bundleId: bundle, pid: 200 }] };
    update({ wdaActiveAppInfo: springboard, wdaSystemAlerts: [permission] });
    const recorderMismatch = calls().length;
    const readback = () => JSON.parse(blocked('FOREGROUND_MISMATCH', 'screenshot', id, ...app, ...wda, '--out', bad).stdout)
      .details.foregroundReadback;
    const overlay = readback();
    assert.deepEqual(overlay.frontmost, { bundle: springboard.bundleId, pid: springboard.pid, kind: 'springboard' });
    assert.deepEqual(overlay.sourceRoots, ['Device Fixture']);
    assert.equal(overlay.alert.title, permission.title);
    assert.equal(overlay.alert.text, `${permission.title}\n${permission.message}`);
    assert.deepEqual(overlay.alert.buttons, permission.buttons);
    update({ wdaSystemAlerts: [{ ...permission, secure: true }] });
    const privateOverlay = readback().alert;
    assert.deepEqual([privateOverlay.title, privateOverlay.text, privateOverlay.buttons], ['[MASKED]', '[MASKED]', ['[MASKED]']]);
    assert.ok(!calls().slice(recorderMismatch).some(({ tool, args }) =>
      tool === 'wda' && (args[0] !== 'GET' || args[1] === '/screenshot') || tool === 'pymobiledevice3' && args.includes('screenshot')));
    assert.ok(!fs.existsSync(bad));
    update({ wdaSystemAlerts: [], wdaActiveAppInfo: undefined });
    update({ ...home, wdaForeground: undefined, wdaForegroundPid: 200, wdaSwitchAt: 2, wdaBadImage: false });
    const switchStart = calls().length;
    const switched = JSON.parse(blocked('FOREGROUND_MISMATCH', ...wakeArgs, ...wda, '--out', bad).stdout);
    assert.equal(switched.details.captureStage, 'after');
    assert.ok(!calls().slice(switchStart).some(({ args }) => args[3] === 'launch'));
    assert.ok(calls().slice(switchStart).some(({ tool, args }) => tool === 'wda' && args[1] === '/screenshot'));
    assert.ok(!fs.existsSync(bad), 'post-shot foreground loss must not publish the PNG');

    const log = path.join(dir, 'cancelled.log');
    const { marker } = configure('cancelled');
    const cancelled = start('logs', id, ...app, '--seconds', '150', '--out', log);
    await waitStarted(marker, cancelled.done);
    cancelled.child.kill('SIGINT');
    assert.equal(JSON.parse((await cancelled.done).stdout).status, 'CANCELLED');
    assert.ok(!fs.existsSync(log));
    update({ ...home, wdaSwitchAt: undefined });
    assert.equal(pass('screenshot', id, '--out', path.join(dir, 'after-cancel.png')).source, 'wda');
    blocked('USAGE', 'logs', id, ...app, '--seconds', '7201', '--out', log);
    lease(id, { until: '+1m' });
    blocked('USAGE', 'logs', id, ...app, '--seconds', '90', '--out', log);
    setupAndroid();
    blocked('USAGE', 'screenshot', 's21', ...wda, '--out', bad);
    blocked('USAGE', 'screenshot', 's21', '--wda', '--out', bad);
    update({ awake: false, uiXml: `<hierarchy><node package="${bundle}" bounds="[0,0][400,700]"/></hierarchy>` });
    const dark = timed(() => pass('screenshot', 's21', '--out', path.join(dir, 's21-dark.png')));
    const awake = timed(() => pass('screenshot', 's21', '--out', path.join(dir, 's21-awake.png')));
    const dump = timed(() => pass('ui-dump', 's21', ...app, '--task-dir', taskDir, '--out', path.join(taskDir, 's21-ui.xml')));
    assert.ok(dark.screenReadiness.actions.includes('KEYCODE_WAKEUP'));
    assert.deepEqual(awake.screenReadiness.actions, []);
    console.log(`observation s21 fixture milliseconds: dark-screenshot=${dark.ms} awake-screenshot=${awake.ms} ui-dump=${dump.ms}`);
  } finally {
    for (const child of live.keys()) child.kill('SIGTERM');
    await Promise.allSettled([...live.values()]);
  }
});
console.log('device-kit iOS observation scenarios passed');
