import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { androidRecordingScript } from '../res/device-screenrecord.mjs';
import { androidRecordingLeftoversScript, androidRemoveRecordingScript, platform } from '../res/device-platform.mjs';

for (const script of [androidRecordingScript, androidRecordingLeftoversScript, androidRemoveRecordingScript]) {
  const checked = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
}
// Exercise the actual supervisor using a scratch path and a fake recorder.
if (['darwin', 'linux'].includes(process.platform)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'record-supervisor-'));
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'screenrecord'), `#!${process.execPath}\n` + String.raw`
const fs = require('node:fs');
process.once('SIGINT', () => process.exit(0));
fs.writeFileSync(process.argv.at(-1), 'fake mp4');
setTimeout(() => process.exit(Number(process.env.FAKE_RECORD_EXIT ?? 0)), Number(process.env.FAKE_RECORD_MS ?? Number(process.argv[process.argv.indexOf('--time-limit') + 1]) * 1000));
`, { mode: 0o700 });
  // Darwin has no /proc. Substitute just the two process-start probes for this
  // scratch child; run the actual stop/wait/ack/cleanup shell on both hosts.
  const remap = androidRecordingScript.replaceAll('/sdcard/', dir + '/');
  const birthProbe = `awk '{print $22}' "/proc/$pid/stat" 2>/dev/null`;
  const script = process.platform === 'linux' ? remap : remap.replaceAll(birthProbe, 'kill -0 "$pid" 2>/dev/null && printf fixture');
  const live = new Set();
  const run = (seconds, lifetime, extra = {}) => {
    const file = path.join(dir, 'res-screenrecord-' + randomUUID() + '.mp4');
    const child = spawn('sh', ['-c', script, 'res-screenrecord', file, String(seconds), String(lifetime)], {
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, ...extra }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    live.add(child); let stdout = '', stderr = '';
    child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
    const finished = new Promise(resolve => child.on('close', code => { live.delete(child); resolve({ code, stdout, stderr }); }));
    return { file, child, finished, output: () => stdout };
  };
  const wait = async test => {
    const deadline = performance.now() + 30000;
    while (!test()) { assert.ok(performance.now() < deadline, 'supervisor deadline'); await delay(25); }
  };
  try {
    // Natural completion starts after the fake recorder is initialized. A
    // one-second supervisor stop could kill Node before it creates media.
    const happy = run(30, 60, { FAKE_RECORD_MS: '1000' });
    await wait(() => /^DONE 0$/m.test(happy.output()));
    assert.equal(fs.readFileSync(happy.file, 'utf8'), 'fake mp4');
    assert.equal(fs.statSync(happy.file).mode & 0o777, 0o600);
    fs.writeFileSync(happy.file + '.finish', '');
    await delay(1100); // Marker creation is not the host acknowledgement.
    assert.equal(happy.child.exitCode, null); assert.ok(fs.existsSync(happy.file));
    fs.writeFileSync(happy.file + '.finish', 'finish');
    const finished = await happy.finished;
    assert.equal(finished.code, 0, finished.stderr); assert.match(finished.stdout, /^REMOVED$/m);
    for (const suffix of ['', '.stop', '.finish']) assert.ok(!fs.existsSync(happy.file + suffix));

    // Keep the recorder alive beyond the wait budget so only the real
    // supervisor's duration stop can produce a graceful DONE here.
    const timed = run(10, 60, { FAKE_RECORD_MS: '60000' });
    await wait(() => /^DONE 0$/m.test(timed.output()));
    assert.ok(fs.existsSync(timed.file));
    fs.writeFileSync(timed.file + '.finish', 'finish');
    assert.match((await timed.finished).stdout, /^REMOVED$/m);
    assert.ok(!fs.existsSync(timed.file));

    const unrelated = run(20, 60);
    const stopped = run(20, 60);
    await wait(() => fs.existsSync(unrelated.file) && fs.existsSync(stopped.file));
    fs.writeFileSync(stopped.file + '.stop', '');
    await wait(() => /^DONE /m.test(stopped.output()));
    fs.writeFileSync(stopped.file + '.finish', 'finish');
    assert.match((await stopped.finished).stdout, /^REMOVED$/m);
    assert.ok(fs.existsSync(unrelated.file), 'stopping one recording touched another');
    fs.writeFileSync(unrelated.file + '.stop', '');
    await wait(() => /^DONE /m.test(unrelated.output()));
    fs.writeFileSync(unrelated.file + '.finish', 'finish');
    await unrelated.finished;

    // A disconnected host must not cause a deadline to erase the only media copy.
    const abandoned = run(30, 2, { FAKE_RECORD_MS: '1000' });
    assert.match((await abandoned.finished).stdout, /^PRESENT$/m);
    assert.ok(fs.existsSync(abandoned.file));
    // adbd can close stdout without sending HUP. Close the real script's pipe
    // after START; later DONE/cleanup printf writes must not skip its EXIT trap.
    const disconnected = run(30, 3, { FAKE_RECORD_MS: '60000' });
    await wait(() => /^START /m.test(disconnected.output()) && fs.existsSync(disconnected.file));
    assert.doesNotMatch(disconnected.output(), /^DONE /m);
    disconnected.child.stdout.destroy();
    const pipeClosed = disconnected.child.stdout.destroyed;
    fs.writeFileSync(disconnected.file + '.stop', '');
    await disconnected.finished;
    assert.equal(pipeClosed, true);
    assert.ok(fs.existsSync(disconnected.file));
    for (const suffix of ['.stop', '.finish']) assert.ok(!fs.existsSync(disconnected.file + suffix));
    const rejected = spawnSync('sh', ['-c', script, 'res-screenrecord', path.join(dir, 'other.mp4'), '1', '2']);
    assert.equal(rejected.status, 2);

    // Execute the actual inventory and removal commands, as quoted for adb,
    // with only the device directory remapped to this test's scratch directory.
    const device = platform({ platform: 'android' }, 'fixture', (exe, args, { timeout }) => {
      assert.equal(exe, 'adb'); assert.deepEqual(args.slice(0, 3), ['-s', 'fixture', 'shell']);
      const ran = spawnSync('sh', ['-c', args[3].replaceAll('/sdcard/', dir + '/')], { encoding: 'utf8', timeout });
      if (ran.error) throw ran.error;
      return { code: ran.status, stdout: ran.stdout.replaceAll(dir + '/', '/sdcard/'), stderr: ran.stderr };
    });
    for (const file of [disconnected.file, abandoned.file]) assert.equal(await device.removeRecording('/sdcard/' + path.basename(file)), true);
    assert.deepEqual(await device.recordingLeftovers(), []);
    const old = path.basename(abandoned.file), devicePath = '/sdcard/' + old;
    const sentinel = path.join(dir, 'res-screenrecord-gggggggg-gggg-gggg-gggg-gggggggggggg.mp4');
    fs.writeFileSync(sentinel, 'not owned');
    fs.writeFileSync(abandoned.file, 'orphaned MP4');
    fs.symlinkSync(sentinel, abandoned.file + '.stop');
    assert.deepEqual(await device.recordingLeftovers(), [devicePath]);
    assert.equal(await device.removeRecording(devicePath), true);
    assert.deepEqual(await device.recordingLeftovers(), []);
    for (const suffix of ['', '.stop', '.finish']) assert.equal(fs.lstatSync(abandoned.file + suffix, { throwIfNoEntry: false }), undefined);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'not owned');
    fs.writeFileSync(abandoned.file + '.finish', 'orphaned control');
    assert.equal(await device.removeRecording(devicePath), true);
    assert.ok(!fs.existsSync(abandoned.file + '.finish'));
  } finally {
    const closing = [...live].map(child => once(child, 'close'));
    for (const child of live) child.kill('SIGTERM');
    await Promise.all(closing);
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  console.log(`device screenrecord platform scenarios passed (${process.platform}: scratch supervisor, inventory and removal; /proc birth check ${process.platform === 'linux' ? 'real' : 'stubbed'})`);
} else {
  console.log(`device screenrecord platform syntax checks only (${process.platform === 'darwin' ? 'macOS' : process.platform}); script execution requires Linux`);
}
