import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { androidRecordingScript } from '../res/device-screenrecord.mjs';

assert.equal(spawnSync('sh', ['-n'], { input: androidRecordingScript }).status, 0);
// Exercise the actual supervisor on Linux, using only a scratch device path
// and a fake screenrecord process. /proc birth-time checks are real here.
if (process.platform === 'linux') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'record-supervisor-'));
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'screenrecord'), `#!${process.execPath}\n` + String.raw`
const fs = require('node:fs');
fs.writeFileSync(process.argv.at(-1), 'fake mp4');
process.once('SIGINT', () => process.exit(0));
setTimeout(() => process.exit(Number(process.env.FAKE_RECORD_EXIT ?? 0)), Number(process.argv[process.argv.indexOf('--time-limit') + 1]) * 1000);
`, { mode: 0o700 });
  const script = androidRecordingScript.replaceAll('/sdcard/', dir + '/');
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
    const deadline = Date.now() + 10000;
    while (!test()) { assert.ok(Date.now() < deadline, 'supervisor deadline'); await delay(25); }
  };
  try {
    const happy = run(1, 8);
    await wait(() => /^DONE 0$/m.test(happy.output()));
    assert.equal(fs.readFileSync(happy.file, 'utf8'), 'fake mp4');
    assert.equal(fs.statSync(happy.file).mode & 0o777, 0o600);
    fs.writeFileSync(happy.file + '.finish', '');
    const finished = await happy.finished;
    assert.equal(finished.code, 0, finished.stderr); assert.match(finished.stdout, /^REMOVED$/m);
    for (const suffix of ['', '.stop', '.finish']) assert.ok(!fs.existsSync(happy.file + suffix));

    const unrelated = run(20, 25);
    const stopped = run(20, 10);
    await wait(() => fs.existsSync(unrelated.file) && fs.existsSync(stopped.file));
    fs.writeFileSync(stopped.file + '.stop', '');
    await wait(() => /^DONE /m.test(stopped.output()));
    fs.writeFileSync(stopped.file + '.finish', '');
    assert.match((await stopped.finished).stdout, /^REMOVED$/m);
    assert.ok(fs.existsSync(unrelated.file), 'stopping one recording touched another');
    fs.writeFileSync(unrelated.file + '.stop', '');
    await wait(() => /^DONE /m.test(unrelated.output()));
    fs.writeFileSync(unrelated.file + '.finish', '');
    await unrelated.finished;

    // No host acknowledgement: bounded autonomous cleanup still removes files.
    const abandoned = run(1, 2);
    assert.match((await abandoned.finished).stdout, /^REMOVED$/m);
    assert.ok(!fs.existsSync(abandoned.file));
    // adbd can close stdout without sending HUP. Close the real script's pipe
    // after START; later DONE/cleanup printf writes must not skip its EXIT trap.
    const disconnected = run(1, 3);
    let pipeClosed = false;
    disconnected.child.stdout.on('data', () => {
      if (!pipeClosed && /^START /m.test(disconnected.output())) { pipeClosed = true; disconnected.child.stdout.destroy(); }
    });
    await disconnected.finished;
    assert.equal(pipeClosed, true);
    for (const suffix of ['', '.stop', '.finish']) assert.ok(!fs.existsSync(disconnected.file + suffix));
    const rejected = spawnSync('sh', ['-c', script, 'res-screenrecord', path.join(dir, 'other.mp4'), '1', '2']);
    assert.equal(rejected.status, 2);
  } finally {
    for (const child of live) child.kill('SIGTERM');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log('device screenrecord platform scenarios passed');
