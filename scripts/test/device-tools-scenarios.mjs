import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { deviceInvocation } from '../res/device-tools.mjs';
import { cursorScope } from '../lib/cursor-lane.mjs';
import { androidLink } from '../res/device-host.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-tools-fixture-'));
const home = path.join(root, 'home with spaces');
const bin = path.join(root, 'path-bin');
const sdk = path.join(root, 'sdk');
const sdkRoot = path.join(root, 'sdk-root');
const local = path.join(home, '.local/bin/adb');
const homeSdk = path.join(home, 'Library/Android/sdk/platform-tools/adb');
const sdkAdb = path.join(sdk, 'platform-tools/adb');
const sdkRootAdb = path.join(sdkRoot, 'platform-tools/adb');
const pathAdb = path.join(bin, 'adb');
const pinned = path.join(root, 'pinned adb');
const env = { ...process.env, HOME: home, PATH: bin, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdkRoot };
delete env.RES_ADB;
const helper = new URL('../res/device-tools.sh', import.meta.url).pathname;
const makeTool = file => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
};
const lookup = extra => spawnSync('/bin/bash', ['-c', '. "$1"; res_device_tool adb', 'lookup', helper],
  { env: { ...env, ...extra }, encoding: 'utf8' });
try {
  for (const file of [pathAdb, local, sdkAdb, sdkRootAdb, homeSdk, pinned]) makeTool(file);
  const proxy = path.join(home, '.local/bin/iproxy');
  makeTool(proxy);
  const proxyLookup = spawnSync('/bin/bash', ['-c', '. "$1"; res_device_tool iproxy', 'lookup', helper], { env, encoding: 'utf8' });
  assert.equal(proxyLookup.status, 0);
  assert.equal(proxyLookup.stdout.trim(), proxy);
  assert.equal(lookup({ RES_ADB: pinned }).stdout.trim(), pinned);
  assert.equal(lookup().stdout.trim(), pathAdb);
  assert.notEqual(lookup({ RES_ADB: path.join(root, 'missing') }).status, 0);
  assert.notEqual(lookup({ RES_ADB: '' }).status, 0);
  fs.chmodSync(pathAdb, 0o600);
  assert.equal(lookup().stdout.trim(), local);
  fs.unlinkSync(local);
  assert.equal(lookup().stdout.trim(), sdkAdb);
  fs.unlinkSync(sdkAdb);
  assert.equal(lookup().stdout.trim(), sdkRootAdb);
  fs.unlinkSync(sdkRootAdb);
  assert.equal(lookup().stdout.trim(), homeSdk);
  fs.unlinkSync(homeSdk);
  assert.notEqual(lookup().status, 0);
  // Resolve on the remote host and preserve every argument literally.
  makeTool(local);
  const args = ['-s', 'fixture-serial', 'arg with spaces', "arg 'quoted'", '$(literal)', '', 'last'];
  for (const shell of [false, true]) {
    const [exe, argv] = shell
      ? deviceInvocation('/bin/sh', ['-c', '"$device_tool" "$@"', 'snippet', ...args], 'adb', true)
      : deviceInvocation('adb', args, undefined, true);
    const result = spawnSync(exe, argv, { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, args.join('\n') + '\n');
    const absent = spawnSync(exe, argv, { env: { ...env, RES_ADB: '/missing-fixture-adb' }, encoding: 'utf8' });
    assert.equal(absent.status, 127);
    assert.equal(absent.stderr, 'adb unavailable\n');
  }
  // Direct Node callers use the same fallback and pinned-override behavior.
  const url = new URL('../res/device-tools.mjs', import.meta.url).href;
  const script = `import { deviceInvocation } from ${JSON.stringify(url)};
    import { spawnSync } from 'node:child_process';
    const args = JSON.parse(process.argv[1]);
    for (const shell of [false, true]) {
      const [exe, argv] = shell
        ? deviceInvocation('/bin/sh', ['-c', '"$device_tool" "$@"', 'snippet', ...args], 'adb')
        : deviceInvocation('adb', args);
      const r = spawnSync(exe, argv, { encoding: 'utf8' });
      if (r.status !== 0) process.exit(1);
      process.stdout.write(r.stdout);
    }`;
  const node = extra => spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(args)],
    { env: { ...env, ...extra }, encoding: 'utf8' });
  const fallback = node();
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.equal(fallback.stdout, (args.join('\n') + '\n').repeat(2));
  assert.equal(node({ RES_ADB: pinned }).status, 0);
  const missing = node({ RES_ADB: '/missing-fixture-adb' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /adb unavailable/);
  assert.equal(cursorScope('lookup', { 'needs-device': true }, 'danger-full-access'), false);
  assert.equal(androidLink({ status: 0, stdout: 'List of devices attached\nfixture\tdevice\n' }, 'fixture'), 'connected');
  assert.equal(androidLink({ status: 0, stdout: 'List of devices attached\nother-fixture\tdevice\n' }, 'fixture'), 'not seen');
  assert.equal(androidLink({ status: 0, stdout: 'List of devices attached\nfixture\toffline\n' }, 'fixture'), 'offline');
  for (const result of [{ status: 1, stdout: '' }, { status: 0, stdout: '' }]) {
    assert.throws(() => androidLink(result, 'fixture'), /adb server unreachable/);
  }
  console.log('PASS device tool precedence, local and remote dispatch, and device route scope');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
