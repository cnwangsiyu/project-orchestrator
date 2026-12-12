import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { withDeviceFixture } from './fixtures/device-kit.mjs';
import { doraObserveGeneration, doraObserveRecord } from '../lib/device-observe-dora.mjs';
import { requestProjectLease, serveProjectLease } from '../res/dora-project.mjs';

await withDeviceFixture(async ({ dir, bin, env, bundle, by, project, task, context, res, calls, lease, register, pass, blocked }) => {
  const where = file => path.join(dir, file);
  const fixtures = fs.readFileSync(new URL('./fixtures/device-observe.cjs', import.meta.url));
  const executable = path.join(bin, 'observe');
  fs.writeFileSync(executable, `#!${process.execPath}\n${fixtures}`, { mode: 0o700 });
  for (const tool of ['adb', 'pymobiledevice3', 'iproxy', 'scrcpy', 'ffprobe', 'ffmpeg', 'bytedcli']) {
    if (fs.lstatSync(path.join(bin, tool), { throwIfNoEntry: false })) fs.unlinkSync(path.join(bin, tool));
    fs.symlinkSync('observe', path.join(bin, tool));
  }
  if (process.env.OBSERVE_FIXTURE_REAL_FFMPEG) {
    env.OBSERVE_FIXTURE_REAL_FFMPEG = process.env.OBSERVE_FIXTURE_REAL_FFMPEG;
    env.OBSERVE_FIXTURE_REAL_FFPROBE = process.env.OBSERVE_FIXTURE_REAL_FFPROBE;
    const makeImage = spawnSync(env.OBSERVE_FIXTURE_REAL_FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
      'testsrc=size=96x128:rate=1', '-frames:v', '1', where('mjpeg.jpg')], { encoding: 'utf8' });
    assert.equal(makeImage.status, 0, makeImage.stderr || makeImage.error?.message);
  }
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const checkArtifact = report => {
    assert.ok(report.bytes > 0);
    assert.equal(report.bytes, fs.statSync(report.path).size);
    assert.equal(report.sha256, createHash('sha256').update(fs.readFileSync(report.path)).digest('hex'));
  };

  blocked('LEASE_REQUIRED', 'record', 's21', '--out', where('no-lease.mp4'));
  for (const id of ['s21', 'iphone8', 'iphone11']) lease(id);
  blocked('UNSUPPORTED', 'record', 'iphone8', '--out', where('unsupported.mp4'));
  blocked('UNSUPPORTED', 'record', 'iphone11', '--audio', '--out', where('unsupported.mp4'));

  fs.writeFileSync(where('late-recording-start'), '');
  const video = pass('record', 's21', '--seconds', '1', '--out', where('android-video.mp4'));
  fs.unlinkSync(where('late-recording-start'));
  checkArtifact(video);
  assert.equal(video.paddedStaticVideo, true);
  assert.equal(video.durationSeconds, 1);
  fs.writeFileSync(where('missing-time-limit'), '');
  const short = where('unverified-window.mp4');
  blocked('RECORDING_INVALID', 'record', 's21', '--seconds', '1', '--out', short);
  assert.ok(!fs.existsSync(short));
  fs.unlinkSync(where('missing-time-limit'));
  const audio = pass('record', 's21', '--audio', '--seconds', '1', '--out', where('android-audio.mp4'));
  checkArtifact(audio);
  assert.equal(audio.audio, true);
  blocked('USAGE', 'record', 's21', '--seconds', '1', '--out', audio.path);
  checkArtifact(audio);
  fs.writeFileSync(where('audio-lost'), '');
  const invalid = JSON.parse(blocked('RECORDING_INVALID', 'record', 's21', '--audio', '--seconds', '1', '--out', where('broken.mkv')).stdout);
  checkArtifact(invalid.details.raw);
  assert.ok(!fs.existsSync(where('broken.mkv')));
  fs.unlinkSync(where('audio-lost'));

  async function stopRecording(name, extra) {
    fs.rmSync(where('scrcpy-ready'), { force: true });
    const child = spawn(res, ['device', 'record', 's21', ...context, ...extra, '--out', where(name)], { cwd: dir, env });
    const chunks = [], errors = [];
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stderr.on('data', chunk => errors.push(chunk));
    const finished = new Promise(resolve => child.on('close', resolve));
    try {
      for (let attempt = 0; !fs.existsSync(where('scrcpy-ready')) && attempt < 100; attempt++) await delay(30);
      assert.ok(fs.existsSync(where('scrcpy-ready')), 'scrcpy did not start');
      await delay(350);
      child.kill('SIGINT');
      assert.equal(await finished, 0, Buffer.concat(errors).toString());
      const stopped = JSON.parse(Buffer.concat(chunks));
      checkArtifact(stopped);
      assert.equal(stopped.stoppedBySignal, true);
      return stopped;
    } finally { child.kill('SIGTERM'); await finished; }
  }
  assert.equal((await stopRecording('no-cap.mp4', ['--seconds', '181'])).requestedSeconds, 181);
  assert.equal((await stopRecording('until-signal.mp4', [])).requestedSeconds, null);
  const ios = pass('record', 'iphone11', '--seconds', '1', '--out', where('iphone11.mp4'));
  checkArtifact(ios);
  assert.equal(ios.backend, 'wda-mjpeg');
  assert.ok(!fs.existsSync(where('runner')), 'owned WDA runner did not stop');
  assert.ok(calls().some(row => row.tool === 'iproxy' && row.args.at(-1).endsWith(':9100')));

  const since = ['--bundle', bundle, '--since', '2026-12-08T01:00:00Z'];
  const androidCrash = pass('crashes', 's21', ...since, '--out', where('android-crashes.json'));
  checkArtifact(androidCrash);
  assert.equal(androidCrash.count, 2);
  assert.match(androidCrash.topFrame, /Worker/);
  assert.equal(androidCrash.newest, '2026-12-08T01:10:30.000Z');
  assert.match(fs.readFileSync(androidCrash.files[1].path, 'utf8'), /\[MASKED LINE\]/);
  for (const file of androidCrash.files) checkArtifact(file);
  for (const device of ['iphone8', 'iphone11']) {
    const crashed = pass('crashes', device, ...since, '--out', where(`${device}-crashes.json`));
    checkArtifact(crashed);
    assert.equal(crashed.count, 1);
    assert.equal(crashed.topFrame, 'fixture_crash_entry');
    assert.equal(crashed.newest, '2026-12-08T01:10:00.000Z');
  }
  const empty = pass('crashes', 'iphone11', '--bundle', bundle, '--since', '2026-12-09T01:10:00Z', '--out', where('no-crashes.json'));
  assert.deepEqual({ count: empty.count, newest: empty.newest, topFrame: empty.topFrame }, { count: 0, newest: null, topFrame: null });

  const root = where(path.join('.claude', 'orchestrator', 'tasks', task));
  fs.mkdirSync(root, { recursive: true });
  const diagnostics = ['--bundle', bundle, '--include-system', '--task-dir', root, '--since', '2026-12-08T01:10:10Z'];
  const crashWindow = [...diagnostics, '--until', '2026-12-08T01:12:00Z'];
  const systemOut = path.join(root, 'system-crashes.json');
  blocked('USAGE', 'crashes', 'iphone11', ...diagnostics, '--out', systemOut);
  blocked('USAGE', 'crashes', 'iphone11', ...diagnostics, '--until', '2026-12-08T05:00:00Z', '--out', systemOut);
  blocked('USAGE', 'crashes', 's21', ...crashWindow, '--out', systemOut);
  blocked('EVIDENCE_PATH', 'crashes', 'iphone11', ...crashWindow, '--out', where('outside.json'));
  const beforeGuard = calls().filter(row => row.args[0] === 'crash').length;
  blocked('OWNER_UNVERIFIED', 'crashes', 'iphone11', ...crashWindow, '--name', 'Device Fixture', '--out', systemOut);
  register('iphone11', 'other-project');
  blocked('WRONG_OWNER', 'crashes', 'iphone11', ...crashWindow, '--out', systemOut);
  assert.equal(calls().filter(row => row.args[0] === 'crash').length, beforeGuard);
  register('iphone11');
  const system = pass('crashes', 'iphone11', ...crashWindow, '--out', systemOut);
  checkArtifact(system);
  assert.deepEqual(system.files.map(file => file.type), ['resource', 'jetsam', 'system-termination']);
  assert.equal(system.coverage, 'AVAILABLE_REPORTS_ONLY');
  const jetsam = read(system.files[1].path);
  assert.deepEqual(jetsam.processes, [{ match: 'executable', pid: 88, reason: 'per-process-limit', residentPages: 4096 }]);
  assert.doesNotMatch(fs.readFileSync(system.files[1].path, 'utf8'), /private-fixture|ForeignFixture|highwater/);
  assert.deepEqual(read(system.files[2].path).processes[0].termination, { namespace: 'FRONTBOARD', code: 123 });
  const historicalPid = pass('crashes', 'iphone11', ...crashWindow, '--pid', '88', '--out', path.join(root, 'pid.json'));
  assert.deepEqual(historicalPid.files.map(file => file.type), ['jetsam', 'system-termination']);
  assert.equal(read(historicalPid.files[0].path).processes[0].match, 'executable+pid');
  assert.equal(historicalPid.scan.listings, 1, 'historical windows must not wait for a flush');

  const watchdogWindow = time => ['--bundle', bundle, '--include-system', '--task-dir', root,
    '--since', new Date(time - 1000).toISOString(), '--until', new Date(time + 1000).toISOString()];
  const watchdogTime = Date.now();
  fs.writeFileSync(where('watchdog-time'), new Date(watchdogTime).toISOString());
  const beforeWatchdog = calls().length;
  const watchdog = pass('crashes', 'iphone11', ...watchdogWindow(watchdogTime), '--pid', '3811', '--out', path.join(root, 'watchdog.json'));
  assert.deepEqual(watchdog.scan, { candidates: 4, examined: 5, unreadable: 0, limited: false, listings: 2 });
  assert.deepEqual(watchdog.files.map(file => file.type), ['watchdog', 'watchdog', 'watchdog']);
  for (const file of watchdog.files) {
    checkArtifact(file);
    assert.deepEqual(read(file.path).processes, [{ match: 'bundle', pid: 3811, reason: 'watchdog', termination: {
      namespace: 'FRONTBOARD', code: 0x8badf00d, event: 'scene-update', thermal: { state: 'serious', level: 4 },
    } }]);
    assert.doesNotMatch(fs.readFileSync(file.path, 'utf8'), /fixture-container|PreviousName|ReportCrash|wall clock/);
  }
  assert.equal(calls().slice(beforeWatchdog).filter(({ args }) => args[0] === 'crash' && args[1] === 'pull' && args[3].includes('ExcUserFault')).length, 2);
  const rehearsalTime = watchdogTime - 10 * 60_000;
  fs.writeFileSync(where('watchdog-time'), new Date(rehearsalTime).toISOString());
  const wrongPid = pass('crashes', 'iphone11', ...watchdogWindow(rehearsalTime), '--pid', '19', '--out', path.join(root, 'watchdog-wrong-pid.json'));
  assert.equal(wrongPid.count, 0, 'the crash reporter PID is not the watchdog victim');
  assert.equal(wrongPid.coverage, 'AVAILABLE_REPORTS_ONLY');
  fs.unlinkSync(where('watchdog-time'));

  const androidPerf = pass('perf', 's21', '--bundle', bundle, '--seconds', '2', '--perfetto', '--out', where('android-perf.json'));
  checkArtifact(androidPerf);
  checkArtifact(androidPerf.trace);
  assert.equal(androidPerf.trace.deviceCopy, 'REMOVED');
  assert.equal(androidPerf.summary.peakRssBytes, 456 * 1024);
  assert.equal(androidPerf.summary.avgCpuPct, 12);
  assert.equal(androidPerf.summary.jankPct, 50);
  assert.ok(androidPerf.summary.p95Fps > 0);
  assert.equal(read(androidPerf.path).samples[0].energyMahSinceCharge, 0.18);
  for (const device of ['iphone8', 'iphone11']) {
    const iosPerf = pass('perf', device, '--bundle', bundle, '--seconds', '1', '--out', where(`${device}-perf.json`));
    checkArtifact(iosPerf);
    assert.deepEqual(iosPerf.summary, { avgFps: 60, p95Fps: 60, jankPct: null, peakRssBytes: 1200, avgCpuPct: 5 });
    const energy = read(iosPerf.path).samples.filter(row => row.source === 'ios-dvt-energy');
    assert.ok(energy.length > 1);
    assert.ok(energy.every(row => row.energyScore === (device === 'iphone8' ? null : 22.9)));
    assert.ok(read(iosPerf.path).samples.some(row => row.gpuPct === 18));
  }

  const bug = pass('bugreport', 's21', '--out', where('report.zip'));
  checkArtifact(bug);
  assert.equal(bug.deviceCopy, 'REMOVED');
  assert.ok(!fs.existsSync(where('fixture.zip')));
  fs.writeFileSync(where('cleanup-unverified'), '');
  const unverified = JSON.parse(blocked('CLEANUP_UNVERIFIED', 'bugreport', 's21', '--out', where('unverified.zip')).stdout);
  assert.equal(unverified.details.deviceCopy, 'UNVERIFIED');
  checkArtifact(unverified.details);
  fs.unlinkSync(where('cleanup-unverified'));
  fs.writeFileSync(where('bad-bugreport'), '');
  const begin = calls().length;
  blocked('BACKEND_FAILED', 'bugreport', 's21', '--out', where('untrusted.zip'));
  assert.ok(!calls().slice(begin).some(row => row.args.includes('pull') || row.args.includes('rm')));
  lease('s21', { until: '+5m' });
  blocked('LEASE_EXPIRED', 'bugreport', 's21', '--out', where('budget.zip'));

  const generation = '1'.repeat(32), socketFile = path.join(dir, 'dora.sock');
  fs.writeFileSync(where('locks/.device-kit-dora-android-quarantine.json'), JSON.stringify({ project, task, generation }));
  assert.equal(doraObserveGeneration(dir, { project, task }), generation);
  assert.throws(() => doraObserveGeneration(dir, { project, task: 'wrong' }), { kind: 'LEASE_REQUIRED' });
  const owner = { by, project, task, generation };
  const deadline = Date.now() + 100_000;
  let published, checkpoints = 0;
  const ops = { serial: 'DORA-FIXTURE', model: 'fixture', sdk: 35, deadline: () => deadline,
    remaining: () => deadline - Date.now(), reserve: () => 10_000, assertBudget() {}, async checkpoint() { checkpoints++; } };
  const previous = Object.fromEntries(['PATH', 'RES_DIR', 'FIXTURE_TRACE'].map(key => [key, process.env[key]]));
  for (const key of Object.keys(previous)) process.env[key] = env[key];
  let serving;
  try {
    const ready = new Promise(resolve => { published = resolve; });
    serving = serveProjectLease({ socketFile, context: owner, ops, assertRunning() {}, publish: published,
      execute: (action, opts) => { assert.equal(action, 'record'); return doraObserveRecord(opts, { dir: fs.realpathSync(dir), ops, assertRunning() {} }); },
      finalized: Promise.resolve({ status: 'PASS' }) });
    await Promise.race([ready, serving]);
    const options = { verb: 'record', generation, seconds: '1', out: path.join(fs.realpathSync(dir), 'dora.mp4') };
    const wrongOwner = await requestProjectLease(socketFile, { context: { ...owner, by: 'wrong' }, options });
    assert.equal(wrongOwner.status, 'FAILED');
    const dora = await requestProjectLease(socketFile, { context: owner, options });
    assert.equal(dora.status, 'PASS', dora.failure);
    checkArtifact(dora);
    assert.equal(dora.backend, 'dora-screen-export');
    assert.equal(checkpoints, 2);
  } finally {
    if (fs.existsSync(socketFile)) await requestProjectLease(socketFile, { context: owner, options: { verb: 'dora-release', generation } });
    await serving;
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
console.log('device observability scenarios PASS');
