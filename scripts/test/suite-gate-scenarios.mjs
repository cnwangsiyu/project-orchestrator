#!/usr/bin/env node
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-suite-gate-'));
const gate = fileURLToPath(new URL('../lib/suite-gate.py', import.meta.url));
const children = [];
function child(args) {
  const proc = spawn('python3', ['-B', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  const result = { proc, stderr: '' };
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', data => { result.stderr += data; });
  result.done = new Promise(resolve => proc.on('close', resolve));
  children.push(result);
  return result;
}
const sentinel = name => path.join(state, name);
const start = (name, mode = 'managed') => child([gate, state, mode, String(process.pid), name, '0', 'python3', '-B', '-c',
  `import os, pathlib, sys, time\npathlib.Path(sys.argv[1]).write_text(str(os.getpriority(os.PRIO_PROCESS,0)))\nwhile True: time.sleep(1)`, sentinel(name)]);
const stop = async job => { job.proc.kill(); await job.done; };
async function until(condition) {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'fixture gate state was not reached');
    await setTimeout(25);
  }
}
try {
  const a = start('one'), b = start('two');
  await until(() => fs.statSync(sentinel('one'), { throwIfNoEntry: false })?.size > 0 &&
    fs.statSync(sentinel('two'), { throwIfNoEntry: false })?.size > 0);
  assert.ok(Number(fs.readFileSync(sentinel('one'), 'utf8')) >= 15);
  const direct = start('fixture-scenarios.mjs', 'direct');
  await until(() => direct.stderr.includes('use node scripts/test/run-all.mjs --on devbox --files fixture-scenarios.mjs'));
  assert.equal(fs.existsSync(sentinel('fixture-scenarios.mjs')), false);
  const c = start('three');
  await until(() => fs.existsSync(sentinel('three')));
  const fourth = start('four');
  await until(() => fourth.stderr.includes('waiting for main-mini admission'));
  assert.equal(fs.existsSync(sentinel('four')), false);
  await stop(fourth);
  await stop(c); await stop(a); await stop(b);
  await until(() => fs.existsSync(sentinel('fixture-scenarios.mjs')));
  await stop(direct);

  const build = child(['-c', `import fcntl, pathlib, sys, time\ns=pathlib.Path(sys.argv[1]); f=(s/'builds-waiting.lock').open('a'); fcntl.flock(f,fcntl.LOCK_SH); (s/'build-ready').touch()\nwhile True: time.sleep(1)`, state]);
  await until(() => fs.existsSync(sentinel('build-ready')));
  const next = start('after-build');
  await until(() => next.stderr.includes('waiting for main-mini admission'));
  assert.equal(fs.existsSync(sentinel('after-build')), false);
  await stop(build);
  await until(() => fs.existsSync(sentinel('after-build')));
  await stop(next);
} finally {
  await Promise.all(children.map(stop));
  fs.rmSync(state, { recursive: true, force: true });
}
console.log('PASS three managed slots, direct invocation waits at two, nice and build priority, signal release');
