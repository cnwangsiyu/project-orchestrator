import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { androidForeground, androidLaunchFocus, androidProcessIds, androidScreen, diagnose } from '../res/device-platform.mjs';
import { cableCommand } from '../res/device-host.mjs';

const res = fileURLToPath(new URL('../res/res', import.meta.url));
const rulesOwner = '9850afbb-edd7-492b-b885-913ccbf40020';
const androidDumps = JSON.parse(fs.readFileSync(new URL('./fixtures/android-launch-dumps.json', import.meta.url)));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-kit-fixtures-'));
const bin = path.join(dir, 'bin'), state = path.join(dir, 'state.json');
const trace = path.join(dir, 'calls.jsonl');
const ids = { iphone8: 'FAKEIOS8', iphone11: 'FAKEIOS11', s21: 'FAKEANDROID', 'ipad-air': 'FAKEIPAD', 'iphone15pm': 'PERSONAL' };
const bundle = 'com.example.device.fixture', label = 'Device Fixture', by = 'device-kit-fixture', project = 'fixture', task = 'test-kit';
const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, RES_DIR: dir, FIXTURE_STATE: state,
  FIXTURE_TRACE: trace, FIXTURE_BUNDLE: bundle, FIXTURE_NAME: label, FIXTURE_LOCKS: path.join(dir, 'locks') };
