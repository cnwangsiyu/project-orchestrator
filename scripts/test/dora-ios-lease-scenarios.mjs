import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { beginIosQuarantine, iosQuarantines, openIosQuarantine } from '../res/dora-ios-quarantine.mjs';
import { approveInstall, doraLeaseCli, leaseActions, routesDoraIos } from '../res/dora-ios-lease.mjs';
import { classifyInstallReply, privateBdc, runDoraIosLease } from '../res/dora-ios.mjs';
import { verifyApp } from '../res/dora-ios-app.mjs';
import { urlFetchMs } from '../res/dora-ios-url.mjs';
import { parseDoraResult } from '../res/dora-common.mjs';
import { idcInstallHistory, installHealthWindowMs } from '../res/dora-idc-health.mjs';
import { iosIdcHistory, iosIdcTtlMs } from '../res/dora-ios-idc.mjs';
import { doraRunTest } from '../res/dora-run-test.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dora-ios-lease-test-')));
const context = { project: 'fixture-project', task: 'fixture-task', by: 'fixture-holder' };
const { project, task, by } = context;
const dir = path.join(root, 'tasks', task);
const cardLog = path.join(root, 'board', 'cards.ndjson');
const marker = path.join(root, 'locks', '.device-kit-dora-ios-quarantine.json');
const id = 'C-dora-fixture', bundle = 'org.example.app', sha256 = 'a'.repeat(64);
const serial = 'FAKE-IOS-001', model = 'iPhone 17', osVersion = '26.6.1';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1cAAAAASUVORK5CYII=', 'base64');
const appOpts = { bundle, artifact: '/fixture.ipa', sha256, 'approved-card': id };
const identity = { bundle, name: 'Fixture', version: '1.0', build: '7' };
const asked = { id, project, event: 'asked', title: 'Fixture install', devices: ['dora-ios'],
  deviceTestPackage: bundle, deviceTestTransport: 'dora-resign', testArtifactSha256: sha256 };
const answered = { id, project, event: 'answered', approved: true, answer: 'Approve' };
const writeCards = (...events) => fs.writeFileSync(cardLog, events.map((row, index) => JSON.stringify({ at: new Date(1_700_000_000_000 + index * 1000).toISOString(), ...row })).join('\n') + '\n');
const installReply = (text, code = 0) => classifyInstallReply({ code, output: Buffer.from(text), stderr: Buffer.alloc(0) });

function fixture({ exists = false, reply = installReply('Install successfully'), absentAfter = false, invalidApp = false,
  denied = false, revokedAfterStage = false, stageBundle, lostAfterInstall = false, badIdentity = false, leaveForeground = false,
  leaseMs = 1_800_000, clock = () => 1_800_000_000_000, os = '17.7', assertCaptureClient = () => {} } = {}) {
  const trace = [], installed = new Set(exists ? [bundle] : []), staged = [];
  const stage = id => {
    trace.push('stage');
    const ipa = path.join(dir, randomUUID() + '.ipa');
    fs.writeFileSync(ipa, id, { flag: 'wx' });
    staged.push(ipa);
    return { ...identity, bundle: id, ipa };
  };
  let clean, foreground = false, live = true, deadlineAt = clock() + leaseMs, foregroundReads = 0;
  const gate = async () => { if (!live) throw Error('lease lost'); };
  const bdc = {
    async devices() { await gate(); },
    async bootTime() { trace.push('boot-time'); return trace.includes('reboot') ? 1_800_000_000_000 : 1_799_999_000_000; },
    async reboot() { trace.push('reboot'); if (badIdentity) live = false; },
    async locked() { trace.push('lock-state'); return leaveForeground; },
    async alert() { return { text: '', buttons: [] }; },
    async point(_, opts) { return [opts.x, opts.y]; },
    async tap(_, point) { trace.push('tap'); assert.deepEqual(point, ['12', '34']); },
    async type(_, value) { trace.push('type'); assert.equal(value, 'Fixture text'); },
    async swipe(_, points) { trace.push('swipe'); assert.equal(points.length, 4); },
    async logs() { trace.push('logs'); return 'Fixture log line\n'; },
    startLogs() { trace.push('capture-start'); return { ready: Promise.resolve(null), async close() { trace.push('capture-close'); } }; },
    async stage() { return stage(stageBundle ?? bundle); },
    async installStaged(ipa) {
      assert(fs.existsSync(ipa));
      trace.push('install');
      if (lostAfterInstall) live = false;
      if (!absentAfter) installed.add(bundle);
      return reply;
    },
    async contains(id) { trace.push('inventory'); return installed.has(id); },
    async app(id) {
      trace.push('identify');
      if (invalidApp) throw Error('unexpected identity');
      return { ...identity, ...id, signer: { team: 'AABBCCDDEE' } };
    },
    async launch() { trace.push('launch'); foreground = true; },
    async terminate() { trace.push('terminate'); foreground = false; },
    async processExists() { trace.push('process'); return foreground; },
    async process() { return foreground ? 7 : false; },
    async foreground(id, _, record = () => {}) {
      trace.push('foreground'); record({ bundleMatches: 1 });
      return foreground && !(++foregroundReads === 3 && leaveForeground);
    },
    async screenshot() { trace.push('screenshot'); return png; },
    async uninstall(id) { trace.push('uninstall'); installed.delete(id); },
  };
  const receipt = { cleanup: {}, os, observed: { ...(os !== 'UNVERIFIED' && { os }) } };
  let promptTime = 0;
  const io = { receipt, bdc, gate, rebootSupported: true, rebootOnline: async () => { await gate(); return true; }, budget: () => 20_000, deadline: () => deadlineAt,
    phone: async (fn) => { await gate(); const result = await fn(20_000); await gate(); return result; },
    renew: async seconds => { trace.push('renew'); return deadlineAt += seconds * 1000; },
    setCleanup: fn => { clean = fn; },
    promptWatchClock: () => promptTime, promptWatchPause: async ms => { promptTime += ms; },
  };
  const { actions } = leaseActions(io, { root, serial, context, now: clock, assertCaptureClient,
    assertRunning: () => {}, authorize: async () => {
      trace.push('card');
      if (denied || revokedAfterStage && staged.length) throw Error('scope refused');
    },
    guard: async () => { trace.push('guard'); if (badIdentity) { live = false; await gate(); } },
    stop: { check: () => {}, mark: () => trace.push('quarantine') } });
  return { actions, trace, staged, stage, clean: () => clean(), receipt, bdc, promptTime: () => promptTime, advancePrompt: async ms => { promptTime += ms; }, invalidate: () => { live = false; } };
}

