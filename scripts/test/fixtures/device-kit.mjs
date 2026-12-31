import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { nextBlock } from './suite-part.mjs';

// Each suite gets private state, native-tool stubs, registries, leases and evidence.
// Keep measured delays real; the foreground clock remains opt-in per command.
export function withDeviceFixture(run, { removals = [], bundle = 'com.example.device.fixture', label = 'Device Fixture', project = 'fixture', task = 'test-kit', foregroundClock = false, toolTimeoutMs = 2500, nativeFocus = false, commandTimeoutMs } = {}) {
  if (!nextBlock()) return;
  const res = fileURLToPath(new URL('../../res/res', import.meta.url));
  const rulesOwner = '9850afbb-edd7-492b-b885-913ccbf40020';
  const androidDumps = JSON.parse(fs.readFileSync(new URL('./android-launch-dumps.json', import.meta.url)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-kit-fixtures-'));
  const bin = path.join(dir, 'bin'), runtime = path.join(dir, 'runtime'), state = path.join(dir, 'state.json');
  const trace = path.join(dir, 'calls.jsonl');
  const ids = { iphone8: 'FAKEIOS8', iphone11: 'FAKEIOS11', s21: 'FAKEANDROID', 'ipad-air': 'FAKEIPAD', 'iphone15pm': 'PERSONAL' };
  const by = 'device-kit-fixture';
  const env = { HOME: dir, PATH: [bin, runtime, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
    RES_DIR: dir, FIXTURE_STATE: state, FIXTURE_TRACE: trace, FIXTURE_BUNDLE: bundle, FIXTURE_NAME: label,
    FIXTURE_LOCKS: path.join(dir, 'locks'),
    FIXTURE_WDA_HELPER: fileURLToPath(new URL('./device-kit-wda.cjs', import.meta.url)),
    FIXTURE_RECORD_HELPER: fileURLToPath(new URL('./device-kit-screenrecord.cjs', import.meta.url)),
    FIXTURE_PLAY_HELPER: fileURLToPath(new URL('./device-kit-play-file.cjs', import.meta.url)),
    FIXTURE_NETROUTE_HELPER: fileURLToPath(new URL('./device-kit-netroute.cjs', import.meta.url)) };
  const context = ['--by', by, '--project', project, '--task', task];
  const app = ['--bundle', bundle, '--name', label];
  const read = () => JSON.parse(fs.readFileSync(state));
  const update = fields => {
    const next = state + '.' + process.pid;
    fs.writeFileSync(next, JSON.stringify({ ...read(), ...fields })); fs.renameSync(next, state);
  };
  const calls = () => fs.readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const short = () => Math.floor(Date.now() / 1000);
  const lease = (id, extra = {}) => {
    const hold = path.join(dir, 'locks', id + '.d');
    fs.mkdirSync(hold, { recursive: true });
    const value = { by, project, task, pid: process.pid, start: short(), host: os.hostname(), until: '', ...extra };
    fs.writeFileSync(path.join(hold, 'info'), Object.entries(value).map(([key, content]) => `${key}\t${content}\n`).join(''));
  };
  const commandWith = (cwd, commandEnv, verb, id, ...args) => {
    const timeout = commandTimeoutMs ?? (['run-test', 'reclaim-run'].includes(verb) ? 180_000 : 90_000);
    const got = spawnSync(res, ['device', verb, id, ...context, ...args], { cwd, env: commandEnv, encoding: 'utf8', timeout });
    if (got.error?.code === 'ETIMEDOUT') {
      // Say what hung here: the kit's own output is empty or about the signal.
      const last = calls().at(-1);
      throw Error(`res device ${verb} ${id} did not finish in ${timeout / 1000} s; last native call: ${
        last ? [last.tool, ...last.args].join(' ').slice(0, 300) : 'none'}`);
    }
    return got;
  };
  const commandWithEnv = (commandEnv, ...args) => commandWith(dir, commandEnv, ...args);
  const commandFrom = (cwd, ...args) => commandWith(cwd, env, ...args);
  const command = (...args) => commandFrom(dir, ...args);
  const foregroundClockFile = fileURLToPath(new URL('./device-kit-foreground-clock.cjs', import.meta.url));
  if (foregroundClock) {
    env.NODE_OPTIONS = '--require ' + JSON.stringify(foregroundClockFile);
    env.FIXTURE_FOREGROUND_TOOL_TIMEOUT_MS = String(toolTimeoutMs);
  }
  const fastForegroundCommand = (...args) => commandWith(dir, { ...env,
    NODE_OPTIONS: [env.NODE_OPTIONS, '--require', JSON.stringify(foregroundClockFile)].filter(Boolean).join(' '),
  }, ...args);
  function pass(verb, id, ...args) {
    const got = command(verb, id, ...args);
    assert.equal(got.status, 0, got.stderr || got.error?.message);
    return JSON.parse(got.stdout);
  }
  function expectBlocked(kind, got) {
    assert.notEqual(got.status, 0, got.stdout);
    assert.equal(JSON.parse(got.stdout).status, kind, got.stderr);
    return got;
  }
  const blocked = (kind, ...args) => expectBlocked(kind, command(...args));
  const blockedAfterForegroundWait = (kind, ...args) => expectBlocked(kind, fastForegroundCommand(...args));
  const register = (id, appProject = project, version = '1.0/1', appTask = task, fields = {}) => {
    const file = path.join(dir, 'device-apps.json');
    const registry = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { schema: 1, devices: {} };
    registry.devices[id] = { [env.FIXTURE_BUNDLE]: { project: appProject, task: appTask, name: env.FIXTURE_NAME, version, at: short(), ...fields } };
    fs.writeFileSync(file, JSON.stringify(registry));
  };
  let deferredCleanup = false;
  const verify = () => {
    assert.ok(!calls().some(row => row.args.some(arg => /\bpm clear\b/.test(arg))));
    assert.deepEqual(calls().filter(row => row.args.includes('uninstall')).map(({ tool, args }) =>
      [tool, args[args.indexOf(tool === 'adb' ? '-s' : args.includes('--udid') ? '--udid' : '--device') + 1], args.at(-1)]), removals);
  };
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    fs.mkdirSync(bin);
    fs.mkdirSync(runtime);
    const pythonPath = [];
    if (nativeFocus) {
      const pmd = path.join(dir, 'pmd');
      fs.mkdirSync(pmd);
      fs.symlinkSync(fileURLToPath(new URL('./device-kit-ios-focus.py', import.meta.url)), path.join(pmd, 'pymobiledevice3.py'));
      pythonPath.push(pmd);
    }
    if (process.platform === 'linux') {
      // Answer the kit's Darwin lsof listener probe from /proc. device-wda-listener.py
      // checks the same contract against the real lsof on mini2.
      pythonPath.push(fileURLToPath(new URL('./linux-wda/', import.meta.url)));
      env.PYTHONDONTWRITEBYTECODE = '1';
    }
    if (pythonPath.length) env.PYTHONPATH = pythonPath.join(path.delimiter);
    // Allow individual runtime binaries, not their host directories. The Darwin
    // system Python is an Xcode shim; prefer a direct interpreter if installed.
    fs.symlinkSync(process.execPath, path.join(runtime, 'node'));
    if (process.platform === 'darwin') {
      const python = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3'].find(file => {
        try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; }
      });
      if (python) fs.symlinkSync(python, path.join(runtime, 'python3'));
    }
    fs.mkdirSync(path.join(dir, 'locks'));
    fs.writeFileSync(trace, '');
    fs.writeFileSync(state, JSON.stringify({ awake: false, locked: true, androidPresent: false, volume: 3, airplane: false,
      wifi: true, bluetooth: true, temperature: 295, iOSMode: 'success', legacyBlack: false, androidPID: 0, iosPID: 0,
      legacyPID: 0, legacyVersion: '1.0/1' }));
    fs.writeFileSync(path.join(dir, 'resources.tsv'), Object.entries(ids).map(([id, target]) =>
      [id, 'device', id === 'iphone15pm' ? 'never' : 'open', target, 'fixture'].join('\t')).join('\n') + '\n');
    fs.writeFileSync(path.join(bin, 'fixture'), `#!${process.execPath}\n` + String.raw`
const fs = require('node:fs');
const path = require('node:path');
const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);
if (tool === 'adb' && args.length === 1 && args[0] === 'start-server') process.exit(0);
const f = process.env.FIXTURE_STATE, s = JSON.parse(fs.readFileSync(f));
if (tool === 'adb' && args[2] === 'shell' && /^'dumpsys' '(window|activity)'/.test(args[3] || '') && s.foregroundReadDelayMs) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s.foregroundReadDelayMs);
}
const bundle = process.env.FIXTURE_BUNDLE, label = process.env.FIXTURE_NAME;
const appURL = 'file:///private/var/containers/Bundle/Application/fixture/Fixture.app/';
const save = () => { const next = f + '.' + process.pid; fs.writeFileSync(next, JSON.stringify(s)); fs.renameSync(next, f); };
const out = text => console.log(text);
const error = text => { console.error(text); process.exit(1); };
const json = value => out(JSON.stringify(value));
const png = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001080200000000000000', 'hex');
const after = flag => args[args.indexOf(flag) + 1];
const waitForRelease = (file, finish) => {
  const poll = setInterval(() => {
    if (!fs.existsSync(file)) return;
    clearInterval(poll);
    finish();
  }, 50);
};
const logOutput = fallback => {
  if (s.logStartFile) fs.writeFileSync(s.logStartFile, String(Date.now()));
  if (s.logPidFile) fs.writeFileSync(s.logPidFile, String(process.pid));
  if (s.logBytesFile) {
    const bytes = fs.readFileSync(s.logBytesFile);
    const step = s.logChunkBytes ?? 16384;
    for (let at = 0; at < bytes.length; at += step) fs.writeSync(1, bytes.subarray(at, at + step));
  } else out(fallback);
  if (s.logStderr) console.error(s.logStderr);
  const finish = () => {
    if (s.logTail) out(s.logTail);
    if (s.logEndFile) fs.writeFileSync(s.logEndFile, String(Date.now()));
  };
  if (s.logReleaseFile) waitForRelease(s.logReleaseFile, finish);
  else if (s.logHoldMs) setTimeout(finish, s.logHoldMs);
  else finish();
};
fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify({ tool, args, at: Date.now() }) + '\n');
if (s.play && require(process.env.FIXTURE_PLAY_HELPER)({ tool, args, s, save, out, error })) return;
if (tool === 'adb' && require(process.env.FIXTURE_NETROUTE_HELPER)({ args, s, save, out, error })) process.exit(0);
const packageDump = () => {
  const version = s.androidCode ?? (s.androidAPK?.startsWith('version-three') ? '3' : s.androidAPK?.startsWith('version-two') ? '2' : '1');
  if (s.runtimeDump) return s.runtimeDump.replace('granted=false', 'granted=' + !!s.pmGranted);
  return 'Packages:\n  Package [' + bundle + '] (abcd):\n    versionCode=' + version + ' minSdk=21\n' +
    '    versionName=' + version + '.0\n    label=' + label + '\n' +
    (s.noUpdateTime ? '' : '    lastUpdateTime=' + (s.androidUpdate ?? '2026-12-03 10:05:07'));
};

if (tool === 'node') {
  const finishing = path.basename(args[0] ?? '') === 'device-apps.mjs' && args[1] === 'claim' && args[12];
  const result = require('node:child_process').spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (finishing && result.status === 2 && s.releaseRegistryOnBusy) {
    fs.rmdirSync(path.join(process.env.RES_DIR, 'device-apps.json.lock'));
  }
  process.exit(result.status ?? 1);
}
else if (tool === 'idevice_id') {
  const absent = s.rebootDetach;
  if (absent && args.includes('-l')) { delete s.rebootDetach; save(); }
  out(['FAKEIOS8', 'FAKEIOS11'].filter(id => id !== absent).join('\n'));
}
else if (tool === 'ideviceinfo' && s.regionProperties && ['Locale', 'MobileSubscriberCountryCode', 'TimeZone'].includes(after('-k'))) out(s.regionProperties[after('-k')] ?? '');
else if (tool === 'ideviceinfo' && args.includes('com.apple.disk_usage')) out('TotalDataAvailable: ' + (s.freeBytes ?? 2**33) + '\nTotalDataCapacity: ' + 2**36);
else if (tool === 'ideviceinfo' && after('-k') === 'PasswordProtected') {
  if (!args.includes('-s') || after('-u') !== 'FAKEIOS8') error('unexpected legacy Lockdown query');
  if (s.legacyLockUnavailable) error('Lockdown read unavailable');
  out(s.legacyLockValue ?? (s.legacyUnlocked ? 'false' : ''));
}
else if (tool === 'ideviceinfo') out(after('-u') === 'FAKEIOS8' ? '16.7.10' : '18.5');
else if (tool === 'iproxy') {
  const http = require('node:http');
  const port = Number(args.at(-1).split(':')[0]);
  if (s.wdaTap) {
    if (!['-u FAKEIOS8 -l -s 127.0.0.1', '-u FAKEIOS11 -l -s 127.0.0.1'].includes(args.slice(0, -1).join(' ')) || !args.at(-1).endsWith(':8100')) {
      error('incorrect WDA USB binding');
    }
    return require(process.env.FIXTURE_WDA_HELPER)({ port, bundle, s });
  }
  // As on the iPhone 11: launching an app closes Control Centre, Home does nothing, and a
  // drag over an open one edits its layout. Settings reopens where it was left.
  let page = s.settingsPage ?? 'root', sliding = false, front = 'com.apple.springboard';
  const node = (type, name, x, y, width, height, value, label, visible = true) =>
    '<x type="' + type + '" name="' + name + '" x="' + x + '" y="' + y + '" width="' + width +
    '" height="' + height + '" value="' + (value ?? '') + '" label="' + (label ?? '') + '" visible="' + visible + '"/>';
  // Other fixture tools write the state while this server runs: update only these fields.
  const saveControlCenter = () => {
    Object.assign(s, { ...JSON.parse(fs.readFileSync(f)), controlCenter: s.controlCenter, controlCenterEdited: s.controlCenterEdited });
    save();
  };
  const wrap = rows => '<screen>' + rows.join('') + '</screen>';
  const source = () => {
    if (s.controlCenter) return wrap([node('XCUIElementTypeOther', 'Volume', 150, 90, 20, 20, '0%'),
      ...(s.wifiBars ? [node('XCUIElementTypeOther', s.wifiBars, 154, 109, 18, 14, 'Fixture Saved Network, ' + s.wifiBars, '', !s.wifiBarsHidden)] : [])]);
    const settled = !sliding;
    if (!s.settingsNeverSettles) sliding = false;
    if (page === 'deep') return wrap([node('XCUIElementTypeNavigationBar', 'Fixture Detail', 0, 48, 414, 44),
      node('XCUIElementTypeButton', 'Fixture Parent', 0, 48, 98, 44, '', 'Fixture Parent'),
      node('XCUIElementTypeButton', 'Edit', 364, 48, 38, 44, '', 'Edit')]);
    if (page === 'scrolled') return wrap([node('XCUIElementTypeNavigationBar', 'Settings', 0, 48, 414, 44),
      node('XCUIElementTypeButton', 'com.apple.settings.general', 20, 300, 374, 44, '', 'General')]);
    if (page !== 'root') {
      const label = page === 'wifi' ? 'Wi-Fi' : 'Bluetooth';
      return wrap([node('XCUIElementTypeNavigationBar', label, 1, 1, 400, 44),
        node('XCUIElementTypeButton', 'Settings', 1, 1, 98, 44, '', 'Settings'),
        node('XCUIElementTypeSwitch', label, 320, 130, 50, 30, Number(s[page]), '', settled)]);
    }
    return wrap([node('XCUIElementTypeCell', 'com.apple.settings.airplaneMode', 20, 100, 374, 50, Number(s.airplane)),
      node('XCUIElementTypeSwitch', 'Airplane Mode', 320, 110, 50, 30, Number(s.airplane)),
      node('XCUIElementTypeCell', 'com.apple.settings.wifi', 20, 160, 374, 50, '', 'Wi-Fi, ' + (s.wifi ? s.connectedWifiLabel ?? 'On' : 'Off')),
      node('XCUIElementTypeCell', 'com.apple.settings.bluetooth', 20, 220, 374, 50, '', 'Bluetooth, ' + (s.bluetooth ? 'On' : 'Off'))]);
  };
  http.createServer(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = data ? JSON.parse(data) : {};
    if (request.url === '/status') return response.end(JSON.stringify({ value: { build: { productBundleIdentifier: s.wdaBundle } }, sessionId: 'FWDA' }));
    const route = request.url === '/wda/homescreen' ? request.url : request.url.split('/FWDA')[1];
    let value = {};
    if (route === '/window/size') value = { width: 414, height: 896 };
    else if (route === '/appium/settings') value = {
      defaultActiveApplication: 'auto', autoClickAlertSelector: '', defaultAlertAction: '',
    };
    else if (route === '/source') {
      if (s.controlCenter && s.controlCenterTreeFails) response.statusCode = 500;
      else if (s.controlCenter && s.controlCenterTreeMs) await new Promise(resolve => setTimeout(resolve, s.controlCenterTreeMs));
      else if (page === 'scrolled' && s.settingsTreeMs) await new Promise(resolve => setTimeout(resolve, s.settingsTreeMs));
      value = source();
    }
    else if (route === '/wda/activeAppInfo') value = { bundleId: s.controlCenter ? 'com.apple.springboard' : front };
    else if (route === '/wda/apps/list') value = [{ bundleId: s.controlCenter ? 'com.apple.springboard' : front }];
    else if (route === '/wda/homescreen') { if (!s.homeIgnored) front = 'com.apple.springboard'; }
    else if (route === '/wda/apps/launch') {
      front = body.bundleId;
      if (s.controlCenter && !s.controlCenterStuck) {
        s.controlCenter = false;
        saveControlCenter();
      }
    }
    else if (route === '/wda/dragfromtoforduration') {
      if (body.fromY < 10) {
        if (s.controlCenter) s.controlCenterEdited = true;
        s.controlCenter = true;
        saveControlCenter();
      } else if (page === 'scrolled') page = 'root';
    }
    else if (route === '/wda/pressButton') { /* No effect, as observed. */ }
    else if (route === '/wda/tap') {
      sliding = !!s.settingsSlide;
      if (page === 'deep' || page !== 'root' && body.x < 100) page = 'root';
      else if (page === 'wifi' || page === 'bluetooth') { s[page] = !s[page]; sliding = false; }
      else if (body.y < 150) s.airplane = !s.airplane;
      else page = body.y < 220 ? 'wifi' : 'bluetooth';
      save();
    } else { response.statusCode = 404; }
    response.end(JSON.stringify({ value, sessionId: 'FWDA' }));
  }).listen(port, '127.0.0.1');
} else if (tool === 'sips') {
  const frame = fs.readFileSync(args[3]);
  const wdaPixel = frame.length === 34 ? frame[33] : undefined;
  const pixels = wdaPixel === undefined ? s.dvtPixels : undefined;
  const { dark, lit, bright, x = 0, y = 0 } = pixels ?? {};
  const width = frame.length >= 24 ? frame.readUInt32BE(16) : 1;
  const height = frame.length >= 24 ? frame.readUInt32BE(20) : 1;
  const span = pixels?.span ?? width;
  const stride = Math.ceil(width * 3 / 4) * 4;
  const black = wdaPixel === undefined ? s.captureBlack : wdaPixel === 0;
  const b = Buffer.alloc(54 + stride * height, lit === undefined && !black ? 255 : dark ?? 0);
  b.fill(0, 0, 54);
  b.write('BM'); b.writeUInt32LE(54, 10); b.writeUInt16LE(24, 28);
  for (let p = 0; p < (lit ?? 0); p++) {
    const at = 54 + (y + Math.floor(p / span)) * stride + (x + p % span) * 3;
    b.fill(bright, at, at + 3);
  }
  fs.writeFileSync(after('--out'), b);
} else if (tool === 'codesign') {
  // Real codesign takes the prefix only as --extract-certificates=<prefix>; a separate
  // argument is read as another target file and the command fails.
  if (args.includes('--extract-certificates')) { process.stderr.write('codesign: separate prefix argument is a target\n'); process.exit(1); }
  const extract = args.find((arg) => arg.startsWith('--extract-certificates='));
  if (extract) fs.writeFileSync(extract.slice('--extract-certificates='.length) + '0', 'fake-cert');
  if (args.includes('--entitlements')) {
    const target = args.at(-1);
    const data = fs.statSync(target).isDirectory() ? fs.readFileSync(path.join(target, 'Info.plist'), 'utf8')
      : '<?xml version="1.0"?><plist version="1.0"><dict></dict></plist>';
    const team = s.candidateTeam ?? 'ABCDEFGHIJ';
    out(data.replace(/<dict>[\s\S]*<\/dict>/,
      '<dict>' + (s.candidateDeveloperSigned ? '<key>get-task-allow</key><true/>' : '') + '<key>application-identifier</key><string>' + (s.candidatePrefix ?? 'ABCDEFGHIJ') + '.' + bundle +
      '</string><key>com.apple.developer.team-identifier</key><string>' + team + '</string></dict>'));
  }
} else if (tool === 'aapt2') {
  if (s.installedToolDelay && path.basename(args.at(-1)) === 'base.apk') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s.installedToolDelay);
  if (s.apkMetadataFailure) error('fixture badging unavailable');
  const [contents, display = label] = fs.readFileSync(args.at(-1), 'utf8').split('|');
  const v = contents === 'version-three' ? '3' : contents === 'version-two' ? '2' : '1';
  out("package: name='" + bundle + "' versionCode='" + v + "' versionName='" + v + ".0'");
  out("application-label:'" + display + "'");
} else if (tool === 'apksigner') {
  if (s.installedToolDelay && path.basename(args.at(-1)) === 'base.apk') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s.installedToolDelay);
  if (process.env.JAVA_HOME !== process.env.RES_ANDROID_JAVA_HOME || s.apkSignerFailure) error('fixture JDK or signer failure');
  const signer = s.candidateSignerMismatch && path.basename(args.at(-1)) !== 'base.apk' ? 'cd' : 'ab';
  out('Signer #1 certificate SHA-256 digest: ' + signer.repeat(32));
}
else if (tool === 'xcrun') {
  if (args[0] === 'swift') {
    const request = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (!request.image) error('invalid OCR request');
    if (request.mode === 'classic-lock') {
      if (s.legacyVisionUnavailable) error('fixture Vision unavailable');
      out(s.legacyFrameClass ?? 'STATUS_BAR_CLOCK');
      process.exit(0);
    }
    if (request.mode === 'profile-clearance') {
      const image = Buffer.from(request.image, 'base64');
      if (image.readUInt32BE(16) !== 828 || image.readUInt32BE(20) !== 1792) error('wrong Profile frame geometry');
      const frame = s.profileClearanceFrames?.length ? s.profileClearanceFrames.shift() : s.profileClearanceFrame;
      save();
      json(frame ?? {});
      process.exit(0);
    }
    if (request.mode === 'permission-lines' || request.mode === 'alert-clearance-lines') {
      if (s.permissionOcrUnavailable) error('fixture permission OCR unavailable');
      json((request.mode === 'permission-lines' ? s.permissionLines : s.alertClearanceLines) ?? []);
      process.exit(0);
    }
    if (typeof request.text !== 'string') error('invalid OCR request');
    s.ocrReads = (s.ocrReads ?? 0) + 1; save();
    if (s.ocrUnavailable) error('fixture OCR unavailable');
    json({ matches: s.ocrMoved && s.ocrReads % 2 === 0
      ? [{ x: 0.5, y: 0.5, width: 0.1, height: 0.05 }] : s.ocrMatches ?? [] });
  } else if (args[0] === 'xctrace') {
    if (args[1] === 'export') out('<trace><state fmt="' + (s.thermal || 'Nominal') + '"/></trace>');
  } else {
    const legacy = after('--device') === 'FAKEIOS8';
    // Real devicectl fails to decode an empty --environment-variables dictionary.
    if (args.includes('--environment-variables') && after('--environment-variables') === '{}') error('Unable to decode environment variables');
    if (args[2] === 'reboot') {
      if (after('--device') !== 'FAKEIOS11') error('unexpected CoreDevice reboot target');
      s.rebootDetach = 'FAKEIOS11'; save();
    } else if (args[3] === 'lockState') {
      if (legacy) error('CoreDevice lock state is unsupported on iOS 16');
      json({ result: s.nativeLockUnknown ? {} : { passcodeRequired: !!s.rebootLocked, unlockedSinceBoot: !s.rebootLocked } });
    } else if (args[3] === 'apps') {
      if (s.coreAppsHangWithApp && s.iosPID) { setInterval(() => {}, 1000); return; }
      if (s.coreAppsError) error('CoreDevice app inventory timed out');
      if (s.dropRead) { s.dropRead = false; save(); error('CoreDeviceError 7000 connection closed'); }
      const full = args.includes('--include-all-apps');
      if (full && s.coreAllAppsError) error('CoreDevice full app inventory unavailable');
      const extra = full ? s.coreAllApps ?? [] : [];
      if (full && s.coreAllAppsAfterRead) {
        s.coreAllApps = s.coreAllAppsAfterRead;
        delete s.coreAllAppsAfterRead;
        save();
      }
      const [version, build] = (s.coreVersion ?? '1.0/1').split('/');
      json({ result: { apps: [
        ...(!s.coreMissing ? [{ bundleIdentifier: bundle, name: s.coreName ?? label, version, bundleVersion: build, url: s.coreAppURL ?? appURL }] : []),
        ...(s.wdaBundle && !s.wdaMissing ? [{ bundleIdentifier: s.wdaBundle, name: 'Fixture WDA', version: '1.0', bundleVersion: '1',
          url: 'file:///private/var/containers/Bundle/Application/wda/Runner.app/' }] : []),
        ...extra,
      ] } });
    } else if (args[3] === 'processes') {
      let appPid = s.iosPID;
      if (!appPid && s.coreStopStaleReads > 0 && s.coreStoppedPid) {
        appPid = s.coreStoppedPid;
        s.coreStopStaleReads--;
        save();
      }
      json({ result: { runningProcesses: [
        ...(s.nativeFocusFixture ? [{ processIdentifier: 99, executable: 'file:///usr/libexec/backboardd' }] : []),
        ...(appPid ? [{ processIdentifier: appPid, executable: (s.coreAppURL ?? appURL) + 'Fixture' }] : []),
        ...(s.contactsPagePid ? [{ processIdentifier: s.contactsPagePid,
          executable: 'file:///Applications/LimitedAccessPromptView.app/LimitedAccessPromptView' }] : []),
        ...(s.iosExtensionPid ? [{ processIdentifier: s.iosExtensionPid,
          executable: (s.coreAppURL ?? appURL) + 'PlugIns/Fixture.appex/Fixture' }] : []),
        ...(s.iosSiblingPid ? [{ processIdentifier: s.iosSiblingPid,
          executable: (s.coreAppURL ?? appURL).replace(/\/$/, '-other/') + 'PlugIns/Fixture.appex/Fixture' }] : []),
        ...(s.wdaBundle && s.wdaRunnerPid ? [{ processIdentifier: s.wdaRunnerPid,
          executable: '/private/var/containers/Bundle/Application/wda/Runner.app/' + (s.wdaProcessExecutable ?? 'WebDriverAgentRunner-Runner') }] : []),
      ] } });
    } else if (args[3] === 'terminate') {
      if (after('--pid') === String(s.wdaRunnerPid)) {
        if (s.wdaCleanupKillRefused) error('fixture runner stop refused');
        s.wdaRunnerPid = 0;
      }
      else if (after('--pid') === String(s.iosExtensionPid)) s.iosExtensionPid = 0;
      else if (after('--pid') === String(s.iosSiblingPid)) s.iosSiblingPid = 0;
      else {
        if (s.coreStopStaleReads > 0) s.coreStoppedPid = s.iosPID;
        s.iosPID = 0;
      }
      save();
    } else if (args[2] === 'uninstall') {
      if (args.at(-1) !== bundle) error('unexpected removal');
      if (!s.keepAfterUninstall) s.coreMissing = true; s.iosPID = 0; save();
    } else if (args[2] === 'install') {
      if (s.coreInstallError) error(s.coreInstallError);
      const item = args.at(-1);
      if (path.basename(path.dirname(path.dirname(item))).startsWith('res-device-ipa-')) {
        s.ipaScratchMode = fs.statSync(path.dirname(path.dirname(item))).mode & 0o777;
      }
      if (s.enforceTeam && !s.coreMissing && s.iosTeam !== s.candidateTeam) error('application-identifier differs from installed build');
      if (s.enforceTeam) s.iosTeam = s.iosPrefix = s.candidateTeam;
      s.coreMissing = false;
      const data = fs.readFileSync(path.join(args.at(-1), 'Info.plist'), 'utf8');
      const value = key => data.match(new RegExp('<key>' + key + '</key><string>([^<]+)</string>'))[1];
      s.coreName = value('CFBundleDisplayName');
      s.coreVersion = value('CFBundleShortVersionString') + '/' + value('CFBundleVersion');
      if (s.coreNameAfterInstall) s.coreName = s.coreNameAfterInstall;
      if (s.coreVersionAfterInstall) s.coreVersion = s.coreVersionAfterInstall;
      if (s.coreAppURLAfterInstall) s.coreAppURL = s.coreAppURLAfterInstall;
      if (s.iosContainerAfterInstall) s.iosContainer = s.iosContainerAfterInstall;
      if (s.lockRegistryOnInstall) fs.mkdirSync(path.join(process.env.RES_DIR, 'device-apps.json.lock'));
      save();
      out('app installed');
    } else if (args[3] === 'launch') {
      if (s.wdaMismatchFirstLaunch) {
        s.nativeLaunchCount = (s.nativeLaunchCount ?? 0) + 1;
        s.wdaLocked = s.nativeLaunchCount === 1 && !s.wdaMismatchFirstLaunchUnlocked;
        s.wdaForeground = s.nativeLaunchCount === 1 ? 'com.apple.springboard' : bundle;
      }
      if (s.iOSMode === 'verify') error('CoreDeviceError 10002: Unable to Verify App');
      if (s.iOSMode === 'locked') error('CoreDeviceError 10002: Device is locked');
      if (s.iOSMode === 'generic') error('CoreDeviceError 10002 (Invalid argument)');
      if (s.requireLaunchActivate && !args.includes('--activate')) error('fixture requires explicit --activate');
      if (s.rejectVisibleLaunch && !s.dvtBlack) error('fixture refuses launch while the display is already visible');
      if (s.iOSMode === 'contention') { s.iOSMode = 'success'; save(); error('CoreDeviceError 10002: concurrent launch'); }
      if (legacy) { s.legacyBlack = false; s.legacyPID = 120; }
      else s.iosPID = args.includes('--payload-url') && s.dropUrlPid ? 0 : (s.coreLaunchReadback ?? 200);
      if (s.cleanupFixture && args.includes('--environment-variables')
        && JSON.parse(after('--environment-variables')).TTK_UNATTENDED_CLEANUP === '1') {
        s.appDynamicBytes = s.cleanupAfterBytes;
      }
      if (s.wakeOnLaunch) {
        s.dvtBlack = s.wdaBlack = false;
        s.wdaForeground = bundle;
        s.wdaForegroundPid = s.iosPID;
      }
      if (s.wdaResetAfterLaunch) s.wdaResetStatus = true;
      if (s.wdaNonJsonAfterLaunch) s.wdaNonJsonRoute = s.wdaNonJsonAfterLaunch;
      if (s.wdaStatusTimeoutAfterLaunch) s.wdaStatusHangs = 2;
      if (s.wdaCalibrationHangAfterLaunch) s.wdaCalibrationHang = true;
      save();
      if (args.includes('--console')) console.error('fixture stderr receipt');
    } else error('unexpected xcrun call');
  }
} else if (tool === 'pymobiledevice3') {
  if (args[0] === 'springboard' && args[1] === 'orientation') {
    if (after('--udid') !== 'FAKEIOS11' || !args.includes('--no-mobdev2')) error('unscoped native orientation');
    out(s.nativeOrientation ?? '1');
  } else if (args[0] === 'diagnostics' && args[1] === 'restart') {
    if (after('--udid') !== 'FAKEIOS8') error('unexpected diagnostics restart target');
    s.rebootDetach = 'FAKEIOS8'; save();
  } else if (args[2] === 'xcuitest') {
    if (args.at(-1) !== s.wdaBundle || !(args.includes('FAKEIOS11') || args.includes('FAKEIOS8'))) error('wrong runner or device');
    // The stock XCTest CLI fetches runner metadata internally before launching.
    if (s.wdaLookupHangWithApp && s.iosPID && !args.includes('--prepared-fixture')) { setInterval(() => {}, 1000); return; }
    if (s.wdaDvt) {
      const marker = args.find(arg => arg.startsWith('WDA_PRODUCT_BUNDLE_IDENTIFIER='));
      if (!args.includes('FAKEIOS8') || !args.includes('--no-mobdev2') || args.includes('--userspace')
        || !args.includes('USE_IP=127.0.0.1') || !args.includes('USE_PORT=8100') || !marker
        || process.env.PYMOBILEDEVICE3_TUNNEL || process.env.USBMUXD_SOCKET_ADDRESS) error('incorrect classic DVT runner dispatch');
      if (s.wdaBootExit) error('fixture classic DDI unavailable');
      s.wdaBootMarker = marker.split('=')[1]; s.wdaConfigured = false;
    }
    if (s.wdaXCTestUnavailable) error('fixture tunnel unavailable');
    if (s.wdaRequireUserspace && (args.includes('--tunnel') || !args.includes('--userspace'))) error('Unable to connect to tunneld');
    if (s.wdaStartDiagnostic) error(s.wdaStartDiagnostic);
    s.wdaRunnerPid = 201; s.wdaUnhealthy = s.wdaRecoveryFails ?? false; s.wdaStaleSession = false; s.wdaCreated = false;
    s.wdaResetStatus = !!(s.wdaCalibrationHangAfterLaunch && s.wdaCalibrationHang); save();
    const stop = () => {
      if (!s.wdaCleanupUnverified) fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f)),
        wdaBootMarker: null, wdaRunnerPid: s.wdaStuck ? 201 : s.wdaReplacementPid ?? 0 }));
      process.exit(0);
    };
    process.once('SIGINT', stop); setInterval(() => {}, 1000);
  } else if (args.includes('--calculate-sizes')) {
    if (args[1] === 'query') {
      if (args[2] !== bundle) error('unexpected app size lookup bundle');
      if (s.appSizeProbeFailed) error('fixture app size lookup failed');
      json(s.appSizeMissing || (after('--udid') === 'FAKEIOS8' && s.legacyMissing) ? {} : { [bundle]: {
        StaticDiskUsage: 100, DynamicDiskUsage: s.appDynamicBytes !== undefined ? s.appDynamicBytes : 20,
        Container: '/internal-fixture-container' } });
    } else if (args[1] === 'list') {
      json({ [bundle]: { StaticDiskUsage: 100, DynamicDiskUsage: 20 }, 'org.example.large': { StaticDiskUsage: 1000, DynamicDiskUsage: 0 } });
    } else error('unexpected app size lookup command');
  } else if (args[1] === 'list') {
    if (s.legacyInventoryAfterTimeout === 'error') error('fixture inventory failed');
    const [short, build] = s.legacyVersion.split('/');
    const apps = s.legacyMissing || s.legacyInventoryAfterTimeout === 'absent' || (s.wdaDvt && bundle === s.wdaBundle) ? {} : { [bundle]: {
      CFBundleDisplayName: label, CFBundleShortVersionString: short === '-' ? undefined : short,
      CFBundleVersion: build === '-' ? undefined : build, Path: '/Fixture.app' } };
    if ((s.wdaLegacy && !s.wdaMissing) || (s.wdaDvt && s.wdaRunnerInstalled)) apps[s.wdaBundle] = { CFBundleDisplayName: 'Fixture WDA', CFBundleShortVersionString: '1.0',
      CFBundleVersion: '1', Path: s.wdaRunnerPath ?? '/Runner.app' };
    json(args.includes('--type') ? apps : { ...apps, ...s.permissionExtraApps });
  }
  else if (args[1] === 'query') {
    const legacy = after('--udid') === 'FAKEIOS8';
    const [version, build] = (legacy ? s.legacyVersion : s.coreVersion ?? '1.0/1').split('/');
    const requested = args[2];
    if (s.iosLookupHang === requested || requested === s.wdaBundle
      && (s.wdaLiveLookupHang && s.wdaRunnerPid || s.wdaLookupHangWithApp && s.iosPID)) {
      setInterval(() => {}, 1000); return;
    }
    if (requested === s.wdaBundle) {
      if (s.wdaMissing || s.wdaDvt && !s.wdaRunnerInstalled) return json({});
      return json({ [requested]: { CFBundleIdentifier: requested, CFBundleDisplayName: s.wdaRunnerName ?? 'Fixture WDA',
        CFBundleShortVersionString: '1.0', CFBundleVersion: s.wdaBuild ?? '1',
        CFBundleExecutable: s.wdaExecutable ?? 'WebDriverAgentRunner-Runner',
        Container: '/var/mobile/Containers/Data/Application/fixture-wda',
        Path: s.wdaRunnerPath ?? (legacy ? '/Runner.app' : '/var/containers/Bundle/Application/wda/Runner.app') } });
    }
    if (requested !== bundle) error('unexpected app lookup bundle');
    if (legacy ? s.legacyMissing : s.coreMissing) return json({});
    json({ [bundle]: { CFBundleIdentifier: bundle, CFBundleDisplayName: legacy ? label : s.coreName ?? label,
      CFBundleShortVersionString: version, CFBundleVersion: build,
      Path: legacy ? '/Fixture.app' : decodeURI((s.coreAppURL ?? appURL).slice(7)).replace(/^\/private\/var\//, '/var/').replace(/\/$/, ''),
      Container: s.iosContainer, CFBundleURLTypes: s.iosURLTypes, Entitlements: {
        'com.apple.developer.team-identifier': s.iosTeam ?? 'ABCDEFGHIJ', 'application-identifier': (s.iosPrefix ?? 'ABCDEFGHIJ') + '.' + bundle,
        'get-task-allow': s.iosDeveloperSigned,
      } } });
  }
  else if (args[1] === 'uninstall') {
    if (after('--udid') !== 'FAKEIOS8' || args.at(-1) !== bundle) error('unexpected legacy removal');
    s.legacyMissing = true; s.legacyPID = 0; save();
  } else if (args[1] === 'install') {
    if (after('--udid') !== 'FAKEIOS8') error('unexpected legacy install target');
    if (s.wdaDvt && bundle === s.wdaBundle) { s.wdaRunnerInstalled = true; save(); console.error('Installation succeed'); return; }
    if (s.enforceTeam && !s.legacyMissing && s.iosTeam !== s.candidateTeam) error('application-identifier differs from installed build');
    const finish = () => { if (s.enforceTeam) s.iosTeam = s.iosPrefix = s.candidateTeam; s.legacyMissing = false; s.legacyVersion = '2.0/2'; save(); console.error('Installation succeed'); };
    if (!s.legacyInstallFlow) finish();
    else {
      const events = s.legacyInstallFlow;
      let index = 0;
      const next = () => {
        if (index === events.length) {
          if (s.legacyInstallHangs) {
            if (s.legacyTimeoutVersion) s.legacyVersion = s.legacyTimeoutVersion;
            s.legacyInventoryAfterTimeout = s.legacyTimeoutInventory;
            save();
            setInterval(() => {}, 1000);
          } else finish();
          return;
        }
        const [wait, message] = events[index++];
        setTimeout(() => { process.stderr.write(message); next(); }, wait);
      };
      next();
    }
  } else if (args[2] === 'launch') {
    if (s.legacyLaunchError) error(s.legacyLaunchError);
    if (s.wakeOnLaunch) s.legacyBlack = false;
    s.legacyPID = s.legacyLaunchReadback ?? 120; save();
    out(s.legacyLaunchOutput ?? 'Process launched with pid 120');
    console.error('legacy stderr receipt');
  } else if (args[2] === 'process-id-for-bundle-id') {
    if (s.wdaDvt && s.wdaDdiMissing) error('fixture classic DDI unavailable');
    out((s.wdaLegacy || s.wdaDvt) && args[3] === s.wdaBundle ? (s.wdaRunnerPid ?? 0) : s.legacyPID);
  }
  else if (args[2] === 'kill') { if (args[3] === String(s.wdaRunnerPid)) s.wdaRunnerPid = 0; else s.legacyPID = 0; save(); }
  else if (args[2] === 'screenshot') {
    s.captureBlack = s.dvtBlack || after('--udid') === 'FAKEIOS8' && s.legacyBlack;
    if (s.dvtPidAfterCapture !== undefined) s.iosPID = s.dvtPidAfterCapture;
    save();
    const shot = () => {
      const frame = Buffer.from(png);
      if (s.nativeFocusMode === 'lost-on-display') { s.nativeDisplayRead = true; save(); }
      const size = s.dvtPixels ?? (after('--udid') === 'FAKEIOS11' ? { width: 828, height: 1792 } : undefined);
      if (size) {
        frame.writeUInt32BE(size.width, 16);
        frame.writeUInt32BE(size.height, 20);
      }
      fs.writeFileSync(args.at(-1), s.dvtTruncated ? frame :
        Buffer.concat([frame, Buffer.from('0000000049454e44ae426082', 'hex')]));
    };
    if (s.dvtScreenshotDelayMs) setTimeout(shot, s.dvtScreenshotDelayMs);
    else shot();
  } else if (args[0] === 'crash' && args[1] === 'ls' && s.emptyCrashListing) out('');
  else if (args[1] === 'live' && args.includes('TTK_REGION') && s.regionLog !== undefined) out(s.regionLog);
  else if (args[1] === 'live' && args.includes('TTK_CLEANUP') && s.cleanupFixture) out(s.cleanupLog ?? '');
  else if (args[1] === 'live') logOutput('fixture app syslog');
  else error('unexpected pymobiledevice3 call');
} else if (tool === 'adb') {
  const action = args[2], script = args[3] ?? '';
  const words = [...script.matchAll(/'([^']*)'/g)].map(m => m[1]);
  if (args[0] === 'devices') out('List of devices attached\nFAKEANDROID\tdevice');
  else if (action === 'logcat' && args.includes('TTK_REGION:V') && s.regionLog !== undefined) out(s.regionLog);
  else if (action === 'shell' && s.regionProperties && words[0] === 'getprop') out(s.regionProperties[words[1]] ?? '');
  else if (action === 'shell' && s.regionProperties && script.includes('www.cloudflare.com/cdn-cgi/trace')) out(s.regionProperties.egress ?? '');
  else if (action === 'get-state') out('device');
  else if (action === 'reboot') {
    if (args.length !== 3 || args[1] !== 'FAKEANDROID' || s.rebootReject) error('reboot refused');
    s.bootCount = (s.bootCount ?? 0) + 1; s.booting = true; save();
  } else if (action === 'shell' && script.includes('getprop sys.boot_completed')) {
    out('11000000-0000-0000-0000-' + String(s.bootCount ?? 0).padStart(12, '0') + '\n' + (s.booting ? '0' : '1'));
    if (s.booting) { s.booting = false; save(); }
  }
  else if (action === 'shell' && script.includes("'res-screenrecord-leftovers'")) {
    const pattern = /^res-screenrecord-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.mp4$/;
    for (const name of fs.readdirSync(process.env.RES_DIR).filter(name => pattern.test(name))) out('/sdcard/' + name);
  }
  else if (action === 'shell' && script.includes("'res-screenrecord-recover'")) {
    const match = script.match(/'(\/sdcard\/res-screenrecord-[a-f0-9-]{36}\.mp4)'$/);
    if (!match) error('unexpected recording recovery');
    if (s.recordRecoveryFailure) { out('REMOVE_FAILED'); process.exit(0); }
    const local = path.join(process.env.RES_DIR, path.basename(match[1]));
    for (const suffix of ['', '.stop', '.finish']) fs.rmSync(local + suffix, { force: true });
    out('REMOVED');
  }
  else if (action === 'shell' && script.includes("'res-screenrecord'")) {
    const match = script.match(/'res-screenrecord' '(\/sdcard\/res-screenrecord-[a-f0-9-]{36}\.mp4)' '([0-9]+)' '([0-9]+)'$/);
    if (!match) error('unexpected recording supervisor');
    const child = require('node:child_process').spawn(process.execPath, [process.env.FIXTURE_RECORD_HELPER, ...match.slice(1)], { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('close', code => { process.exitCode = code; });
  }
  else if (action === 'shell' && script.includes("'res-screenrecord-control'")) {
    const match = script.match(/'(\/sdcard\/res-screenrecord-[a-f0-9-]{36}\.mp4\.(?:stop|finish))' '(stop|finish|keep)'$/);
    if (!match) error('unexpected recording control');
    fs.writeFileSync(path.join(process.env.RES_DIR, path.basename(match[1])), match[2]);
  }
  else if (action === 'shell' && script.startsWith("'stat' '-c' '%s' '/sdcard/res-screenrecord-")) {
    const name = path.basename(script.slice(0, -1));
    if (s.recordSizeSequence?.length) { const size = s.recordSizeSequence.shift(); save(); out(size); }
    else out(fs.statSync(path.join(process.env.RES_DIR, name)).size);
  }
  else if (action === 'shell' && args[3] === '-T' && args[4].includes("'res-field'")) {
    const scratch = path.join(process.env.RES_DIR, 'device-tmp'); fs.mkdirSync(scratch, { recursive: true });
    const result = require('node:child_process').spawnSync('sh', ['-c', args[4].replace('/data/local/tmp', scratch)], { stdio: 'inherit' });
    process.exit(result.status ?? 1);
  }
  else if (action === 'exec-out' && args[3] === 'cat') {
    if (s.recordFirstPullShort) { s.recordFirstPullShort = false; save(); process.stdout.write('short'); process.exit(0); }
    if (!/^\/sdcard\/res-screenrecord-[a-f0-9-]{36}\.mp4$/.test(args[4])) error('unexpected recording pull');
    if (s.recordPullFailure) error('fixture recording pull failed');
    if (s.recordReceiptFailure) fs.unlinkSync(s.recordReceiptPath);
    if (s.recordOversize) {
      const bytes = Buffer.alloc(1024 * 1024);
      let left = 201;
      const send = () => {
        while (left-- > 0) if (!process.stdout.write(bytes)) { process.stdout.once('drain', send); return; }
      };
      send();
    } else process.stdout.write(fs.readFileSync(path.join(process.env.RES_DIR, path.basename(args[4]))));
  }
  else if (action === 'exec-out') {
    if (s.captureFailure) error('fixture screencap unavailable');
    if (s.dialogOnCapture) s.dialog = 'confirm-pending';
    s.captureBlack = false; save(); process.stdout.write(png);
  }
  else if (action === 'install') {
    if (s.installStartFile) fs.writeFileSync(s.installStartFile, String(Date.now()));
    const finish = () => {
      if (s.installPolicy) error('INSTALL_FAILED_VERIFICATION_FAILURE: AirWatch');
      if (args[3] === '-R') {
        if (bundle !== 'com.ss.android.ugc.trill' || args.slice(4, -1).join(' ') !== '--user 0'
          || s.androidPresent || s.androidWorkProfile || s.androidKeptData) error('not a fresh Trill install');
      } else if (args[3] !== '-r' || !['', '-g --user 0'].includes(args.slice(4, -1).join(' '))) error('must use only in-place install');
      s.androidPresent = true; s.androidAPK = fs.readFileSync(args.at(-1), 'utf8');
      delete s.androidCode;
      if (s.slowInstallReadback) { s.androidHashUnavailable = true; s.pullDelay = 10_000; }
      if (s.lockRegistryOnInstall) fs.mkdirSync(path.join(process.env.RES_DIR, 'device-apps.json.lock'));
      save(); out('Success');
    };
    if (s.installReleaseFile) waitForRelease(s.installReleaseFile, finish);
    else {
      if (s.installHoldMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s.installHoldMs);
      finish();
    }
  } else if (action === 'uninstall') {
    if (bundle !== 'com.ss.android.ugc.trill' || args.slice(3).join(' ') !== '--user 0 ' + bundle || !s.androidPresent) error('unexpected Android uninstall');
    s.androidPresent = false; s.androidPID = 0; save(); out('Success');
  } else if (action === 'pull') {
    if (s.pullFailure) error('fixture base APK unavailable');
    if (s.pullDelay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s.pullDelay);
    fs.writeFileSync(args[4], s.androidAPK);
  }
  else if (action === 'shell' && args[3] === 'dumpsys activity ' + "'" + bundle + "/.FixtureActivity'") {
    if (s.activityViewChangesFocus) { s.background = true; save(); }
    out(s.activityView ?? 'No activities match');
  }
  else if (action === 'shell' && args[3] === '-tt' && ['uiautomator dump /dev/tty', 'uiautomator dump --compressed /dev/tty'].includes(args[4])) {
    // Virtual clock: an animated fixture view changes every frame. The stock dumper
    // needs one quiet second; compression ignores unimportant-only changes.
    if (s.framePeriodMs && !(args[4].includes('--compressed') && s.unimportantFrames)) {
      let lastChange = 0;
      for (let t = s.framePeriodMs; t <= 10000 && t - lastChange < 1000; t += s.framePeriodMs) {
        s.animationFrame = (s.animationFrame ?? 0) + 1; lastChange = t;
      }
      save();
      if (10000 - lastChange < 1000) { out('ERROR: could not get idle state.'); process.exit(0); }
    }
    const mode = s.dumpSequence?.shift() ?? s.dumpMode;
    save();
    if (mode === 'empty') process.exit(0);
    if (mode === 'truncated') { out('<hierarchy><node'); process.exit(0); }
    if (mode === 'invalid') { out('<hierarchy><node></hierarchy>'); process.exit(0); }
    if (mode === 'empty-tree') { out('<hierarchy></hierarchy>'); process.exit(0); }
    if (mode === 'device-error') error('ERROR: could not get idle state');
    if (s.uiXml) {
      const xml = s.uiXmlSequence?.shift() ?? s.uiXml;
      save();
      if (s.loseFocusOnUiDump) { s.background = true; save(); }
      out(xml);
      process.exit(0);
    }
    if (s.permissionXml) {
      if (s.postInstallNextWindow) { s.launchWindow = s.postInstallNextWindow; save(); }
      out(s.permissionXml);
      process.exit(0);
    }
    if (s.postInstallTitle) {
      const owner = s.postInstallUiOwner ?? 'com.android.systemui';
      if (s.postInstallNextWindow) { s.launchWindow = s.postInstallNextWindow; save(); }
      out('<hierarchy><node package="' + owner + '"><node package="' + owner + '" resource-id="android:id/alertTitle" text="' +
        s.postInstallTitle + '"/><node package="' + owner + '" text="fixture private UI text"/></node></hierarchy>');
      process.exit(0);
    }
    const pkg = s.dialogWrongPackage ? 'com.example.unrelated' : bundle;
    const node = (attrs, owner = pkg) => '<node package="' + owner + '" ' + attrs;
    const button = (text, y) => node('class="android.widget.Button" text="' + text + '" enabled="true" clickable="true" bounds="[20,' + y + '][180,' + (y + 40) + ']"/>',
      s.dialogWrongChild && y === 230 ? 'com.example.unrelated' : pkg);
    const heading = s.dialog === 'unmatched' ? 'Ordinary alert' : 'ErrCode:2 Sandbox-AG Control';
    const buttons = button('CREATE A GROUP', 80) + button('GET IT', 130) + button('IGNORE ONE TIME', 180)
      + (s.dialog === 'no-button' ? '' : button('ignore forever', 230))
      + (s.dialog === 'ambiguous' ? button('IGNORE FOREVER', 280) : '');
    const confirmButton = (text, x, owner) =>
      node('class="android.widget.Button" text="' + text + '" enabled="true" clickable="true" bounds="[' + x +
        ',150][' + (x + 80) + ',190]"/>', owner);
    const confirmation = s.dialog === 'confirm-pending' || s.dialog === 'confirm-button-only'
      ? node('class="android.app.Dialog" bounds="[0,90][200,210]">',
          s.confirmForeign === 'dialog' ? 'com.example.unrelated' : pkg) +
        (s.dialog === 'confirm-button-only' ? '' :
        node('class="android.widget.TextView" text="Are you sure you want to ignore it?" />') +
        '') + confirmButton(s.confirmText ?? 'Confirm', 110, s.confirmForeign === 'button' ? 'com.example.unrelated' : pkg) +
        (s.confirmDuplicate ? confirmButton('Confirm', 10, pkg) : '') +
        '</node>'
      : '';
    const content = s.dialog === 'confirm-button-only' ? confirmation
      : s.dialog ? node('class="android.widget.LinearLayout" resource-id="android:id/parentPanel" bounds="[0,0][200,400]">')
      + node('class="android.widget.TextView" resource-id="android:id/alertTitle" text="' + heading + '"/>')
      + buttons + '</node>' + confirmation : node('class="android.widget.TextView" text="unrelated screen text"/>');
    out('<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">'
      + node('class="android.widget.FrameLayout" bounds="[0,0][400,700]">') + content + '</node></hierarchy>'
      + 'UI hierchary dumped to: /dev/tty');
  }
  else if (action === 'logcat') { logOutput('fixture app logcat'); out('fixture_password = FAKE_VALUE'); }
  else if (words.join(' ') === 'df -k /data') out('/dev/block/test 67108864 100 ' + Math.floor((s.freeBytes ?? 2**33) / 1024) + ' 1% /data');
  else if (words[0] === 'stat' && words.at(-1).endsWith('.apk') && (words[2] !== '%s' || s.androidApkSize === undefined)) out(words.slice(3).map(() => 75).join('\n'));
  else if ((words[0] === 'pm' && words[1] === 'list' && words[2] === 'packages') ||
      (words[0] === 'cmd' && words[1] === 'package' && words[2] === 'list' && words[3] === 'packages')) {
    const user = words[words.indexOf('--user') + 1], workUser = String(s.androidWorkUser ?? 10);
    const override = s.packageListResponses?.[user];
    if (override) {
      if (override.stdout) out(override.stdout);
      if (override.stderr) console.error(override.stderr);
      process.exit(override.code ?? 0);
    }
    if (user === '0' && (s.androidPresent || words.includes('-u') && s.androidKeptData) || user === workUser && s.androidWorkProfile) out('package:' + bundle);
    else if (user !== '0' && user !== workUser) error('unexpected package user');
  }
  else if (words[0] === 'pm' && words[1] === 'list' && words[2] === 'users') {
    out('Users:\n\tUserInfo{0:Owner:13} running\n\tUserInfo{' + (s.androidWorkUser ?? 10) + ':Work profile:30} running');
  }
  else if (words[0] === 'cmd' && words[1] === 'package' && words[2] === 'resolve-activity') {
    if (words[words.indexOf('--user') + 1] !== '0') error('unexpected resolve user');
    const view = words.includes('android.intent.action.VIEW');
    if (view) {
      if (words[words.indexOf('-p') + 1] !== bundle || words[words.indexOf('--query-flags') + 1] !== '65536') error('unexpected URL query');
      const url = words[words.indexOf('-d') + 1];
      out(s.androidUrlResolve ?? (url.startsWith('fixture://control/') ? bundle + '/.UrlRouterActivity' : 'No activity found'));
    } else {
      if (words.at(-1) !== bundle) error('unexpected launcher query');
      out(s.androidResolve ?? 'priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false\n' + bundle + '/.FixtureActivity');
    }
  }
  else if (words[0] === 'pm' && words[1] === 'grant') { s.pmGranted = true; save(); }
  else if (words[0] === 'cmd' && words[1] === 'appops') {
    if (words[2] === 'set') { s.opAllowed = true; save(); } else out(words.at(-1) + ': ' + (s.opAllowed ? 'allow' : 'ignore'));
  }
  else if (words[0] === 'pm' && words[1] === 'path') {
    const appDir = 'package:/data/app/' + (s.apkPath ?? 'fixture');
    out(appDir + '/base.apk' + (s.splitApk ? '\n' + appDir + '/split_config.apk' : ''));
  }
  else if (words[0] === 'stat' && words[1] === '-c' && words[2] === '%s') {
    out(s.androidApkSize ?? Buffer.byteLength(s.androidAPK));
  }
  else if (words[0] === 'sh' && words[3] === 'res-installed-sha256') {
    if (s.androidHashUnavailable) error('fixture on-device SHA unavailable');
    out(require('node:crypto').createHash('sha256').update(s.androidAPK).digest('hex') + '  ' + words[4]);
  }
  else if (words[0] === 'pidof') {
    if (!s.androidPID) process.exit(1);
    out(s.androidPID);
  } else if (words[0] === 'am') {
    if (words[1] === 'start' && s.screenSleepsOnLaunch) { s.awake = false; save(); }
    if (words[1] === 'start' && s.androidLaunch) {
      out(s.androidLaunch.stdout ?? '');
      if (s.androidLaunch.stderr) console.error(s.androidLaunch.stderr);
      process.exit(s.androidLaunch.code ?? 0);
    }
    s.androidPID = words[1] === 'force-stop' ? 0 : 330;
    if (words[1] === 'force-stop' && !s.keepService) s.androidService = 0;
    s.background = false;
    save();
    out('Status: ok');
  } else if (words[0] === 'ps' && words[1] === '-p' && s.regionProperties) out('ELAPSED NAME\r\n00:20 ' + bundle);
  else if (words[0] === 'ps') {
    out('  PID   NAME\r\n');
    if (s.androidPID) out(s.androidPID + ' ' + bundle);
    if (s.androidService) out(s.androidService + ' ' + bundle + ':service');
    out('999\t[kworker/u16:3 some queue]');
  } else if (words[0] === 'date') {
    const clock = s.deviceClock ?? '1796310000.123456789';
    out(words[1] === '+%Y-%m-%d %H:%M:%S' ? '2026-12-03 12:00:00' : words[1] === '+%s' ? clock.split('.')[0] : clock);
  }
  else if (script.includes("'dora-anr'")) {
    if (!s.anrTrace) process.exit(2);
    out(s.anrTrace);
  }
  else if (words[0] === 'logcat') logOutput('fixture approved PID logcat');
  else if (words[0] === 'cmd' && words[1] === 'package' && words[2] === 'dump') {
    if (s.cmdDumpFailure) error('fixture cmd package dump unavailable');
    out(packageDump());
  } else if (words[0] === 'input' && words[1] === 'keyevent' && /^KEYCODE_(?:HOME|SLEEP|BACK)$/.test(words[2])) {
    if (words[2] === 'KEYCODE_HOME' || words[2] === 'KEYCODE_BACK' && s.backLeavesApp) s.background = true;
    if (words[2] === 'KEYCODE_SLEEP' && !s.sleepNoEffect) { s.awake = false; s.locked = true; }
    save();
  } else if (words[0] === 'input' && words[1] === 'text' && s.uiXml) {
    if (words.length !== 3) error('unexpected text arguments');
    if (s.uiXmlAfterText) { s.uiXml = s.uiXmlAfterText; save(); }
  } else if (words[0] === 'input' && words[1] === 'keyevent' && words[2] === 'KEYCODE_ENTER' && s.uiXml) {
    if (words.length !== 3) error('unexpected submit arguments');
  } else if (words[0] === 'input' && words[1] === 'swipe' && s.afterSwipeXml) {
    s.uiXml = s.afterSwipeXml; save();
  } else if (words[0] === 'input' && words[1] === 'keyevent' && words[2] === 'KEYCODE_DEL' && s.uiXmlAfterClear) {
    s.uiXml = s.uiXmlAfterClear; save();
  } else if (words[0] === 'input' && words[1] === 'tap') {
    if (s.permissionXml && s.permissionPoint && words.slice(2).join(',') === s.permissionPoint) {
      s.launchWindow = null; s.launchWindowDisplays = null; s.launchActivities = null; s.permissionXml = null;
    } else if (s.uiXml) {
      if (words.length !== 4) error('unexpected tap arguments');
      if (s.backgroundOnUiTap) s.background = true;
    } else if (words.length === 4 && words[2] === '100' && words[3] === '250' && s.dialog !== 'confirm-pending') {
      s.dialog = s.dialog === 'stuck' ? 'no-button' : s.dialog === 'confirm-after-tap' ? 'confirm-pending' : '';
    } else if (words.length === 4 && words[2] === '150' && words[3] === '170' && s.dialog === 'confirm-pending') {
      s.dialog = s.confirmReadback ?? '';
    } else error('unexpected dialog tap');
    save();
  } else if (words[0] === 'input') { if (!s.wakeNoEffect) { s.awake = true; save(); } }
  else if (words[0] === 'wm') { if (!s.dismissNoEffect && !s.androidSecure) { s.locked = false; save(); } }
  else if (words[1] === 'power') out('  mWakefulness=' + (s.awake ? 'Awake' : 'Dozing') +
    (s.androidDisplay ? '\nDisplay Power: state=' + s.androidDisplay : ''));
  else if (words[1] === 'window' && (!words[2] || words[2] === '-a')) {
    if (words[2] === '-a' && s.uiDetailed !== undefined) { out(s.uiDetailed); process.exit(0); }
    if (s.launchWindow) { out(s.launchWindow); process.exit(0); }
    const wrongFocus = s.dialogWrongFocus || s.background || s.dialog === 'confirm-pending' && s.confirmWrongFocus;
    const focus = s.focusSequence?.shift();
    if (focus) save();
    const owner = wrongFocus ? 'com.example.unrelated' : bundle + (s.dialogFocusSuffix ?? '');
    const activity = focus === 'splash' ? '.SplashActivity' : focus === 'route' ? '.UrlRouterActivity' : '.FixtureActivity';
    const window = (index, id, name, bounds) => '  Window #' + index + ' Window{' + id + ' u0 ' + name + '}:\n' +
      '    mDisplayId=0 mHasSurface=true isOnScreen=true\n' + '    mWindowFrames: frame=' + bounds + '\n';
    const appId = s.uiAbove ? 1 : 0;
    const windowReport = !s.uiXml ? '' : '\n    InsetsState\n      mDisplayFrame=Rect(0, 0 - 400, 700)\n' +
      '      InsetsSource id=1 type=statusBars frame=[0,0][400,12] visible=true\n' +
      '      InsetsSource id=2 type=navigationBars frame=[0,690][400,700] visible=true\n' +
      '      InsetsSource id=3 type=ime frame=[0,20][400,700] visible=' + !!s.uiIme + '\n' +
      'WINDOW MANAGER WINDOWS (dumpsys window windows)\n' +
      (s.uiAbove ? window(0, 'ff1', 'com.android.systemui/HeadsUp', '[0,18][400,65]') : '') +
      window(appId, 'f00', bundle + '/.FixtureActivity', '[0,0][400,700]');
    out('WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)\n' +
      '  Display: mDisplayId=0\n  mCurrentFocus=' + (s.nullFocus || focus === 'splash-gap' ? 'null'
        : 'Window{f00 u' + (s.dialogFocusUser ?? 0) + ' ' + (focus === 'starting-window' ? 'Splash Screen ' : '') + owner +
          (s.dialogFocusBare ? '' : '/' + activity) + '}') +
      '\n  mFocusedApp=' + (focus === 'splash-gap' || !s.focusedApp ? 'null' : 'ActivityRecord{f01 u0 ' + s.focusedApp + '/.FixtureActivity t1}') + windowReport);
  } else if (words[1] === 'window' && words[2] === 'displays') {
    const next = s.uiDisplaysSequence?.shift();
    if (next !== undefined) save();
    out(next ?? s.uiDisplays ?? s.launchWindowDisplays ?? '');
  } else if (words[1] === 'window' && words[2] === 'windows' && s.uiWindows !== undefined) out(s.uiWindows);
  else if (words[1] === 'window') out('  KeyguardServiceDelegate\n    showing=' + s.locked +
    (s.lockSecurityUnknown ? '' : '\n    secure=' + Boolean(s.androidSecure)) + '\n    currentUser=' + (s.androidKeyguardUser ?? 0));
  else if (words[1] === 'activity' && words[2] === '-p') out('fixture scoped activities for ' + words[3]);
  else if (words[1] === 'activity') {
    if (s.androidForegroundError) error('fixture foreground readback failed');
    if (s.androidForegroundReadsLeft !== undefined) {
      if (s.androidForegroundReadsLeft === 0) error('fixture partial foreground poll');
      s.androidForegroundReadsLeft--; save();
    }
    if (s.launchActivities) { out(s.launchActivities); process.exit(0); }
    out(s.androidForegroundUnknown || s.focusSequence?.[0] === 'main' ? 'topResumedActivity=null' : 'topResumedActivity=ActivityRecord{f00 u' +
      (s.androidForegroundUser ?? 0) + ' ' + (s.background ? 'com.example.home' : bundle) + '/.FixtureActivity t1}');
  }
  else if (words[1] === 'package') out(packageDump());
  else if (words[1] === 'meminfo') out('fixture scoped meminfo for ' + words[3]);
  else if (words[1] === 'audio') out('player uid/pid:10001/330 state:started\nplayer uid/pid:10002/999 unrelated');
  else if (words[1] === 'media.audio_flinger') out('Type Id Active Client Session Port Id S Flags\n  7 yes 330 81 active-track\n  F1 S 8 yes 999 82 unrelated-track');
  else if (words[1] === 'battery') out('  temperature: ' + s.temperature);
  else if (words[0] === 'settings') {
    const map = { airplane_mode_on: 'airplane', wifi_on: 'wifi', bluetooth_on: 'bluetooth', mobile_data: 'cellular' };
    out(Number(s[map[words[3]]]));
  } else if (words[1] === 'media_session') {
    if (words.includes('--set')) { s.volume = Number(words.at(-1)); save(); }
    out('volume is ' + s.volume + ' in range [0..15]');
  } else if (words[1] === 'connectivity') {
    s.airplane = words[3] === 'enable'; s.wifi = !s.airplane; save();
  } else if (words[0] === 'svc') { s[words[1] === 'data' ? 'cellular' : words[1]] = words[2] === 'enable'; save(); }
  else error('unexpected adb command');
} else error('unexpected fixture binary');
`, { mode: 0o700 });
    for (const tool of ['xcrun', 'adb', 'pymobiledevice3', 'ideviceinfo', 'idevice_id', 'sips', 'aapt2', 'apksigner', 'codesign', 'iproxy']) {
      fs.symlinkSync('fixture', path.join(bin, tool));
    }

    env.RES_ADB = path.join(bin, 'adb');
    env.ANDROID_SDK_ROOT = path.join(dir, 'sdk');
    const tools = path.join(env.ANDROID_SDK_ROOT, 'build-tools', '34.0.0');
    fs.mkdirSync(tools, { recursive: true });
    for (const tool of ['aapt2', 'apksigner']) fs.symlinkSync(path.join(bin, tool), path.join(tools, tool));
    env.RES_ANDROID_JAVA_HOME = path.join(dir, 'jdk');
    env.JAVA_HOME = path.join(dir, 'wrong-jdk');
    fs.mkdirSync(path.join(env.RES_ANDROID_JAVA_HOME, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(env.RES_ANDROID_JAVA_HOME, 'release'), 'JAVA_VERSION="17.0.1"\n');
    fs.symlinkSync(process.execPath, path.join(env.RES_ANDROID_JAVA_HOME, 'bin', 'java'));
    const packageDir = path.join(dir, 'fixture.app');
    fs.mkdirSync(packageDir);
    const plist = '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>' +
      bundle + '</string><key>CFBundleDisplayName</key><string>' + label +
      '</string><key>CFBundleShortVersionString</key><string>2.0</string><key>CFBundleVersion</key><string>2</string></dict></plist>';
    fs.writeFileSync(path.join(packageDir, 'Info.plist'), plist);
    const sha256 = value => createHash('sha256').update(value).digest('hex');
    const appPin = sha256(JSON.stringify([['Info.plist', 'file', sha256(plist)]]));
    const approval = id => ['--approved-card', id];
    const readOnlyUrl = 'fixture://view/test-page';
    fs.mkdirSync(path.join(dir, 'board'));
    const cards = path.join(dir, 'board', 'cards.ndjson');
    const card = (id, event, cardProject = project, extra = {}) =>
      ({ id, event, project: cardProject, at: new Date().toISOString(), ...(event === 'answered' && { approved: true }), ...extra });
    const appendCards = (...rows) => fs.appendFileSync(cards, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const addCard = (id, scope, answerScope) => appendCards(card(id, 'asked', project, scope),
      card(id, 'answered', project, answerScope));
    const isAndroidStart = row => row.tool === 'adb' && row.args[3]?.startsWith("'am' 'start'");
    const isAndroidForeground = row => row.tool === 'adb' && row.args[3] === "'dumpsys' 'activity' 'activities'";
    const wakeKey = row => row.tool === 'adb' && row.args[3] === "'input' 'keyevent' 'KEYCODE_WAKEUP'";
    const dismissKeyguard = row => row.tool === 'adb' && row.args[3] === "'wm' 'dismiss-keyguard'";
    const androidCapture = row => row.tool === 'adb' && row.args.slice(2).join(' ') === 'exec-out screencap -p';
    const isScreencap = row => row.tool === 'adb' && row.args.slice(2).join(' ') === 'exec-out screencap -p';
    const isUiDump = row => row.tool === 'adb' && row.args[4] === 'uiautomator dump /dev/tty';
    const isInput = row => row.tool === 'adb' && row.args[3]?.startsWith("'input'");
    function assertFailureShot(got, where = dir) {
      const details = JSON.parse(got.stdout).details;
      assert.equal(fs.realpathSync(path.dirname(details.screenshot.out)), fs.realpathSync(where));
      assert.equal(fs.statSync(details.screenshot.out).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(details.screenshot.out).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.ok(got.stderr.includes(details.screenshot.out));
      return details;
    }

    const apk = path.join(dir, 'artifact.apk');
    fs.writeFileSync(apk, 'version-two');
    const digest = () => createHash('sha256').update(fs.readFileSync(apk)).digest('hex');
    const packageArgs = () => [...app, '--artifact', apk, '--sha256', digest(), '--signer', 'ab'.repeat(32)];
    const plan = path.join(dir, 'plan.json');
    const registryPath = path.join(dir, 'device-apps.json');
    fs.writeFileSync(path.join(dir, 'log.tsv'), '');
    const setupAndroid = () => {
      lease('s21');
      update({ awake: true, locked: false, androidPresent: true, androidAPK: 'version-two', androidPID: 330, volume: 5 });
      register('s21', project, '2.0/2');
    };
    const accountName = 'TikTok';
    const setupAndroidAccount = () => {
      setupAndroid();
      env.FIXTURE_BUNDLE = 'com.ss.android.ugc.trill';
      env.FIXTURE_NAME = accountName;
      register('s21', project, '2.0/2');
      const androidAccount = ['--bundle', env.FIXTURE_BUNDLE, '--name', accountName];
      const accountCard = 'C-fixture-android';
      const androidInstallCard = 'C-fixture-android-install';
      const androidScopes = { deviceTestPackage: env.FIXTURE_BUNDLE, devices: ['s21'],
        deviceTestReadOnlyUrl: [readOnlyUrl, 'fixture://view/second-page?a=1&b=2'],
        deviceTestKeys: ['HOME', 'POWER', 'BACK'] };
      addCard(accountCard, androidScopes);
      addCard(androidInstallCard, androidScopes, { testApkSha256: digest() });
      addCard('C-fixture-android-other-package', { ...androidScopes, deviceTestPackage: 'com.example.other' });
      addCard('C-fixture-other', {}, { project: 'another-project' });
      return { accountName, androidAccount, accountCard, androidScopes, androidInstallCard,
        androidApproved: [...androidAccount, ...approval(accountCard)] };
    };
    const result = run({
      res, rulesOwner, androidDumps, dir, bin, bundle, label, by, project, task, env, context, app, read,
      update, calls, short, lease, commandWithEnv, command, fastForegroundCommand, pass, expectBlocked,
      blocked, blockedAfterForegroundWait, register, packageDir, plist, sha256, appPin, approval,
      readOnlyUrl, cards, card, appendCards, addCard, isAndroidStart, isAndroidForeground, wakeKey,
      dismissKeyguard, androidCapture, isScreencap, isUiDump, isInput, assertFailureShot, apk, digest,
      packageArgs, plan, registryPath, commandFrom, setupAndroid, setupAndroidAccount
    });
    if (result && typeof result.then === 'function') {
      deferredCleanup = true;
      return result.then(verify).finally(cleanup);
    }
    verify();

  } finally {
    if (!deferredCleanup) cleanup();
  }
}
