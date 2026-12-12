const fs = require('node:fs');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const assert = require('node:assert/strict');
const tool = path.basename(process.argv[1]), args = process.argv.slice(2), root = process.env.RES_DIR;
const state = name => path.join(root, name);
const bundle = process.env.FIXTURE_BUNDLE;
const exe = '/Applications/Fixture.app/Fixture';
const crash = '/Retired/Fixture-2026-12-08-011000.ips';
const jetsam = '/JetsamEvent-2026-12-08-011030.ips';
const unrelatedJetsam = '/JetsamEvent-2026-12-08-011031.ips';
const resource = '/ExcResource-2026-12-08-011100.ips';
const boundary = '/SystemTermination-2026-12-08-011200.ips';
const termination = '/SystemTermination-2026-12-08-011020.ips';
const otherCrash = '/Fixture-2026-12-08-012000.ips';
const epoch = Date.parse('2026-12-08T01:10:00Z') / 1000;
const value = key => args[args.indexOf(key) + 1];
const zip = '/data/user_de/0/com.android.shell/files/bugreports/fixture.zip';
const json = row => console.log(JSON.stringify(row));
const stored = remote => state(path.basename(remote));
fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify({ tool, args }) + '\n');

async function run() {
  if (tool === 'adb') {
    if (args[0] === 'start-server') return;
    assert.deepEqual(args.slice(0, 2), ['-s', 'FAKEANDROID']);
    const cmd = args.slice(3), [first, second] = cmd;
    if (args[2] === 'pull') return fs.copyFileSync(stored(first), second);
    assert.equal(args[2], 'shell');
    if (first === 'logcat') {
      assert.deepEqual(cmd, ['logcat', '-b', 'crash', '-d', '-v', 'epoch']);
      const record = (time, pid, payloads) => payloads.map(line => `${time}.000 ${pid} ${pid} E AndroidRuntime: ${line}`).join('\n');
      return console.log([record(epoch - 3660, 123, ['FATAL EXCEPTION: main', `Process: ${bundle}, PID: 123`]),
        record(epoch, 345, ['FATAL EXCEPTION: main', `Process: ${bundle}, PID: 345`, ' at com.example.Main.run(Main.java:23)']),
        record(epoch + 10, 567, ['FATAL EXCEPTION: main', `Process: ${bundle}.foreign, PID: 567`]),
        record(epoch + 30, 456, ['FATAL EXCEPTION: main', `Process: ${bundle}:worker, PID: 456`, ' at com.example.Worker.run(Worker.java:5)'])].join('\n'));
    }
    if (first === 'date') { assert.equal(second, '+%z'); return console.log('+0800'); }
    if (first === 'dumpsys' && second === 'dropbox') {
      if (cmd.at(-1) === 'data_app_crash') console.log(`2026-12-08 09:10:01 data_app_crash (text, 401 bytes)\nProcess: ${bundle}\nPassword: synthetic\n at com.example.Main.run(Main.java:23)`);
      return;
    }
    if (first === 'cmd') return console.log(`package:${bundle} uid:10001`);
    if (first === 'dumpsys' && second === 'gfxinfo') {
      assert.deepEqual(cmd.slice(2), [bundle, 'framestats']);
      const n = fs.existsSync(state('frames')) ? Number(fs.readFileSync(state('frames'))) + 1 : 0;
      fs.writeFileSync(state('frames'), String(n));
      return console.log(`Total frames rendered: ${100 + n * 2}\nJanky frames: ${20 + n}\n---PROFILEDATA---\nFlags,IntendedVsync,FrameCompleted\n0,${100 + n},${200 + n}\n0,${500 + n},${600 + n}\n---PROFILEDATA---`);
    }
    if (first === 'dumpsys' && second === 'meminfo') return console.log('TOTAL PSS: 123 TOTAL RSS: 456 TOTAL SWAP PSS: 0');
    if (first === 'dumpsys' && second === 'cpuinfo') return console.log(`  5% 123/${bundle}: 4% user + 1% kernel\n  7% 432/${bundle}:worker: 7% user\n  99% 222/${bundle}.other: 90% user`);
    if (first === 'dumpsys' && second === 'batterystats') return console.log('  Uid u0a1: 0.18 ( cpu=0.18 )');
    if (first === 'perfetto') {
      assert.match(value('-o'), /^\/data\/misc\/perfetto-traces\/res-[\da-f-]+\.pftrace$/);
      assert.deepEqual(cmd.slice(-3), ['sched', 'freq', 'idle']);
      return fs.writeFileSync(stored(value('-o')), 'fixture trace');
    }
    if (first === 'bugreportz') {
      if (fs.existsSync(state('bad-bugreport'))) return console.log('OK:/data/local/tmp/foreign.zip');
      fs.writeFileSync(stored(zip), Buffer.from('504b03040001', 'hex'));
      return console.log('OK:' + zip);
    }
    if (first === 'rm') return fs.rmSync(stored(cmd.at(-1)), { force: true });
    if (first === 'test') {
      assert.deepEqual(cmd.slice(1, -1), ['!', '-e']);
      process.exitCode = fs.existsSync(stored(cmd.at(-1))) || fs.existsSync(state('cleanup-unverified')) ? 1 : 0;
      return;
    }
  } else if (tool === 'pymobiledevice3') {
    const selector = value('--udid');
    assert.ok(['FAKEIOS8', 'FAKEIOS11'].includes(selector));
    if (args[0] === 'apps') {
      assert.deepEqual(args.slice(0, 3), ['apps', 'query', bundle]);
      return json({ [bundle]: { CFBundleIdentifier: bundle, CFBundleExecutable: 'Fixture', CFBundleName: 'PreviousName', CFBundleDisplayName: process.env.FIXTURE_NAME,
        CFBundleShortVersionString: '1.0', CFBundleVersion: '1', Path: '/Applications/Fixture.app' } });
    }
    if (args[0] === 'crash') {
      if (fs.existsSync(state('watchdog-time'))) {
        const at = fs.readFileSync(state('watchdog-time'), 'utf8');
        const stamp = at.slice(0, 10) + '-' + at.slice(11, 19).replaceAll(':', '');
        const staged = `/Retired/Watchdog/ExcUserFault-${stamp}.ips.synced`;
        const renamed = `/PreviousName-${stamp}.ips.synced`;
        const legacy = `/FrontBoard-${stamp}.crash`;
        const foreign = `/Watchdog-${stamp}.ips`;
        const ticks = state('watchdog-listings');
        const listed = Number(fs.existsSync(ticks) ? fs.readFileSync(ticks, 'utf8') : 0);
        if (args[1] === 'ls') {
          assert.deepEqual(args.slice(2, 5), ['/', '--depth', '3']);
          fs.writeFileSync(ticks, String(listed + 1));
          return console.log((listed ? [staged, renamed, legacy, foreign, `/Other-${stamp}.ips`] : [staged]).join('\n'));
        }
        assert.equal(args[1], 'pull');
        assert.ok(!args.includes('--erase'));
        const remote = args[3];
        const cause = `<RBSTerminateContext| domain:10 code:0x8BADF00D explanation:scene-update watchdog transgression: app<${bundle}(fixture-container)>:3811 exhausted real (wall clock) time allowance of 10.00 seconds\n\nProcessVisibility: Background\nWatchdogEvent: scene-update\nThermalInfo: (\n    "Thermal Level:   4",\n    "Thermal State:   serious"\n) reportType:CrashLog>`;
        let text;
        if (remote === staged) text = listed === 1 ? '{' : JSON.stringify({ timestamp: at, bug_type: '309' }) + '\n'
          + JSON.stringify({ bundleID: 'com.apple.ReportCrash', procName: 'ReportCrash', pid: 19, termination: { namespace: 'FRONTBOARD', reasons: [cause] } });
        if (remote === renamed) text = JSON.stringify({ captureTime: at, procName: 'PreviousName', bundleInfo: { CFBundleIdentifier: bundle },
          pid: 3811, termination: { namespace: 'FRONTBOARD', code: 2343432205, explanation: cause } });
        if (remote === legacy) text = `Process: PreviousName [3811]\nIdentifier: ${bundle}\nDate/Time: ${at}\nTermination Reason: Namespace FRONTBOARD, Code 0x8badf00d\nTermination Description: ${cause}\n\nThread 0 Crashed:\n`;
        if (remote === foreign) text = JSON.stringify({ captureTime: at, pid: 3811, bundleID: bundle + '.other', termination: { namespace: 'FRONTBOARD', code: '0x8BADF00D', explanation: cause } });
        assert.ok(text, 'only named scoped aliases and lifecycle reports may be pulled');
        return fs.writeFileSync(path.join(args[2], path.basename(remote)), text);
      }
      if (args[1] === 'ls') return console.log([crash, otherCrash, '/Other-2026-12-08-011000.ips', '/Fixture-2026-11-08-011000.ips',
        jetsam, unrelatedJetsam, resource, boundary, termination].join('\n'));
      assert.equal(args[1], 'pull');
      assert.ok(!args.includes('--erase'));
      const system = {
        [jetsam]: { date: '2026-12-08 09:10:30.000 +0800', processes: [
          { name: 'Fixture', pid: 88, reason: 'per-process-limit', rpages: 4096, account: 'private-fixture@example.invalid' },
          { name: 'ForeignFixture', pid: 88, reason: 'highwater' },
          { name: 'Fixture', pid: 99, bundleID: bundle + '.other', reason: 'highwater' },
        ] },
        [unrelatedJetsam]: { date: '2026-12-08T01:10:31Z', processes: [{ bundleID: bundle + '.other', pid: 88 }] },
        [resource]: { captureTime: '2026-12-08T01:11:00Z', bundleID: bundle, pid: 89, exception: { type: 'EXC_RESOURCE' } },
        [boundary]: { captureTime: '2026-12-08T01:12:00Z', bundleID: bundle, pid: 88 },
        [termination]: { captureTime: '2026-12-08T01:10:20Z', terminatedProcesses: [
          { bundleID: bundle, pid: 88, termination: { namespace: 'FRONTBOARD', code: 123 } },
        ] },
      }[args[3]];
      if (system) return fs.writeFileSync(path.join(args[2], path.basename(args[3])), JSON.stringify(system));
      assert.ok([crash, otherCrash].includes(args[3]));
      fs.writeFileSync(path.join(args[2], path.basename(args[3])), JSON.stringify({ timestamp: '2026-12-08 09:10:00.000 +0800' }) + '\n'
        + JSON.stringify({ bundleInfo: { CFBundleIdentifier: args[3] === crash ? bundle : `${bundle}.other` }, faultingThread: 0, threads: [{ frames: [{ symbol: 'fixture_crash_entry' }] }] }));
      return;
    }
    assert.deepEqual(args.slice(0, 2), ['developer', 'dvt']);
    assert.equal(args.includes('--userspace'), selector === 'FAKEIOS11');
    if (args[2] === 'xcuitest') {
      fs.writeFileSync(state('runner'), String(process.pid));
      process.on('SIGINT', () => { fs.unlinkSync(state('runner')); process.exit(0); });
      setInterval(() => {}, 1000);
      return;
    }
    if (args.includes('single')) return json([{ pid: 88, execName: exe }, { pid: 89, execName: exe + 'Foreign' }]);
    let row;
    if (args[2] === 'graphics') row = { CoreAnimationFramesPerSecond: 60, 'Device Utilization %': 18 };
    if (args[2] === 'sysmon') { assert.ok(args.includes('pid=88')); row = { memResidentSize: 1200, cpuUsage: 5 }; }
    if (args[2] === 'energy') {
      assert.equal(args[3], '88');
      row = { 88: { 'energy.cost': value('--udid') === 'FAKEIOS8' ? -10 : 22.9 } };
    }
    assert.ok(row);
    json(row); setInterval(() => json(row), 200);
    process.on('SIGINT', () => process.exit(0));
    return;
  } else if (tool === 'iproxy') {
    assert.deepEqual(args.slice(0, -1), ['-u', 'FAKEIOS11', '-l', '-s', '127.0.0.1']);
    const [port, remote] = args.at(-1).split(':');
    assert.equal(remote, '9100');
    const jpeg = fs.existsSync(state('mjpeg.jpg')) ? fs.readFileSync(state('mjpeg.jpg')) : Buffer.from('ffd8ffd9', 'hex');
    http.createServer((req, res) => {
      if (!fs.existsSync(state('runner'))) { res.writeHead(503); res.end(); return; }
      res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace;boundary=frame' });
      const frame = () => res.write(Buffer.concat([Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`), jpeg, Buffer.from('\r\n')]));
      frame();
      const interval = setInterval(frame, 50);
      res.on('close', () => clearInterval(interval));
    }).listen(Number(port), '127.0.0.1');
    return;
  } else if (tool === 'scrcpy') {
    assert.equal(value('--serial'), 'FAKEANDROID');
    assert.ok(args.includes('--no-control') && args.includes('--no-window'));
    assert.equal(process.env.ADB, path.join(root, 'bin', 'adb'));
    const audio = args.includes('--audio-source=output');
    if (audio) assert.ok(args.includes('--audio-codec=opus') && args.includes('--no-audio-playback') && args.includes('--require-audio'));
    const out = args.find(arg => arg.startsWith('--record=')).split('=')[1];
    const seconds = Number(args.find(arg => arg.startsWith('--time-limit='))?.split('=')[1]);
    const start = Date.now();
    const save = duration => fs.writeFileSync(out, JSON.stringify({ duration, audio: audio && !fs.existsSync(state('audio-lost')), video: true }));
    process.on('SIGINT', () => { save((Date.now() - start) / 1000); process.exit(0); });
    const ready = () => {
      console.log('INFO: Recording started to synthetic output');
      fs.writeFileSync(state('scrcpy-ready'), String(process.pid));
    };
    if (fs.existsSync(state('late-recording-start'))) setTimeout(ready, 900);
    else ready();
    const timer = setInterval(() => {}, 1000);
    if (seconds && seconds < 20) setTimeout(() => {
      clearInterval(timer);
      if (!fs.existsSync(state('missing-time-limit'))) console.log('INFO: Time limit reached');
      save(audio ? seconds : 0.15);
    }, seconds * 1000);
    return;
  } else if (tool === 'ffprobe') {
    const bytes = fs.readFileSync(args.at(-1));
    if (process.env.OBSERVE_FIXTURE_REAL_FFPROBE && bytes[0] !== 0x7b) {
      const result = spawnSync(process.env.OBSERVE_FIXTURE_REAL_FFPROBE, args, { stdio: 'inherit' });
      process.exitCode = result.status ?? 1;
      return;
    }
    const { duration, audio, video } = JSON.parse(bytes);
    return json({ format: { duration }, streams: [...video ? [{ codec_type: 'video' }] : [], ...audio ? [{ codec_type: 'audio' }] : []] });
  } else if (tool === 'ffmpeg') {
    const input = value('-i');
    let model;
    if (input.startsWith('http://127.0.0.1:')) {
      if (process.env.OBSERVE_FIXTURE_REAL_FFMPEG) {
        const result = spawnSync(process.env.OBSERVE_FIXTURE_REAL_FFMPEG, args, { stdio: 'inherit' });
        process.exitCode = result.status ?? 1;
        return;
      }
      const response = await fetch(input);
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      const { value } = await reader.read();
      assert.match(Buffer.from(value).toString(), /Content-Type: image\/jpeg/);
      await reader.cancel();
      model = { duration: Number(args[args.indexOf('-t') + 1]), video: true, audio: false };
    } else {
      model = JSON.parse(fs.readFileSync(input));
      if (args.includes('-t')) model.duration = Number(value('-t'));
    }
    fs.writeFileSync(args.at(-1), JSON.stringify(model));
    return;
  } else if (tool === 'bytedcli') {
    assert.deepEqual(args.slice(0, 6), ['--no-auto-upgrade', '--json', 'dora', 'device', 'screen', 'export']);
    assert.equal(value('--serial'), 'DORA-FIXTURE');
    assert.equal(value('--format'), 'mp4');
    fs.writeFileSync(value('--output'), JSON.stringify({ duration: Number(value('--duration-sec')), video: true, audio: false }));
    return;
  }
  throw Error(`unexpected fixture ${tool}`);
}
run().catch(error => { console.error(error); process.exitCode = 1; });