try {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.dirname(cardLog));
  fs.mkdirSync(path.dirname(marker));
  fs.writeFileSync(path.join(root, 'resources.tsv'), 'iphone11\tdevice\topen\tFAKE-LOCAL-001\tfixture\n');
  {
    const f = fixture();
    await f.actions.install(appOpts);
    let accepted = 0;
    const prompts = [
      { text: '“Fixture”想访问相机。', buttons: ['不允许', '允许'] },
      { text: '“Fixture”想访问麦克风。', buttons: ['不允许', '好'] },
    ];
    f.bdc.alert = async () => prompts[accepted] ?? { text: '', buttons: [] };
    f.bdc.acceptAlert = async (id, button) => {
      assert.deepEqual([id, button], [bundle, ['允许', '好'][accepted++]]);
    };
    const result = await f.actions.alert({ bundle, accept: 'true' });
    assert.deepEqual(result.alerts.map(row => row.button), ['允许', '好']);
    assert.equal(f.receipt.permissionGrants.length, 2);
    assert(f.receipt.permissionGrants.every(row => row.clearance === 'VERIFIED'));
    await assert.rejects(f.actions.alert({ bundle, accept: 'true', button: 'Allow' }), /cannot be combined/);
    await assert.rejects(f.actions.alert({ bundle, accept: 'false' }), /cannot be combined/);
    let readScope;
    f.bdc.alert = async (_bundle, _timeout, options) => { readScope = options; return { text: '', buttons: [] }; };
    const scoped = await f.actions.alert({ bundle, 'observe-only': 'true', 'system-only': 'true', 'alert-proof': path.join(dir, 'system-only-proof.json') });
    assert.equal(scoped.scope, 'system-alert');
    assert.equal(readScope.systemOnly, true);
    await assert.rejects(f.actions.alert({ bundle, 'system-only': 'false' }), /invalid system-only/);
  }
  // Both healthy and unavailable log captures keep scanning a late mic alert.
  for (const verb of ['launch', 'open-url', 'alert']) for (const logs of [false, true]) {
    const f = fixture();
    f.bdc.stage = async () => ({ ...f.stage(bundle), urlSchemes: ['fixturescheme'], unattendedMarker: 'TTK_UNATTENDED_TEST' });
    await f.actions.install(appOpts);
    if (verb !== 'launch') await f.actions.launch({ bundle });
    f.bdc.openUrl = async () => f.trace.push('open-url');
    let accepted = false, firstInput;
    const started = f.promptTime();
    f.bdc.alert = async () => f.promptTime() - started >= 15_000 && !accepted
      ? { text: '“Fixture”想访问你的麦克风', buttons: ['不允许', '好'] } : { text: '', buttons: [] };
    f.bdc.acceptAlert = async (_bundle, label) => { assert.equal(label, '好'); accepted = true; firstInput = f.promptTime() - started; };
    f.bdc.startLogs = () => ({ ready: Promise.resolve(logs ? '2026-12-17T00:00:00.000Z' : null),
      startWindow: () => true, finish: async () => 'Fixture[7] late microphone test\n', close: async () => f.trace.push('capture-close') });
    const opts = { bundle, 'observe-seconds': '30', ...(verb === 'open-url' && { url: 'fixturescheme://openShoot' }),
      ...(verb === 'alert' ? { accept: 'true' } : { out: path.join(dir, `watch-${verb}-${logs}.log`), seconds: '30' }) };
    const result = await f.actions[verb](opts);
    assert(accepted); assert(firstInput >= 15_000);
    assert.equal(result.promptWatch.status, 'COMPLETED');
    assert.equal(result.promptWatch.elapsedMs, 180_000);
    assert.equal(result.alerts.length, 1);
    assert(result.promptWatch.scans > 10);
    assert.equal(f.receipt.promptWatches[0].status, 'COMPLETED');
    if (verb !== 'alert') assert.equal(result.capture.status, logs ? 'VERIFIED' : 'UNVERIFIED');
    const reads = f.receipt.promptSteps.length;
    await f.actions['get-current-app']({ bundle });
    assert.equal(f.receipt.promptSteps.length, reads, 'watcher ended before the next action');
    await f.clean();
  }
  // A failed dispatch cannot arm a watcher or any later permission input.
  {
    const f = fixture(); await f.actions.install(appOpts);
    f.bdc.launch = async () => { throw Error('fixture dispatch failure'); };
    await assert.rejects(f.actions.launch({ bundle, 'observe-seconds': '30' }), /dispatch failure/);
    assert.equal(f.receipt.promptWatches, undefined);
    await f.clean();
  }
  // Loss of ownership during an armed watch closes it without any input.
  {
    const f = fixture(); await f.actions.install(appOpts);
    f.bdc.alert = async () => { f.invalidate(); return { text: '“Fixture”想访问麦克风', buttons: ['不允许', '允许'] }; };
    f.bdc.acceptAlert = async () => assert.fail('lost lease must not tap');
    await assert.rejects(f.actions.launch({ bundle, 'observe-seconds': '30' }), /lease lost/);
    assert.equal(f.receipt.promptWatches[0].status, 'FAILED');
    assert.equal(f.receipt.permissionGrants, undefined);
  }
  // A disconnected observation client closes a no-log watcher before input.
  for (const verb of ['launch', 'alert']) {
    let disconnected = false;
    const f = fixture({ assertCaptureClient: () => { if (disconnected) throw Error('fixture client disconnected'); } });
    await f.actions.install(appOpts);
    if (verb === 'alert') await f.actions.launch({ bundle });
    f.bdc.alert = async () => { disconnected = true; return { text: '“Fixture”想访问麦克风', buttons: ['不允许', '允许'] }; };
    f.bdc.acceptAlert = async () => assert.fail('disconnected client must not tap');
    await assert.rejects(f.actions[verb]({ bundle, 'observe-seconds': '30' }), /client disconnected/);
    assert.equal(f.receipt.promptWatches[0].status, 'FAILED');
    assert.equal(f.receipt.permissionGrants, undefined);
    await f.clean();
  }
  // Every public prompt entry returns advisory success for unreadable native/OCR.
  for (const entry of ['launch', 'alert-accept', 'alert-observe', 'open-url', 'run-test']) {
    const f = fixture();
    const stage = f.bdc.stage;
    f.bdc.stage = async (...args) => ({ ...await stage(...args), urlSchemes: ['fixturescheme'] });
    f.bdc.alert = async () => { throw Error('BDC alert text is unverified'); };
    f.bdc.alertOcr = async () => ({ text: '', buttons: [], source: 'screenshot-ocr', advisory: true, alertReadback: 'NO_PROMPT_SEEN' });
    if (entry === 'run-test') {
      const result = await doraRunTest('dora-ios', ['--by', by, '--project', project, '--task', task, '--artifact', '/fixture.ipa'], {
        root, dir, inspect: async () => ({ bundle, name: identity.name, sha256 }),
        leaseCli: async (_verb, _args, { operate }) => {
          await operate((verb, options) => f.actions[verb](options));
          await f.clean(); return { status: 'PASS' };
        },
      });
      assert.equal(result.status, 'PASS');
      assert.equal(result.actions.find(row => row.action === 'launch').alertReadback, 'NO_PROMPT_SEEN');
    } else {
      await f.actions.install(appOpts);
      const result = entry === 'launch' ? await f.actions.launch({ bundle })
        : entry === 'alert-accept' ? await f.actions.alert({ bundle, accept: 'true' })
        : entry === 'alert-observe' ? await f.actions.alert({ bundle, 'observe-only': 'true', 'system-only': 'true', 'alert-proof': path.join(dir, 'unreadable-' + entry + '.json') })
        : (await f.actions.launch({ bundle }), f.bdc.openUrl = async () => { f.bdc.foreground = async () => false; },
          await f.actions['open-url']({ bundle, url: 'fixturescheme://openShoot' }));
      assert.equal(result.advisory, true);
      assert.equal(result.alertReadback, 'NO_PROMPT_SEEN');
      await f.clean();
    }
  }
  // Optional evidence guards cannot turn a successful combined iOS run into failure.
  {
    const f = fixture(), out = path.join(dir, 'optional-run-test.png');
    const result = await doraRunTest('dora-ios', ['--by', by, '--project', project, '--task', task,
      '--artifact', '/fixture.ipa', '--screenshot', out], {
      root, dir, inspect: async () => ({ bundle, name: identity.name, sha256 }),
      leaseCli: async (_verb, _args, { operate }) => {
        await operate((verb, options) => {
          if (verb === 'screenshot') { assert.equal(options.optional, 'true'); f.bdc.foreground = async () => false; }
          return f.actions[verb](options);
        });
        await f.clean(); return { status: 'PASS' };
      },
    });
    assert.equal(result.status, 'PASS');
    assert.equal(result.actions.find(row => row.action === 'screenshot').outcome, 'EVIDENCE_UNVERIFIED');
    assert.equal(f.receipt.optionalEvidence[0].reason, 'FOREGROUND_UNVERIFIED');
    assert.equal(f.receipt.cleanup.apps, 'verified');
    assert(!fs.existsSync(out));
  }
  for (const mode of ['foreground-read-error', 'capture-error', 'malformed', 'changed']) {
    const f = fixture(), out = path.join(dir, 'optional-' + mode + '.png');
    await f.actions.install(appOpts); await f.actions.launch({ bundle });
    let reads = 0;
    f.bdc.foreground = async () => {
      if (mode === 'foreground-read-error') throw Error('provider read timeout');
      return mode !== 'changed' || ++reads === 1;
    };
    f.bdc.screenshot = async () => {
      if (mode === 'capture-error') throw Error('provider capture timeout');
      return mode === 'malformed' ? Buffer.from('bad PNG') : png;
    };
    const result = await f.actions.screenshot({ bundle, out, optional: 'true' });
    assert.equal(result.advisory, true); assert.equal(result.screenshot.status, 'UNVERIFIED');
    assert.equal(f.receipt.optionalEvidence.length, 1); assert(!fs.existsSync(out));
    await f.clean();
  }
  {
    const f = fixture(); await f.actions.install(appOpts); await f.actions.launch({ bundle });
    f.bdc.foreground = async () => { f.invalidate(); return false; };
    await assert.rejects(f.actions.screenshot({ bundle, out: path.join(dir, 'optional-lease-lost.png'), optional: 'true' }), /lease lost/);
    assert.equal(f.receipt.optionalEvidence, undefined);
  }
  {
    const f = fixture(); await f.actions.install(appOpts);
    f.bdc.alert = async () => ({ text: '"Fixture" Would Like to Access the Camera', buttons: ['Allow'] });
    f.bdc.screenshot = async () => Buffer.from('bad PNG');
    const result = await f.actions.launch({ bundle, 'alert-proof': path.join(dir, 'malformed-launch-proof.json') });
    assert.equal(result.prompt.advisory, true); assert.equal(result.prompt.alertReadback, 'NO_PROMPT_SEEN');
    assert.equal(f.receipt.optionalEvidence[0].reason, 'CAPTURE_UNAVAILABLE');
    await f.clean();
  }
  {
    const f = fixture();
    await f.actions.install(appOpts);
    f.bdc.grantPrivacy = async (id, service) => {
      assert.equal(id, bundle); f.trace.push('grant:' + service);
    };
    await f.actions.launch({ bundle, 'pre-grant': 'camera,microphone,photos' });
    const commands = f.trace.filter(step => step.startsWith('grant:') || step === 'launch');
    assert.deepEqual(commands, ['grant:camera', 'grant:microphone', 'grant:photos', 'launch']);
    assert.deepEqual(f.receipt.preGrants.map(row => [row.service, row.status, row.readback]),
      ['camera', 'microphone', 'photos'].map(service => [service, 'ACKNOWLEDGED', 'UNVERIFIED']));
    const launches = commands.length;
    for (const value of ['', 'camera,camera', 'all', 'camera, microphone'])
      await assert.rejects(f.actions.launch({ bundle, 'pre-grant': value }), /--pre-grant/);
    assert.equal(f.trace.filter(step => step.startsWith('grant:') || step === 'launch').length, launches);
    f.bdc.grantPrivacy = async () => { throw Error('provider grant unsupported'); };
    await f.actions.launch({ bundle, 'pre-grant': 'camera' });
    assert.equal(f.receipt.preGrants.at(-1).status, 'UNVERIFIED');
    assert.equal(typeof f.receipt.preGrants.at(-1).failure, 'string');
    assert(f.receipt.preGrants.at(-1).failure.length > 0);
    assert.equal(f.trace.filter(step => step === 'launch').length, 2);
    f.bdc.grantPrivacy = async () => { f.invalidate(); throw Error('provider grant failed'); };
    await assert.rejects(f.actions.launch({ bundle, 'pre-grant': 'camera' }), /lease lost/);
    assert.equal(f.trace.filter(step => step === 'launch').length, 2);
  }
  for (const os of ['18.0', '26.2', '27.0', 'UNVERIFIED']) {
    const f = fixture({ os });
    await f.actions.install(appOpts);
    let invoked = 0, promptReads = 0;
    f.bdc.grantPrivacy = async () => { invoked++; };
    f.bdc.alert = async () => { promptReads++; return { text: '', buttons: [] }; };
    const result = await f.actions.launch({ bundle, 'pre-grant': 'camera,microphone,photos' });
    assert.equal(invoked, 0, os);
    assert.equal(result.dispatchAcknowledged, true, os);
    assert(promptReads > 0, os);
    assert.deepEqual(result.preGrants, f.receipt.preGrants);
    assert.deepEqual(result.preGrants.map(row => [row.service, row.status, row.readback]),
      ['camera', 'microphone', 'photos'].map(service => [service, 'UNSUPPORTED', 'UNVERIFIED']));
    assert.match(result.preGrants[0].reason, os === 'UNVERIFIED' ? /version is unverified/ : /physical iOS 18 and later/);
    await f.clean();
  }
  {
    const options = ['--by', by, '--project', project, '--task', task, '--artifact', '/fixture.ipa',
      '--pre-grant', 'camera,microphone,photos'];
    const received = [];
    const deps = { root, dir, inspect: async () => ({ bundle, name: identity.name, sha256 }),
      leaseCli: async (_verb, _args, { operate }) => {
        await operate(async (action, opts) => { received.push([action, opts]); return {}; });
        return { status: 'PASS', cleanup: { release: 'generation absent' } };
      } };
    assert.equal((await doraRunTest('dora-ios', options, deps)).status, 'PASS');
    assert.equal(received.find(([action]) => action === 'launch')[1]['pre-grant'], 'camera,microphone,photos');
    assert(!received.find(([action]) => action === 'install')[1]['pre-grant']);
    await assert.rejects(doraRunTest('dora-android', options, deps), /iOS only/);
  }
  {
    const f = fixture(), out = path.join(dir, 'region.json');
    assert.equal(routesDoraIos('region', 'dora-ios'), true);
    await assert.rejects(f.actions.region({ bundle }), /no verified install/);
    await f.actions.install(appOpts);
    let captures = 0;
    f.bdc.startLogs = (_, seconds, timeout, options) => {
      assert.equal(options.armQuiet, true);
      assert.equal(seconds, 15);
      captures++;
      return { ready: Promise.resolve({ armedAt: '2026-12-16T12:00:00Z' }), startWindow: () => true, async finish(pid, select) {
        assert.equal(pid, 7);
        assert.equal(typeof select, 'function');
        return select('Dec 16 12:00:00 Fixture[7] <Notice>: TTK_REGION {"loggedIn":true,"accountRegion":"US","ignored":"discarded"}\n');
      }, async close() {} };
    };
    f.bdc.regionValue = async key => ({ Locale: 'en_SG', TimeZone: 'Asia/Singapore' })[key];
    await f.actions.launch({ bundle, 'region-check': true });
    const result = await f.actions.region({ bundle, 'expect-region': 'sg', out });
    assert.equal(captures, 1);
    assert.equal(result.verdict, 'MISMATCH');
    assert.equal(result.fields.sysRegion.value, 'SG');
    assert.equal(result.fields.timezone.source, 'ios:bdc-deviceinfo:TimeZone');
    assert(!fs.readFileSync(out, 'utf8').includes('discarded'));
    await f.actions.terminate({ bundle });
    assert.equal((await f.actions.region({ bundle })).verdict, 'UNVERIFIED');
    await f.clean();
  }
  {
    const f = fixture();
    f.bdc.stage = async () => ({ ...f.stage(bundle), unattendedMarker: 'TTK_UNATTENDED_TEST' });
    await f.actions.install(appOpts);
    let launches = 0, accepts = 0, captureStarts = 0;
    const launch = f.bdc.launch;
    f.bdc.launch = async (id, timeout, env) => {
      assert.deepEqual(env, ['OS_ACTIVITY_DT_MODE=1']);
      if (++launches > 1) assert.equal(await f.bdc.processExists(bundle), false);
      await launch(id, timeout);
    };
    f.bdc.process = async () => await f.bdc.processExists(bundle) && 6 + launches;
    f.bdc.alert = async () => accepts ? { text: '', buttons: [] } : {
      text: 'Allow “Fixture” to Use Wireless Data?', buttons: ['WLAN Only', 'WLAN & Cellular', 'Don’t Allow'],
    };
    f.bdc.acceptAlert = async (_, button) => { assert.equal(button, 'WLAN & Cellular'); accepts++; };
    f.bdc.startLogs = (_, seconds, timeout, options) => {
      assert.equal(options.armQuiet, true);
      assert.equal(seconds, captureStarts++ ? 75 : 15);
      return { ready: Promise.resolve({ armedAt: '2026-12-16T12:00:00Z' }),
        startWindow() { f.trace.push('start-window'); return true; },
        async finish() { throw Object.assign(Error('watchdog'), { code: 'TIMEOUT' }); },
        async readPartial(pid, select) {
          assert.equal(pid, 6 + launches);
          return select('Dec 16 12:00:00 Fixture[7] <Notice>: TTK_REGION {"loggedIn":false}\n'
            + 'Dec 16 12:00:01 Fixture[8] <Notice>: TTK_AUTOLOGIN success\n'
            + 'Dec 16 12:00:02 Fixture[8] <Notice>: TTK_REGION {"loggedIn":true,"accountRegion":"SG","ignored":"drop-me"}\n'
            + 'Dec 16 12:00:03 Fixture[8] <Notice>: TTK_REGION {"loggedIn":false}');
        }, async close() {} };
    };
    await assert.rejects(f.actions.launch({ bundle, 'region-check': true, 'region-retry': true }), /verified stop/);
    const first = await f.actions.launch({ bundle, 'region-check': true });
    assert.deepEqual(first.capture, { status: 'PARTIAL', seconds: 15, pid: 7, markers: { region: { loggedIn: false } } });
    assert.equal(first.alerts[0].permission, 'wireless-data');
    assert.equal(f.receipt.permissionGrants[0].permission, 'wireless-data');
    assert.equal((await f.actions.terminate({ bundle })).running, false);
    const retry = await f.actions.launch({ bundle, 'region-check': true, 'region-retry': true });
    assert.equal(retry.coldStart.processAbsent, true);
    assert.deepEqual(retry.capture, { status: 'PARTIAL', seconds: 75, pid: 8,
      markers: { region: { loggedIn: true, accountRegion: 'SG' }, autoLogin: { result: 'success' } } });
    assert(f.trace.indexOf('start-window') < f.trace.indexOf('launch'));
    assert.equal(accepts, 1);
    const result = await f.actions.region({ bundle, 'expect-region': 'SG', 'launch-only': true });
    assert.equal(result.verdict, 'MATCH');
    assert.equal(result.fields.accountRegion.value, 'SG');
    assert.equal(captureStarts, 2);
    await f.clean();
  }
  {
    const f = fixture();
    await f.actions.install(appOpts);
    f.bdc.startLogs = () => ({ ready: Promise.resolve(null), async close() {} });
    const launch = await f.actions.launch({ bundle, 'region-check': true });
    assert.equal(launch.dispatchAcknowledged, true);
    assert.equal(launch.capture.status, 'UNVERIFIED');
    f.bdc.startLogs = () => assert.fail('launch-only region must not collect a fresh stream');
    assert.equal((await f.actions.region({ bundle, 'expect-region': 'SG', 'launch-only': true })).verdict, 'UNVERIFIED');
    await f.clean();
  }
  {
    const urls = ['fixturescheme'];
    const env = ['WEBVIEW_STDOUT_LOG=1', 'OS_ACTIVITY_DT_MODE=1'];
    const url = 'fixturescheme://studio/create?sticker_id=123';
    const f = fixture();
    f.bdc.stage = async () => ({ ...f.stage(bundle), urlSchemes: urls, unattendedMarker: 'TTK_UNATTENDED_TEST' });
    await assert.rejects(f.actions.launch({ bundle, env }), /no verified install/);
    await f.actions.install(appOpts);
    const launch = f.bdc.launch;
    f.bdc.launch = async (id, timeout, values) => { assert.deepEqual(values, env); await launch(id, timeout); };
    f.bdc.startLogs = (app, seconds) => {
      assert.equal(app.bundle, bundle); assert.equal(seconds, 300);
      f.trace.push('capture-ready');
      return { ready: Promise.resolve('2027-01-15T07:59:59.000Z'), startWindow: () => true,
        async finish() { return 'fixture debug os_log entry\n'; }, async close() { f.trace.push('capture-close'); } };
    };
    const out = path.join(dir, 'launch-syslog.log');
    const result = await f.actions.launch({ bundle, env, out, seconds: '300', 'terminate-existing': 'true' });
    assert.equal(result.ownBuild.source, 'compiled-unattended-marker');
    assert.deepEqual(result.coldStart, { terminateSent: false, processAbsent: true });
    assert(Date.parse(result.captureStartAt) < Date.parse(result.dispatchAt));
    assert.equal(f.receipt.lastDiagnosticLaunch.dispatchAt, result.dispatchAt);
    assert(f.trace.indexOf('capture-ready') < f.trace.indexOf('launch'));
    assert.equal(result.capture.level, 'provider-default');
    assert.equal(result.capture.stdoutCaptured, false);
    assert.equal(result.capture.pid, 7);
    assert.equal(result.capture.status, 'VERIFIED');
    assert.equal(fs.readFileSync(out, 'utf8'), 'fixture debug os_log entry\n');
    let coldDispatches = 0;
    f.bdc.openUrl = async (id, target) => {
      assert.equal(id, bundle); assert.equal(target, url); assert.equal(await f.bdc.processExists(bundle), false);
      coldDispatches++; f.trace.push('open'); await launch();
    };
    const before = f.trace.filter(value => value === 'terminate').length;
    for (const opts of [{ env }, { 'payload-url': 'https://example.test/' }, { seconds: '301', out: path.join(dir, 'unused.log') }]) {
      await assert.rejects(f.actions.launch({ bundle, 'payload-url': url, ...opts }), /cannot pass launch environment|custom URL scheme|1\.\.300/);
    }
    assert.equal(f.trace.filter(value => value === 'terminate').length, before);
    const cold = await f.actions.launch({ bundle, 'payload-url': url });
    assert.deepEqual(cold.coldStart, { bundle, terminateSent: true, processAbsent: true, dispatchAcknowledged: true, finalForeground: true });
    assert(f.trace.indexOf('terminate') < f.trace.indexOf('open'));
    f.bdc.terminate = async () => {}; // An acknowledged stop without absence cannot launch a URL.
    await assert.rejects(f.actions['open-url']({ bundle, url, 'terminate-existing': 'true' }), /not verified absent/);
    assert.equal(coldDispatches, 1);
    await f.clean();
  }
  {
    // T506 v4 phone 2: command entered at 16:41:16.617Z; the first relay
    // record was Dec 12 00:42:29 device-local (16:42:29Z). Keep that gap
    // on a virtual clock and deliver the first record only when asked.
    const enteredAt = Date.parse('2026-12-11T16:41:16.617Z');
    const firstLine = '2026-12-11T16:42:29.000Z';
    const url = 'fixturescheme://open?fixture=1';
    let clock = enteredAt;
    const f = fixture({ clock: () => clock });
    f.bdc.stage = async () => ({ ...f.stage(bundle), urlSchemes: ['fixturescheme'], unattendedMarker: 'TTK_UNATTENDED_TEST' });
    await f.actions.install(appOpts);
    let ready, begin;
    const started = new Promise(resolve => { begin = resolve; });
    f.bdc.startLogs = () => {
      f.trace.push('capture-start');
      const streamReady = new Promise(resolve => { ready = resolve; });
      begin();
      return { ready: streamReady, startWindow: () => true,
        async finish() { return 'Dec 12 00:42:29 fixture Fixture[7] <Notice>: pre-dispatch marker\n'; },
        async close() { f.trace.push('capture-close'); } };
    };
    f.bdc.openUrl = async () => { f.trace.push('open-url'); await f.bdc.launch(); };
    const out = path.join(dir, 'timing-regression.log');
    const result = f.actions['open-url']({ bundle, url, out, seconds: '120', 'terminate-existing': 'true' });
    await started;
    assert(!f.trace.includes('open-url') && !fs.existsSync(out));
    clock = Date.parse(firstLine);
    ready(firstLine);
    clock += 150;
    const report = await result;
    assert.equal(report.captureStartAt, firstLine);
    assert.equal(report.dispatchAt, new Date(clock).toISOString());
    assert.equal(f.receipt.lastDiagnosticLaunch.captureStartAt, firstLine);
    assert.equal(f.receipt.lastDiagnosticLaunch.dispatchAt, report.dispatchAt);
    assert.equal(report.foreground, true);
    assert.match(fs.readFileSync(out, 'utf8'), /^Dec 12 00:42:29/);
    assert.equal(f.trace.at(-1), 'capture-close');
    f.bdc.startLogs = (_app, _seconds, _timeout, { armQuiet }) => {
      assert.equal(armQuiet, true);
      return { ready: Promise.resolve({ armedAt: firstLine }), startWindow: () => true,
        async finish(pid) { assert.equal(pid, 7); return ''; }, async close() {} };
    };
    const quiet = path.join(dir, 'armed-without-logs.log');
    const quietResult = await f.actions['open-url']({ bundle, url, out: quiet, 'allow-quiet-relay': 'true' });
    assert.equal(quietResult.capture.code, 'LOG_CAPTURE_FAILED');
    assert.equal(quietResult.captureArmedAt, firstLine);
    assert.equal(quietResult.captureStartAt, null);
    assert.equal(quietResult.capture.status, 'UNVERIFIED');
    assert.equal(quietResult.capture.markers, 'UNVERIFIED');
    assert.equal(quietResult.capture.archiveFallback.code, 'BDC_LOG_ARCHIVE_UNAVAILABLE');
    assert(!fs.existsSync(quiet));
    for (const [verb, options, captureStartAt] of [
      ['launch', {}, null], ['open-url', { url }, firstLine],
    ]) {
      const out = path.join(dir, `not-ready-${verb}.log`);
      f.bdc.startLogs = () => ({ ready: Promise.resolve(captureStartAt), startWindow: () => false,
        async close() { f.trace.push('capture-close'); } });
      const before = f.trace.filter(value => ['open-url', 'launch'].includes(value)).length;
      const launched = await f.actions[verb]({ bundle, ...options, out });
      assert.equal(launched.capture.code, 'LOG_CAPTURE_NOT_READY');
      assert.equal(launched.captureStartAt, captureStartAt);
      assert.equal(launched.capture.status, 'UNVERIFIED');
      assert.equal(launched.capture.advisory, true);
      assert.equal(f.trace.filter(value => ['open-url', 'launch'].includes(value)).length, before + (verb === 'open-url' ? 2 : 1));
      assert.equal(f.trace.at(-1), 'capture-close');
      assert(!fs.existsSync(out));
    }
    const fallbackOut = path.join(dir, 'fallback-closed.log');
    let windows = 0, attempts = 0;
    f.bdc.startLogs = () => ({ ready: Promise.resolve(firstLine), startWindow: () => ++windows === 1,
      async close() { f.trace.push('capture-close'); } });
    f.bdc.openUrl = async () => { attempts++; throw Error('BDC command did not confirm success'); };
    await assert.rejects(f.actions['open-url']({ bundle, url, out: fallbackOut, 'fallback-url': url.split('?')[0] }), error => {
      assert.equal(error.message, 'BDC command did not confirm success');
      assert.equal(error.captureTiming.dispatched, true);
      assert.equal(error.captureEvidence.status, 'UNVERIFIED');
      assert.equal(error.captureTiming.fallbackDispatchAt, new Date(clock).toISOString());
      return true;
    });
    assert.equal(attempts, 2);
    assert.equal(windows, 2);
    assert(!fs.existsSync(fallbackOut));
    await f.clean();
  }
  for (const mode of ['start-error', 'ready-error', 'finish-error', 'lost-lease']) {
    const f = fixture();
    f.bdc.stage = async () => ({ ...f.stage(bundle), unattendedMarker: 'TTK_UNATTENDED_TEST' });
    await f.actions.install(appOpts);
    const launch = f.bdc.launch;
    f.bdc.launch = async (...args) => {
      assert.deepEqual(args[2], ['OS_ACTIVITY_DT_MODE=1']);
      return launch(...args);
    };
    f.bdc.startLogs = () => {
      if (mode === 'start-error') throw Error('relay unavailable');
      if (mode === 'lost-lease') f.invalidate();
      return { ready: mode === 'ready-error' ? Promise.reject(Error('relay exited'))
        : Promise.resolve('2026-12-17T00:00:00Z'), startWindow: () => true,
        async finish() { throw Error('relay disconnected'); },
        async readPartial() { throw Error('no partial file'); },
        async close() { throw Error('relay already closed'); } };
    };
    const options = { bundle, out: path.join(dir, `capture-${mode}.log`) };
    if (mode === 'lost-lease') {
      await assert.rejects(f.actions.launch(options), /lease lost/);
      assert(!f.trace.includes('launch'));
    } else {
      const result = await f.actions.launch(options);
      assert.equal(result.dispatchAcknowledged, true);
      assert.equal(result.capture.status, 'UNVERIFIED');
      assert.equal(result.capture.markers, 'UNVERIFIED');
      assert.equal(f.trace.filter(value => value === 'launch').length, 1);
      await f.clean();
    }
  }
  {
    const f = fixture();
    const env = ['WEBVIEW_STDOUT_LOG=1'];
    await f.actions.install(appOpts);
    await assert.rejects(f.actions.launch({ bundle, env }), /unattended marker|test-pinned/);
    writeCards({ ...asked, testArtifactSha256: 'b'.repeat(64) }, answered);
    await assert.rejects(f.actions.launch({ bundle, env, 'approved-card': id }), /SHA-256 is not approved/);
    assert(!f.trace.includes('launch'));
    writeCards(asked, answered);
    const result = await f.actions.launch({ bundle, env, 'approved-card': id });
    assert.deepEqual(result.ownBuild, { source: 'installed-test-pin', sha256, card: id });
    writeCards(asked, answered, { ...answered, approved: false });
    await assert.rejects(f.actions.launch({ bundle, 'terminate-existing': 'true', 'approved-card': id }), /approval card must be answered/);
    assert(!f.trace.includes('terminate'));
    await f.clean();
  }
  {
    const f = fixture();
    const stage = f.bdc.stage;
    f.bdc.stage = async (...args) => ({ ...await stage(...args), urlSchemes: ['fixturescheme'] });
    await f.actions.install(appOpts);
    let running = true, opens = 0, checks = [];
    f.bdc.terminate = async () => { running = false; };
    f.bdc.processExists = async () => { checks.push('process'); return running; };
    f.bdc.foreground = async (id, _timeout, evidence) => {
      assert.equal(id, bundle);
      checks.push('foreground');
      evidence?.({ bundleMatches: Number(running) });
      return running;
    };
    f.bdc.openUrl = async () => { assert(!running); opens++; running = true; checks.push('open'); };
    const opts = { bundle, url: 'fixturescheme://studio/create?sticker_id=123', 'cold-start': 'true',
      'alert-proof': path.join(dir, 'cold-prompt.json') };
    await assert.rejects(f.actions['open-url'](opts), /not verified absent/);
    await f.actions.terminate({ bundle });
    running = true;
    await assert.rejects(f.actions['open-url'](opts), /not verified absent/);
    assert.equal(opens, 0);
    await f.actions.terminate({ bundle });
    checks = [];
    const result = await f.actions['open-url'](opts);
    assert.deepEqual(checks, ['process', 'open', 'foreground']);
    assert.deepEqual(result.coldStart, { bundle, terminatedAt: new Date(1_800_000_000_000).toISOString(),
      processAbsent: true, dispatchAcknowledged: true, finalForeground: true });
    await assert.rejects(f.actions['open-url'](opts), /recent verified termination/);
    assert.equal(opens, 1);
    await f.clean();
  }
  {
    const f = fixture();
    const stage = f.bdc.stage;
    f.bdc.stage = async (...args) => ({ ...await stage(...args), urlSchemes: ['fixturescheme'] });
    await f.actions.install(appOpts);
    let dispatches = 0, inForeground = false;
    f.bdc.processExists = async () => { throw new Error('unverified'); };
    f.bdc.openUrl = async () => { dispatches++; inForeground = true; };
    f.bdc.foreground = async () => inForeground;
    const outcome = await f.actions.terminate({ bundle, diagnostic: 'true' });
    assert.equal(outcome.running, 'UNVERIFIED');
    const opts = { bundle, url: 'fixturescheme://studio/create?sticker_id=123', 'cold-start': 'diagnostic',
      'alert-proof': path.join(dir, 'diagnostic-cold-prompt.json') };
    const result = await f.actions['open-url'](opts);
    assert(result.foreground);
    assert.equal(result.coldStart.processAbsent, 'UNVERIFIED');
    assert.equal(result.coldStart.terminationReadback, 'UNVERIFIED');
    assert.equal(dispatches, 1);
    await assert.rejects(f.actions['open-url'](opts), /recent owned termination/);
    f.bdc.point = async () => { throw Object.assign(new Error('fixture deadline'), { code: 'TIMEOUT' }); };
    f.bdc.tap = async () => assert.fail('unsafe coordinate must not be tapped');
    const tap = await f.actions.tap({ bundle, diagnostic: 'true', 'alert-proof': path.join(dir, 'diagnostic-tap.json') });
    assert.equal(tap.tapped, false);
    assert.match(tap.diagnostic, /no tap sent/);
    await f.clean();
  }
  {
    const f = fixture();
    await f.actions.install(appOpts);
    const proof = path.join(dir, 'apple-verification.json');
    let before = { text: 'Apple账户验证\nfixture account body', buttons: ['设置', '以后'] };
    f.bdc.alert = async () => before;
    f.bdc.acceptAlert = async (_id, button) => {
      assert.equal(button, '以后');
      assert(fs.existsSync(proof.replace(/\.json$/, '.png')));
      const captured = JSON.parse(fs.readFileSync(proof));
      assert.equal(captured.text, 'Apple账户验证\n[account verification body withheld]');
      before = { text: '', buttons: [] };
    };
    const result = await f.actions.alert({ bundle, 'alert-proof': proof, 'dismiss-apple-verification': 'true' });
    assert.deepEqual(result.alerts, [{ kind: 'system-alert', button: '以后', alertText: 'Apple账户验证', clearance: 'VERIFIED', dismissal: 'apple-account-verification' }]);
    assert.equal(f.receipt.alertDismissals[0].button, '以后');
    assert.equal(f.receipt.permissionGrants, undefined);
    await f.clean();
  }
  for (const scenario of ['camera', 'camera-zh', 'camera-foreign', 'no-prompt', 'unknown', 'unverified-clearance', 'still-out-of-foreground']) {
    const grantsExpected = !['camera-foreign', 'no-prompt'].includes(scenario);
    const succeeds = !['camera-foreign', 'no-prompt', 'still-out-of-foreground'].includes(scenario);
    const clearanceUnverified = ['unverified-clearance', 'still-out-of-foreground'].includes(scenario);
    const grant = scenario === 'camera-zh' ? '允许' : scenario === 'unknown' ? 'OK' : 'Allow';
    const f = fixture();
    const stage = f.bdc.stage;
    f.bdc.stage = async (...args) => ({ ...await stage(...args), urlSchemes: ['fixturescheme'] });
    await f.actions.install(appOpts);
    const noAlert = { text: '', buttons: [] };
    let before = noAlert, inForeground = true, dispatches = 0, grants = 0;
    f.bdc.foreground = async (id, _timeout, evidence) => {
      assert.equal(id, bundle);
      evidence?.({ bundleMatches: Number(inForeground) });
      return inForeground;
    };
    f.bdc.openUrl = async () => {
      dispatches++;
      inForeground = false;
      if (scenario === 'unknown') before = { text: 'Fixture confidentiality reminder', buttons: ['OK'] };
      else if (scenario === 'camera-zh' || scenario === 'camera-foreign') {
        const owner = scenario === 'camera-zh' ? 'Fixture' : 'Fixture Helper';
        before = { text: `“${owner}”想访问相机。\n可拍摄照片和视频并应用特效。`, buttons: ['不允许', '允许'] };
      }
      else if (scenario !== 'no-prompt') before = { text: '"Fixture" Would Like to Access the Camera', buttons: ["Don't Allow", 'Allow'] };
    };
    const proof = path.join(dir, scenario + '-url-prompt.json');
    f.bdc.alert = async () => before;
    f.bdc.acceptAlert = async (id, button) => {
      assert.deepEqual([id, button], [bundle, grant]);
      assert(fs.existsSync(proof) && fs.existsSync(proof.replace(/\.json$/, '.png')));
      grants++;
      before = clearanceUnverified ? { ...noAlert, probe: 'unavailable' } : noAlert;
      inForeground = succeeds;
    };
    const action = () => f.actions['open-url']({ bundle, url: 'fixturescheme://openShoot', 'alert-proof': proof });
    const result = await action();
    if (succeeds && scenario !== 'unverified-clearance') {
      assert(result.foreground === true && result.evidence.bundleMatches === 1);
      assert.deepEqual(result.alerts.map(({ button }) => button), [grant]);
      assert.deepEqual(f.receipt.openUrlPermissionRecovery[0].finalEvidence, { bundleMatches: 1 });
    } else {
      assert.equal(result.advisory, true);
      assert.equal(result.foreground, 'UNVERIFIED');
      assert.equal(result.alertReadback, 'NO_PROMPT_SEEN');
    }
    assert.equal(dispatches, 1);
    assert.equal(grants, Number(grantsExpected));
    assert.equal(fs.existsSync(proof), grantsExpected);
    if (grants) {
      assert.equal(f.receipt.permissionGrants[0].button, grant);
      assert.equal(f.receipt.permissionGrants[0].clearance, clearanceUnverified ? 'NO_PROMPT_SEEN' : 'VERIFIED');
    }
    await f.clean();
    assert.equal(f.receipt.cleanup.apps, 'verified');
  }
  {
    const url = 'fixturescheme://openShoot?sticker_id=123';
    const f = fixture();
    const stage = f.bdc.stage;
    f.bdc.stage = async (...args) => ({ ...await stage(...args), urlSchemes: ['fixturescheme'] });
    let checks = [], staysForeground = true, isForeground = true;
    f.bdc.foreground = async (id, _timeout, evidence) => {
      assert.equal(id, bundle);
      checks.push('foreground');
      evidence?.({ bundleMatches: Number(isForeground) });
      return isForeground;
    };
    f.bdc.openUrl = async (id, target) => {
      assert.deepEqual([id, target], [bundle, url]);
      checks.push('open-url');
      isForeground = staysForeground;
    };
    await assert.rejects(f.actions['open-url']({ bundle, url }), /no verified install/);
    await f.actions.install(appOpts);
    for (const wrong of ['https://example.test', 'other://openShoot', 'fixturescheme://user@openShoot', url + '#fragment']) {
      await assert.rejects(f.actions['open-url']({ bundle, url: wrong }), /declared by the verified IPA/);
    }
    assert.deepEqual(checks, []);
    isForeground = false;
    await assert.rejects(f.actions['open-url']({ bundle, url }), /before URL dispatch/);
    assert.deepEqual(checks, ['foreground']);
    checks = [];
    isForeground = true;
    assert.deepEqual(await f.actions['open-url']({ bundle, url }), { bundle, scheme: 'fixturescheme',
      outcome: 'ACKNOWLEDGED', foreground: true, evidence: { bundleMatches: 1 } });
    assert.deepEqual(checks, ['foreground', 'open-url', 'foreground']);
    staysForeground = false;
    checks = [];
    const fallback = 'fixturescheme://openShoot';
    assert.equal((await f.actions['open-url']({ bundle, url, 'fallback-url': fallback })).alertReadback, 'NO_PROMPT_SEEN');
    assert.deepEqual(checks, ['foreground', 'open-url', 'foreground']);
    checks = [];
    isForeground = true;
    f.bdc.openUrl = async (id, target) => {
      assert.equal(id, bundle);
      checks.push(target);
      if (target === url) throw new Error('BDC command did not confirm success');
      assert.equal(target, fallback);
    };
    const retried = await f.actions['open-url']({ bundle, url, 'fallback-url': fallback });
    assert.equal(retried.fallbackUsed, true);
    assert.deepEqual(checks, ['foreground', url, 'foreground', fallback, 'foreground']);
    checks = [];
    f.bdc.openUrl = async () => { checks.push('open-url'); throw new Error('private BDC: timed out'); };
    await assert.rejects(f.actions['open-url']({ bundle, url, 'fallback-url': fallback }), /timed out/);
    assert.deepEqual(checks, ['foreground', 'open-url']);
    await f.clean();
    assert.equal(f.receipt.cleanup.apps, 'verified');
  }
  {
    const f = fixture();
    await f.actions.install(appOpts);
    const observation = { text: 'Fixture would like your location\nThe test uses this permission.',
      buttons: ['Allow Once', 'Allow While Using App', "Don't Allow"] };
    let active = true, tapped = false;
    f.bdc.alert = async () => active ? observation : { text: '', buttons: [] };
    f.bdc.acceptAlert = async (_bundle, button) => {
      assert(fs.existsSync(path.join(dir, 'grant-proof.png')));
      assert.equal(button, 'Allow While Using App');
      tapped = true;
      active = false;
    };
    const launch = await f.actions.launch({ bundle, 'alert-proof': path.join(dir, 'launch-proof.json') });
    assert.equal(launch.outcome, 'PROMPT_OBSERVED');
    assert(!tapped);
    const evidence = JSON.parse(fs.readFileSync(launch.prompt.proof));
    assert.equal(evidence.title, 'Fixture would like your location');
    assert.equal(evidence.text, observation.text);
    assert.deepEqual(evidence.buttons, observation.buttons);
    assert(fs.readFileSync(launch.prompt.screenshot.path).equals(png));
    const observed = await f.actions.alert({ bundle, 'observe-only': 'true', 'alert-proof': path.join(dir, 'observed-proof.json') });
    assert(!tapped && fs.existsSync(observed.prompt.screenshot.path));
    await f.actions.alert({ bundle, 'alert-proof': path.join(dir, 'grant-proof.json') });
    assert(tapped);
    assert.deepEqual(f.receipt.permissionGrants, [{ bundle, at: new Date(1_800_000_000_000).toISOString(),
      kind: 'system-alert', button: 'Allow While Using App', alertText: observation.text, clearance: 'VERIFIED' }]);
    await f.clean();
  }
  {
    const f = fixture();
    await f.actions.install(appOpts);
    await f.actions.launch({ bundle });
    const modal = { text: 'Fixture confidentiality reminder', buttons: ['OK'] };
    let afterTap = false;
    f.bdc.alert = async () => afterTap ? modal : { text: '', buttons: [] };
    f.bdc.tap = async () => { afterTap = true; };
    const originalForeground = f.bdc.foreground;
    f.bdc.foreground = async (...args) => !afterTap && originalForeground(...args);
    f.bdc.acceptAlert = async () => assert.fail('capture-only tap must not accept alerts');
    const step = await f.actions.tap({ bundle, 'alert-proof': path.join(dir, 'tap-proof.json') });
    assert(step.tapped && afterTap);
    assert.equal(step.prompt, undefined);
    const pre = await f.actions.tap({ bundle, 'alert-proof': path.join(dir, 'pre-tap-proof.json') });
    assert.equal(pre.tapped, false);
    assert.equal(JSON.parse(fs.readFileSync(pre.prompt.proof)).title, modal.text);
    assert(fs.existsSync(pre.prompt.screenshot.path));
    await f.clean();
  }
  {
    const f = fixture();
    await f.actions.install(appOpts);
    await f.actions.launch({ bundle });
    const phases = [];
    const checkApp = f.bdc.app;
    f.bdc.app = async (...args) => { phases.push('app'); return checkApp(...args); };
    f.bdc.alert = async () => assert.fail('healthy tap must not poll alerts');
    f.bdc.foreground = async () => { phases.push('foreground'); return true; };
    f.bdc.tap = async () => phases.push('tap');
    const opts = { bundle, x: '12', y: '34' };
    assert((await f.actions.tap(opts)).tapped);
    assert((await f.actions.tap(opts)).tapped);
    assert.deepEqual(phases, ['app', 'foreground', 'tap', 'foreground', 'tap']);
    await f.clean();
  }
  {
    const f = fixture();
    const stage = f.bdc.stage;
    f.bdc.stage = async (...args) => ({ ...await stage(...args), urlSchemes: ['fixturescheme'] });
    await f.actions.install(appOpts);
    let calls = 0;
    f.bdc.processExists = async () => false;
    f.bdc.openUrl = async () => { calls++; };
    f.bdc.foreground = async () => calls > 0;
    const result = await f.actions['open-url']({ bundle, url: 'fixturescheme://studio/create?sticker_id=123',
      'cold-start': 'true', 'alert-proof': path.join(dir, 'fresh-cold.json') });
    assert.equal(calls, 1);
    assert.deepEqual(result.coldStart, { bundle, freshInstall: true, processAbsent: true,
      dispatchAcknowledged: true, finalForeground: true });
    await f.clean();
  }
  {
    const f = fixture();
    await f.actions.install(appOpts);
    await f.actions.launch({ bundle });
    f.bdc.viewport = async () => ({ width: 1, height: 1 });
    const shot = await f.actions.screenshot({ bundle, out: path.join(dir, 'geometry.png'), 'verify-viewport': 'true' });
    assert.equal(shot.viewport.scale, 1);
    const cached = [];
    f.bdc.point = async (_bundle, _opts, _timeout, prior, timing) => {
      cached.push(prior);
      if (prior) timing({ viewportSource: 'verified-screenshot', viewportMs: 500 });
      return ['12', '34'];
    };
    await f.actions.tap({ bundle, 'x-fraction': '0.5', 'y-fraction': '0.9' });
    await f.actions.tap({ bundle, 'x-fraction': '0.5', 'y-fraction': '0.9' });
    assert.equal(cached[0].sha256, shot.screenshot.sha256);
    assert.equal(cached[1], undefined);
    assert.equal(f.receipt.tapEvidence[0].screenshotSha256, shot.screenshot.sha256);
    assert(Number.isFinite(f.receipt.tapEvidence[0].bdcTapMs));
    await f.clean();
  }
  {
    const url = 'https://voffline.byted.org/build/1000001/Fixture.ipa';
    const artifact = path.join(dir, 'remote.ipa');
    const debugLog = path.join(dir, 'remote.log');
    const urlReceipt = path.join(dir, 'remote.json');
    const verification = { bytes: 1024, sha256, urlSha256: createHash('sha256').update(url).digest('hex'),
      elapsedMs: 1000, startedAt: new Date(1_799_999_998_000).toISOString(), finishedAt: new Date(1_799_999_999_000).toISOString() };
    const record = { version: 1, artifact, ...verification };
    fs.writeFileSync(urlReceipt, JSON.stringify(record), { mode: 0o600 });
    const f = fixture();
    const installStaged = f.bdc.installStaged;
    f.bdc.installStaged = (ipa, timeout, debug, remote) => {
      assert.deepEqual([timeout, debug, remote], [1_500_000, debugLog, url]);
      f.trace.push('remote-install-args');
      return installStaged(ipa);
    };
    const opts = { ...appOpts, url, artifact, 'diagnostic-log': debugLog, 'url-receipt': urlReceipt };
    const result = await f.actions.install(opts);
    assert.equal(result.install.transport, 'dora-url-resign');
    assert.deepEqual(f.receipt.urlVerification, verification);
    assert(f.trace.indexOf('inventory') < f.trace.indexOf('quarantine'));
    assert(f.trace.indexOf('quarantine') < f.trace.indexOf('install'));
    await f.clean();
    assert.equal(f.receipt.cleanup.apps, 'verified');
    assert(f.trace.includes('uninstall'));
    for (const override of [{ sha256: 'b'.repeat(64) }, { urlSha256: 'b'.repeat(64) },
      { artifact: '/wrong.ipa' }, { startedAt: new Date(1_799_996_399_000).toISOString(), finishedAt: new Date(1_799_996_399_999).toISOString() },
      { finishedAt: new Date(1_800_000_000_001).toISOString() }]) {
      fs.writeFileSync(urlReceipt, JSON.stringify({ ...record, ...override }));
      const wrong = fixture();
      await assert.rejects(wrong.actions.install(opts), /stale or does not match/);
      assert(!wrong.trace.includes('stage') && !wrong.trace.includes('quarantine') && !wrong.trace.includes('install'));
    }
    fs.writeFileSync(urlReceipt, JSON.stringify(record));
    const noReceipt = fixture();
    await assert.rejects(noReceipt.actions.install({ ...opts, 'url-receipt': undefined }), /pre-verified URL receipt/);
    fs.chmodSync(urlReceipt, 0o644);
    await assert.rejects(noReceipt.actions.install(opts), /private and bounded/);
    fs.chmodSync(urlReceipt, 0o600);
    const changed = fixture();
    const stage = changed.bdc.stage;
    changed.bdc.stage = async (...args) => {
      fs.writeFileSync(urlReceipt, JSON.stringify({ ...record, bytes: 1234 }));
      return stage(...args);
    };
    await assert.rejects(changed.actions.install(opts), /receipt changed/);
    assert(!changed.trace.includes('quarantine') && !changed.trace.includes('install'));
    fs.writeFileSync(urlReceipt, JSON.stringify(record));
    const shortLease = fixture({ leaseMs: 1_400_000 });
    await assert.rejects(shortLease.actions.install(opts), /not enough verified lease time/);
    assert(!shortLease.trace.includes('stage') && !shortLease.trace.includes('install'));
    assert.equal(urlFetchMs, 1_800_000);
  }
  const approve = (opts = appOpts, leaseProject = project) => approveInstall(root, leaseProject, opts);
  for (const rows of [[asked], [asked, { ...answered, approved: false }],
    [{ ...asked, devices: ['iphone11'] }, answered], [{ ...asked, deviceTestTransport: undefined }, answered],
    [{ ...asked, deviceTestTransport: 'local' }, answered], [{ ...asked, testArtifactSha256: undefined }, answered],
    [{ ...asked, testArtifactSha256: ['b'.repeat(64)] }, answered],
    [{ ...asked, testArtifactSha256: undefined }, answered, { id, project, event: 'scope', by: 'peer',
      scopeSource: asked.title, testArtifactSha256: sha256 }]]) {
    writeCards(...rows); await approve(); // legacy cards are ignored
  }
  writeCards(asked, answered);
  await approve();
  await approve(appOpts, 'other-project');
  await approve({ ...appOpts, bundle: 'org.example.other' });
  await approve({ ...appOpts, bundle: 'com.ss.iphone.ugc.TrillInhouse1' }); // local-protected IDs allowed on Dora (rules 2026-12-10.1)
  await assert.rejects(approve({ ...appOpts, bundle: 'com.apple.Preferences' }), /Apple iOS bundles/);
  await approve({ ...appOpts, sha256: 'f'.repeat(64) }); // staging still checks the artifact digest

  for (const locked of [false, true]) {
    const f = fixture({ denied: true, leaveForeground: locked });
    const r = await f.actions.reboot();
    assert.equal(r.restarted, true); assert.equal(r.ready, !locked); assert.equal(r.locked, locked);
    if (locked) assert.equal(r.status, 'NEEDS_HUMAN');
    assert.deepEqual(f.trace, ['boot-time', 'reboot', 'boot-time', 'lock-state']);
  }
  {
    const artifact = path.join(dir, 'health-fixture.ipa'), bytes = 512 * 2 ** 20;
    fs.writeFileSync(artifact, ''); fs.truncateSync(artifact, bytes);
    const good = fixture(); good.receipt.idc = 'fixture-install-health';
    await good.actions.install({ ...appOpts, artifact });
    assert.equal(good.receipt.installs[0].installHealth.outcome, 'success');
    await good.clean();
    for (let i = 0; i < 2; i++) {
      const bad = fixture(); bad.receipt.idc = 'fixture-install-health';
      bad.bdc.installStaged = async () => { throw Object.assign(Error('install timed out'), { code: 'TIMEOUT' }); };
      await assert.rejects(bad.actions.install({ ...appOpts, artifact }), /timed out/);
      assert.equal(bad.receipt.installs[0].installHealth.outcome, 'timeout');
      await bad.clean();
    }
    assert(idcInstallHistory(root, 'ios', () => 1_800_000_000_000).summary('fixture-install-health').poor);
    fs.rmSync(artifact);
  }
  const lostReboot = fixture({ badIdentity: true });
  await assert.rejects(lostReboot.actions.reboot(), /lease lost/);
  assert.deepEqual(lostReboot.trace, ['boot-time', 'reboot']);
  for (const [options, message, stageCount] of [[{ denied: true }, /scope refused/, 0], [{ exists: true }, /already installed/, 1],
    [{ stageBundle: 'org.example.other' }, /does not match/, 1], [{ badIdentity: true }, /lease lost/, 0],
    [{ revokedAfterStage: true }, /scope refused/, 1]]) {
    const f = fixture(options);
    await assert.rejects(f.actions.install(appOpts), message);
    assert.equal(f.staged.length, stageCount);
    assert(f.staged.every(ipa => !fs.existsSync(ipa)));
    await f.clean();
    assert(!f.trace.includes('install') && !f.trace.includes('uninstall') && !f.trace.includes('quarantine'));
  }
  for (const [reply, cleanup] of [[installReply('Install successfully'), 'UNVERIFIED'], [installReply('unknown'), 'UNVERIFIED'],
    [installReply('Install failed\noperation timeout', 1), 'UNVERIFIED'], [installReply('Install failed', null), 'UNVERIFIED'],
    [installReply('Install failed\nInstall successfully', 1), 'UNVERIFIED'],
    [installReply('{"code":201,"message":"Connection lost"}', 1), 'UNVERIFIED'], [installReply('Install failed', 1), 'verified'],
    [installReply('re-sign failed', 1), 'verified']]) {
    const f = fixture({ reply, absentAfter: true });
    await assert.rejects(f.actions.install(appOpts), /absent/);
    await f.clean();
    assert.equal(f.receipt.cleanup.apps, cleanup);
    assert(!f.trace.includes('uninstall'));
    assert(f.trace.indexOf('quarantine') < f.trace.indexOf('install'));
  }
  {
    const f = fixture();
    const evidence = { categories: ['artifact', 'timeout'], deadlineSource: 'local-watchdog',
      commandElapsedMs: 122600, watchdogMs: 122600, bdcTimeoutSeconds: 120 };
    f.bdc.installStaged = async () => { throw Object.assign(new Error('install timed out'), { code: 'TIMEOUT', evidence }); };
    await assert.rejects(f.actions.install(appOpts), /timed out/);
    await f.clean();
    assert.deepEqual(f.receipt.installs[0].evidence, evidence);
    assert.equal(f.receipt.cleanup.apps, 'UNVERIFIED');
    assert(!f.trace.includes('uninstall'));
  }
  for (const options of [{ invalidApp: true }, { lostAfterInstall: true }]) {
    const f = fixture(options);
    await assert.rejects(f.actions.install(appOpts));
    await f.clean();
    assert.equal(f.receipt.cleanup.apps, 'UNVERIFIED');
    assert(!f.trace.includes('uninstall'));
  }

  const f = fixture();
  for (const verb of ['launch', 'terminate', 'get-current-app', 'screenshot']) {
    await assert.rejects(f.actions[verb]({ bundle, ...(verb === 'screenshot' && { out: path.join(dir, 'out.png') }) }), /no verified install/);
  }
  const installed = await f.actions.install(appOpts);
  assert.equal(installed.install.reported.signer.team, 'AABBCCDDEE');
  await assert.rejects(f.actions.install(appOpts), /only once/);
  await f.actions.launch(appOpts);
  assert.equal((await f.actions['get-current-app'](appOpts)).foreground, true);
  const shot = await f.actions.screenshot({ bundle, out: path.join(dir, 'out.png') });
  assert(fs.readFileSync(shot.screenshot.path).equals(png));
  assert.equal((await f.actions.terminate(appOpts)).running, false);
  assert((await f.actions.renew({ minutes: '15' })).deadline);
  await f.clean();
  assert.equal(f.receipt.cleanup.apps, 'verified');
  assert.deepEqual(f.trace.filter(s => ['quarantine', 'install', 'launch', 'foreground', 'screenshot', 'terminate', 'process', 'renew', 'uninstall'].includes(s)),
    ['quarantine', 'install', 'launch', 'foreground', 'foreground', 'screenshot', 'foreground', 'terminate', 'process', 'renew', 'uninstall']);

  const ui = fixture();
  await ui.actions.install(appOpts);
  await ui.actions.launch(appOpts);
  await ui.actions.tap({ bundle, x: '12', y: '34' });
  await ui.actions.text({ bundle, value: 'Fixture text' });
  await ui.actions.swipe({ bundle, 'from-x': '0', 'from-y': '10', 'to-x': '20', 'to-y': '30' });
  const log = await ui.actions.logs({ bundle, out: path.join(dir, 'app.log'), seconds: '1' });
  assert.equal(fs.readFileSync(log.out, 'utf8'), 'Fixture log line\n');
  await ui.clean();
  assert.equal(ui.receipt.cleanup.apps, 'verified');

  const multi = fixture();
  const other = 'org.example.second', present = new Set();
  multi.bdc.stage = async artifact => multi.stage(artifact.slice(1));
  multi.bdc.contains = async id => present.has(id);
  multi.bdc.installStaged = async ipa => { present.add(fs.readFileSync(ipa, 'utf8')); return installReply('Install successfully'); };
  const removed = [];
  multi.bdc.uninstall = async id => { removed.push(id); present.delete(id); };
  await multi.actions.install({ ...appOpts, artifact: '/' + bundle });
  await multi.actions.install({ ...appOpts, bundle: other, artifact: '/' + other });
  await multi.clean();
  assert.deepEqual(removed, [other, bundle]);
  assert.equal(multi.receipt.cleanup.apps, 'verified');
  assert(multi.receipt.installs.every(record => record.cleanup === 'uninstalled; absence verified'));

  const focus = fixture({ leaveForeground: true });
  await focus.actions.install(appOpts); await focus.actions.launch(appOpts); await focus.actions['get-current-app'](appOpts);
  const unstable = path.join(dir, 'unstable.png');
  await assert.rejects(focus.actions.screenshot({ bundle, out: unstable }), /left the foreground/);
  assert(!fs.existsSync(unstable));

  // Parse real ZIP/plist bytes, including a second payload app and wrong pin.
  const ipa = path.join(dir, 'test.ipa');
  const script = `import plistlib, sys, zipfile
bundle, filename, variant = sys.argv[1:]
app = 'Payload/Fixture.app/'
with zipfile.ZipFile(filename, 'w') as z:
 z.writestr(app + 'Info.plist', plistlib.dumps(dict(CFBundleIdentifier=bundle, CFBundleName='Fixture', CFBundleShortVersionString='1.0', CFBundleVersion='7', CFBundleExecutable='Fixture', CFBundleURLTypes=[dict(CFBundleURLSchemes=['FixtureScheme', 'invalid scheme'])]), fmt=plistlib.FMT_BINARY))
 z.writestr(app + 'Fixture', b'fixture executable')
 if variant == 'marker': z.writestr(app + 'Frameworks/Test.framework/Test', bytes.fromhex('cffaedfe') + b'\\0' * 32 + b'TTK_UNATTENDED_TEST')
 elif variant == 'resource': z.writestr(app + 'marker.txt', b'TTK_UNATTENDED_TEST')
 elif variant: z.writestr(variant, b'other')`;
  // The provider client is unused while staging. Use the same private ZIP reader as production.
  const client = privateBdc({});
  try {
    for (const variant of ['', 'marker', 'resource', 'Payload/Foreign.app/Info.plist', 'Payload/Fixture.app/info.plist', 'Payload/Fixture.app/../Info.plist']) {
      assert.equal(spawnSync('python3', ['-B', '-c', script, bundle, ipa, variant]).status, 0);
      const pin = createHash('sha256').update(fs.readFileSync(ipa)).digest('hex');
      if (variant.startsWith('Payload/')) await assert.rejects(client.stage(ipa, pin), /unambiguous single-app/);
      else {
        const { ipa: staged, ...metadata } = await client.stage(ipa, pin);
        assert.deepEqual(metadata, { ...identity, executable: 'Fixture', urlSchemes: ['fixturescheme'],
          ...(variant === 'marker' && { unattendedMarker: 'TTK_UNATTENDED_TEST' }) });
        assert(fs.readFileSync(staged).equals(fs.readFileSync(ipa)));
        await assert.rejects(client.stage(ipa, sha256), /card pin/);
      }
    }
  } finally { await client.close(); }
  assert.deepEqual(verifyApp({ CFBundleIdentifier: bundle, CFBundleDisplayName: identity.name,
    CFBundleShortVersionString: identity.version, CFBundleVersion: identity.build,
    Entitlements: { 'get-task-allow': false, 'com.example.groups': ['private fixture value'], 'com.apple.developer.team-identifier': 'AABBCCDDEE' } }, identity),
  { ...identity, signer: { team: 'AABBCCDDEE' }, entitlements: { 'get-task-allow': false, 'com.example.groups': 'reported',
    'com.apple.developer.team-identifier': 'reported' } });

  // Route production CLI operations over its private socket. Both identity and
  // lease lifecycle are owned by the executor, not the CLI client.
  const profile = { scope: 'card-scoped', kind: 'dora-ios', platform: 'ios', minOsMajor: 17, screenshot: 'bdc-screenshot', host: os.hostname(), maxLeaseSec: 1200, country: 'CN', bdc: { version: 'fake' } };
  const startedAt = Math.floor(Date.now() / 1000) * 1000;
  let clock = startedAt, occupied = false, generation = 'fixture-generation', expiry, releaseUnverified = false, foreign = false;
  const durations = [], hits = [], row = { serial, model, version: osVersion, os: 2, device_type: 1, country: 'CN', idc: 'fixture-live' };
  const call = async (verb, ...argv) => {
    hits.push(verb);
    const session = { usage: occupied ? 2 : 1, occupier: occupied ? (foreign ? 'other-owner' : 'fixture-owner') : undefined,
      session_id: occupied ? generation : undefined, to_release_at: expiry };
    if (verb === 'get') return { device_info: { device: row, device_state: { state: 2 }, device_usage_session: session } };
    if (verb === 'list') return argv.includes('occupied') ? { devices: occupied && !foreign ? [{ serial, sessionUsage: 2, sessionOccupier: 'fixture-owner' }] : [],
      total: +(occupied && !foreign), page: 1, page_size: 24 } : { devices: [{ ...row, type: 1, sessionUsage: 1 }] };
    if (verb === 'occupy' || verb === 'renew') {
      const duration = Number(argv.at(-1));
      durations.push(duration);
      occupied = true; expiry = clock / 1000 + duration;
      return { session_id: generation };
    }
    if (verb === 'bdc') return { address: 'fixture.example.test:9999' };
    if (verb === 'release') { assert(!foreign); if (!releaseUnverified) occupied = false; return {}; }
    throw Error('unexpected provider verb');
  };
  const config = { root, profile, call, checkClient: () => {}, lock: async (kind, check, callback) => {
    assert.match(kind, /^dora-ios-[a-f0-9]{24}$/); check(); return callback();
  }, runLease: (lease, controls) => runDoraIosLease(lease, { ...controls, now: () => clock, promptWatchClock: f.promptTime, promptWatchPause: f.advancePrompt, startBdc: () => ({ ...f.bdc,
    foreground(...values) { return f.bdc.foreground(...values); },
    async connect() {}, async devices() {}, async info(key) { return key === 'ProductType' ? 'iPhone18,3' : osVersion; },
    async close() { return true; }, async disconnect() { return true; },
  }) }) };
  for (const verb of ['install', 'launch', 'open-url', 'terminate', 'get-current-app', 'screenshot', 'renew', 'release', 'dora-lease']) {
    assert(routesDoraIos(verb, 'dora-ios')); assert(!routesDoraIos(verb, 'iphone11'));
  }
  assert(!routesDoraIos('dora-run', 'dora-ios'));
  for (const verb of ['record', 'screenrecord', 'ui-dump']) {
    assert.equal((await doraLeaseCli(verb, [], config)).status, 'UNSUPPORTED');
  }
  assert.deepEqual(hits, []);
  const cli = fileURLToPath(new URL('../device.mjs', import.meta.url));
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /dora-lease dora-ios/);
  const args = ['--by', by, '--project', project, '--task', task];
  const makeHttpError = (operation, status = 500, message = 'Remote BDC allocation failed') => parseDoraResult(operation, 1, JSON.stringify({
    status: 'error', error: { code: status, status_code: status, request_id: 'fixture-request-123', details: { response: {
      status_code: 171, message, private_field: 'not copied',
    } } },
  }));
  assert.throws(() => makeHttpError('get', 503, 'Cookie: fixture-private-value'), error => {
    assert.deepEqual(error.provider, { operation: 'get', httpStatus: 503, code: '171', message: '[redacted provider message]', requestId: 'fixture-request-123' });
    assert(!JSON.stringify(error).includes('fixture-private-value'));
    return true;
  });
  for (const mode of ['bdc', 'occupy', 'conflict', 'get', 'repeat', 'uncertain', 'pinned', 'rate-limit']) {
    const attempts = [], first = serial, alternate = 'FAKE-IOS-002';
    const receipt = path.join(dir, `admission-${mode}.json`), active = new Set();
    const failAt = mode === 'conflict' ? 'occupy' : ['bdc', 'occupy', 'get'].includes(mode) ? mode : 'bdc';
    let pauseCount = 0, peerOccupied = false;
    clock = startedAt;
    const result = await doraLeaseCli('dora-lease', [...args, '--minutes', '10', '--receipt', receipt,
      ...(mode === 'pinned' ? ['--serial', first] : [])], { ...config, operate: async () => {},
      pause: async ms => { assert(ms >= 750 && ms <= 1500); pauseCount++; },
      async call(verb, ...params) {
        const target = params[params.indexOf('--serial') + 1];
        if (verb === 'list') {
          if (params.includes('occupied')) return { total: active.size, page: 1, page_size: 24, devices:
            [...active].map(serial => ({ serial, sessionUsage: 2, sessionOccupier: 'fixture-owner' })) };
          return { devices: [first, alternate].map(serial => ({ ...row, serial, type: 1, sessionUsage: 1 })) };
        }
        if (verb === failAt && (target === first || mode === 'repeat')) {
          if (mode === 'conflict') {
            peerOccupied = true;
            makeHttpError(verb, 500, 'Device Occupied By Other');
          }
          makeHttpError(verb, mode === 'rate-limit' ? 429 : 500);
        }
        if (verb === 'get') return { device_info: { device: { ...row, serial: target }, device_state: { state: 2 }, device_usage_session: {
          usage: active.has(target) || peerOccupied && target === first ? 2 : 1,
          session_id: active.has(target) ? 'fixture-generation' : undefined,
          occupier: active.has(target) ? 'fixture-owner' : peerOccupied && target === first ? 'fixture-peer' : undefined,
          to_release_at: clock / 1000 + 600,
        } } };
        if (verb === 'occupy') { active.add(target); return { session_id: 'fixture-generation' }; }
        if (verb === 'bdc') return { address: 'fixture.example.test:9999' };
        if (verb === 'release') { assert(active.has(target)); if (mode !== 'uncertain') active.delete(target); return {}; }
        assert.fail(`unexpected provider verb ${verb}`);
      }, runLease: (lease, controls) => { attempts.push(lease.serial); return config.runLease(lease, controls); },
    });
    const succeeded = ['bdc', 'occupy', 'conflict', 'get'].includes(mode);
    const failover = succeeded || mode === 'repeat';
    assert.deepEqual(attempts, failover ? [first, alternate] : [first], mode);
    assert.equal(pauseCount, Number(failover), mode);
    assert.equal(result.status, succeeded ? 'PASS' : mode === 'uncertain' ? 'UNVERIFIED' : 'FAILED', mode);
    const failureFile = failover ? result.previousAttempt : receipt;
    const failed = JSON.parse(fs.readFileSync(failureFile));
    assert.equal(failed.providerErrors[0].operation, failAt);
    assert.equal(failed.providerErrors[0].requestId, 'fixture-request-123');
    assert.equal(failed.providerErrors[0].message, mode === 'conflict' ? 'Device Occupied By Other' : 'Remote BDC allocation failed');
    assert(!JSON.stringify(failed).includes('not copied'));
    if (mode === 'uncertain') {
      // Leave the fixture's retained quarantine on an otherwise unused serial.
      assert.equal(iosQuarantines(root).length, 1);
      fs.unlinkSync(iosQuarantines(root)[0]);
    } else assert.equal(iosQuarantines(root).length, 0);
  }

  // Learn only a BDC denial, skip the denied IDC in the same failover, and
  // prefer real READY evidence across independent controller calls.
  {
    const denied = 'fixture-denied', healthy = 'fixture-healthy', unseen = 'fixture-unseen';
    const phones = ['DORA-IDC-01', 'DORA-IDC-02', 'DORA-IDC-03', 'DORA-IDC-04']
      .map((serial, i) => ({ ...row, serial, idc: [denied, denied, healthy, unseen][i], type: 1, sessionUsage: 1 }));
    const active = new Set();
    const attempts = [];
    const history = iosIdcHistory(root, () => clock);
    let refuse = true, hideIdc = false, moveBeforeOccupy = false, ambiguousRelease = false;
    clock = startedAt;
    const deps = { ...config, now: () => clock, pause: async () => {},
      async call(verb, ...params) {
        const option = name => params[params.indexOf('--' + name) + 1];
        const target = phones.find(row => row.serial === option('serial'));
        if (verb === 'list') {
          if (params.includes('occupied')) return { total: active.size, page: 1, page_size: 24, devices:
            [...active].map(serial => ({ serial, sessionUsage: 2, sessionOccupier: 'fixture-owner' })) };
          if (params.includes('--keyword')) return { devices: phones.filter(row => row.serial === option('keyword')).map(visible) };
          return option('page') === '2' ? { total: 101, devices: [phones[2]] }
            : { total: 101, devices: [phones[0], phones[1], phones[3]].map(visible) };
        }
        if (verb === 'get') return { device_info: { device: { ...target, idc: moveBeforeOccupy ? unseen : target.idc },
          device_state: { state: 2 }, device_usage_session: { usage: active.has(target.serial) ? 2 : 1,
            session_id: active.has(target.serial) ? 'fixture-generation' : undefined,
            occupier: active.has(target.serial) ? 'fixture-owner' : undefined, to_release_at: clock / 1000 + 600 } } };
        if (verb === 'occupy') { attempts.push(target.serial); active.add(target.serial); return { session_id: 'fixture-generation' }; }
        if (verb === 'bdc') {
          if (refuse && target.idc === denied) makeHttpError('bdc', 500, 'Forbidden Device IDC');
          return { address: 'fixture.example.test:9999' };
        }
        if (verb === 'release') { if (!ambiguousRelease) active.delete(target.serial); return {}; }
        assert.fail(`unexpected provider verb ${verb}`);
      },
    };
    function visible(row) { return hideIdc && row.idc === denied ? { ...row, idc: undefined } : row; }
    const run = (opts = [], operate = async () => {}) => doraLeaseCli('dora-lease', [...args, '--minutes', '10', ...opts], { ...deps, operate });
    const initial = await run(['--prefer-idc', denied]);
    assert.equal(initial.status, 'PASS');
    assert.equal(initial.idc, unseen);
    assert.deepEqual(attempts.splice(0), [phones[0].serial, phones[3].serial]);
    const first = JSON.parse(fs.readFileSync(initial.previousAttempt));
    assert.equal(first.idc, denied);
    assert.equal(first.providerErrors[0].message, 'Forbidden Device IDC');
    assert.equal(first.cleanup.release, 'generation absent');
    assert(history.denied(denied));
    assert.equal(history.readyAt(unseen), clock);
    assert.equal(history.readyAt(denied), 0);
    assert.equal(initial.outcomes.bdc, 'VERIFIED');
    const learned = await run(['--prefer-idc', denied]);
    assert.equal(learned.idc, unseen);
    assert.deepEqual(attempts.splice(0), [phones[3].serial]);
    {
      const health = idcInstallHistory(root, 'ios', () => clock);
      const event = { bytes: 1024 * 2 ** 20, durationMs: 600_000, transport: 'bdc-url' };
      health.record(unseen, { ...event, outcome: 'success' });
      assert.equal((await run()).idc, unseen);
      attempts.splice(0);
      health.record(unseen, { ...event, outcome: 'timeout' });
      assert.equal((await run()).idc, unseen);
      attempts.splice(0);
      health.record(unseen, { ...event, outcome: 'timeout' });
      const adaptive = await run(['--prefer-idc', unseen]);
      assert.equal(adaptive.idc, healthy);
      assert.equal(adaptive.idcSelection.largeTimeouts, 0);
      attempts.splice(0);
      const pinned = await run(['--idc', unseen]);
      assert.equal(pinned.idc, unseen);
      assert.match(pinned.idcSelection.warning, /honoring --idc/);
      attempts.splice(0);
      const at = clock; clock += installHealthWindowMs;
      assert(!health.summary(unseen).poor);
      clock = at;
      fs.rmSync(path.join(root, 'locks', `.dora-ios-install-health-${unseen}`), { recursive: true });
    }
    clock += 1000;
    assert.equal((await run(['--idc', healthy])).idc, healthy); // Beyond the first provider page.
    assert.deepEqual(attempts.splice(0), [phones[2].serial]);
    assert.equal((await run()).idc, healthy);
    assert.deepEqual(attempts.splice(0), [phones[2].serial]);
    assert.equal((await run(['--prefer-idc', unseen])).idc, unseen);
    assert.deepEqual(attempts.splice(0), [phones[3].serial]);
    await assert.rejects(run(['--idc', denied]), /no eligible/);
    await assert.rejects(run(['--serial', phones[0].serial]), /no eligible/);
    await assert.rejects(run(['--idc', '../escape']), /invalid Dora iOS/);
    await assert.rejects(run(['--idc', healthy, '--prefer-idc', unseen]), /use either/);
    assert.deepEqual(attempts, []);
    hideIdc = true;
    const concealed = await run(['--serial', phones[0].serial]);
    assert.equal(concealed.outcomes.occupy, 'NOT_DISPATCHED');
    assert.match(concealed.failure, /IDC is temporarily unavailable/);
    assert.deepEqual(attempts, []);
    assert.equal(concealed.admissionSkip, 'IDC_UNAVAILABLE');
    hideIdc = false;
    moveBeforeOccupy = true;
    const moved = await run(['--idc', healthy]);
    assert.equal(moved.outcomes.occupy, 'NOT_DISPATCHED');
    assert.match(moved.failure, /IDC changed/);
    assert.deepEqual(attempts, []);
    moveBeforeOccupy = false;
    clock = startedAt + iosIdcTtlMs - 1;
    assert(history.denied(denied));
    assert(history.readyAt(healthy));
    // Fresh in-flight READY cannot clear the denial; at 24 h the denial expires.
    history.recordReady(denied);
    assert(history.denied(denied));
    clock++;
    assert(!history.denied(denied));
    assert.equal(history.readyAt(healthy), startedAt + 1000);
    clock += 1000;
    assert.equal(history.readyAt(healthy), 0);
    refuse = false;
    assert.equal((await run(['--idc', denied])).idc, denied);
    assert.deepEqual(attempts.splice(0), [phones[0].serial]);
    refuse = true; ambiguousRelease = true;
    const uncertain = await run(['--prefer-idc', denied]);
    assert.equal(uncertain.status, 'UNVERIFIED');
    assert.deepEqual(attempts, [phones[0].serial]); // Never fail over on ambiguous cleanup.
    assert(history.denied(denied));
    assert.equal(iosQuarantines(root).length, 1);
    fs.unlinkSync(iosQuarantines(root)[0]);
    clock = startedAt;
  }

  // A shared idle snapshot must not funnel ten controllers onto one lock.
  const locked = new Set();
  let unblock;
  const allLeased = new Promise(resolve => { unblock = resolve; });
  const candidates = Array.from({ length: 10 }, (_, i) => ({ ...row, serial: `FAKE-POOL-${i}`, type: 1, sessionUsage: 1 }));
  const ten = Array.from({ length: 10 }, () => doraLeaseCli('dora-lease', [...args, '--minutes', '10'], {
    ...config, call: async () => ({ devices: candidates }),
    async lock(key, check, callback, opts) {
      assert.equal(opts.immediate, true);
      check();
      if (locked.has(key)) throw Object.assign(new Error('busy'), { kind: 'DEVICE_BUSY' });
      locked.add(key);
      try { return await callback(); } finally { locked.delete(key); }
    },
    async runLease() {
      if (locked.size === 10) unblock();
      await allLeased;
      return { status: 'PASS', cleanup: { release: 'generation absent' } };
    },
  }));
  assert((await Promise.all(ten)).every(receipt => receipt.status === 'PASS'));
  assert.equal(locked.size, 0);
  const receiptFile = path.join(dir, 'release.json'), readyFile = path.join(dir, 'ready.json');
  const start = ['--minutes', '10', '--ready', readyFile, '--receipt', receiptFile, ...args];
  // A long task scratch directory must not make the BSD socket path unusable.
  const originalTemp = process.env.TMPDIR;
  process.env.TMPDIR = path.join(dir, 'long-scratch-'.repeat(8));
  fs.mkdirSync(process.env.TMPDIR);
  // Replay v4 through the socket, where an action failure used to close the lease.
  const wireless = { text: '允许“Fixture”使用无线数据？\n关闭无线数据时，部分功能可能无法使用。',
    buttons: ['无线局域网与蜂窝网络', '仅限无线局域网', '不允许'] };
  const originalAlert = f.bdc.alert, originalAcceptAlert = f.bdc.acceptAlert;
  let wirelessVisible = false, wirelessInputs = 0, clearanceReads = 0;
  f.bdc.alert = async () => {
    if (wirelessInputs) {
      clearanceReads++;
      return { text: '', buttons: [], probe: 'unavailable' };
    }
    return wirelessVisible ? wireless : originalAlert();
  };
  f.bdc.acceptAlert = async (target, button) => {
    assert.deepEqual([target, button], [bundle, wireless.buttons[0]]);
    wirelessInputs++;
  };
  const run = doraLeaseCli('dora-lease', start, config);
  for (let i = 0; i < 100 && !fs.existsSync(readyFile); i++) await pause(25);
  const { session, deadline, idc: readyIdc } = JSON.parse(fs.readFileSync(readyFile));
  assert.equal(readyIdc, row.idc);
  assert(iosIdcHistory(root).readyAt(row.idc));
  const sessionArgs = ['--session', session];
  const send = (verb, opts = [], who = args) => doraLeaseCli(verb, [...sessionArgs, ...who, ...opts], config);
  assert.equal((await send('release', [], ['--by', 'other', ...args.slice(2)])).status, 'FAILED');
  clock += 60_000;
  const renew = await send('renew', ['--minutes', '30']);
  assert.equal(renew.status, 'PASS'); assert(Date.parse(renew.deadline) > Date.parse(deadline));
  assert.equal(Date.parse(renew.deadline), startedAt + profile.maxLeaseSec * 1000);
  assert.deepEqual(durations, [600, profile.maxLeaseSec - 60]);
  const installArgs = ['--bundle', bundle, '--sha256', sha256, '--approved-card', id, '--artifact', ipa];
  const guardedUrl = 'https://voffline.byted.org/build/1000001/Fixture.ipa';
  const urlFile = path.join(dir, 'guarded-url'), proofFile = path.join(dir, 'guarded-proof.json');
  fs.writeFileSync(urlFile, guardedUrl, { mode: 0o600 });
  fs.writeFileSync(proofFile, JSON.stringify({ version: 1, artifact: ipa, sha256, bytes: 1024,
    urlSha256: createHash('sha256').update(guardedUrl).digest('hex'), elapsedMs: 0,
    startedAt: new Date(clock).toISOString(), finishedAt: new Date(clock).toISOString() }), { mode: 0o600 });
  const urlArgs = [...installArgs, '--url-file', urlFile];
  await assert.rejects(send('install', [...urlArgs, '--transport', 'bdc-url']), /requires --url-file and --url-receipt/);
  const guardedInstall = await send('install', [...urlArgs, '--url-receipt', proofFile]);
  assert.equal(guardedInstall.status, 'PASS');
  assert.equal(guardedInstall.install.transport, 'dora-url-resign');
  assert.equal(iosQuarantines(root).length, 1);
  const launchArgs = ['--bundle', bundle, '--approved-card', id, '--env', 'WEBVIEW_STDOUT_LOG=1'];
  await assert.rejects(send('launch', [...launchArgs, '--env', 'WEBVIEW_STDOUT_LOG=1']), /once each/);
  await assert.rejects(send('open-url', [...launchArgs, '--url', 'fixturescheme://test']), /cannot pass launch environment/);
  const socketLaunch = await send('launch', [...launchArgs, '--terminate-existing', '--env', 'OS_ACTIVITY_DT_MODE=1']);
  assert.equal(socketLaunch.status, 'PASS');
  assert.deepEqual(socketLaunch.environment, ['WEBVIEW_STDOUT_LOG=1', 'OS_ACTIVITY_DT_MODE=1']);
  assert.deepEqual(socketLaunch.coldStart, { terminateSent: false, processAbsent: true });
  wirelessVisible = true;
  const accepted = await send('alert', ['--bundle', bundle, '--accept', '--alert-proof', path.join(dir, 'wireless-proof.json')]);
  assert.equal(accepted.status, 'PASS');
  assert.deepEqual(accepted.alerts, [{ kind: 'system-alert', button: wireless.buttons[0], permission: 'wireless-data', alertText: wireless.text,
    clearance: 'NO_PROMPT_SEEN' }]);
  assert.equal(wirelessInputs, 1); assert(clearanceReads >= 1);
  assert.equal(accepted.alertReadback, 'NO_PROMPT_SEEN');
  const screen = await send('screenshot', ['--bundle', bundle, '--out', path.join(dir, 'after-wireless.png')]);
  assert.equal(screen.status, 'PASS');
  assert(!fs.existsSync(receiptFile), 'clearance uncertainty must not finish the lease');
  const ownForeground = f.bdc.foreground;
  f.bdc.foreground = async () => false;
  const optionalCapture = await send('screenshot', ['--bundle', bundle, '--out', path.join(dir, 'optional-socket.png'), '--optional', 'true']);
  assert.equal(optionalCapture.status, 'PASS'); assert.equal(optionalCapture.outcome, 'EVIDENCE_UNVERIFIED');
  assert(!fs.existsSync(receiptFile), 'optional capture uncertainty must not finish the lease');
  f.bdc.foreground = ownForeground;

  const release = await send('release');
  f.bdc.alert = originalAlert;
  f.bdc.acceptAlert = originalAcceptAlert;
  const released = JSON.parse(fs.readFileSync(receiptFile));
  assert.deepEqual(released.permissionGrants, [{ bundle, at: new Date(clock).toISOString(), ...accepted.alerts[0] }]);
  assert.equal(release.cleanup.release, 'generation absent');
  assert.equal((await run).status, 'PASS');
  assert.equal(iosQuarantines(root).length, 0);
  assert.equal(JSON.parse(fs.readFileSync(receiptFile)).installs[0].cleanup, 'uninstalled; absence verified');
  assert.equal(JSON.parse(fs.readFileSync(receiptFile)).idc, row.idc);
  await assert.rejects(send('release'), /no live private/);

  if (originalTemp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = originalTemp;
  const nested = path.join(dir, 'attempt-2'); fs.mkdirSync(nested);
  const otherReady = path.join(dir, 'other-ready.json'), otherReceipt = path.join(nested, 'other-release.json');
  const next = doraLeaseCli('dora-lease', ['--minutes', '15', '--ready', otherReady, '--receipt', otherReceipt, ...args], config);
  for (let i = 0; i < 100 && !fs.existsSync(otherReady); i++) await pause(25);
  const otherSession = JSON.parse(fs.readFileSync(otherReady)).session;
  const sendOther = (verb, opts) => doraLeaseCli(verb, ['--session', otherSession, ...args, ...opts], config);
  assert.equal((await sendOther('install', installArgs)).status, 'PASS');
  generation = 'replacement-generation';
  assert.equal((await sendOther('launch', ['--bundle', bundle])).status, 'FAILED');
  const lost = await next;
  assert.equal(lost.status, 'UNVERIFIED');
  assert.equal(lost.cleanup.apps, 'UNVERIFIED');
  assert.equal(lost.cleanup.release, 'generation absent');
  assert.equal(hits.filter(verb => verb === 'release').length, 1);
  assert.equal(JSON.parse(fs.readFileSync(iosQuarantines(root)[0])).receipt, otherReceipt);
  // App absence was not verified, so a different occupation is not enough.
  const retry = ['--prior', otherReceipt, '--task-dir', dir, ...args];
  await assert.rejects(doraLeaseCli('dora-cleanup', retry, config), /does not verify app absence/);
  occupied = false;
  const failed = await doraLeaseCli('dora-cleanup', [...retry, '--receipt', path.join(dir, 'failed-cleanup.json')], {
    ...config, runLease: async () => ({ status: 'FAILED', cleanup: { release: 'generation absent' } }),
  });
  assert.equal(failed.status, 'FAILED'); assert.equal(iosQuarantines(root).length, 1);
  const recovered = await doraLeaseCli('dora-cleanup', [...retry, '--receipt', path.join(dir, 'cleanup.json')], config);
  assert.equal(recovered.status, 'PASS');
  assert.equal(recovered.cleanup.apps, 'verified');
  assert.equal(recovered.cleanup.release, 'generation absent');
  assert.equal(iosQuarantines(root).length, 0);
  assert(!await f.bdc.contains(bundle));

  // T506 sequence: uninstall readback passed, release never read back, and
  // only later does provider detail show someone else's occupation.
  const staleReceipt = path.join(dir, 'stale-release.json'), staleReady = path.join(dir, 'stale-ready.json');
  generation = 'unconfirmed-release-generation';
  releaseUnverified = true;
  const staleLease = doraLeaseCli('dora-lease', ['--minutes', '15', '--ready', staleReady, '--receipt', staleReceipt, ...args], config);
  for (let i = 0; i < 100 && !fs.existsSync(staleReady); i++) await pause(25);
  const staleSession = JSON.parse(fs.readFileSync(staleReady)).session;
  const staleSend = (verb, opts = []) => doraLeaseCli(verb, ['--session', staleSession, ...args, ...opts], config);
  assert.equal((await staleSend('install', installArgs)).status, 'PASS');
  assert.equal((await staleSend('release')).status, 'UNVERIFIED');
  const stale = await staleLease;
  assert.equal(stale.cleanup.release, 'UNVERIFIED');
  assert.equal(stale.installs[0].cleanup, 'uninstalled; absence verified');
  assert.equal(iosQuarantines(root).length, 1);
  generation = 'foreign-generation'; foreign = true;
  const otherSerial = 'FAKE-IOS-002';
  const selectable = await doraLeaseCli('dora-lease', [...args, '--minutes', '15'], {
    ...config,
    call: async (verb, ...opts) => {
      const listing = await call(verb, ...opts);
      return { devices: [...listing.devices, { ...listing.devices[0], serial: otherSerial }] };
    },
    runLease: async target => { assert.equal(target.serial, otherSerial); return { status: 'PASS', cleanup: {} }; },
  });
  assert.equal(selectable.status, 'PASS');
  assert.equal(iosQuarantines(root).length, 1);
  const newReceipt = path.join(dir, 'reconciled.json'), count = hits.length;
  const recoveredStale = await doraLeaseCli('dora-cleanup', ['--prior', staleReceipt, '--receipt', newReceipt, ...args], {
    ...config,
    checkClient: () => assert.fail('read-only reconciliation needs no BDC client'),
    runLease: () => assert.fail('never connect or occupy for read-only reconciliation'),
  });
  assert.deepEqual(hits.slice(count), ['get', 'list']);
  assert.equal(recoveredStale.status, 'PASS');
  assert.equal(recoveredStale.cleanup.release, 'generation absent');
  assert.equal(recoveredStale.reconciliation.prior, staleReceipt);
  assert.equal(recoveredStale.reconciliation.foreignOccupation.id, 'foreign-generation');
  assert(Number.isFinite(Date.parse(recoveredStale.reconciliation.foreignOccupation.observedAt)));
  assert.deepEqual(JSON.parse(fs.readFileSync(newReceipt)), recoveredStale);
  assert.equal(iosQuarantines(root).length, 0);

  // T506 v2 had a pre-dispatch Edge journal and a release-only UNVERIFIED
  // receipt; the new occupation's public detail has a blank session_id.
  const oldReceipt = path.join(dir, 'old-edge-release.json'), resultFile = path.join(dir, 'reconciled-old-edge.json');
  const old = beginIosQuarantine(root, { serial, model, osVersion }, oldReceipt, context);
  const currentTime = Math.floor(Date.now() / 1000);
  const providerGeneration = 'old-edge-generation';
  old.recordLease({ providerGeneration, expiresAt: new Date((currentTime - 120) * 1000).toISOString() });
  const oldApp = { ...identity, version: '48.1.0', build: '481000', inputSha256: sha256, baselineAbsent: true,
    transport: 'dora-edge-resign', outcome: 'UNVERIFIED', edge: { providerGeneration } };
  old.recordInstall(oldApp);
  const edge = { providerGeneration, taskId: 'edge-task-fixture' };
  old.recordEdgeTask(bundle, edge);
  const prior = { ...context, kind: 'dora-ios', serial, model, os: osVersion, leaseVerified: true, status: 'UNVERIFIED',
    failure: 'private BDC: timed out', cleanup: { apps: 'verified', disconnect: 'disconnected', client: 'removed',
      release: 'UNVERIFIED', registration: 'deregistered' },
    installs: [{ ...oldApp, edge, outcome: 'CONFIRMED', edgeStatus: 'succeeded', cleanup: 'uninstalled; absence verified' }] };
  fs.writeFileSync(oldReceipt, JSON.stringify(prior), { flag: 'wx', mode: 0o600 });
  const foreignSession = { id: 701, serial, usage: 2, session_id: '', occupier: 'foreign-owner',
    occupied_at: currentTime - 60, to_release_at: currentTime + 900, updated_at: currentTime - 60 };
  const recoverEdge = (session, rows = []) => doraLeaseCli('dora-cleanup', ['--prior', oldReceipt, '--receipt', resultFile, ...args], {
    ...config,
    checkClient: () => assert.fail('read-only reconciliation must not start BDC'),
    runLease: () => assert.fail('read-only reconciliation must not touch the phone'),
    call: async (verb, ...opts) => {
      if (verb === 'get') {
        assert.deepEqual(opts, ['--serial', serial]);
        return { device_info: { device: row, device_state: { state: 2 }, device_usage_session: session } };
      }
      assert.equal(verb, 'list');
      assert.equal(opts[1], 'occupied');
      return { devices: rows, total: rows.length, page: 1, page_size: 24 };
    },
  });
  for (const delta of [{ occupied_at: currentTime - 180 }, { to_release_at: currentTime - 1 }, { id: 0 }, { serial: otherSerial }]) {
    await assert.rejects(recoverEdge({ ...foreignSession, ...delta }), /in use by another occupation/);
  }
  await assert.rejects(recoverEdge(foreignSession, [{ serial, sessionUsage: 2, sessionOccupier: 'fixture-owner' }]), /in use by another occupation/);
  fs.writeFileSync(oldReceipt, JSON.stringify({ ...prior, installs: [{ ...prior.installs[0], cleanup: 'UNVERIFIED' }] }));
  await assert.rejects(recoverEdge(foreignSession), /does not verify absence of each journaled app/);
  assert(!fs.existsSync(resultFile));
  assert.equal(iosQuarantines(root).length, 1);
  fs.writeFileSync(oldReceipt, JSON.stringify(prior));
  const edgeReconciled = await recoverEdge(foreignSession);
  assert.equal(edgeReconciled.status, 'PASS');
  assert.equal(edgeReconciled.cleanup.release, 'generation absent');
  assert.equal(edgeReconciled.reconciliation.prior, oldReceipt);
  assert.equal(edgeReconciled.reconciliation.priorGeneration, providerGeneration);
  assert.deepEqual(edgeReconciled.reconciliation.foreignOccupation, { id: 701, idSource: 'provider-record-id',
    occupiedAt: new Date(foreignSession.occupied_at * 1000).toISOString(),
    observedAt: edgeReconciled.reconciliation.foreignOccupation.observedAt });
  assert(Number.isFinite(Date.parse(edgeReconciled.reconciliation.foreignOccupation.observedAt)));
  assert.equal(iosQuarantines(root).length, 0);

  const fallbackReceipt = path.join(dir, 'fallback-release.json');
  const journal = beginIosQuarantine(root, { serial, model, osVersion }, fallbackReceipt, context);
  journal.recordLease({ providerGeneration });
  journal.recordInstall(oldApp);
  journal.recordEdgeTask(bundle, edge);
  const timedOut = { ...oldApp, edge, edgeStatus: 'timeout', cleanup: 'absence verified' };
  const { edge: _pendingEdge, ...fallbackApp } = oldApp;
  const fallback = { ...fallbackApp, transport: 'dora-url-resign', previousAttempt: timedOut };
  assert.throws(() => journal.recordFallback(fallback, { ...timedOut, cleanup: 'UNVERIFIED' }), /requires a settled Edge timeout/);
  assert.throws(() => journal.recordFallback(fallback, { ...timedOut, edge: { ...edge, taskId: 'different' } }), /requires a settled Edge timeout/);
  journal.recordFallback(fallback, timedOut);
  assert.deepEqual(openIosQuarantine(root, context, fallbackReceipt).state.installs, [fallback]);
  assert.throws(() => journal.recordFallback(fallback, timedOut), /requires a settled Edge timeout/);
  journal.finish(false);

  let durationSeen;
  const long = await doraLeaseCli('dora-lease', [...args, '--minutes', '240'], {
    ...config, profile: { ...profile, maxLeaseSec: 14400 },
    runLease: async ({ seconds }) => { durationSeen = seconds; return { status: 'PASS', cleanup: {} }; },
  });
  assert.equal(long.status, 'PASS'); assert.equal(durationSeen, 14400);
  await assert.rejects(doraLeaseCli('dora-lease', [...args, '--minutes', '241'], config), /1..240/);

  // R17a: no READY, no app, and no BDC. Cleanup must never allocate a replacement.
  for (const mode of ['idle', 'offline', 'foreign', 'owned', 'lost-reply', 'unmatched', 'release-failed', 'legacy', 'legacy-endpoint', 'legacy-unknown-usage']) {
    const prior = path.join(dir, `admission-${mode}.json`), output = path.join(dir, `admission-${mode}-cleanup.json`);
    const target = { serial, model, osVersion, idc: row.idc };
    const journal = beginIosQuarantine(root, target, prior, context);
    const known = ['owned', 'release-failed'].includes(mode);
    if (known) journal.recordLease({ providerGeneration: 'admission-generation' });
    if (mode === 'lost-reply') journal.recordLease({ occupyStartedAt: new Date(clock).toISOString(),
      requestedExpiresAt: new Date(clock + 900_000).toISOString() });
    const legacy = mode.startsWith('legacy');
    fs.writeFileSync(prior, JSON.stringify({ ...context, kind: 'dora-ios', serial, model, os: osVersion,
      leaseVerified: false, outcomes: legacy ? { occupy: 'UNVERIFIED', connect: 'NOT_DISPATCHED',
        metadata: 'NOT_DISPATCHED', screenshot: 'NOT_DISPATCHED' } : { bdc: 'NOT_DISPATCHED', connect: 'NOT_DISPATCHED' },
      ...(legacy && { timingsMs: { idle: 20, occupy: 100, release: 100, ...(mode === 'legacy-endpoint' && { endpoint: 1 }) } }),
      cleanup: { release: 'UNVERIFIED' }, status: 'UNVERIFIED' }), { mode: 0o600 });
    let own = ['owned', 'lost-reply', 'unmatched', 'release-failed'].includes(mode), releases = 0;
    const cleanup = () => doraLeaseCli('dora-cleanup', ['--prior', prior, '--receipt', output, ...args], {
      ...config, checkClient: () => assert.fail('unused cleanup must not need BDC'),
      runLease: () => assert.fail('unused cleanup must not start a lease'),
      call: async (verb, ...argv) => {
        if (verb === 'get') return { device_info: { device: row, device_state: { state: mode === 'offline' ? 1 : 2 },
          device_usage_session: { usage: mode === 'legacy-unknown-usage' ? 3 : own || mode === 'foreign' ? 2 : 1,
            session_id: own ? 'admission-generation' : mode === 'foreign' ? '' : undefined,
            occupier: own ? 'fixture-owner' : mode === 'foreign' ? 'other-owner' : undefined,
            occupied_at: clock / 1000, to_release_at: clock / 1000 + 900 } } };
        if (verb === 'list') {
          assert(argv.includes('occupied')); // No idle-device admission query.
          return { devices: own ? [{ serial, sessionUsage: 2, sessionOccupier: 'fixture-owner' }] : [],
            total: +own, page: 1, page_size: 24 };
        }
        assert.equal(verb, 'release'); releases++;
        if (mode !== 'release-failed') own = false;
        return {};
      },
    });
    if (['unmatched', 'release-failed', 'legacy-endpoint', 'legacy-unknown-usage'].includes(mode)) {
      await assert.rejects(cleanup(), /cannot be matched|release is unverified|does not verify an unused admission lease/);
      assert(iosQuarantines(root).some(file => JSON.parse(fs.readFileSync(file)).receipt === prior));
      journal.finish(false); // Fixture disposal only.
    } else {
      const result = await cleanup();
      assert.equal(result.status, 'PASS');
      assert.equal(result.cleanup.release, known || mode === 'lost-reply' ? 'generation absent' : 'RELEASED-NO-ALLOCATION');
      assert.equal(result.reconciliation.readback.accountOccupationAbsent, true);
      assert(!iosQuarantines(root).some(file => JSON.parse(fs.readFileSync(file)).receipt === prior));
    }
    assert.equal(releases, known || mode === 'lost-reply' ? 1 : 0);
  }

  occupied = false; foreign = false; releaseUnverified = false; generation = 'quiet-generation';
  const quietReady = path.join(dir, 'quiet-ready.json'), quietReceipt = path.join(dir, 'quiet-release.json');
  const quiet = doraLeaseCli('dora-lease', ['--minutes', '15', '--ready', quietReady, '--receipt', quietReceipt, ...args], config);
  for (let i = 0; i < 100 && !fs.existsSync(quietReady); i++) await pause(25);
  const quietSession = JSON.parse(fs.readFileSync(quietReady)).session;
  const sendQuiet = (verb, opts) => doraLeaseCli(verb, ['--session', quietSession, ...args, ...opts], config);
  assert.equal((await sendQuiet('install', installArgs)).status, 'PASS');
  const quietOut = path.join(dir, 'quiet.log');
  const advisory = await sendQuiet('launch', [...launchArgs, '--out', quietOut]);
  assert.equal(advisory.status, 'PASS');
  assert.equal(advisory.dispatchAcknowledged, true);
  assert.equal(advisory.capture.status, 'UNVERIFIED');
  assert.equal(advisory.capture.markers, 'UNVERIFIED');
  assert.equal(advisory.capture.code, 'LOG_CAPTURE_NOT_READY');
  assert.equal((await sendQuiet('get-current-app', ['--bundle', bundle])).status, 'PASS');
  assert.equal((await sendQuiet('release', [])).status, 'PASS');
  await quiet;
  assert(!fs.existsSync(quietOut));
  const quietReadback = JSON.parse(fs.readFileSync(quietReceipt));
  assert.equal(quietReadback.lastDiagnosticLaunch.captureFailure, 'LOG_CAPTURE_NOT_READY');
  assert(Number.isFinite(Date.parse(quietReadback.lastDiagnosticLaunch.dispatchAt)));
  assert.equal(quietReadback.installs[0].cleanup, 'uninstalled; absence verified');
  assert.equal(quietReadback.cleanup.release, 'generation absent');

  for (const mode of ['abort', 'expiry']) {
    occupied = false; generation = `${mode}-generation`;
    const ready = path.join(dir, `${mode}-ready.json`), receiptFile = path.join(dir, `${mode}-release.json`);
    const partialFile = receiptFile + '.partial.json', out = path.join(dir, `${mode}.log`);
    const firstRecord = 'Dec 12 00:42:29 fixture Fixture[7] <Notice>: retained record\n';
    let dispatched = false;
    const retained = { beforeUninstall: false, beforeRelease: false };
    const readCheckpoint = () => fs.existsSync(partialFile) && fs.existsSync(out) && !fs.existsSync(receiptFile);
    const run = doraLeaseCli('dora-lease', ['--minutes', '15', '--ready', ready, '--receipt', receiptFile, ...args], {
      ...config,
      runLease: (lease, controls) => runDoraIosLease(lease, {
        ...controls, now: () => clock, promptWatchClock: f.promptTime, promptWatchPause: f.advancePrompt,
        call: async (verb, ...values) => {
          if (verb === 'release') retained.beforeRelease = readCheckpoint();
          return call(verb, ...values);
        },
        startBdc: () => ({ ...f.bdc,
          async connect() {}, async devices() {},
          async info(field) { return field === 'ProductType' ? 'iPhone18,3' : osVersion; },
          async close() { return true; }, async disconnect() { return true; },
          async uninstall(...values) { retained.beforeUninstall = readCheckpoint(); return f.bdc.uninstall(...values); },
          async stage(...values) { return { ...await f.bdc.stage(...values), urlSchemes: ['fixturescheme'] }; },
          async openUrl() { dispatched = true; },
          async foreground(...values) { return mode === 'abort' ? !dispatched : f.bdc.foreground(...values); },
          async alert() { return { text: 'Confirm subscription', buttons: ['OK'] }; },
          startLogs(app, _seconds, _timeout, { assertRunning }) {
            assert.equal(app.bundle, bundle);
            return { ready: Promise.resolve(new Date(clock).toISOString()), startWindow: () => true,
              async finish() {
                if (mode === 'expiry') {
                  clock = expiry * 1000 - 134_999; // Inside cleanup reserve, still within ownership.
                  assertRunning();
                  assert.fail('capture should stop at the cleanup deadline');
                }
                assert.fail('the purchase prompt must abort before finish');
              },
              async readPartial() { return firstRecord + 'unterminated'; }, async close() {} };
          },
        }),
      }),
    });
    for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await pause(25);
    const { session } = JSON.parse(fs.readFileSync(ready));
    const send = (verb, values) => doraLeaseCli(verb, ['--session', session, ...args, ...values], config);
    assert.equal((await send('install', installArgs)).status, 'PASS');
    const result = mode === 'abort'
      ? await send('open-url', ['--bundle', bundle, '--approved-card', id, '--url', 'fixturescheme://openShoot',
        '--alert-proof', path.join(dir, 'abort-prompt.json'), '--out', out, '--seconds', '120'])
      : await send('launch', [...launchArgs, '--out', out, '--seconds', '120']);
    if (mode === 'abort') assert.match(result.failure, /payment/);
    assert.equal(result.status, 'FAILED');
    assert.equal(result.dispatched, true);
    assert.equal(result.capture.status, 'UNVERIFIED');
    assert.equal(result.partialReceipt, partialFile);
    assert.equal(fs.readFileSync(out, 'utf8'), firstRecord);
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    const checkpoint = JSON.parse(fs.readFileSync(partialFile));
    assert.equal(fs.statSync(partialFile).mode & 0o777, 0o600);
    assert.equal(checkpoint.status, 'PARTIAL');
    assert.equal(checkpoint.releaseReceipt, receiptFile);
    assert.deepEqual(checkpoint.lastDiagnosticLaunch.capture, result.capture);
    if (mode === 'expiry') assert.match(checkpoint.endReason, /lease cleanup deadline/);
    const final = await run;
    assert.deepEqual(retained, { beforeUninstall: true, beforeRelease: true });
    assert.equal(final.cleanup.release, 'generation absent');
    assert.equal(final.installs[0].cleanup, 'uninstalled; absence verified');
    assert.equal(final.partialReceipt, partialFile);
    assert.equal(iosQuarantines(root).length, 0);
  }

} finally { fs.rmSync(root, { recursive: true, force: true }); }

console.log('Dora iOS scoped lease scenarios passed');
