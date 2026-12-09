#!/usr/bin/env node
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'res-device-priority-'));
const res = fileURLToPath(new URL('../res/res', import.meta.url));
const id = 'iphone11', selector = 'FAKEIP11-001';
const hold = path.join(root, 'locks', id + '.d');
const bin = path.join(root, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(root, 'resources.tsv'), `${id}\tdevice\topen\t${selector}\tfixture phone\n`);
fs.writeFileSync(path.join(bin, 'idevice_id'), `#!/bin/sh\nprintf '%s\\n' '${selector}'\n`, { mode: 0o700 });
fs.writeFileSync(path.join(bin, 'adb'), '#!/bin/sh\nprintf "List of devices attached\\n"\n', { mode: 0o700 });
const env = { ...process.env, RULES_SHARED: root, RES_DIR: root, PATH: bin + path.delimiter + process.env.PATH,
  RES_ADB: path.join(bin, 'adb') };
const args = (by, project) => ['--by', by, '--project', project, '--task', 'priority-fixture', '--for', 'measurement',
  '--pid', String(process.pid), '--offline'];
const run = (...argv) => spawnSync(res, argv, { env, encoding: 'utf8', timeout: 15_000 });
const success = (...argv) => { const result = run(...argv); assert.equal(result.status, 0, result.stderr); return result.stdout; };
async function until(condition) {
  const deadline = Date.now() + 12_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'preemption notice was not published');
    await setTimeout(50);
  }
}
let waiter, done;
try {
  success('take', id, ...args('fixture-holder', 'project-orchestrator'));
  assert.equal(JSON.parse(success('check', id, '--by', 'fixture-holder')).priority, 'low');
  let stderr = '';
  waiter = spawn(res, ['take', id, ...args('project-holder', 'project-consumer')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  waiter.stdout.resume();
  waiter.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  done = new Promise(resolve => waiter.on('close', resolve));
  await until(() => fs.existsSync(path.join(hold, 'preempt.json')) && stderr.includes('will be preempted'));
  assert.match(stderr, /queued behind fixture-holder \(low priority, will be preempted\)/);
  const preempted = run('check', id, '--by', 'fixture-holder');
  assert.equal(preempted.status, 75, preempted.stderr);
  assert.match(preempted.stderr, /PREEMPTED.*restore.*res return/);
  const device = run('device', 'info', id, '--by', 'fixture-holder', '--project', 'project-orchestrator', '--task', 'priority-fixture');
  assert.equal(device.status, 75, device.stderr);
  assert.equal(JSON.parse(device.stdout).status, 'PREEMPTED');
  // A permitted restore is still subject to its existing evidence requirements.
  // A missing snapshot fails before opening the fake device transport.
  const restore = run('device', 'safe-state', id, '--by', 'fixture-holder', '--project', 'project-orchestrator',
    '--task', 'priority-fixture', '--restore', path.join(root, 'missing-baseline.json'));
  assert.notEqual(restore.status, 75, restore.stderr);
  assert.match(restore.stderr, /missing-baseline\.json|no such file/i);
  assert.match(success('status', id), /priority=low.*waiter=project-holder.*PREEMPTED/);
  const observed = JSON.parse(success('holder', id, '--by', 'fixture-holder'));
  assert.equal(observed.holder, 'fixture-holder');
  assert.equal(observed['oldest-waiter'].holder, 'project-holder');
  success('return', id, '--by', 'fixture-holder');
  assert.equal(await done, 0, stderr);
  assert.equal(JSON.parse(success('check', id, '--by', 'project-holder')).priority, 'normal');
  assert.equal(fs.existsSync(path.join(hold, 'preempt.json')), false);
  assert.equal(run('take', id, ...args('extra-fixture', 'fixture'), '--priority', 'low').status, 2);
  assert.equal(fs.existsSync(path.join(hold, 'preempt.json')), false);
  success('return', id, '--by', 'project-holder');

  success('take', id, ...args('fixture-timeout', 'fixture'), '--priority', 'low');
  assert.equal(run('wait', id, ...args('urgent-project', 'project-consumer'), '--timeout', '0.02').status, 2);
  assert.equal(JSON.parse(success('holder', id)).holder, 'fixture-timeout', 'timeout must not take or reclaim a live lease');
  success('return', id, '--by', 'fixture-timeout');
  assert.equal(fs.existsSync(hold), false);
} finally {
  if (waiter && waiter.exitCode === null) { waiter.kill(); await done; }
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('PASS cooperative device preemption, priority status, bounded wait, project handoff and no force');
