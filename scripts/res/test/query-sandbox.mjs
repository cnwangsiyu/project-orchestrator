#!/usr/bin/env node
// A read-only query may write scratch/cache and its report, never control state.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resWorkerSandbox, resQueryPython } from '../../lib/worker-launch.mjs';
import { taskLaunchPaths } from '../../lib/launch-paths.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.RES_TEST_ROOT || os.tmpdir(), 'res-query-')));
const state = path.join(root, 'state'), cwd = path.join(root, 'readonly');
const taskDir = path.join(state, 'tasks/query'), mocks = path.join(root, 'bin');
for (const dir of [state, cwd, taskDir, mocks]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(state, 'resources.tsv'), 's21\tdevice\topen\tfixture-android\tfixture phone\n');
fs.writeFileSync(path.join(mocks, 'adb'), '#!/bin/sh\nprintf "List of devices attached\\nfixture-android\\tdevice\\n"\n', { mode: 0o700 });
for (const name of ['idevice_id', 'xcrun']) fs.writeFileSync(path.join(mocks, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
const prior = process.env.RES_DIR;
process.env.RES_DIR = state;
let count = 0;
try {
  const native = os.platform() === 'darwin';
  const queryPython = resQueryPython();
  if (native) assert.ok(queryPython, 'resolve the installed Darwin Python without using the shim inside the sandbox');
  const config = resWorkerSandbox('read-only', { task: 'query', cwd, taskDir, network: false, queryPython });
  const scratch = config.shell_environment_policy.set.TMPDIR;
  fs.mkdirSync(scratch, { recursive: true });
  const env = { ...process.env, ...config.shell_environment_policy.set, PATH: `${mocks}:${native ? '/usr/bin:' : ''}${process.env.PATH}` };
  const roots = Object.keys(config.permissions.orchestrator_res.filesystem);
  const profile = '(version 1)(allow default)(deny file-write*)(allow file-write* (literal "/dev/null"))(deny network*)' + roots.map(dir =>
    `(allow file-write* (subpath ${JSON.stringify(dir)}))`).join('');
  const run = (args, override = {}) => {
    const command = process.env.RES_SOURCE;
    return spawnSync(native ? '/usr/bin/sandbox-exec' : command, native ? ['-p', profile, command, ...args] : args,
      { cwd, env: { ...env, ...override }, encoding: 'utf8', timeout: 15000 });
  };
  for (const args of [['status', 's21'], ['status'], ['holder', 's21']]) {
    const r = run(args);
    assert.equal(r.error, undefined); count++;
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); count++;
    assert.match(r.stdout, /s21/); count++;
    assert.equal(r.stderr, ''); count++;
  }
  assert.ok(fs.existsSync(path.join(scratch, 'status-cache/s21.json'))); count++;
  assert.deepEqual(fs.readdirSync(state).sort(), ['resources.tsv', 'tasks', 'tmp']); count++;
  assert.deepEqual(fs.readdirSync(cwd), []); count++;
  assert.ok(!fs.readdirSync(scratch).some(name => name.startsWith('res-probe.'))); count++;
  if (native) {
    const write = file => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', 'printf report > "$1"', 'sh', file],
      { cwd, env, encoding: 'utf8', timeout: 5000 });
    assert.equal(write(path.join(taskDir, 'report.md')).status, 0); count++;
    assert.equal(fs.readFileSync(path.join(taskDir, 'report.md'), 'utf8'), 'report'); count++;
    const { out, log } = taskLaunchPaths(taskDir, 'primary', true);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    for (const file of [out, log, path.join(state, 'resources.tsv'), path.join(cwd, 'unrelated.md'), path.join(state, 'tasks/other.md')]) {
      assert.notEqual(write(file).status, 0); count++;
    }
    // Without the bounded query environment, Darwin's temporary writes fail.
    assert.notEqual(run(['status'], { RES_QUERY_SCRATCH: '', TMPDIR: scratch }).status, 0); count++;
  } else console.log('SKIP native macOS sandbox enforcement on this platform');
  console.log(`ALL ${count} ASSERTIONS PASSED`);
} finally {
  if (prior === undefined) delete process.env.RES_DIR;
  else process.env.RES_DIR = prior;
  fs.rmSync(root, { recursive: true, force: true });
}