const context = ['--by', by, '--project', project, '--task', task];
const app = ['--bundle', bundle, '--name', label];
const read = () => JSON.parse(fs.readFileSync(state));
const update = fields => fs.writeFileSync(state, JSON.stringify({ ...read(), ...fields }));
const calls = () => fs.readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const short = () => Math.floor(Date.now() / 1000);
const lease = (id, extra = {}) => {
  const hold = path.join(dir, 'locks', id + '.d');
  fs.mkdirSync(hold, { recursive: true });
  const value = { by, project, task, pid: process.pid, start: short(), host: os.hostname(), until: '', ...extra };
  fs.writeFileSync(path.join(hold, 'info'), Object.entries(value).map(([key, content]) => `${key}\t${content}\n`).join(''));
};
const commandWithEnv = (commandEnv, verb, id, ...args) => spawnSync(res, ['device', verb, id, ...context, ...args], {
  cwd: dir, env: commandEnv, encoding: 'utf8', timeout: 45_000,
});
const command = (...args) => commandWithEnv(env, ...args);
const foregroundClock = fileURLToPath(new URL('./fixtures/device-kit-foreground-clock.cjs', import.meta.url));
const fastForegroundCommand = (...args) => commandWithEnv({ ...env,
  NODE_OPTIONS: [env.NODE_OPTIONS, '--require', JSON.stringify(foregroundClock)].filter(Boolean).join(' '),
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

try {
  fs.mkdirSync(bin);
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
const f = process.env.FIXTURE_STATE, s = JSON.parse(fs.readFileSync(f));
const bundle = process.env.FIXTURE_BUNDLE, label = process.env.FIXTURE_NAME;
const appURL = 'file:///private/var/containers/Bundle/Application/fixture/Fixture.app/';
const save = () => fs.writeFileSync(f, JSON.stringify(s));
const out = text => console.log(text);
const error = text => { console.error(text); process.exit(1); };
const json = value => out(JSON.stringify(value));
const png = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001080200000000000000', 'hex');
const after = flag => args[args.indexOf(flag) + 1];
fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify({ tool, args, at: Date.now() }) + '\n');
const packageDump = () => {
  const version = s.androidCode ?? (s.androidAPK?.startsWith('version-two') ? '2' : '1');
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
else if (tool === 'ideviceinfo') out(after('-u') === 'FAKEIOS8' ? '16.7.10' : '18.5');
else if (tool === 'iproxy') {
  const http = require('node:http');
  const port = Number(args.at(-1).split(':')[0]);
  let page = 'root';
  const node = (type, name, x, y, width, height, value, label) =>
    '<x type="' + type + '" name="' + name + '" x="' + x + '" y="' + y + '" width="' + width +
    '" height="' + height + '" value="' + (value ?? '') + '" label="' + (label ?? '') + '" visible="true"/>';
  const wrap = rows => '<screen>' + rows.join('') + '</screen>';
  const source = () => {
    if (page === 'volume') return wrap([node('XCUIElementTypeOther', 'Volume', 150, 90, 20, 20, '0%')]);
    if (page !== 'root') {
      const label = page === 'wifi' ? 'Wi-Fi' : 'Bluetooth';
      return wrap([node('XCUIElementTypeNavigationBar', label, 1, 1, 400, 44),
        node('XCUIElementTypeSwitch', label, 320, 130, 50, 30, Number(s[page]))]);
    }
    return wrap([node('XCUIElementTypeCell', 'com.apple.settings.airplaneMode', 20, 100, 374, 50, Number(s.airplane)),
      node('XCUIElementTypeSwitch', 'Airplane Mode', 320, 110, 50, 30, Number(s.airplane)),
      node('XCUIElementTypeCell', 'com.apple.settings.wifi', 20, 160, 374, 50, '', 'Wi-Fi, ' + (s.wifi ? 'On' : 'Off')),
      node('XCUIElementTypeCell', 'com.apple.settings.bluetooth', 20, 220, 374, 50, '', 'Bluetooth, ' + (s.bluetooth ? 'On' : 'Off'))]);
  };
  http.createServer(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = data ? JSON.parse(data) : {};
    const route = request.url.split('/FWDA')[1];
    let value = {};
    if (route === '/window/size') value = { width: 414, height: 896 };
    else if (route === '/source') value = source();
    else if (route === '/wda/apps/launch') page = 'root';
    else if (route === '/wda/dragfromtoforduration') page = 'volume';
    else if (route === '/wda/pressButton') page = 'root';
    else if (route === '/wda/tap/0') {
      if (page === 'wifi' || page === 'bluetooth') s[page] = !s[page];
      else if (body.y < 150) s.airplane = !s.airplane;
      else page = body.y < 220 ? 'wifi' : 'bluetooth';
      save();
    } else { response.statusCode = 404; }
    response.end(JSON.stringify({ value }));
  }).listen(port, '127.0.0.1');
} else if (tool === 'sips') {
  const b = Buffer.alloc(58);
  b.write('BM'); b.writeUInt32LE(54, 10); b.writeUInt16LE(24, 28);
  b[54] = s.captureBlack ? 0 : 255;
  fs.writeFileSync(after('--out'), b);
} else if (tool === 'codesign') {
  // Real codesign takes the prefix only as --extract-certificates=<prefix>; a separate
  // argument is read as another target file and the command fails.
  if (args.includes('--extract-certificates')) { process.stderr.write('codesign: separate prefix argument is a target\n'); process.exit(1); }
  const extract = args.find((arg) => arg.startsWith('--extract-certificates='));
  if (extract) fs.writeFileSync(extract.slice('--extract-certificates='.length) + '0', 'fake-cert');
  if (args.includes('--entitlements')) {
    const data = fs.readFileSync(path.join(args.at(-1), 'Info.plist'), 'utf8');
    const team = s.candidateTeam ?? 'ABCDEFGHIJ';
    out(data.replace(/<dict>[\s\S]*<\/dict>/,
      '<dict><key>application-identifier</key><string>' + (s.candidatePrefix ?? 'ABCDEFGHIJ') + '.' + bundle +
      '</string><key>com.apple.developer.team-identifier</key><string>' + team + '</string></dict>'));
  }
} else if (tool === 'aapt2') {
  if (s.apkMetadataFailure) error('fixture badging unavailable');
  const [contents, display = label] = fs.readFileSync(args.at(-1), 'utf8').split('|');
  const v = contents === 'version-three' ? '3' : contents === 'version-two' ? '2' : '1';
  out("package: name='" + bundle + "' versionCode='" + v + "' versionName='" + v + ".0'");
  out("application-label:'" + display + "'");
} else if (tool === 'apksigner') {
  if (process.env.JAVA_HOME !== process.env.RES_ANDROID_JAVA_HOME || s.apkSignerFailure) error('fixture JDK or signer failure');
  const signer = s.candidateSignerMismatch && path.basename(args.at(-1)) !== 'base.apk' ? 'cd' : 'ab';
  out('Signer #1 certificate SHA-256 digest: ' + signer.repeat(32));
}
else if (tool === 'xcrun') {
  if (args[0] === 'xctrace') {
    if (args[1] === 'export') out('<trace><state fmt="' + (s.thermal || 'Nominal') + '"/></trace>');
  } else {
    const legacy = after('--device') === 'FAKEIOS8';
    // Real devicectl fails to decode an empty --environment-variables dictionary.
    if (args.includes('--environment-variables') && after('--environment-variables') === '{}') error('Unable to decode environment variables');
    if (args[3] === 'lockState') {
      if (legacy && !s.legacyUnlocked) error('unsupported device');
      json({ result: { passcodeRequired: false, unlockedSinceBoot: true } });
    } else if (args[3] === 'apps') {
      if (s.dropRead) { s.dropRead = false; save(); error('CoreDeviceError 7000 connection closed'); }
      const [version, build] = (s.coreVersion ?? '1.0/1').split('/');
      json({ result: { apps: [{ bundleIdentifier: bundle, name: s.coreName ?? label, version, bundleVersion: build, url: s.coreAppURL ?? appURL }] } });
    } else if (args[3] === 'processes') {
      json({ result: { runningProcesses: s.iosPID ? [{ processIdentifier: s.iosPID, executable: appURL + 'Fixture' }] : [] } });
    } else if (args[3] === 'terminate') {
      s.iosPID = 0;
      save();
    } else if (args[2] === 'install') {
      const data = fs.readFileSync(path.join(args.at(-1), 'Info.plist'), 'utf8');
      const value = key => data.match(new RegExp('<key>' + key + '</key><string>([^<]+)</string>'))[1];
      s.coreName = value('CFBundleDisplayName');
      s.coreVersion = value('CFBundleShortVersionString') + '/' + value('CFBundleVersion');
      save();
      out('app installed');
    } else if (args[3] === 'launch') {
      if (s.iOSMode === 'verify') error('CoreDeviceError 10002: Unable to Verify App');
      if (s.iOSMode === 'locked') error('CoreDeviceError 10002: Device is locked');
      if (s.iOSMode === 'generic') error('CoreDeviceError 10002 (Invalid argument)');
      if (s.iOSMode === 'contention') { s.iOSMode = 'success'; save(); error('CoreDeviceError 10002: concurrent launch'); }
      if (legacy) { s.legacyBlack = false; s.legacyPID = 120; }
      else s.iosPID = args.includes('--payload-url') && s.dropUrlPid ? 0 : 200;
      save();
      if (args.includes('--console')) console.error('fixture stderr receipt');
    } else error('unexpected xcrun call');
  }
} else if (tool === 'pymobiledevice3') {
  if (args[1] === 'list') {
    const [short, build] = s.legacyVersion.split('/');
    json({ [bundle]: { CFBundleDisplayName: label, CFBundleShortVersionString: short === '-' ? undefined : short,
      CFBundleVersion: build === '-' ? undefined : build, Path: '/Fixture.app' } });
  }
  else if (args[1] === 'query') json({ [bundle]: { CFBundleIdentifier: bundle,
    CFBundleVersion: (s.coreVersion ?? '1.0/1').split('/')[1], CFBundleURLTypes: s.iosURLTypes, Entitlements: {
      'com.apple.developer.team-identifier': 'ABCDEFGHIJ', 'application-identifier': 'ABCDEFGHIJ.' + bundle,
    } } });
  else if (args[1] === 'install') {
    s.legacyVersion = '2.0/2'; save(); console.error('Installation succeed');
  } else if (args[2] === 'launch') {
    s.legacyPID = 120; save(); console.error('legacy stderr receipt');
  } else if (args[2] === 'process-id-for-bundle-id') out(s.legacyPID);
  else if (args[2] === 'kill') { s.legacyPID = 0; save(); }
  else if (args[2] === 'screenshot') {
    s.captureBlack = after('--udid') === 'FAKEIOS8' && s.legacyBlack;
    save();
    fs.writeFileSync(args.at(-1), png);
  } else if (args[1] === 'live') out('fixture app syslog');
  else error('unexpected pymobiledevice3 call');
} else if (tool === 'adb') {
  const action = args[2], script = args[3] ?? '';
  const words = [...script.matchAll(/'([^']*)'/g)].map(m => m[1]);
  if (action === 'get-state') out('device');
  else if (action === 'exec-out') {
    if (s.captureFailure) error('fixture screencap unavailable');
    if (s.dialogOnCapture) s.dialog = 'confirm-pending';
    s.captureBlack = false; save(); process.stdout.write(png);
  }
  else if (action === 'install') {
    if (s.installPolicy) error('INSTALL_FAILED_VERIFICATION_FAILURE: AirWatch');
    if (args[3] !== '-r' || args.length !== 5) error('must use only in-place install');
    s.androidPresent = true; s.androidAPK = fs.readFileSync(args[4], 'utf8');
    if (s.failInstallReadback) s.pullFailure = true;
    if (s.lockRegistryOnInstall) fs.mkdirSync(path.join(process.env.RES_DIR, 'device-apps.json.lock'));
    save(); out('Success');
  } else if (action === 'pull') {
    if (s.pullFailure) error('fixture base APK unavailable');
    if (s.pullDelay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s.pullDelay);
    fs.writeFileSync(args[4], s.androidAPK);
  }
  else if (action === 'shell' && args[3] === '-tt' && args[4] === 'uiautomator dump /dev/tty') {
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
  else if (action === 'logcat') { out('fixture app logcat'); out('fixture_password = FAKE_VALUE'); }
  else if ((words[0] === 'pm' && words[1] === 'list' && words[2] === 'packages') ||
      (words[0] === 'cmd' && words[1] === 'package' && words[2] === 'list' && words[3] === 'packages')) {
    const user = words[words.indexOf('--user') + 1];
    if (user === '0' && s.androidPresent || user === '10' && s.androidWorkProfile) out('package:' + bundle);
    else if (user !== '0' && user !== '10') error('unexpected package user');
  }
  else if (words[0] === 'pm' && words[1] === 'list' && words[2] === 'users') {
    out('Users:\n\tUserInfo{0:Owner:13} running\n\tUserInfo{10:Work profile:30} running');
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
  else if (words[0] === 'pm' && words[1] === 'path') {
    const appDir = 'package:/data/app/' + (s.apkPath ?? 'fixture');
    out(appDir + '/base.apk' + (s.splitApk ? '\n' + appDir + '/split_config.apk' : ''));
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
  } else if (words[0] === 'ps') {
    out('  PID   NAME\r\n');
    if (s.androidPID) out(s.androidPID + ' ' + bundle);
    if (s.androidService) out(s.androidService + ' ' + bundle + ':service');
    out('999\t[kworker/u16:3 some queue]');
  } else if (words[0] === 'date') out(s.deviceClock ?? '1796310000.123456789');
  else if (words[0] === 'logcat') out('fixture approved PID logcat');
  else if (words[0] === 'cmd' && words[1] === 'package' && words[2] === 'dump') {
    if (s.cmdDumpFailure) error('fixture cmd package dump unavailable');
    out(packageDump());
  } else if (words[0] === 'input' && words[1] === 'keyevent' && /^KEYCODE_(?:HOME|POWER|BACK)$/.test(words[2])) {
    if (words[2] === 'KEYCODE_HOME' || words[2] === 'KEYCODE_BACK' && s.backLeavesApp) s.background = true;
    if (words[2] === 'KEYCODE_POWER') { s.awake = false; s.locked = true; }
    save();
  } else if (words[0] === 'input' && words[1] === 'text' && s.uiXml) {
    if (words.length !== 3) error('unexpected text arguments');
    if (s.uiXmlAfterText) { s.uiXml = s.uiXmlAfterText; save(); }
  } else if (words[0] === 'input' && words[1] === 'keyevent' && words[2] === 'KEYCODE_ENTER' && s.uiXml) {
    if (words.length !== 3) error('unexpected submit arguments');
  } else if (words[0] === 'input' && words[1] === 'tap') {
    if (s.uiXml) {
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
  else if (words[1] === 'window' && !words[2]) {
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
  } else if (words[1] === 'window' && words[2] === 'displays') out(s.launchWindowDisplays ?? '');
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
    const map = { airplane_mode_on: 'airplane', wifi_on: 'wifi', bluetooth_on: 'bluetooth' };
    out(Number(s[map[words[3]]]));
  } else if (words[1] === 'media_session') {
    if (words.includes('--set')) { s.volume = Number(words.at(-1)); save(); }
    out('volume is ' + s.volume + ' in range [0..15]');
  } else if (words[1] === 'connectivity') {
    s.airplane = words[3] === 'enable'; s.wifi = !s.airplane; save();
  } else if (words[0] === 'svc') { s[words[1]] = words[2] === 'enable'; save(); }
  else error('unexpected adb command');
} else error('unexpected fixture binary');
`, { mode: 0o700 });
  for (const tool of ['xcrun', 'adb', 'pymobiledevice3', 'ideviceinfo', 'sips', 'aapt2', 'apksigner', 'codesign', 'iproxy']) {
    fs.symlinkSync('fixture', path.join(bin, tool));
  }

  env.ANDROID_SDK_ROOT = path.join(dir, 'sdk');
  const tools = path.join(env.ANDROID_SDK_ROOT, 'build-tools', '34.0.0');
  fs.mkdirSync(tools, { recursive: true });
  for (const tool of ['aapt2', 'apksigner']) fs.symlinkSync(path.join(bin, tool), path.join(tools, tool));
  env.RES_ANDROID_JAVA_HOME = path.join(dir, 'jdk');
  env.JAVA_HOME = path.join(dir, 'wrong-jdk');
  fs.mkdirSync(path.join(env.RES_ANDROID_JAVA_HOME, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(env.RES_ANDROID_JAVA_HOME, 'release'), 'JAVA_VERSION="17.0.1"\n');
  fs.symlinkSync(process.execPath, path.join(env.RES_ANDROID_JAVA_HOME, 'bin', 'java'));

  blocked('DEVICE_FORBIDDEN', 'info', 'iphone15pm');
  blocked('DEVICE_FORBIDDEN', 'open-url', 'iphone15pm', ...app, '--url', 'fixture://control/ping');
  lease('ipad-air');
  blocked('DEVICE_UNQUALIFIED', 'open-url', 'ipad-air', ...app, '--url', 'fixture://control/ping');
  blocked('LEASE_REQUIRED', 'info', 's21');
  lease('s21', { pid: 2147483647 });
  blocked('LEASE_REQUIRED', 'info', 's21');
  lease('s21', { start: short() - 7200 });
  blocked('LEASE_REQUIRED', 'info', 's21');
  lease('s21', { start: short() - 65, until: '+1m' });
  blocked('LEASE_EXPIRED', 'info', 's21');
  lease('s21', { project: 'wrong-project' });
  blocked('LEASE_REQUIRED', 'info', 's21');
  assert.deepEqual(calls(), []);

  lease('s21');
  assert.equal(pass('info', 's21').observed, 'device');
  assert.equal(pass('screen-state', 's21').screen, 'off-or-dozing');
  assert.equal(pass('wake', 's21').screen, 'on');
  assert.equal(pass('ensure-unlocked', 's21').locked, false);
  assert.deepEqual(pass('preflight', 's21', '--thermal').thermal, { batteryDecic: 295, ready: true });
  update({ temperature: 296 });
  blocked('THERMAL_GATE', 'preflight', 's21', '--thermal');
  assert.equal(pass('volume', 's21', '--set', '5').value, 5);
  const baseline = path.join(dir, 'baseline.json');
  const handback = path.join(dir, 'handback.json');
  pass('safe-state', 's21', '--snapshot', baseline);
  update({ airplane: true, wifi: false, bluetooth: false, volume: 2 });
  const restored = pass('safe-state', 's21', '--restore', baseline, '--receipt', handback);
  assert.deepEqual(restored.fields, { airplane: false, wifi: true, bluetooth: true, volume: 5, screen: 'on' });
  assert.equal(JSON.parse(fs.readFileSync(handback)).comparison.bluetooth.status, 'VERIFIED');
  pass('screenshot', 's21', '--out', path.join(dir, 'android.png'));
  blocked('EVIDENCE_PATH', 'screenshot', 's21', '--out', path.join(dir, 'android.png'));
  blocked('USAGE', 'uninstall', 's21');
  blocked('USAGE', 'clear-data', 's21');
  blocked('PROTECTED_APP', 'launch', 's21', '--bundle', 'com.ss.android.ugc.trill', '--name', 'TikTok');
  const apk = path.join(dir, 'artifact.apk');
  fs.writeFileSync(apk, 'version-one');
  const digest = () => createHash('sha256').update(fs.readFileSync(apk)).digest('hex');
  const packageArgs = () => [...app, '--artifact', apk, '--sha256', digest(), '--signer', 'ab'.repeat(32)];
  update({ installPolicy: true });
  blocked('INSTALL_POLICY', 'install', 's21', ...packageArgs());
  update({ installPolicy: false });
  assert.equal(pass('install', 's21', ...packageArgs()).version, '1.0/1');
  fs.writeFileSync(apk, 'version-two');
  assert.equal(pass('install', 's21', ...packageArgs()).version, '2.0/2');
  const launched = pass('launch', 's21', ...app, '--activity', '.FixtureActivity', '--arg', '--demo', '--env', 'FIXTURE=hello');
  assert.deepEqual(launched.pids, [330]);
  assert.equal(launched.foreground, true);
  const isAndroidStart = row => row.tool === 'adb' && row.args[3]?.startsWith("'am' 'start'");
  const isAndroidForeground = row => row.tool === 'adb' && row.args[3] === "'dumpsys' 'activity' 'activities'";
  const wakeKey = row => row.tool === 'adb' && row.args[3] === "'input' 'keyevent' 'KEYCODE_WAKEUP'";
  const dismissKeyguard = row => row.tool === 'adb' && row.args[3] === "'wm' 'dismiss-keyguard'";
  const androidCapture = row => row.tool === 'adb' && row.args.slice(2).join(' ') === 'exec-out screencap -p';
  const beforeWake = calls().length;
  update({ awake: false, locked: false });
  const fromSleep = pass('launch', 's21', ...app);
  assert.equal(fromSleep.screenReadiness.before.screen, 'off-or-dozing');
  assert.deepEqual(fromSleep.screenReadiness.actions, ['KEYCODE_WAKEUP']);
  assert.equal(fromSleep.screenAfterLaunch.screen, 'on');
  const wakeCalls = calls().slice(beforeWake);
  assert.ok(wakeCalls.findIndex(wakeKey) >= 0 && wakeCalls.findIndex(wakeKey) < wakeCalls.findIndex(isAndroidStart));

  update({ awake: false, locked: true });
  const beforeInsecure = calls().length;
  const fromInsecure = pass('screenshot', 's21', '--out', path.join(dir, 'insecure-after-wake.png'));
  assert.equal(fromInsecure.screenReadiness.before.secure, false);
  assert.deepEqual(fromInsecure.screenReadiness.actions, ['KEYCODE_WAKEUP', 'dismiss-keyguard']);
  assert.equal(fromInsecure.screenBeforeScreenshot.locked, false);
  const insecureCalls = calls().slice(beforeInsecure);
  const wakeIndex = insecureCalls.findIndex(wakeKey), dismissIndex = insecureCalls.findIndex(dismissKeyguard);
  assert.ok(wakeIndex >= 0 && wakeIndex < dismissIndex && dismissIndex < insecureCalls.findIndex(androidCapture));
  assert.ok(insecureCalls.slice(wakeIndex + 1, dismissIndex).some(row => row.args[3] === "'dumpsys' 'window' 'policy'"));

  update({ awake: true, locked: true, androidSecure: true });
  const beforeSecure = calls().length;
  const secureLaunch = JSON.parse(blocked('SCREEN_LOCKED_SECURE', 'launch', 's21', ...app).stdout).details;
  assert.equal(secureLaunch.screenReadiness.after.secure, true);
  assert.deepEqual(secureLaunch.screenReadiness.actions, []);
  const secureShot = path.join(dir, 'secure-no-capture.png');
  blocked('SCREEN_LOCKED_SECURE', 'screenshot', 's21', '--out', secureShot);
  assert.equal(fs.existsSync(secureShot), false);
  assert.ok(!calls().slice(beforeSecure).some(row => [isAndroidStart, androidCapture, dismissKeyguard, wakeKey].some(test => test(row))));

  update({ androidSecure: false, lockSecurityUnknown: true });
  const beforeUnknownLock = calls().length;
  blocked('SCREEN_LOCK_UNVERIFIED', 'launch', 's21', ...app);
  assert.ok(!calls().slice(beforeUnknownLock).some(row => dismissKeyguard(row) || isAndroidStart(row)));

  update({ androidKeyguardUser: 10, lockSecurityUnknown: false });
  const beforeOtherUser = calls().length;
  blocked('SCREEN_LOCKED', 'launch', 's21', ...app);
  assert.ok(!calls().slice(beforeOtherUser).some(row => dismissKeyguard(row) || isAndroidStart(row)));

  update({ androidKeyguardUser: 0, dismissNoEffect: true });
  const stuckKeyguard = JSON.parse(blocked('SCREEN_LOCKED', 'launch', 's21', ...app).stdout).details;
  assert.deepEqual(stuckKeyguard.screenReadiness.actions, ['dismiss-keyguard']);
  assert.equal(stuckKeyguard.screenReadiness.after.locked, true);

  update({ awake: false, locked: false, dismissNoEffect: false, wakeNoEffect: true });
  const beforeNoWake = calls().length;
  const noWake = JSON.parse(blocked('SCREEN_OFF', 'launch', 's21', ...app).stdout).details;
  assert.deepEqual(noWake.screenReadiness.actions, ['KEYCODE_WAKEUP']);
  assert.equal(noWake.screenReadiness.after.screen, 'off-or-dozing');
  assert.ok(!calls().slice(beforeNoWake).some(isAndroidStart));

  update({ awake: true, wakeNoEffect: false, screenSleepsOnLaunch: true, nullFocus: true, androidForegroundUnknown: true });
  const beforeSleepAfterStart = calls().length;
  const screenOff = JSON.parse(blockedAfterForegroundWait('SCREEN_OFF', 'launch', 's21', ...app).stdout).details;
  assert.equal(screenOff.screenAfterLaunch.screen, 'off-or-dozing');
  assert.deepEqual(screenOff.focus, { mCurrentFocus: null, mFocusedApp: null, topResumedActivity: null });
  assert.deepEqual(screenOff.screenshot, { status: 'UNVERIFIED', reason: 'SCREEN_OFF' });
  assert.ok(calls().slice(beforeSleepAfterStart).some(isAndroidStart));
  assert.ok(!calls().slice(beforeSleepAfterStart).some(row => wakeKey(row) || androidCapture(row)));
  update({ awake: true, screenSleepsOnLaunch: false, nullFocus: false, androidForegroundUnknown: false });

  const current = (owner, user = 0) => `mCurrentFocus=Window{f00 u${user} ${owner}/.FixtureActivity}`;
  const resumed = owner => `ResumedActivity: ActivityRecord{f01 u0 ${owner}/.FixtureActivity t1}`;
  const focusApp = `mFocusedApp=ActivityRecord{f02 u0 ${bundle}/.FixtureActivity t1}`;
  const display = (id, focus) => `  Display: mDisplayId=${id}\n    ${focus}\n`;
  assert.equal(androidForeground(display(0, current(bundle + ':push'))
    + display(2, current('com.example.foreign', 10)), resumed(bundle), bundle), true);
  assert.equal(androidForeground(display(0, current(bundle)) + 'mTopFocusedDisplayId=2', resumed(bundle), bundle), 'UNVERIFIED');
  assert.equal(androidForeground(display(0, 'mCurrentFocus=null\n' + focusApp),
    'Display #0 (activities from top to bottom):\n' + resumed(bundle)
    + '\nDisplay #2 (activities from top to bottom):\n' + resumed('com.example.foreign'), bundle), true);
  assert.equal(androidForeground('mCurrentFocus=null', resumed(bundle), bundle), true);
  assert.equal(androidForeground(current('com.example.foreign') + '\n' + focusApp, resumed(bundle), bundle), false);
  assert.equal(androidForeground('mCurrentFocus=Window{f00 u0 NotificationShade}\n' + focusApp, resumed(bundle), bundle), 'UNVERIFIED');
  assert.equal(androidForeground('mCurrentFocus=Window{f00 u0 Splash Screen ' + bundle + '}', resumed(bundle), bundle), true);
  const foreignOwner = 'com.example.foreign';
  const actualMain = `mCurrentFocus=Window{f00 u0 ${bundle}:main/com.vendor.different.MainActivity}`;
  const launchFocus = (window, activity) => androidLaunchFocus(window, activity, bundle);
  const alias = launchFocus(actualMain, resumed(foreignOwner));
  assert.equal(alias.foreground, true);
  assert.equal(alias.focus.mCurrentFocus.activity, 'com.vendor.different.MainActivity');
  assert.equal(alias.focus.mCurrentFocus.packageName, bundle);
  assert.equal(launchFocus(`mCurrentFocus=null\n${focusApp}`, resumed(foreignOwner)).foreground, true);
  assert.equal(launchFocus('mCurrentFocus=null\nmFocusedApp=null', resumed(bundle)).foreground, true);
  assert.equal(launchFocus('mCurrentFocus=null\nmFocusedApp=null', resumed(bundle).replace('ResumedActivity:', 'TopResumedActivity=')).foreground, true);
  assert.equal(launchFocus(current(foreignOwner) + '\n' + focusApp, resumed(bundle)).foreground, false);
  assert.equal(launchFocus(current(bundle, 10), resumed(bundle)).foreground, false);
  assert.equal(launchFocus('mCurrentFocus=Window{f00 u0 NotificationShade}\n' + focusApp, resumed(bundle)).foreground, 'UNVERIFIED');
  assert.equal(launchFocus(display(2, 'mCurrentFocus=null'), resumed(bundle)).foreground, 'UNVERIFIED');
  assert.equal(launchFocus(display(0, actualMain) + 'mTopFocusedDisplayId=2', resumed(bundle)).foreground, 'UNVERIFIED');
  assert.equal(launchFocus(undefined, resumed(bundle)).foreground, 'UNVERIFIED');
  const windowList = androidDumps.windowHistory + androidDumps.permissionWindowList;
  const controller = 'com.google.android.permissioncontroller';
  const permissionActivity = 'com.android.permissioncontroller.permission.ui.GrantPermissionsActivity';
  const realShape = launchFocus(windowList + '\n' + androidDumps.permissionDisplays, androidDumps.activities);
  assert.equal(realShape.foreground, false);
  assert.equal(realShape.focus.topFocusedDisplayId, 0);
  assert.equal(realShape.focus.mCurrentFocus.packageName, controller);
  assert.equal(realShape.focus.mCurrentFocus.activity, permissionActivity);
  assert.equal(realShape.focus.mFocusedApp.packageName, bundle);
  assert.equal(realShape.focus.topResumedActivity.packageName, bundle);
  const noTopDisplay = launchFocus(androidDumps.normalDisplays, androidDumps.activities.replace(
    /  ResumedActivity: .*$/, '  ResumedActivity: ActivityRecord{b02 u10 com.example.other/.OtherActivity t8}'));
  assert.equal(noTopDisplay.foreground, true);
  assert.equal(noTopDisplay.focus.topResumedActivity.field, 'Resumed');
  assert.equal(launchFocus(windowList, androidDumps.activities).foreground, 'UNVERIFIED');
  const namedLookalike = launchFocus('mCurrentFocus=Window{a01 u0 com.example.foreign/.GrantPermissionsActivity}', '');
  assert.equal(namedLookalike.focus.mCurrentFocus.dialog, undefined);
  const dispatchBefore = calls().length;
  assert.equal(pass('launch', 's21', ...app).foreground, true);
  const dispatch = calls().slice(dispatchBefore);
  const resolverIndex = dispatch.findIndex(row => row.args[3]?.includes("'resolve-activity'"));
  assert.ok(resolverIndex >= 0 && resolverIndex < dispatch.findIndex(isAndroidStart));
  assert.match(dispatch.find(isAndroidStart).args[3], /'-n' 'com[.]example[.]device[.]fixture\/[.]FixtureActivity'$/);
  assert.doesNotMatch(dispatch.find(isAndroidStart).args[3], /'-p'/);

  const taskFront = 'Warning: Activity not started, its current task has been brought to the front';
  update({ androidLaunch: { stdout: 'Status: ok\nLaunchState: UNKNOWN (0)' } });
  assert.equal(pass('launch', 's21', ...app).foreground, true);
  update({ androidLaunch: { stderr: taskFront } });
  assert.equal(pass('launch', 's21', ...app).foreground, true);
  update({ androidLaunch: {} });
  assert.equal(JSON.parse(blocked('LAUNCH_UNVERIFIED', 'launch', 's21', ...app).stdout).details.foreground, true);
  update({ androidLaunch: { stdout: taskFront + '\nStatus: ok\nLaunchState: UNKNOWN (0)' } });
  assert.equal(pass('launch', 's21', ...app).foreground, true);
  const isScreencap = row => row.tool === 'adb' && row.args.slice(2).join(' ') === 'exec-out screencap -p';
  const isUiDump = row => row.tool === 'adb' && row.args[4] === 'uiautomator dump /dev/tty';
  const isInput = row => row.tool === 'adb' && row.args[3]?.startsWith("'input'");
  const retryStart = calls().length;
  update({ focusSequence: ['splash-gap', 'main'] });
  assert.equal(pass('launch', 's21', ...app).foreground, true);
  const retryTrace = calls().slice(retryStart);
  assert.equal(retryTrace.filter(isAndroidStart).length, 1);
  assert.equal(retryTrace.filter(isAndroidForeground).length, 2);
  assert.ok(!retryTrace.some(isScreencap) && !retryTrace.some(isUiDump));

  function assertFailureShot(got, where = dir) {
    const details = JSON.parse(got.stdout).details;
    assert.equal(fs.realpathSync(path.dirname(details.screenshot.out)), fs.realpathSync(where));
    assert.equal(fs.statSync(details.screenshot.out).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(details.screenshot.out).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(got.stderr.includes(details.screenshot.out));
    return details;
  }
  update({ androidForegroundUser: 10, androidForegroundReadsLeft: 1 });
  const crossUserLaunch = fastForegroundCommand('launch', 's21', ...app);
  assert.notEqual(crossUserLaunch.status, 0, crossUserLaunch.stdout);
  const differentUser = JSON.parse(crossUserLaunch.stdout).details;
  assert.equal(differentUser.foreground, false);
  assert.equal(differentUser.focus.topResumedActivity.user, 10);
  assert.ok(differentUser.attempts > 1);
  update({ androidForegroundUser: 0, androidForegroundReadsLeft: undefined, androidForegroundUnknown: true, nullFocus: true });
  const unknownFocus = assertFailureShot(blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'launch', 's21', ...app));
  assert.equal(unknownFocus.foreground, 'UNVERIFIED');
  assert.ok(unknownFocus.attempts > 1);
  assert.deepEqual(unknownFocus.focus, { mCurrentFocus: null, mFocusedApp: null, topResumedActivity: null });

  const permissionStart = calls().length;
  update({ launchWindow: windowList, launchWindowDisplays: androidDumps.permissionDisplays,
    launchActivities: androidDumps.activities, permissionXml: androidDumps.permissionXml });
  const permission = assertFailureShot(blocked('SYSTEM_DIALOG', 'launch', 's21', ...app));
  assert.equal(permission.foreground, false);
  assert.equal(permission.foregroundReadback, undefined);
  assert.equal(permission.attempts, 1);
  assert.deepEqual(permission.systemDialog, { marker: 'RUNTIME_PERMISSION', packageName: controller,
    activity: permissionActivity, window: { id: 'a01', title: `${controller}/${permissionActivity}` },
    text: 'Allow Device Fixture to access your contacts?' });
  assert.doesNotMatch(JSON.stringify(permission), /fixture private UI text|<hierarchy/);
  const permissionCommands = calls().slice(permissionStart);
  assert.ok(permissionCommands.some(row => row.args[3] === "'dumpsys' 'window' 'displays'"));
  assert.equal(permissionCommands.filter(isUiDump).length, 1);

  update({ permissionXml: androidDumps.permissionXml
    .replace('<node package="' + controller + '" class="android.widget.Button"', '<node package="' + bundle + '" class="android.widget.Button"') });
  const mixedHierarchy = assertFailureShot(blocked('SYSTEM_DIALOG', 'launch', 's21', ...app));
  assert.equal(mixedHierarchy.systemDialog.text, undefined);
  assert.equal(mixedHierarchy.systemDialog.packageName, controller);

  update({ permissionXml: androidDumps.permissionXml, postInstallNextWindow: actualMain });
  const permissionMoved = assertFailureShot(blocked('SYSTEM_DIALOG', 'launch', 's21', ...app));
  assert.equal(permissionMoved.systemDialog.text, undefined);

  const activityFallbackStart = calls().length;
  update({ launchWindow: 'mTopFocusedDisplayId=0\nmCurrentFocus=null\n' + focusApp, launchWindowDisplays: null,
    launchActivities: 'Display #0 (activities from top to bottom):\n    topResumedActivity=ActivityRecord{a01 u0 ' +
      'com.android.permissioncontroller/.permission.ui.GrantPermissionsActivity t7}', postInstallNextWindow: null });
  const activityDialog = assertFailureShot(blocked('SYSTEM_DIALOG', 'launch', 's21', ...app));
  assert.equal(activityDialog.foreground, false);
  assert.equal(activityDialog.systemDialog.packageName, 'com.android.permissioncontroller');
  assert.equal(activityDialog.systemDialog.activity, '.permission.ui.GrantPermissionsActivity');
  assert.ok(!calls().slice(activityFallbackStart).some(isUiDump));

  update({ launchWindow: 'mCurrentFocus=Window{a01 u0 NotificationShade}\n' + focusApp +
    '\n  Window #0 Window{a01 u0 NotificationShade}:\n    mOwnerUid=1000 showForAllUsers=false package=com.android.systemui appop=NONE',
  launchActivities: androidDumps.activities });
  const shade = assertFailureShot(blocked('SYSTEM_DIALOG', 'launch', 's21', ...app));
  assert.equal(shade.systemDialog.marker, 'NOTIFICATION_SHADE');
  assert.equal(shade.systemDialog.packageName, 'com.android.systemui');
  assert.ok(!calls().slice(permissionStart).some(isInput));

  update({ launchWindow: androidDumps.windowHistory + androidDumps.normalDisplays +
    '\nWINDOW MANAGER WINDOWS (dumpsys window windows)\n  mTopFocusedDisplayId=0',
  launchActivities: androidDumps.activities, launchWindowDisplays: null, permissionXml: null });
  const sourceShapeSuccess = pass('launch', 's21', ...app);
  assert.equal(sourceShapeSuccess.foreground, true);
  assert.deepEqual(sourceShapeSuccess.pids, [330]);

  update({ launchWindow: 'Permission Denial: cannot dump WindowManager',
    launchActivities: 'Permission Denial: cannot dump ActivityTaskManager',
    androidLaunch: { stdout: 'Error: activity start denied', code: 1 } });
  const deniedDump = JSON.parse(blocked('COMMAND_FAILED', 'launch', 's21', ...app).stdout).details;
  assert.deepEqual(deniedDump.focus, { mCurrentFocus: null, mFocusedApp: null, topResumedActivity: null });
  assert.deepEqual(deniedDump.foregroundReadback, {
    window: { status: 'COMMAND_FAILED', exitCode: 0 }, activity: { status: 'COMMAND_FAILED', exitCode: 0 },
  });
  update({ androidLaunch: { stdout: 'Status: ok' } });

  const systemStart = calls().length;
  const receiptDir = fs.mkdtempSync(path.join(dir, 'launch-receipts-'));
  const consolePath = path.join(receiptDir, 'console.txt');
  update({ launchWindow: 'mCurrentFocus=Window{fb u0 App updated}\n' + focusApp +
    '\n  Window #7 Window{fb u0 App updated}:\n    mOwnerUid=1000 showForAllUsers=false package=android appop=NONE',
  launchActivities: resumed(bundle) });
  const updated = blocked('SYSTEM_DIALOG', 'launch', 's21', ...app, '--out', consolePath);
  const updatedDetails = assertFailureShot(updated, receiptDir);
  assert.equal(updatedDetails.foreground, false);
  assert.equal(updatedDetails.systemDialog.marker, 'APP_UPDATED');
  assert.deepEqual(updatedDetails.systemDialog.window, { id: 'fb', title: 'App updated' });
  assert.equal(updatedDetails.focus.mFocusedApp.packageName, bundle);
  assert.equal(updatedDetails.focus.topResumedActivity.activity, '.FixtureActivity');
  assert.match(updated.stderr, /mCurrentFocus=android: App updated.*mFocusedApp=.*topResumedActivity=/);
  assert.match(fs.readFileSync(consolePath, 'utf8'), /Status: ok/);
  assert.ok(!calls().slice(systemStart).some(isUiDump));

  update({ androidLaunch: { stdout: 'Error: activity start denied', code: 1 } });
  const deniedByDialog = assertFailureShot(blocked('SYSTEM_DIALOG', 'launch', 's21', ...app));
  assert.equal(deniedByDialog.launchStatus, 'COMMAND_FAILED');
  assert.equal(deniedByDialog.exitCode, 1);
  update({ androidLaunch: { stdout: 'Status: ok' } });

  update({ launchWindow: current('com.android.vending') + '\n' + focusApp,
    postInstallTitle: 'Blocked by Play Protect', postInstallUiOwner: 'com.android.vending' });
  const protect = blocked('SYSTEM_DIALOG', 'launch', 's21', ...app);
  const protectDetails = assertFailureShot(protect);
  assert.equal(protectDetails.systemDialog.marker, 'PLAY_PROTECT');
  assert.equal(protectDetails.systemDialog.packageName, 'com.android.vending');
  assert.doesNotMatch(protect.stdout + protect.stderr, /fixture private UI text/);
  assert.ok(calls().slice(systemStart).some(isUiDump));

  update({ launchWindow: current('com.android.systemui') + '\n' + focusApp,
    postInstallUiOwner: bundle, captureFailure: true });
  const unrelated = blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'launch', 's21', ...app);
  const unrelatedDetails = JSON.parse(unrelated.stdout).details;
  assert.deepEqual(unrelatedDetails.screenshot, { status: 'UNVERIFIED', reason: 'COMMAND_FAILED' });
  assert.equal(unrelatedDetails.focus.mCurrentFocus.packageName, 'com.android.systemui');
  assert.equal(unrelatedDetails.systemDialog, undefined);

  update({ postInstallUiOwner: 'com.android.systemui', postInstallNextWindow: actualMain, captureFailure: false });
  const changed = assertFailureShot(blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'launch', 's21', ...app));
  assert.equal(changed.systemDialog, undefined);
  assert.ok(!calls().slice(systemStart).some(isInput));

  update({ launchWindow: null, launchActivities: null, postInstallTitle: null, postInstallUiOwner: null, postInstallNextWindow: null });

  update({ androidForegroundUnknown: false, nullFocus: false, background: true });
  for (const [stdout, stderr, code] of [
    ['Error: Activity not started, unable to resolve Intent', '', 0],
    ['', 'Error type 3\nError: Activity class does not exist', 0],
    ['Status: ok', 'java.lang.SecurityException: Permission Denial', 0],
    ['', '', 17],
  ]) {
    const traceStart = calls().length;
    update({ androidLaunch: { stdout, stderr, code } });
    const { details } = JSON.parse(blocked('COMMAND_FAILED', 'launch', 's21', ...app).stdout);
    assert.match(details.command, /adb shell am start -W --user 0/);
    assert.match(details.command, /-n com[.]example[.]device[.]fixture\/[.]FixtureActivity/);
    assert.equal(details.exitCode, code);
    assert.equal(details.stdoutTail, stdout);
    assert.equal(details.stderrTail, stderr);
    assert.equal(details.foreground, false);
    assert.ok(calls().slice(traceStart).some(isAndroidForeground));
  }
  const privateArg = 'opaque-fixture-argument';
  update({ androidLaunch: { stdout: 'x'.repeat(5000) + '\nError: ' + privateArg, stderr: 'password=FAKE_VALUE', code: 9 },
    androidForegroundError: true });
  const privateFailure = blocked('COMMAND_FAILED', 'launch', 's21', ...app, '--arg', privateArg);
  const privateDetails = JSON.parse(privateFailure.stdout).details;
  assert.equal(privateDetails.foreground, false);
  assert.equal(privateDetails.foregroundReadback.activity.exitCode, 1);
  assert.ok(privateDetails.stdoutTail.length <= 2048);
  assert.match(privateDetails.stderrTail, /MASKED|REDACTED/i);
  assert.doesNotMatch(privateFailure.stdout + privateFailure.stderr, /opaque-fixture-argument|FAKE_VALUE/);

  update({ androidForegroundError: false, androidLaunch: null,
    androidResolve: 'priority=0\ncom.example.other/.OtherActivity' });
  const badResolve = calls().length;
  const unresolved = JSON.parse(blocked('LAUNCHER_UNRESOLVED', 'launch', 's21', ...app).stdout).details;
  assert.match(unresolved.command, /cmd package resolve-activity/);
  assert.equal(unresolved.foreground, false);
  assert.ok(!calls().slice(badResolve).some(row => isAndroidStart(row) || isScreencap(row)));
  update({ androidResolve: null, androidPresent: false, androidWorkProfile: true });
  const profileStart = calls().length;
  const profile = JSON.parse(blocked('APP_WRONG_PROFILE', 'launch', 's21', ...app).stdout).details;
  assert.deepEqual(profile.installedUsers, [10]);
  assert.ok(!calls().slice(profileStart).some(isAndroidStart));
  update({ androidPresent: true, androidWorkProfile: false, background: false });
  update({ androidLaunch: { stdout: 'Status: ok' }, androidPID: 0 });
  assert.equal(assertFailureShot(blocked('LAUNCH_UNVERIFIED', 'launch', 's21', ...app)).foreground, true);
  update({ androidLaunch: null, androidPID: 330 });
  const log = path.join(dir, 'android.log');
  assert.equal(pass('logs', 's21', ...app, '--out', log).pid, 330);
  assert.match(fs.readFileSync(log, 'utf8'), /fixture app logcat/);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /FAKE_VALUE/);
  assert.deepEqual(pass('terminate', 's21', ...app).pids, []);

  // App ownership is project-wide, but both Android resolution and dispatch are pinned to user 0 and this bundle.
  const controlUrl = 'fixture://control/props?count=3&label=first%20frame';
  const ownedUrlArgs = [...app, '--url', controlUrl];
  register('s21', project, '2.0/2', 'earlier-task', { urlSchemes: ['unhandled'] });
  const beforeRouteRefusals = calls().length;
  blocked('URL_SCHEME_UNVERIFIED', 'open-url', 's21', ...app, '--url', 'unhandled://control/ping');
  blocked('PROTECTED_APP', 'open-url', 's21', ...ownedUrlArgs, '--approved-card', 'C-fixture-unrelated');
  update({ androidUrlResolve: 'com.example.unrelated/.UrlRouterActivity' });
  blocked('URL_SCHEME_UNVERIFIED', 'open-url', 's21', ...ownedUrlArgs);
  update({ androidUrlResolve: bundle + '/.UrlRouterActivity\n' + bundle + '/.AnotherActivity' });
  blocked('URL_SCHEME_UNVERIFIED', 'open-url', 's21', ...ownedUrlArgs);
  assert.ok(!calls().slice(beforeRouteRefusals).some(isAndroidStart));
  update({ androidUrlResolve: undefined, focusSequence: ['starting-window', 'splash', 'route'] });
  const beforeOwnedOpen = calls().length;
  const ownedOpen = pass('open-url', 's21', ...ownedUrlArgs);
  assert.equal(ownedOpen.foreground, true);
  assert.deepEqual(ownedOpen.pids, [330]);
  const routed = calls().slice(beforeOwnedOpen);
  assert.deepEqual(routed.filter(isAndroidStart).map(row => row.args.at(-1)), [
    `'am' 'start' '-W' '--user' '0' '-a' 'android.intent.action.VIEW' '-d' '${controlUrl}' '-p' '${bundle}' '-n' '${bundle}/.UrlRouterActivity'`,
  ]);
  assert.equal(routed.filter(isAndroidForeground).length, 5);

  update({ androidLaunch: { stdout: 'Status: ok', stderr: `Error type 3: ${controlUrl}` } });
  const refusedDispatch = blocked('LAUNCH_UNVERIFIED', 'open-url', 's21', ...ownedUrlArgs);
  assert.ok(!refusedDispatch.stdout.includes(controlUrl) && !refusedDispatch.stderr.includes(controlUrl));
  update({ androidLaunch: null });

  const beforeForeignOpen = calls().length;
  update({ launchWindow: 'mCurrentFocus=Window{f00 u0 com.example.unrelated/.OtherActivity}' });
  const foreignOwned = blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'open-url', 's21', ...ownedUrlArgs);
  assert.equal(JSON.parse(foreignOwned.stdout).details.focus.mCurrentFocus.packageName, 'com.example.unrelated');
  assert.ok(!calls().slice(beforeForeignOpen).some(isScreencap));
  update({ launchWindow: null });

  const plan = path.join(dir, 'plan.json');
  register('s21', 'another-project', '2.0/2');
  blocked('WRONG_OWNER', 'open-url', 's21', ...ownedUrlArgs);
  fs.writeFileSync(plan, JSON.stringify([['install', ...packageArgs()], ['launch', ...app],
    ['screenshot', '--out', path.join(dir, 'cancelled.png')]]));
  const before = calls().length;
  const cancelled = blocked('WRONG_OWNER', 'run', 's21', '--plan', plan);
  assert.equal(JSON.parse(cancelled.stdout).details.cancelled, 2);
  assert.equal(calls().length, before);
  assert.equal(fs.existsSync(path.join(dir, 'cancelled.png')), false);

  lease('iphone8');
  register('iphone8');
  assert.equal(pass('info', 'iphone8').observed, '16.7.10');
  const legacyImage = path.join(dir, 'legacy.png');
  update({ legacyBlack: true });
  const woken = pass('wake', 'iphone8', ...app, '--out', legacyImage);
  assert.equal(woken.capture.image, 'visible');
  assert.equal(woken.locked, 'UNVERIFIED');
  assert.ok(calls().some(row => row.tool === 'pymobiledevice3' && row.args[2] === 'launch'));
  assert.ok(calls().some(row => row.tool === 'xcrun' && row.args[3] === 'launch' && row.args.includes('FAKEIOS8')));
  assert.equal(pass('volume', 'iphone8').value, 'UNVERIFIED');
  assert.match(blocked('NEEDS_HUMAN', 'volume', 'iphone8', '--set', '0').stderr, /^needs human: /);
  const stderr = path.join(dir, 'legacy-stderr.log');
  assert.equal(pass('launch', 'iphone8', ...app, '--env', 'PCM_MODE=zero', '--arg', 'two words', '--out', stderr).pids[0], 120);
  assert.match(fs.readFileSync(stderr, 'utf8'), /legacy stderr receipt/);
  fs.appendFileSync(stderr, '\noutputVolume=0.25\n');
  assert.equal(pass('volume', 'iphone8', '--app-receipt', stderr).value, 0.25);
  pass('logs', 'iphone8', ...app, '--out', path.join(dir, 'legacy-syslog.log'));
  const packageDir = path.join(dir, 'fixture.app');
  fs.mkdirSync(packageDir);
  const plist = '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>' +
    bundle + '</string><key>CFBundleDisplayName</key><string>' + label +
    '</string><key>CFBundleShortVersionString</key><string>2.0</string><key>CFBundleVersion</key><string>2</string></dict></plist>';
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), plist);
  const sha256 = value => createHash('sha256').update(value).digest('hex');
  const appPin = sha256(JSON.stringify([['Info.plist', 'file', sha256(plist)]]));
  const iosInstall = pass('install', 'iphone8', ...app, '--artifact', packageDir, '--sha256', appPin,
    '--signer', sha256('fake-cert'));
  assert.equal(iosInstall.version, '2.0/2');
  const legacyState = pass('safe-state', 'iphone8');
  assert.equal(legacyState.comparison.volume.status, 'UNVERIFIED');
  update({ legacyVersion: '-/-', legacyPID: 120 });
  blocked('APP_GUARD_REFUSED', 'terminate', 'iphone8', ...app);
  register('iphone8', project, 'unknown');
  assert.equal(pass('terminate', 'iphone8', ...app).stopped, true);
  assert.equal(pass('launch', 'iphone8', ...app).installedVersion, '-/-');
  blocked('PREFLIGHT_FAILED', 'preflight', 'iphone8', ...app);
  update({ legacyVersion: '2.0/-' });
  blocked('APP_GUARD_REFUSED', 'launch', 'iphone8', ...app);
  register('iphone8', project, '2.0/-');
  assert.equal(pass('terminate', 'iphone8', ...app).stopped, true);

  lease('iphone11');
  const beforeOwnedIos = calls().length;
  const isCoreLaunch = row => row.tool === 'xcrun' && row.args[3] === 'launch';
  blocked('OWNER_UNVERIFIED', 'open-url', 'iphone11', ...ownedUrlArgs);
  register('iphone11');
  blocked('URL_SCHEME_UNVERIFIED', 'open-url', 'iphone11', ...ownedUrlArgs);
  for (const url of ['intent://control/#Intent;package=com.example.unrelated;end', 'fixture://control/with space',
    'fixture:', 'fixture://operator@example.test/control', 'file:///etc/fixture']) {
    blocked('USAGE', 'open-url', 'iphone11', ...app, '--url', url);
  }
  assert.ok(!calls().slice(beforeOwnedIos).some(isCoreLaunch));
  update({ iosURLTypes: [{ CFBundleURLSchemes: ['Fixture'] }] });
  const declaredIos = pass('open-url', 'iphone11', ...ownedUrlArgs);
  assert.deepEqual(declaredIos.pids, [200]);
  assert.equal(declaredIos.foreground, 'UNVERIFIED');
  const declaredLaunch = calls().slice(beforeOwnedIos).filter(isCoreLaunch);
  assert.equal(declaredLaunch.length, 1);
  assert.deepEqual(declaredLaunch[0].args.slice(-4), ['--activate', '--payload-url', controlUrl, bundle]);
  const schemeClaim = spawnSync(res, ['device-app', 'claim', '--device', 'iphone11', ...context, ...app,
    '--version', '1.0/1', '--url-scheme', 'Fixture-Alt'], { env, encoding: 'utf8' });
  assert.equal(schemeClaim.status, 0, schemeClaim.stderr);
  const beforeRegisteredIos = calls().length;
  const registeredUrl = 'fixture-alt:background';
  assert.equal(pass('open-url', 'iphone11', ...app, '--url', registeredUrl).bundle, bundle);
  const registeredDispatch = calls().slice(beforeRegisteredIos);
  assert.ok(!registeredDispatch.some(row => row.tool === 'pymobiledevice3' && row.args[1] === 'query'));
  assert.deepEqual(registeredDispatch.find(isCoreLaunch).args.slice(-3), ['--payload-url', registeredUrl, bundle]);
  update({ dropUrlPid: true });
  blocked('LAUNCH_UNVERIFIED', 'open-url', 'iphone11', ...app, '--url', registeredUrl);
  update({ iosURLTypes: undefined, dropUrlPid: undefined });
  register('iphone11');
  assert.equal(pass('preflight', 'iphone11', ...app, '--thermal').thermal.state, 0);
  update({ thermal: 'Serious' });
  blocked('THERMAL_GATE', 'preflight', 'iphone11', ...app, '--thermal');
  assert.equal(pass('ensure-unlocked', 'iphone11').locked, false);
  update({ iOSMode: 'verify' });
  blocked('VERIFY_APP', 'verify-developer', 'iphone11', ...app);
  const trusted = blocked('NEEDS_HUMAN', 'verify-developer', 'iphone11', ...app, '--manual');
  assert.match(trusted.stderr, /ppq\.apple\.com/);
  assert.equal(JSON.parse(trusted.stdout).details.observed, 'VERIFY_APP');
  update({ iOSMode: 'generic' });
  blocked('COREDEVICE_10002', 'launch', 'iphone11', ...app);
  update({ iOSMode: 'contention', dropRead: true });
  const iosBefore = calls().length;
  pass('launch', 'iphone11', ...app, '--env', 'FIXTURE=typed', '--arg', '--run', '--out', path.join(dir, 'core-stderr.log'));
  const retried = calls().slice(iosBefore);
  const coreLaunches = retried.filter(row => row.tool === 'xcrun' && row.args[3] === 'launch');
  assert.equal(coreLaunches.length, 2);
  assert.ok(coreLaunches[1].at - coreLaunches[0].at >= 2400);
  assert.equal(retried.filter(row => row.args[3] === 'apps').length, 2);
  const wdaFile = path.join(dir, 'wda-state.json');
  update({ airplane: false, wifi: true, bluetooth: false });
  const wda = pass('safe-state', 'iphone11', '--preset', 'webview-silent', '--wda-bundle', bundle,
    '--wda-name', label, '--wda-session', 'FWDA', '--receipt', wdaFile);
  assert.deepEqual(wda.changed, ['airplane', 'wifi', 'bluetooth']);
  assert.equal(wda.comparison.volume.status, 'VERIFIED');
  assert.deepEqual(pass('terminate', 'iphone11', ...app).pids, []);
  const observation = path.join(dir, 'observed.json');
  const info = pass('info', 'iphone11');
  assert.equal(info.profile.host, 'main-mini');
  fs.writeFileSync(observation, JSON.stringify({ device: 'iphone11', project, task, leaseStart: info.leaseStart,
    observedAt: new Date().toISOString(), source: 'approved-wda', fields: { airplane: true, wifi: false, bluetooth: true, volume: 0 } }));
  const finalState = path.join(dir, 'final-state.json');
  assert.equal(pass('safe-state', 'iphone11', '--preset', 'webview-silent', '--observe', observation,
    '--receipt', finalState).comparison.volume.status, 'VERIFIED');
  const released = pass('hand-back', 'iphone11', ...app, '--state-receipt', finalState, '--receipt', path.join(dir, 'returned.json'));
  assert.equal(released.lease, 'free');
  blocked('LEASE_REQUIRED', 'info', 'iphone11');

  const accountBundle = 'com.ss.iphone.ugc.TrillInhouse1', accountName = 'TikTok';
  env.FIXTURE_BUNDLE = accountBundle;
  env.FIXTURE_NAME = accountName;
  const account = ['--bundle', accountBundle, '--name', accountName];
  const approval = id => ['--approved-card', id];
  const approved = [...account, ...approval('C-fixture-approved')];
  const readOnlyUrl = 'fixture://view/test-page';
  fs.mkdirSync(path.join(dir, 'board'));
  const cards = path.join(dir, 'board', 'cards.ndjson');
  const card = (id, event, cardProject = project, extra = {}) =>
    ({ id, event, project: cardProject, at: new Date().toISOString(), ...extra });
  const appendCards = (...rows) => fs.appendFileSync(cards, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const addCard = (id, scope, answerScope) => appendCards(card(id, 'asked', project, scope),
    card(id, 'answered', project, answerScope));
  const iosScope = { devices: ['iphone8', 'iphone11'], deviceTestPackage: accountBundle, deviceTestReadOnlyUrl: readOnlyUrl };
  appendCards(
    card('C-fixture-open', 'asked'),
    card('C-fixture-other', 'asked', 'another-project'),
    card('C-fixture-other', 'answered', 'another-project'),
    card('C-fixture-withdrawn', 'asked'),
    card('C-fixture-withdrawn', 'answered'),
    card('C-fixture-withdrawn', 'withdrawn'),
    card('C-fixture-approved', 'asked', project, iosScope),
    card('C-fixture-approved', 'answered'));
  update({ legacyVersion: '-/-' });
  register('iphone8', project, 'unknown');
  blocked('FAILED', 'terminate', 'iphone8', ...approved);
  blocked('LEASE_REQUIRED', 'launch', 'iphone11', ...approved);
  lease('iphone11');
  register('iphone11');
  register('iphone8', project, '2.0/2');
  const beforeRefusals = calls().length;
  blocked('PROTECTED_APP', 'preflight', 'iphone8', ...account, '--wake');
  blocked('PROTECTED_APP', 'wake', 'iphone8', ...account);
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...account);
  const accountLog = path.join(dir, 'account.log');
  const accountShot = path.join(dir, 'account.png');
  blocked('PROTECTED_APP', 'logs', 'iphone8', ...account, '--out', accountLog);
  blocked('PROTECTED_APP', 'screenshot', 'iphone8', ...account, '--out', accountShot);
  blocked('PROTECTED_APP', 'open-url', 'iphone11', ...account, '--url', readOnlyUrl);
  for (const id of ['open', 'other', 'missing', 'withdrawn']) {
    blocked('PROTECTED_APP', 'launch', 'iphone11', ...account, ...approval('C-fixture-' + id));
  }
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...approved, '--arg', 'unexpected');
  blocked('PROTECTED_APP', 'open-url', 'iphone11', ...approved, '--url', 'fixture://view/other-page');
  blocked('PROTECTED_APP', 'terminate', 'iphone11', ...account);
  register('iphone11', 'another-project');
  blocked('WRONG_OWNER', 'launch', 'iphone11', ...approved);
  register('iphone11', project, '1.0/1', 'another-task');
  blocked('OWNER_UNVERIFIED', 'launch', 'iphone11', ...approved);
  register('iphone11');
  assert.equal(calls().length, beforeRefusals);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8'), /approved-card=/);

  assert.equal(pass('preflight', 'iphone11', ...account).ownership.version, '1.0/1');
  update({ legacyUnlocked: true, legacyBlack: false, legacyVersion: '1.0/1' });
  register('iphone8');
  assert.equal(pass('preflight', 'iphone8', ...account).ownership.version, '1.0/1');
  assert.equal(pass('preflight', 'iphone8', ...approved, '--wake').screen.capture.image, 'visible');
  assert.equal(pass('launch', 'iphone11', ...approved).bundle, accountBundle);
  assert.equal(pass('open-url', 'iphone11', ...approved, '--url', readOnlyUrl).bundle, accountBundle);
  assert.ok(calls().some(row => row.tool === 'xcrun' && row.args.includes('--payload-url')
    && row.args.includes(readOnlyUrl) && row.args.includes(accountBundle)));
  assert.equal(pass('screenshot', 'iphone8', ...approved, '--out', accountShot).image, 'visible');
  assert.equal(pass('logs', 'iphone8', ...approved, '--out', accountLog).pid, 120);
  pass('terminate', 'iphone11', ...approved);
  const journal = fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8').split('\n')
    .filter(line => line.includes('\tdevice-action\t'));
  assert.deepEqual(journal.map(line => line.match(/action=([\w-]+)/)[1]), ['wake', 'launch', 'open-url', 'screenshot', 'logs', 'terminate']);
  assert.ok(journal.every(line => line.includes('approved-card=C-fixture-approved')));

  const accountPlist = plist.replace(bundle, accountBundle).replace(label, accountName);
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), accountPlist);
  const plistPin = plist => sha256(JSON.stringify([['Info.plist', 'file', sha256(plist)]]));
  const iosPin = plistPin(accountPlist);
  const originalPlist = accountPlist.replace(accountName, 'VideoAgent');
  const iosInstallCard = 'C-fixture-ios-install';
  addCard(iosInstallCard, { ...iosScope, restoreArtifactSha256: plistPin(originalPlist) }, { testArtifactSha256: iosPin });
  const iosInstallApproved = [...account, ...approval(iosInstallCard)];
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...iosInstallApproved);
  const countInstallActions = () => calls().filter(row => row.tool === 'pymobiledevice3'
    && (row.args[1] === 'install' || row.args[2] === 'kill')).length;
  const beforeMismatch = countInstallActions();
  blocked('PROTECTED_APP', 'install', 'iphone8', ...account, '--artifact', packageDir, '--sha256', iosPin);
  blocked('PROTECTED_APP', 'install', 'iphone8', ...approved, '--artifact', packageDir, '--sha256', iosPin);
  blocked('PROTECTED_APP', 'install', 'iphone8', ...iosInstallApproved, '--artifact', packageDir, '--sha256', '0'.repeat(64));
  assert.equal(countInstallActions(), beforeMismatch);
  fs.writeFileSync(plan, JSON.stringify([
    ['install', ...iosInstallApproved, '--artifact', packageDir, '--sha256', '0'.repeat(64)],
    ['launch', ...iosInstallApproved],
  ]));
  const beforeBadPlan = calls().length;
  const badPlan = blocked('PROTECTED_APP', 'run', 'iphone8', '--plan', plan);
  assert.equal(JSON.parse(badPlan.stdout).details.cancelled, 1);
  assert.ok(!calls().slice(beforeBadPlan).some(row => row.args.includes('launch')));
  assert.equal(pass('install', 'iphone8', ...iosInstallApproved, '--artifact', packageDir, '--sha256', iosPin).version, '2.0/2');
  assert.equal(pass('preflight', 'iphone8', ...account).ownership.version, '2.0/2');
  assert.equal(pass('install', 'iphone11', ...iosInstallApproved, '--artifact', packageDir, '--sha256', iosPin).version, '2.0/2');
  assert.equal(pass('preflight', 'iphone11', ...account).ownership.version, '2.0/2');
  assert.equal(pass('launch', 'iphone11', ...iosInstallApproved).bundle, accountBundle);
  update({ coreAppURL: 'file:///private/var/containers/Bundle/Application/different/Fixture.app/' });
  blocked('PROTECTED_APP', 'launch', 'iphone11', ...iosInstallApproved);
  update({ coreAppURL: null });

  const claim = (...args) => spawnSync(res, ['device-app', 'claim', '--device', 'iphone11',
    '--bundle', accountBundle, ...context, ...args], { cwd: dir, env, encoding: 'utf8' });
  const registryPath = path.join(dir, 'device-apps.json');
  const ownership = () => JSON.parse(fs.readFileSync(registryPath)).devices.iphone11[accountBundle];
  env.FIXTURE_NAME = 'VideoAgent';
  register('iphone11', 'video-agent', '1.0 (1)', 'previous-task');
  update({ coreName: 'VideoAgent', coreVersion: '1.0/1', iosPID: 0 });
  const swap = [...account, '--artifact', packageDir, '--sha256', iosPin, '--replace-approved-by', 'video-agent'];
  const mutations = () => calls().filter(row => row.tool === 'xcrun'
    && (row.args[2] === 'install' || row.args[3] === 'terminate')).length;
  const beforeSwap = mutations();
  blocked('WRONG_OWNER', 'install', 'iphone11', ...swap.slice(0, -1), 'wrong-owner');
  blocked('TRANSFER_REQUIRED', 'install', 'iphone11', ...swap);
  const prepared = claim('--name', accountName, '--version', '2.0/2', '--transfer-approved-by', 'video-agent',
    '--reason', 'fixture loan', '--prepare-replacement', iosPin);
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(ownership().project, 'video-agent');
  assert.equal(ownership().replacement.phase, 'pending');
  blocked('PROTECTED_APP', 'install', 'iphone11', ...swap);
  const allowedSwap = [...swap, ...approval(iosInstallCard)];
  update({ candidateTeam: 'ZZZZZZZZZZ' });
  blocked('SIGNATURE_OR_VERSION', 'install', 'iphone11', ...allowedSwap);
  update({ candidateTeam: null, candidatePrefix: 'ZZZZZZZZZZ' });
  blocked('SIGNATURE_OR_VERSION', 'install', 'iphone11', ...allowedSwap);
  update({ candidatePrefix: null, iosPID: 200 });
  blocked('APP_RUNNING', 'install', 'iphone11', ...allowedSwap);
  update({ iosPID: 0 });
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), accountPlist + '\n');
  blocked('ARTIFACT_MISMATCH', 'install', 'iphone11', ...allowedSwap);
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), accountPlist);
  assert.equal(mutations(), beforeSwap);
  const swapReceipt = path.join(dir, 'swap.json');
  const swapped = pass('install', 'iphone11', ...allowedSwap, '--receipt', swapReceipt);
  assert.deepEqual(swapped.replacement, { previousProject: 'video-agent', previousName: 'VideoAgent',
    previousVersion: '1.0/1', project, task, approvedBy: 'video-agent' });
  assert.equal(ownership().replacement.phase, 'active');
  assert.equal(ownership().project, project);
  assert.deepEqual(JSON.parse(fs.readFileSync(swapReceipt)), swapped);
  fs.writeFileSync(path.join(packageDir, 'Info.plist'), originalPlist);
  const restore = ['--bundle', accountBundle, '--name', 'VideoAgent', '--artifact', packageDir,
    '--sha256', plistPin(originalPlist), '--restore-for'];
  blocked('TRANSFER_REQUIRED', 'install', 'iphone11', ...restore, 'wrong-owner', ...approval(iosInstallCard));
  const restoredApp = pass('install', 'iphone11', ...restore, 'video-agent', ...approval(iosInstallCard));
  assert.equal(restoredApp.replacement.previousName, accountName);
  assert.equal(restoredApp.replacement.project, 'video-agent');
  assert.equal(ownership().task, 'previous-task');
  assert.equal(ownership().replacement, undefined);
  assert.equal(mutations(), beforeSwap + 2);

  env.FIXTURE_BUNDLE = 'com.ss.android.ugc.trill';
  env.FIXTURE_NAME = accountName;
  const androidAccount = ['--bundle', env.FIXTURE_BUNDLE, '--name', accountName];
  register('s21', project, '2.0/2');
  blocked('PROTECTED_APP', 'launch', 's21', ...androidAccount, ...approval('C-fixture-approved'));
  blocked('PROTECTED_APP', 'install', 's21', ...androidAccount, '--artifact', apk, '--sha256', digest());

  const accountCard = 'C-fixture-android';
  const androidScopes = { deviceTestPackage: env.FIXTURE_BUNDLE, devices: ['s21'],
    deviceTestReadOnlyUrl: [readOnlyUrl, 'fixture://view/second-page?a=1&b=2'],
    deviceTestKeys: ['HOME', 'POWER', 'BACK'] };
  addCard(accountCard, androidScopes);
  const androidInstallCard = 'C-fixture-android-install';
  addCard(androidInstallCard, androidScopes, { testApkSha256: digest() });
  const androidInstall = [...androidAccount, ...approval(androidInstallCard), '--artifact', apk, '--sha256', digest()];
  addCard('C-fixture-android-single', { ...androidScopes, deviceTestReadOnlyUrl: readOnlyUrl, deviceTestKeys: ['HOME'] });
  addCard('C-fixture-android-other-package', { ...androidScopes, deviceTestPackage: 'com.example.other' });
  addCard('C-fixture-android-other-device', { ...androidScopes, devices: ['iphone11'] });
  env.FIXTURE_NAME = 'TikTok (trill inhouse, user account)';
  register('s21', project, '2.0 (2)');
  env.FIXTURE_NAME = accountName;
  const androidApproved = [...androidAccount, ...approval(accountCard)];
  blocked('PROTECTED_APP', 'install', 's21', ...androidAccount, ...approval('C-fixture-other'), '--artifact', apk, '--sha256', digest());
  assert.equal(pass('install', 's21', ...androidInstall).version, '2.0/2');
  const scopeCard = 'C-fixture-android-scope', titleForPin = 'S21 fixture APK';
  addCard(scopeCard, { ...androidScopes, title: titleForPin, testApkSha256: 'a'.repeat(64) });
  const shaScope = { scopeSource: titleForPin, testApkSha256: [digest()] };
  appendCards(card(scopeCard, 'scope', project, { ...shaScope, by: 'peer-session' }));
  const scopedInstall = [...androidAccount, ...approval(scopeCard), '--artifact', apk, '--sha256', digest()];
  const beforePeerPin = calls().length;
  assert.match(blocked('PROTECTED_APP', 'install', 's21', ...scopedInstall).stderr,
    /scope change needs a new user card or the rules owner/);
  assert.match(blocked('PROTECTED_APP', 'launch', 's21', ...androidAccount, ...approval(scopeCard)).stderr,
    /scope change needs a new user card or the rules owner/);
  assert.ok(!calls().slice(beforePeerPin).some(row => row.tool === 'adb'
    && (row.args[2] === 'install' || row.args.at(-1).includes("'am' 'start'"))));
  appendCards(card(scopeCard, 'scope', project, { ...shaScope, by: rulesOwner }));
  assert.equal(pass('install', 's21', ...scopedInstall).sha256, digest());
  const secondUrl = androidScopes.deviceTestReadOnlyUrl[1];
  const androidRun = path.join(dir, 'open-android.json');
  const androidEvidence = name => path.join(dir, name + '.log');
  // Reconstructed from the S21 report (the raw ps output was not saved).
  assert.deepEqual(androidProcessIds(`  PID  NAME\r\n\r\n31670 ${env.FIXTURE_BUNDLE}\r\n` +
    ` 31671\t${env.FIXTURE_BUNDLE}:service with space\r\n  99 [kworker/u16:3 some queue]\n` +
    ` 98 ${env.FIXTURE_BUNDLE}.other\n PID NAME\n 31670 ${env.FIXTURE_BUNDLE}\n`, env.FIXTURE_BUNDLE), [31670, 31671]);
  assert.throws(() => androidProcessIds('PID NAME\nabc malformed', env.FIXTURE_BUNDLE), /inventory row/);
  const noDeviceCalls = calls().length;
  blocked('PROTECTED_APP', 'open-url', 's21', ...androidAccount, '--url', readOnlyUrl);
  blocked('PROTECTED_APP', 'open-url', 's21', ...androidApproved, '--url', secondUrl + 'x');
  blocked('PROTECTED_APP', 'open-url', 's21', ...androidAccount, ...approval('C-fixture-android-other-package'), '--url', readOnlyUrl);
  blocked('PROTECTED_APP', 'open-url', 's21', ...androidAccount, ...approval('C-fixture-android-other-device'), '--url', readOnlyUrl);
  blocked('PROTECTED_APP', 'launch', 's21', ...androidApproved, '--activity', '.FixtureActivity');
  blocked('PROTECTED_APP', 'launch', 's21', ...androidApproved, '--env', 'FIXTURE=hello');
  blocked('PROTECTED_APP', 'launch', 's21', ...androidApproved, '--arg', 'fixture');
  blocked('PROTECTED_APP', 'terminate', 's21', ...androidAccount);
  blocked('USAGE', 'dumpsys', 's21', ...androidApproved, '--service', 'settings', '--out', androidEvidence('bad-service'));
  blocked('PROTECTED_APP', 'keyevent', 's21', ...androidApproved, '--key', 'ENTER');
  blocked('PROTECTED_APP', 'keyevent', 's21', ...androidAccount, ...approval('C-fixture-android-single'), '--key', 'BACK');
  blocked('PROTECTED_APP', 'keyevent', 's21', ...androidAccount, ...approval('C-fixture-android-single'), '--key', 'POWER');
  blocked('PROTECTED_APP', 'logs', 's21', ...androidAccount, '--out', androidEvidence('unapproved-log'));
  blocked('USAGE', 'logs', 's21', ...androidApproved, '--tag', '*:V', '--out', androidEvidence('bad-tag'));
  assert.equal(calls().length, noDeviceCalls);

  update({ apkSignerFailure: true });
  assert.equal(pass('preflight', 's21', ...androidAccount).ownership.version, '2.0/2');
  update({ apkSignerFailure: false, pullFailure: true });
  assert.equal(pass('preflight', 's21', ...androidAccount).ownership.version, '2.0/2');
  update({ cmdDumpFailure: true });
  assert.equal(pass('preflight', 's21', ...androidAccount).ownership.version, '2.0/2');
  blocked('SIGNATURE_OR_VERSION', 'install', 's21', ...androidInstall);
  const openUrlArgs = [...androidApproved, '--url', secondUrl];
  const openWindow = (pkg, activity) => `mCurrentFocus=Window{f00 u0 ${pkg}/${activity}}`;
  const openResumed = activity => `topResumedActivity=ActivityRecord{f01 u0 ${env.FIXTURE_BUNDLE}/${activity} t1}`;
  const splashWindow = openWindow(env.FIXTURE_BUNDLE, '.SplashActivity');
  const splashResumed = openResumed('.SplashActivity');

  update({ pullFailure: false, cmdDumpFailure: false, androidPID: 330, awake: true, locked: false,
    launchWindow: splashWindow, launchActivities: splashResumed });
  const warmOpenStart = calls().length;
  assert.equal(pass('open-url', 's21', ...androidAccount, ...approval('C-fixture-android-single'), '--url', readOnlyUrl).foreground, true);
  assert.equal(calls().slice(warmOpenStart).filter(isAndroidForeground).length, 1);

  const transition = ['splash-gap', 'starting-window', 'starting-window', ...Array(8).fill('splash'), 'route'];
  update({ androidPID: 0, launchWindow: null, launchActivities: null, focusSequence: transition });
  const coldOpenStart = calls().length;
  const coldOpen = pass('open-url', 's21', ...openUrlArgs, '--receipt', androidRun);
  assert.equal(coldOpen.foreground, true);
  assert.deepEqual(coldOpen.pids, [330]);
  assert.equal(JSON.parse(fs.readFileSync(androidRun)).pids[0], 330);
  const coldOpenTrace = calls().slice(coldOpenStart);
  const isPidof = row => row.tool === 'adb' && row.args[3]?.startsWith("'pidof'");
  assert.equal(coldOpenTrace.filter(isAndroidStart).length, 1);
  assert.match(coldOpenTrace.find(isAndroidStart).args.at(-1), /'--user' '0'/);
  assert.ok(coldOpenTrace.find(isAndroidStart).args.at(-1)
    .includes("'android.intent.action.VIEW' '-d' '" + secondUrl + "' '-p' '" + env.FIXTURE_BUNDLE + "'"));
  assert.equal(coldOpenTrace.filter(isAndroidForeground).length, transition.length + 2);
  assert.ok(coldOpenTrace.findIndex(isPidof) < coldOpenTrace.findIndex(isAndroidStart));
  assert.ok(coldOpenTrace.findLastIndex(isPidof) > coldOpenTrace.findLastIndex(isAndroidForeground));
  assert.ok(!coldOpenTrace.some(isScreencap));

  const foreignPackage = 'com.android.permissioncontroller';
  update({ androidPID: 0, launchWindow: openWindow(foreignPackage, '.GrantPermissionsActivity'),
    launchActivities: openResumed('.FixtureActivity') });
  const foreignOpen = assertFailureShot(blocked('FOREGROUND_MISMATCH', 'open-url', 's21', ...openUrlArgs));
  assert.equal(foreignOpen.foreground, false);
  assert.equal(foreignOpen.focus.mCurrentFocus.packageName, foreignPackage);
  assert.equal(foreignOpen.focus.topResumedActivity.packageName, env.FIXTURE_BUNDLE);

  // Simulate the final polls returning only the window readback.
  update({ androidPID: 0, launchWindow: splashWindow, launchActivities: splashResumed, androidForegroundReadsLeft: 2 });
  const timedOutReceipt = path.join(dir, 'open-android-timeout.json');
  const timedOutResult = blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'open-url', 's21', ...openUrlArgs, '--receipt', timedOutReceipt);
  const timedOutOpen = assertFailureShot(timedOutResult);
  assert.equal(timedOutOpen.attempts, 10, 'the 20 s deadline allows ten polls on the 2 s fixture clock');
  assert.equal(timedOutOpen.foreground, 'UNVERIFIED');
  assert.equal(timedOutOpen.lastCompleteFocus.mCurrentFocus.activity, '.SplashActivity');
  assert.equal(timedOutOpen.lastCompleteFocus.topResumedActivity.activity, '.SplashActivity');
  assert.match(timedOutResult.stderr, /last complete: .*topResumedActivity=.*\.SplashActivity/);
  assert.ok(!fs.existsSync(timedOutReceipt));
  update({ launchWindow: null, launchActivities: null, androidForegroundReadsLeft: undefined });
  for (const service of ['activity', 'package', 'meminfo', 'audio', 'media.audio_flinger']) {
    assert.equal(pass('dumpsys', 's21', ...androidApproved, '--service', service, '--out', androidEvidence(service)).service, service);
  }
  assert.match(fs.readFileSync(androidEvidence('audio'), 'utf8'), /state:started/);
  assert.match(fs.readFileSync(androidEvidence('media.audio_flinger'), 'utf8'), /active-track/);
  assert.doesNotMatch(fs.readFileSync(androidEvidence('audio'), 'utf8') + fs.readFileSync(androidEvidence('media.audio_flinger'), 'utf8'), /unrelated/);
  const pulls = () => calls().filter(row => row.tool === 'adb' && row.args[2] === 'pull').length;
  function sample(name) {
    const before = calls().length;
    const start = performance.now();
    const result = pass('dumpsys', 's21', ...androidApproved, '--service', 'audio', '--out', androidEvidence(name));
    const elapsed = performance.now() - start;
    const native = calls().slice(before).find(row => row.tool === 'adb' && row.args.at(-1) === "'dumpsys' 'audio'");
    const at = Date.parse(result.executedAt);
    assert.ok(at <= native.at && native.at - at < 1000);
    return elapsed;
  }
  update({ pullDelay: 500, androidUpdate: '2026-12-03 10:05:08' });
  const beforeSamples = pulls();
  const cold = sample('cache-cold');
  assert.equal(pulls(), beforeSamples + 1);
  const warm = sample('cache-hit');
  assert.equal(pulls(), beforeSamples + 1);
  update({ pullDelay: 0, apkPath: 'replaced' });
  sample('cache-path');
  assert.equal(pulls(), beforeSamples + 2);
  update({ androidCode: '3', androidAPK: 'version-three' });
  register('s21', project, '3.0/3');
  sample('cache-code');
  assert.equal(pulls(), beforeSamples + 3);
  update({ androidCode: '2', androidAPK: 'version-two', noUpdateTime: true });
  register('s21', project, '2.0/2');
  sample('cache-missing-marker');
  sample('cache-missing-marker-again');
  assert.equal(pulls(), beforeSamples + 5);
  update({ noUpdateTime: false });
  sample('cache-repopulate');
  assert.equal(pulls(), beforeSamples + 6);
  // Even a same-second take with the same owner and PID gets a new hold directory.
  const hold = path.join(dir, 'locks', 's21.d');
  const old = fs.readFileSync(path.join(hold, 'info'));
  fs.renameSync(hold, hold + '.old');
  fs.mkdirSync(hold);
  fs.writeFileSync(path.join(hold, 'info'), old);
  sample('cache-new-lease');
  assert.equal(pulls(), beforeSamples + 7);
  const runReceipt = JSON.parse(fs.readFileSync(androidRun));
  assert.ok(Date.parse(runReceipt.executedAt) <= calls().findLast(row => row.tool === 'adb'
    && row.args.at(-1).includes("'android.intent.action.VIEW'")).at);
  console.log(`device-kit audio timing: cold=${Math.round(cold)}ms warm=${Math.round(warm)}ms (fixture pull delay=500ms)`);
  update({ awake: true, locked: false });
  const pinnedAndroid = [...androidAccount, ...approval(androidInstallCard)];
  const beforeBack = calls().length;
  assert.equal(pass('keyevent', 's21', ...pinnedAndroid, '--key', 'BACK').foreground, true);
  update({ backLeavesApp: true });
  assert.equal(pass('keyevent', 's21', ...pinnedAndroid, '--key', 'BACK').foreground, false);
  blocked('FOREGROUND_MISMATCH', 'keyevent', 's21', ...pinnedAndroid, '--key', 'BACK');
  assert.equal(calls().slice(beforeBack).filter(row => row.tool === 'adb'
    && row.args.at(-1) === "'input' 'keyevent' 'KEYCODE_BACK'").length, 2);
  update({ backLeavesApp: false, background: false });
  assert.equal(pass('keyevent', 's21', ...androidApproved, '--key', 'HOME').foreground, false);
  update({ awake: true, locked: false });
  assert.equal(pass('keyevent', 's21', ...androidApproved, '--key', 'POWER').screen, 'off-or-dozing');
  blocked('KEYEVENT_UNVERIFIED', 'keyevent', 's21', ...androidApproved, '--key', 'POWER');
  const t430Log = androidEvidence('t430');
  assert.equal(pass('logs', 's21', ...androidApproved, '--since-receipt', androidRun, '--tag', 'PageAudio',
    '--seconds', '1', '--out', t430Log).pid, 330);
  assert.match(fs.readFileSync(t430Log, 'utf8'), /fixture approved PID logcat/);
  assert.ok(calls().some(row => row.tool === 'adb'
    && row.args.at(-1).includes("'logcat' '--pid=330' '-T' '1796310000.123456789' '-v' 'threadtime' '*:S' 'PageAudio:V'")));
  update({ deviceClock: '1796310601.123456789' });
  blocked('LOG_WINDOW_UNVERIFIED', 'logs', 's21', ...androidApproved, '--since-receipt', androidRun, '--out', androidEvidence('old-run'));

  const uiCard = 'C-fixture-android-ui', searchText = 'Feliz Navidad';
  const searchId = env.FIXTURE_BUNDLE + ':id/search';
  const fieldId = env.FIXTURE_BUNDLE + ':id/search_field';
  const priorUiHome = env.HOME, priorUiTaskDir = env.CODEX_WORKER_TASK_DIR;
  env.HOME = path.join(dir, 'ui-home');
  const uiDir = path.join(env.HOME, '.claude/orchestrator', project, 'tasks', task);
  fs.mkdirSync(uiDir, { recursive: true });
  env.CODEX_WORKER_TASK_DIR = uiDir;
  const uiScope = { ...androidScopes, testApkSha256: digest(), deviceTestUiTargets: ['text:Add sound', 'desc:Search',
    'text:Feliz Navidad', 'text:Feliz Navidad@row:José Feliciano', 'id:' + searchId + '@row:José Feliciano',
    'text:Feliz Navidad@row:Missing song'], deviceTestText: [searchText], deviceTestTextField: 'id:' + fieldId };
  addCard(uiCard, { ...uiScope, deviceTestSubmit: true });
  addCard('C-fixture-ui-no-submit', uiScope);
  const uiApproved = [...androidAccount, ...approval(uiCard)];
  const uiNode = (attrs, children = '', pkg = env.FIXTURE_BUNDLE) => '<node package="' + pkg + '" enabled="true" password="false" ' +
    attrs + '>' + children + '</node>';
  const uiRow = (label, y) => uiNode(`bounds="[0,${y}][400,${y + 70}]"`,
    uiNode(`text="${label}" bounds="[0,${y}][200,${y + 30}]"`)
    + uiNode(`clickable="true" bounds="[0,${y + 30}][200,${y + 70}]"`,
      uiNode(`text="Feliz Navidad" bounds="[20,${y + 40}][180,${y + 60}]"`))
    + uiNode(`resource-id="${searchId}" clickable="true" bounds="[200,${y + 30}][240,${y + 70}]"`)
    + uiNode(`text="Other Row Label" clickable="true" bounds="[240,${y + 30}][310,${y + 70}]"`));
  const uiXml = '<hierarchy>' + uiNode('bounds="[0,0][400,700]"',
    uiNode('text="Add sound" clickable="true" bounds="[10,10][110,50]"')
    + uiNode('content-desc="Search" clickable="true" bounds="[120,10][200,50]"')
    + uiNode('scrollable="true" bounds="[0,60][400,240]"', uiRow('Other Artist', 60) + uiRow('José Feliciano', 140))
    + uiNode(`class="android.widget.EditText" resource-id="${fieldId}" focused="true" text="fixture existing query" bounds="[0,260][380,310]"`)
    + uiNode('class="android.widget.EditText" resource-id="fixture:id/comment_box" focused="false" bounds="[0,460][380,490]"')
    + uiNode('text="Help" clickable="true" bounds="[0,490][90,530]"')
    + uiNode('text="Channel 123" clickable="true" bounds="[95,490][195,530]"')
    + uiNode('content-desc="Unlisted detail" bounds="[200,490][300,530]"')
    + uiNode('text="@fixture_handle" content-desc="synthetic@example.test" bounds="[0,320][150,360]"')
    + uiNode('text="+1 (555) 010-0101" bounds="[0,360][150,390]"')
    + uiNode('text="foreign fixture" bounds="[0,400][100,450]"', '', 'com.example.unrelated')) + '</hierarchy>';
  const uiCalls = () => calls().filter(call => call.tool === 'adb' && /^(?:'input' '(?:tap|text)'|'input' 'keyevent' 'KEYCODE_ENTER')/.test(call.args.at(-1)));
  update({ uiXml, awake: true, locked: false, background: false });
  const beforeUi = uiCalls().length;
  const beforeUiCalls = calls().length;
  const logFile = path.join(dir, 'log.tsv');
  const priorUiLog = fs.readFileSync(logFile, 'utf8');
  const standaloneUiEnv = { ...env, CODEX_WORKER_TASK_DIR: '' };
  expectBlocked('USAGE', commandWithEnv(standaloneUiEnv, 'tap', 's21', ...uiApproved, '--element-text', 'Add sound'));
  const outsideTask = path.join(dir, task);
  const wrongTask = path.join(path.dirname(uiDir), 'other-task');
  const nonTask = path.join(env.HOME, '.claude/orchestrator', 'other', task);
  for (const invalid of [outsideTask, wrongTask, nonTask, env.HOME, path.parse(uiDir).root]) {
    fs.mkdirSync(invalid, { recursive: true });
    expectBlocked('EVIDENCE_PATH', commandWithEnv({ ...standaloneUiEnv, ORCH_ROOT: dir }, 'tap', 's21',
      ...uiApproved, '--task-dir', invalid, '--element-text', 'Add sound'));
    expectBlocked('EVIDENCE_PATH', commandWithEnv({ ...env, CODEX_WORKER_TASK_DIR: invalid }, 'tap', 's21',
      ...uiApproved, '--element-text', 'Add sound'));
  }
  const outsideAlias = path.join(path.dirname(uiDir), 'outside-alias');
  fs.symlinkSync(outsideTask, outsideAlias);
  expectBlocked('EVIDENCE_PATH', commandWithEnv(standaloneUiEnv, 'tap', 's21', ...uiApproved,
    '--task-dir', outsideAlias, '--element-text', 'Add sound'));
  blocked('EVIDENCE_PATH', 'tap', 's21', ...uiApproved, '--task-dir', wrongTask, '--element-text', 'Add sound');
  blocked('PROTECTED_APP', 'tap', 's21', ...uiApproved, '--element-text', 'Not on card');
  blocked('PROTECTED_APP', 'text', 's21', ...uiApproved, '--value', searchText + ' ', '--submit');
  assert.match(blocked('PROTECTED_APP', 'text', 's21', ...androidAccount, ...approval('C-fixture-ui-no-submit'),
    '--value', searchText, '--submit').stderr, /submit must be explicitly enabled/);
  blocked('EVIDENCE_PATH', 'ui-dump', 's21', ...uiApproved, '--out', path.join(dir, 'outside.xml'));
  fs.symlinkSync(dir, path.join(uiDir, 'escape'));
  blocked('EVIDENCE_PATH', 'ui-dump', 's21', ...uiApproved, '--out', path.join(uiDir, 'escape', 'outside.xml'));
  blocked('USAGE', 'tap', 's21', ...uiApproved, '--element-text', 'Add sound', '--element-desc', 'Search');
  blocked('USAGE', 'tap', 's21', ...uiApproved, '--x', '10', '--y', '20');
  blocked('USAGE', 'tap', 'iphone11', ...uiApproved, '--element-text', 'Add sound');
  blocked('USAGE', 'text', 'iphone11', ...uiApproved, '--value', searchText);
  assert.equal(calls().length, beforeUiCalls);
  update({ background: true });
  blocked('FOREGROUND_MISMATCH', 'tap', 's21', ...uiApproved, '--element-text', 'Add sound');
  update({ background: false, loseFocusOnUiDump: true });
  blocked('FOREGROUND_MISMATCH', 'tap', 's21', ...uiApproved, '--element-text', 'Add sound');
  update({ background: false, loseFocusOnUiDump: false, dumpMode: 'device-error' });
  const uiOut = path.join(uiDir, 'approved-ui.xml');
  assert.equal(fs.readFileSync(logFile, 'utf8'), priorUiLog);
  update({ dumpMode: null, uiXml: uiXml.replace('focused="true"', 'focused="false"')
    .replace('comment_box" focused="false"', 'comment_box" focused="true"') });
  blocked('UI_FIELD_UNVERIFIED', 'text', 's21', ...uiApproved, '--value', searchText);
  const addSound = ['--element-text', 'Add sound'];
  update({ uiXml, uiIme: true });
  blocked('UI_TARGET_OCCLUDED', 'tap', 's21', ...uiApproved, ...addSound);
  blocked('UI_TARGET_OCCLUDED', 'text', 's21', ...uiApproved, '--value', searchText);
  update({ uiIme: false, uiAbove: true });
  blocked('UI_TARGET_OCCLUDED', 'tap', 's21', ...uiApproved, ...addSound);
  update({ uiAbove: false, uiXml: uiXml.replace('[10,10][110,50]', '[10,0][110,10]') });
  blocked('UI_TARGET_OCCLUDED', 'tap', 's21', ...uiApproved, ...addSound);
  update({ uiXml, uiXmlSequence: [uiXml, uiXml.replace('[10,10][110,50]', '[20,10][120,50]')] });
  const moved = blocked('UI_TARGET_CHANGED', 'tap', 's21', ...uiApproved, ...addSound);
  assert.deepEqual(JSON.parse(moved.stdout).details.afterBounds, [20, 10, 120, 50]);
  assert.equal(fs.readFileSync(logFile, 'utf8'), priorUiLog);
  update({ dumpMode: 'device-error' });
  assert.match(blocked('UI_DUMP_UNAVAILABLE', 'ui-dump', 's21', ...uiApproved, '--out', uiOut).stderr, /dump unavailable/);
  assert.ok(!fs.existsSync(uiOut));
  update({ dumpMode: null });
  const dump = (file) => fs.readFileSync(file, 'utf8');
  assert.equal(pass('ui-dump', 's21', ...uiApproved, '--out', uiOut).foreground, true);
  const codeTask = path.join(env.HOME, 'code/.claude-data/orchestrator', project, 'tasks', task);
  fs.mkdirSync(codeTask, { recursive: true });
  const standaloneOut = path.join(codeTask, 'standalone.xml');
  const standaloneDump = commandWithEnv(standaloneUiEnv, 'ui-dump', 's21', ...uiApproved,
    '--task-dir', codeTask, '--out', standaloneOut);
  assert.equal(standaloneDump.status, 0, standaloneDump.stderr);
  assert.equal(JSON.parse(standaloneDump.stdout).out, path.join(fs.realpathSync(codeTask), 'standalone.xml'));
  const taskAlias = path.join(dir, 'ui-task-alias');
  fs.symlinkSync(uiDir, taskAlias);
  assert.equal(pass('ui-dump', 's21', ...uiApproved, '--task-dir', taskAlias,
    '--out', path.join(taskAlias, 'alias.xml')).foreground, true);
  assert.match(dump(uiOut), /Add sound/);
  assert.match(dump(uiOut), /José Feliciano/);
  assert.match(dump(uiOut), /text="Help"/);
  assert.match(dump(uiOut), /\[REDACTED\]/);
  assert.doesNotMatch(dump(uiOut), /fixture existing query|@fixture_handle|synthetic@example|010-0101|foreign fixture|com.example.unrelated|Channel 123|Unlisted detail|Other Row Label|Other Artist/);
  const unresolvedUi = blocked('UI_TARGET_UNRESOLVED', 'tap', 's21', ...uiApproved, '--element-text', 'Feliz Navidad');
  const unresolvedReceipt = JSON.parse(unresolvedUi.stdout).details;
  assert.equal(unresolvedReceipt.matches, 2);
  assert.equal(dump(unresolvedReceipt.uiDump), dump(uiOut));
  blocked('UI_TARGET_UNRESOLVED', 'tap', 's21', ...uiApproved, '--element-text', 'Feliz Navidad', '--row-text', 'Missing song');
  assert.equal(uiCalls().length, beforeUi);
  const tapped = pass('tap', 's21', ...uiApproved, '--element-text', 'Add sound');
  assert.equal(tapped.foreground, true);
  assert.equal(tapped.window, 'f00');
  assert.deepEqual(tapped.bounds, [10, 10, 110, 50]);
  assert.deepEqual(tapped.afterBounds, tapped.bounds);
  assert.equal(tapped.boundsUnchanged, true);
  assert.equal(path.dirname(tapped.screenshot), fs.realpathSync(uiDir));
  assert.ok(fs.existsSync(tapped.screenshot));
  assert.equal(pass('tap', 's21', ...uiApproved, '--element-desc', 'Search').tapped, true);
  assert.equal(pass('tap', 's21', ...uiApproved, '--element-text', 'Feliz Navidad', '--row-text', 'José Feliciano').tapped, true);
  assert.equal(pass('tap', 's21', ...uiApproved, '--element-id', searchId, '--row-text', 'José Feliciano').tapped, true);
  assert.deepEqual(uiCalls().slice(beforeUi).map(call => call.args.at(-1)), [
    "'input' 'tap' '60' '30'", "'input' 'tap' '160' '30'", "'input' 'tap' '100' '190'", "'input' 'tap' '220' '190'" ]);
  update({ uiXmlAfterText: uiXml.replace('fixture existing query', searchText) });
  assert.equal(pass('text', 's21', ...uiApproved, '--value', searchText).submitted, false);
  assert.equal(pass('text', 's21', ...uiApproved, '--value', searchText, '--submit').submitted, true);
  assert.deepEqual(uiCalls().slice(beforeUi + 4).map(call => call.args.at(-1)), [
    "'input' 'text' 'Feliz Navidad'", "'input' 'text' 'Feliz Navidad'", "'input' 'keyevent' 'KEYCODE_ENTER'" ]);
  const beforeUiSubmitFailure = uiCalls().length;
  update({ uiXmlAfterText: uiXml.replace('focused="true"', 'focused="false"') });
  blocked('UI_FIELD_UNVERIFIED', 'text', 's21', ...uiApproved, '--value', searchText, '--submit');
  blocked('UI_FIELD_UNVERIFIED', 'text', 's21', ...uiApproved, '--value', searchText);
  assert.equal(uiCalls().length, beforeUiSubmitFailure + 1);
  update({ uiXml, uiXmlAfterText: null, backgroundOnUiTap: true });
  const beforeCapture = calls().length;
  blocked('FOREGROUND_MISMATCH', 'tap', 's21', ...uiApproved, '--element-text', 'Add sound');
  assert.ok(!calls().slice(beforeCapture).some(call => call.tool === 'adb' && call.args.includes('screencap')));
  update({ uiXml: null, backgroundOnUiTap: false, background: false });
  if (priorUiHome === undefined) delete env.HOME; else env.HOME = priorUiHome;
  if (priorUiTaskDir === undefined) delete env.CODEX_WORKER_TASK_DIR; else env.CODEX_WORKER_TASK_DIR = priorUiTaskDir;

  const androidSwapName = 'TikTok Q2';
  const androidLoan = path.join(dir, 'loan.apk');
  fs.writeFileSync(androidLoan, 'version-two|' + androidSwapName);
  const androidLoanSHA = sha256(fs.readFileSync(androidLoan));
  env.FIXTURE_NAME = 'TikTok (trill inhouse, user account)';
  register('s21', 'previous-owner', '2.0 (2)', 'previous-android-task');
  env.FIXTURE_NAME = accountName;
  update({ androidPID: 0, androidService: 444 });
  const androidPrepared = spawnSync(res, ['device-app', 'claim', '--device', 's21', '--bundle', env.FIXTURE_BUNDLE,
    ...context, '--name', androidSwapName, '--version', '2.0/2', '--transfer-approved-by', 'previous-owner',
    '--reason', 'Android fixture loan', '--prepare-replacement', androidLoanSHA], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(androidPrepared.status, 0, androidPrepared.stderr);
  const androidLoanCard = 'C-fixture-android-loan';
  addCard(androidLoanCard, { ...androidScopes, testApkSha256: [androidLoanSHA], restoreApkSha256: digest() });
  const androidSwap = ['--bundle', env.FIXTURE_BUNDLE, '--name', androidSwapName, ...approval(androidLoanCard),
    '--artifact', androidLoan, '--sha256', androidLoanSHA, '--replace-approved-by', 'previous-owner'];
  blocked('APP_RUNNING', 'install', 's21', ...androidSwap);
  update({ androidService: 0 });
  assert.equal(pass('install', 's21', ...androidSwap).name, androidSwapName);
  const androidRestored = pass('install', 's21', ...androidAccount, ...approval(androidLoanCard), '--artifact', apk, '--sha256', digest(),
    '--restore-for', 'previous-owner');
  assert.equal(androidRestored.name, accountName);
  assert.equal(androidRestored.replacement.task, 'previous-android-task');

  env.FIXTURE_BUNDLE = 'com.zhiliaoapp.musically';
  env.FIXTURE_NAME = 'TikTok';
  register('s21', project, '2.0/2');
  const musically = ['--bundle', env.FIXTURE_BUNDLE, '--name', env.FIXTURE_NAME];
  const legacyCard = 'C-legacy-android';
  const title = 'Lynx T267: S21 Musically lifecycle and evidence';
  const legacyScope = { devices: ['s21'], deviceTestPackage: env.FIXTURE_BUNDLE, by: rulesOwner,
    deviceTestReadOnlyUrl: readOnlyUrl, deviceTestKeys: ['POWER'], scopeSource: title };
  const oldAnswer = card(legacyCard, 'answered');
  appendCards(card(legacyCard, 'asked', project, { title }),
    card(legacyCard, 'scope', project, legacyScope), oldAnswer,
    card(legacyCard, 'scope', 'wrong-project', legacyScope),
    card(legacyCard, 'scope', project, { ...legacyScope, scopeSource: 'different title' }),
    card(legacyCard, 'scope', project, { ...legacyScope, by: '' }),
    card(legacyCard, 'scope', project, { ...legacyScope, at: '2020-01-01T00:00:00Z' }));
  const legacyApproved = [...musically, ...approval(legacyCard)];
  blocked('PROTECTED_APP', 'launch', 's21', ...legacyApproved);
  appendCards(card(legacyCard, 'scope', project, { ...legacyScope, by: 'lynx-view' }));
  assert.match(blocked('PROTECTED_APP', 'launch', 's21', ...legacyApproved).stderr,
    /scope change needs a new user card or the rules owner/);
  appendCards(card(legacyCard, 'scope', project, legacyScope));

  const selfCard = 'C-self-replacement', wrongShaCard = 'C-other-replacement';
  const replacementScope = { devices: ['s21'], deviceTestPackage: env.FIXTURE_BUNDLE, restoreApkSha256: digest() };
  addCard(wrongShaCard, { ...replacementScope, testApkSha256: digest() });
  appendCards(card(selfCard, 'asked', project, { ...replacementScope, testApkSha256: androidLoanSHA,
    deviceTestReadOnlyUrl: readOnlyUrl, deviceTestKeys: ['BACK'] }));
  const selfName = ['--bundle', env.FIXTURE_BUNDLE, '--name', androidSwapName];
  const prepareSelf = (version, ...flags) => spawnSync(res, ['device-app', 'claim', '--device', 's21', ...context,
    ...selfName, '--version', version, '--prepare-replacement', androidLoanSHA, ...flags],
  { cwd: dir, env, encoding: 'utf8', timeout: 45_000 });
  const selfClaim = () => JSON.parse(fs.readFileSync(registryPath)).devices.s21[env.FIXTURE_BUNDLE];
  const selfInstall = [...selfName, '--artifact', androidLoan, '--sha256', androidLoanSHA];
  const selfRestore = [...musically, '--artifact', apk, '--sha256', digest(), '--restore-for', project];
  const selfCancel = ['--bundle', env.FIXTURE_BUNDLE];
  const androidWrites = () => calls().filter(row => row.tool === 'adb' &&
    (['install', 'uninstall', 'install-multiple'].includes(row.args[2])
      || /'(?:uninstall|clear|force-stop)'/.test(row.args.at(-1))));
  const preSelfWrites = androidWrites().length;
  blocked('TRANSFER_REQUIRED', 'install', 's21', ...selfRestore, ...approval(selfCard));
  blocked('TRANSFER_REQUIRED', 'cancel-replacement', 's21', ...selfCancel, ...approval(selfCard));
  assert.notEqual(prepareSelf('2.0/2').status, 0);
  assert.notEqual(prepareSelf('2.0/2', '--transfer-approved-by', project, '--reason', 'not a cross-project loan').status, 0);
  for (const id of ['C-fixture-other', 'C-fixture-missing', accountCard, wrongShaCard, selfCard]) {
    const result = prepareSelf('2.0/2', ...approval(id));
    assert.notEqual(result.status, 0);
    assert.equal(JSON.parse(result.stdout).status, 'PROTECTED_APP', result.stderr);
  }
  appendCards(card(selfCard, 'answered'));
  update({ splitApk: true });
  assert.equal(JSON.parse(prepareSelf('2.0/2', ...approval(selfCard)).stdout).status, 'ORIGINAL_UNVERIFIED');
  update({ splitApk: false });
  assert.equal(JSON.parse(prepareSelf('3.0/3', ...approval(selfCard)).stdout).status, 'SIGNATURE_OR_VERSION');
  assert.equal(selfClaim().replacement, undefined);
  const selfPrepared = prepareSelf('2.0/2', ...approval(selfCard));
  assert.equal(selfPrepared.status, 0, selfPrepared.stderr);
  const original = { name: accountName, version: '2.0/2', sha256: digest() };
  assert.deepEqual(selfClaim().replacement, {
    phase: 'pending', owner: project, project, task, name: androidSwapName, version: '2.0/2',
    sha256: androidLoanSHA, approvedBy: project, approvedCard: selfCard, original,
  });
  blocked('ARTIFACT_MISMATCH', 'install', 's21', ...selfRestore, ...approval(selfCard));
  for (const flags of [[], approval('C-fixture-other'), approval(legacyCard)]) {
    blocked('PROTECTED_APP', 'install', 's21', ...selfInstall, ...flags);
  }
  update({ candidateSignerMismatch: true });
  blocked('SIGNATURE_OR_VERSION', 'install', 's21', ...selfInstall, '--replace-approved-by', project, ...approval(selfCard));
  update({ candidateSignerMismatch: false, androidAPK: 'version-two|' + accountName });
  blocked('ARTIFACT_MISMATCH', 'install', 's21', ...selfInstall, ...approval(selfCard));
  update({ androidAPK: 'version-two' });
  assert.equal(androidWrites().length, preSelfWrites);
  assert.equal(pass('install', 's21', ...selfInstall, ...approval(selfCard)).approvedCard, selfCard);
  assert.equal(selfClaim().replacement.phase, 'active');
  assert.deepEqual(selfClaim().replacement.original, original);
  blocked('PROTECTED_APP', 'install', 's21', ...selfRestore);
  blocked('PROTECTED_APP', 'install', 's21', ...selfRestore, ...approval('C-fixture-other'));
  blocked('PROTECTED_APP', 'install', 's21', ...musically, '--artifact', androidLoan, '--sha256', androidLoanSHA,
    '--restore-for', project, ...approval(selfCard));
  assert.equal(androidWrites().length, preSelfWrites + 1);
  assert.equal(pass('install', 's21', ...selfRestore, ...approval(selfCard)).sha256, original.sha256);
  assert.equal(selfClaim().version, original.version);
  assert.equal(selfClaim().project, project);
  assert.equal(selfClaim().task, task);
  assert.equal(selfClaim().replacement, undefined);
  blocked('TRANSFER_REQUIRED', 'install', 's21', ...selfRestore, ...approval(selfCard));
  assert.deepEqual(androidWrites().slice(preSelfWrites).map(row => row.args.slice(2)),
    [['install', '-r', androidLoan], ['install', '-r', apk]]);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8').split('\n')
    .filter(line => line.includes(`approved-card=${selfCard} `))
    .map(line => line.match(/action=(\S+).*replacement=(\S+)/)?.slice(1)), [['install', 'replace'], ['install', 'restore']]);

  const restoredApproved = [...musically, ...approval(selfCard)];
  update({ awake: true, locked: false, androidAPK: 'version-two|TikTok', androidUpdate: '2026-12-03 10:07:08' });
  const beforeWrongSha = calls().length;
  assert.match(blocked('PROTECTED_APP', 'launch', 's21', ...restoredApproved).stderr, /SHA-256 is not approved/);
  assert.ok(!calls().slice(beforeWrongSha).some(row => row.tool === 'adb' && row.args.at(-1).includes("'am' 'start'")));
  update({ androidAPK: 'version-two', androidUpdate: '2026-12-03 10:07:09' });
  assert.equal(pass('launch', 's21', ...restoredApproved).foreground, true);
  assert.equal(pass('dumpsys', 's21', ...restoredApproved, '--service', 'package', '--out', androidEvidence('restored-package')).service, 'package');
  assert.ok(pass('screenshot', 's21', ...restoredApproved, '--out', path.join(dir, 'restored-shot.png')));
  const beforeRestoreNavigation = calls().length;
  assert.match(blocked('PROTECTED_APP', 'open-url', 's21', ...restoredApproved, '--url', readOnlyUrl).stderr, /SHA-256 is not approved/);
  assert.match(blocked('PROTECTED_APP', 'keyevent', 's21', ...restoredApproved, '--key', 'BACK').stderr, /SHA-256 is not approved/);
  assert.ok(!calls().slice(beforeRestoreNavigation).some(row => row.tool === 'adb'
    && /'am' 'start'|'input' 'keyevent'/.test(row.args.at(-1))));
  assert.equal(pass('terminate', 's21', ...restoredApproved).stopped, true);

  const originalClaim = selfClaim();
  const preparePending = () => {
    const prepared = prepareSelf('2.0/2', ...approval(selfCard));
    assert.equal(prepared.status, 0, prepared.stderr);
    assert.equal(selfClaim().replacement.phase, 'pending');
  };
  preparePending();
  const beforeRejected = calls().length;
  for (const flags of [[], approval(legacyCard), approval('C-fixture-other')]) {
    blocked('PROTECTED_APP', 'cancel-replacement', 's21', ...selfCancel, ...flags);
    blocked('PROTECTED_APP', 'install', 's21', ...selfRestore, ...flags);
  }
  assert.ok(!calls().slice(beforeRejected).some(row => row.tool === 'adb'));
  const beforeCancel = androidWrites().length;
  update({ androidAPK: 'version-two|' + accountName });
  blocked('ARTIFACT_MISMATCH', 'cancel-replacement', 's21', ...selfCancel, ...approval(selfCard));
  assert.equal(selfClaim().replacement.phase, 'pending');
  update({ androidAPK: 'version-two' });
  assert.equal(pass('cancel-replacement', 's21', ...selfCancel, ...approval(selfCard)).cancelled, true);
  assert.equal(androidWrites().length, beforeCancel);
  assert.deepEqual(selfClaim(), originalClaim);

  preparePending();
  update({ failInstallReadback: true });
  blocked('INSTALL_UNVERIFIED', 'install', 's21', ...selfInstall, ...approval(selfCard));
  update({ failInstallReadback: false, pullFailure: false });
  assert.equal(selfClaim().replacement.phase, 'pending');
  assert.equal(read().androidAPK, fs.readFileSync(androidLoan, 'utf8'));
  blocked('APP_GUARD_REFUSED', 'cancel-replacement', 's21', ...selfCancel, ...approval(selfCard));
  blocked('PROTECTED_APP', 'terminate', 's21', ...selfName, ...approval(legacyCard));
  update({ androidService: 444 });
  blocked('APP_RUNNING', 'install', 's21', ...selfRestore, ...approval(selfCard));
  assert.equal(pass('terminate', 's21', ...selfName, ...approval(selfCard)).stopped, true);
  update({ candidateSignerMismatch: true });
  blocked('SIGNATURE_OR_VERSION', 'install', 's21', ...selfRestore, ...approval(selfCard));
  update({ candidateSignerMismatch: false });
  assert.equal(pass('install', 's21', ...selfRestore, ...approval(selfCard)).sha256, original.sha256);
  assert.equal(selfClaim().replacement, undefined);
  assert.deepEqual(androidWrites().slice(beforeCancel).map(row => row.args.slice(2)),
    [['install', '-r', androidLoan], ['shell', "'am' 'force-stop' '--user' '0' 'com.zhiliaoapp.musically'"], ['install', '-r', apk]]);

  preparePending();
  const beforeContention = androidWrites().length;
  const lockPath = registryPath + '.lock';
  const fixtureNode = path.join(bin, 'node');
  fs.symlinkSync('fixture', fixtureNode);
  const registryCalls = calls().length;
  try {
    update({ lockRegistryOnInstall: true, releaseRegistryOnBusy: true });
    assert.equal(pass('install', 's21', ...selfInstall, ...approval(selfCard)).sha256, androidLoanSHA);
  } finally {
    fs.unlinkSync(fixtureNode);
    update({ lockRegistryOnInstall: false, releaseRegistryOnBusy: false });
  }
  assert.equal(calls().slice(registryCalls).filter(row => row.tool === 'node'
    && path.basename(row.args[0]) === 'device-apps.mjs' && row.args[1] === 'claim').length, 2);
  assert.equal(selfClaim().replacement.phase, 'active');
  blocked('TRANSFER_REQUIRED', 'cancel-replacement', 's21', ...selfCancel, ...approval(selfCard));
  assert.equal(pass('install', 's21', ...selfRestore, ...approval(selfCard)).sha256, original.sha256);

  preparePending();
  update({ lockRegistryOnInstall: true });
  try {
    const exhausted = blocked('INSTALL_UNVERIFIED', 'install', 's21', ...selfInstall, ...approval(selfCard));
    assert.match(exhausted.stderr, /registry completion failed: res: device-app registry is busy/);
    assert.equal(JSON.parse(exhausted.stdout).details.sha256, androidLoanSHA);
    assert.equal(selfClaim().replacement.phase, 'pending');
  } finally {
    fs.rmdirSync(lockPath);
    update({ lockRegistryOnInstall: false });
  }
  assert.equal(pass('install', 's21', ...selfRestore, ...approval(selfCard)).sha256, original.sha256);
  assert.equal(selfClaim().replacement, undefined);
  assert.deepEqual(androidWrites().slice(beforeContention).map(row => row.args.slice(2)),
    [['install', '-r', androidLoan], ['install', '-r', apk], ['install', '-r', androidLoan], ['install', '-r', apk]]);

  update({ awake: true, locked: false });
  assert.equal(pass('preflight', 's21', ...legacyApproved).ready, true);
  blocked('PROTECTED_APP', 'preflight', 's21', ...androidAccount, ...approval('C-fixture-android-other-package'));
  blocked('USAGE', 'preflight', 's21', ...legacyApproved, '--wake');
  const lifecycleStart = calls().length;
  update({ focusSequence: ['splash-gap', 'main'], dumpMode: 'truncated' });
  assert.deepEqual(pass('launch', 's21', ...legacyApproved).pids, [330]);
  assert.equal(calls().slice(lifecycleStart).filter(isAndroidForeground).length, 2);
  assert.ok(fs.readFileSync(cards, 'utf8').split('\n').includes(JSON.stringify(oldAnswer)));
  update({ background: true });
  blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'screenshot', 's21', ...legacyApproved, '--out', path.join(dir, 'wrong-foreground.png'));
  update({ background: false, dialogFocusSuffix: ':push', dialogFocusBare: true });
  assert.equal(pass('screenshot', 's21', ...legacyApproved, '--out', path.join(dir, 'musically.png')).image, 'visible');
  update({ dialogFocusSuffix: '.lookalike' });
  blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'screenshot', 's21', ...legacyApproved, '--out', path.join(dir, 'lookalike.png'));
  update({ dialogFocusSuffix: null, dialogFocusBare: false, background: true, dialog: 'present' });
  blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'screenshot', 's21', ...legacyApproved, '--out', path.join(dir, 'foreign-focus-owned-dialog.png'));
  update({ background: false, dialogFocusUser: 10 });
  blockedAfterForegroundWait('FOREGROUND_MISMATCH', 'screenshot', 's21', ...legacyApproved, '--out', path.join(dir, 'other-profile.png'));
  assert.ok(!calls().slice(lifecycleStart).some(isUiDump));
  update({ dialogFocusUser: 0, dialog: null, background: false });
  update({ androidPID: 0, androidService: 444, keepService: true });
  blocked('STOP_UNVERIFIED', 'terminate', 's21', ...legacyApproved);
  update({ keepService: false });
  assert.equal(pass('terminate', 's21', ...legacyApproved).stopped, true);
  assert.ok(calls().some(row => row.args.at(-1) === "'am' 'force-stop' '--user' '0' 'com.zhiliaoapp.musically'"));
  appendCards(card('C-fixture-android-other-package', 'scope', project, legacyScope));
  blocked('PROTECTED_APP', 'launch', 's21', ...musically, ...approval('C-fixture-android-other-package'));

  env.FIXTURE_BUNDLE = 'com.ss.android.ugc.trill';
  register('s21', project, '2.0/2');
  const dismiss = 'dismiss-debug-dialog';
  const beforeDismissals = calls().length;
  const taps = () => calls().slice(beforeDismissals).filter(row => row.tool === 'adb' && row.args.at(-1).startsWith("'input' 'tap'"));
  blocked('USAGE', dismiss, 'iphone8', ...app, ...approval(accountCard));
  blocked('PROTECTED_APP', dismiss, 's21', ...androidAccount);
  for (const dumpMode of ['empty', 'truncated', 'invalid', 'empty-tree', 'device-error']) {
    update({ dialog: 'present', dumpMode });
    const start = calls().length;
    const { details } = JSON.parse(blocked('DEBUG_DIALOG_DUMP_UNAVAILABLE', dismiss, 's21', ...androidApproved).stdout);
    assert.deepEqual(details, { attempts: 3, ignoreForeverTapped: false, confirmed: false });
    assert.equal(calls().slice(start).filter(isUiDump).length, 3);
    assert.equal(taps().length, 0);
  }
  update({ dumpMode: null });
  update({ dialog: 'unmatched' });
  blocked('DEBUG_DIALOG_NO_MATCH', dismiss, 's21', ...androidApproved);
  update({ dialog: 'ambiguous' });
  blocked('DEBUG_DIALOG_NO_MATCH', dismiss, 's21', ...androidApproved);
  update({ dialog: 'present', dialogWrongPackage: true });
  blocked('FOREGROUND_MISMATCH', dismiss, 's21', ...androidApproved);
  update({ dialogWrongPackage: false, dialogWrongChild: true });
  blocked('FOREGROUND_MISMATCH', dismiss, 's21', ...androidApproved);
  assert.equal(taps().length, 0);
  update({ dialogWrongChild: false, dialogFocusSuffix: ':assistant', dumpSequence: ['empty', 'truncated', 'valid'] });
  const dismissal = pass(dismiss, 's21', ...androidApproved, '--out', path.join(dir, 'dismissed'));
  assert.equal(dismissal.dismissed, true);
  assert.equal(dismissal.button, 'IGNORE FOREVER');
  assert.match(fs.readFileSync(dismissal.evidence.before, 'utf8'), /IGNORE FOREVER/);
  assert.doesNotMatch(fs.readFileSync(dismissal.evidence.after, 'utf8'), /Sandbox|unrelated screen text/);
  assert.ok(fs.statSync(dismissal.evidence.screenshot).size > 0);
  assert.deepEqual(taps().map(row => row.args.at(-1)), ["'input' 'tap' '100' '250'"]);
  assert.match(fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8'), /action=dismiss-debug-dialog-tap.*button=IGNORE_FOREVER/);
  update({ dialog: 'present', dialogFocusSuffix: null, dialogWrongFocus: true, background: true });
  blocked('FOREGROUND_MISMATCH', dismiss, 's21', ...androidApproved);
  update({ dialogWrongFocus: false, background: false, nullFocus: true });
  const overlay = pass(dismiss, 's21', ...androidApproved, '--out', path.join(dir, 'overlay-dismissed'));
  assert.equal(overlay.dismissed, true);
  assert.equal(taps().length, 2);
  update({ nullFocus: false, dialog: 'stuck' });
  const stuck = blocked('DEBUG_DIALOG_UNVERIFIED', dismiss, 's21', ...androidApproved);
  const stuckEvidence = JSON.parse(stuck.stdout).details.evidence;
  assert.match(fs.readFileSync(stuckEvidence.after, 'utf8'), /Sandbox-AG Control/);
  assert.ok(fs.statSync(stuckEvidence.screenshot).size > 0);
  assert.equal(taps().length, 3);

  const tapCommandsSince = count => taps().slice(count).map(row => row.args.at(-1));
  const ignoreOnly = ["'input' 'tap' '100' '250'"];
  const ignoreAndConfirm = [...ignoreOnly, "'input' 'tap' '150' '170'"];
  const recordedTaps = () => fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8').split('\n')
    .filter(line => line.includes('action=dismiss-debug-dialog-tap')).map(line => line.match(/ button=(\S+)/)[1]);
  update({ dialog: 'confirm-after-tap', dialogFocusSuffix: ':assistant' });
  const confirmed = pass(dismiss, 's21', ...androidApproved, '--out', path.join(dir, 'confirmed'));
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.dismissed, true);
  assert.match(fs.readFileSync(confirmed.evidence.before, 'utf8'), /IGNORE FOREVER/);
  assert.match(fs.readFileSync(confirmed.evidence.confirmationBefore, 'utf8'), /text="Confirm"/);
  assert.match(fs.readFileSync(confirmed.evidence.confirmationBefore, 'utf8'), /\[ignore confirmation prompt\]/);
  assert.doesNotMatch(fs.readFileSync(confirmed.evidence.confirmationAfter, 'utf8'), /Sandbox|Confirm|unrelated screen text/);
  assert.ok(fs.statSync(confirmed.evidence.screenshot).size > 0);
  assert.deepEqual(tapCommandsSince(3), ignoreAndConfirm);
  assert.deepEqual(recordedTaps().slice(3), ['IGNORE_FOREVER', 'CONFIRM']);

  let tapCount = taps().length;
  update({ dialog: 'confirm-after-tap', dumpSequence: ['valid', 'valid', 'empty', 'truncated', 'invalid'] });
  const unreadable = blocked('DEBUG_DIALOG_DUMP_UNAVAILABLE', dismiss, 's21', ...androidApproved);
  const { executedAt: ignoreTapAt, ...unreadableDetails } = JSON.parse(unreadable.stdout).details;
  assert.ok(Number.isFinite(Date.parse(ignoreTapAt)));
  assert.deepEqual(unreadableDetails, { attempts: 3, ignoreForeverTapped: true, confirmed: false });
  assert.deepEqual(tapCommandsSince(tapCount), ignoreOnly);
  tapCount = taps().length;
  update({ dialog: 'confirm-after-tap', dumpSequence: ['valid', 'valid', 'empty', 'valid'] });
  blocked('DEBUG_DIALOG_CONFIRMATION_PENDING', dismiss, 's21', ...androidApproved);
  assert.deepEqual(tapCommandsSince(tapCount), ignoreOnly);
  tapCount = taps().length;
  update({ dialog: 'confirm-pending' });
  const alreadyPending = blocked('DEBUG_DIALOG_CONFIRMATION_PENDING', dismiss, 's21', ...androidApproved);
  assert.equal(JSON.parse(alreadyPending.stdout).details.ignoreForeverTapped, false);
  assert.deepEqual(tapCommandsSince(tapCount), []);
  for (const confirmForeign of ['dialog', 'button']) {
    update({ dialog: 'confirm-after-tap', confirmForeign });
    blocked('DEBUG_DIALOG_UNVERIFIED', dismiss, 's21', ...androidApproved);
    assert.deepEqual(tapCommandsSince(tapCount), ignoreOnly);
    tapCount = taps().length;
  }
  update({ confirmForeign: null, dialog: 'confirm-after-tap', confirmWrongFocus: true });
  blocked('DEBUG_DIALOG_UNVERIFIED', dismiss, 's21', ...androidApproved);
  assert.deepEqual(tapCommandsSince(tapCount), ignoreOnly);
  for (const fields of [{ confirmDuplicate: true }, { confirmText: 'confirm' }]) {
    tapCount = taps().length;
    update({ confirmWrongFocus: false, dialog: 'confirm-after-tap', confirmDuplicate: false, ...fields });
    const pending = blocked('DEBUG_DIALOG_CONFIRMATION_PENDING', dismiss, 's21', ...androidApproved);
    assert.equal(JSON.parse(pending.stdout).details.ignoreForeverTapped, true);
    assert.deepEqual(tapCommandsSince(tapCount), ignoreOnly);
  }
  tapCount = taps().length;
  update({ dialog: 'present', confirmText: null, dialogOnCapture: true });
  const late = blocked('DEBUG_DIALOG_CONFIRMATION_PENDING', dismiss, 's21', ...androidApproved);
  assert.equal(JSON.parse(late.stdout).details.ignoreForeverTapped, true);
  assert.deepEqual(tapCommandsSince(tapCount), ignoreOnly);
  for (const confirmReadback of ['confirm-pending', 'confirm-button-only', 'no-button']) {
    tapCount = taps().length;
    update({ dialog: 'confirm-after-tap', dialogOnCapture: false, confirmReadback });
    const stuckConfirm = blocked('DEBUG_DIALOG_UNVERIFIED', dismiss, 's21', ...androidApproved);
    const finalEvidence = JSON.parse(stuckConfirm.stdout).details.evidence;
    assert.match(fs.readFileSync(finalEvidence.confirmationBefore, 'utf8'), /text="Confirm"/);
    assert.ok(fs.statSync(finalEvidence.confirmationAfter).size > 0);
    assert.ok(fs.statSync(finalEvidence.screenshot).size > 0);
    assert.deepEqual(tapCommandsSince(tapCount), ignoreAndConfirm);
  }

  assert.throws(() => cableCommand({ link: 'DOWN' }, 'adb', []), /cable path unavailable/);
  const remote = cableCommand({ link: 'UP', address: 'fe80::1%en12', interface: 'en12' },
    'adb', ['-s', 'FAKEMINI2', 'shell', "arg 'with spaces'"]);
  assert.match(remote.at(-1), /hostname.*Bytedances-Mac-mini[.]local/);
  assert.match(remote.at(-1), /FAKEMINI2/);

  assert.equal(diagnose({ stdout: Buffer.from('CoreDeviceError 10002: Device is locked'), stderr: Buffer.alloc(0) }), 'LOCKED');
  const genericDenial = 'CoreDeviceError 10002: invalid code signature, inadequate entitlements or developer not been explicitly trusted';
  assert.equal(diagnose({ stdout: Buffer.from(genericDenial), stderr: Buffer.alloc(0) }), 'COREDEVICE_10002');
  assert.equal(diagnose({ stdout: Buffer.from(genericDenial), stderr: Buffer.from('Unable to Verify App') }), 'VERIFY_APP');
  assert.deepEqual(androidScreen('mWakefulness=Awake', 'no keyguard output'), { screen: 'on', locked: 'UNVERIFIED' });
  assert.deepEqual(androidScreen('mWakefulness=Awake\nDisplay Power: state=DOZE_SUSPEND',
    '  KeyguardServiceDelegate\n    showing=true\n    secure=true\n    currentUser=0\n  Other section\n    secure=false',
    { keyguardDetails: true }), { screen: 'off-or-dozing', locked: true, secure: true, keyguardUser: 0 });
  assert.equal(androidScreen('Display Power: state=ON', 'mShowingLockscreen=false').screen, 'on');
  assert.equal(androidScreen('Display Power: state=ON', '  Other section\n    secure=false', { keyguardDetails: true }).secure, 'UNVERIFIED');
  assert.ok(!calls().some(row => row.args.some(arg => /\b(?:uninstall|pm clear)\b/.test(arg))));
  console.log('device-kit lease, native transports, safety and evidence scenarios passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
