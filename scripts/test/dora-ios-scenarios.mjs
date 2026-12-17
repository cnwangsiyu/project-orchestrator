import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runDoraIosLease, doraIosCli, privateBdc, checkBdc, classifyInstallReply, iosAlertReply, iosAlertText, iosElementTree } from '../res/dora-ios.mjs';
import { leaseProfiles, profiles } from '../res/device-host.mjs';
import { isAppleProductType, parseBdcMetadata } from '../res/bdc-metadata.mjs';
import { foregroundIs, guardDoraIosApp, inventoryContains, verifyApp } from '../res/dora-ios-app.mjs';
import { downloadPinnedIpa, pinnedIpaUrl } from '../res/dora-ios-url.mjs';

const profile = leaseProfiles['dora-ios'];
const serial = 'FAKE-IPHONE-0001', model = 'iPhone 17', osVersion = '26.6.1';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1cAAAAASUVORK5CYII=', 'base64');
const trial = { ...profile.historicalReconciliation, bytes: Buffer.from('fixture test bytes') };
const ipaUrl = 'https://voffline.byted.org/build/1000001/Fixture.ipa';
const app = { CFBundleIdentifier: trial.bundle, CFBundleDisplayName: trial.name,
  CFBundleShortVersionString: trial.version, CFBundleVersion: trial.build };
const installResult = (output, stderr = '', code = 0) => classifyInstallReply({ code, output: Buffer.from(output), stderr: Buffer.from(stderr) });
assert.equal(installResult('{"code":0}').outcome, 'ACKNOWLEDGED');
assert.equal(installResult('Install successfully').outcome, 'ACKNOWLEDGED');
assert.equal(installResult('', 're-sign failed', 1).outcome, 'RESIGN_FAILED');
assert.equal(installResult('{"code":201,"message":"Install failed"}').outcome, 'INSTALL_FAILED');
assert.equal(installResult('unexpected reply').outcome, 'NOT_CONFIRMED');
assert(!JSON.stringify(installResult('', 'private response: package upload', 1)).includes('private response'));

for (const reply of ['', null, { result: '' }, { result: null }, { text: '' }]) assert.equal(iosAlertText(reply), '');
assert.equal(iosAlertText({ result: '[\n\n]' }), '');
assert.equal(iosAlertText({ result: '["Fixture", "would like to send notifications"]' }), 'Fixture\nwould like to send notifications');
assert.deepEqual(iosElementTree({ result: '{"type":"Alert"}' }), { type: 'Alert' });
assert.throws(() => iosElementTree({ result: 'unknown tree' }), /element tree is unverified/);
assert.equal(iosAlertText({ result: 'Fixture would like to send notifications' }), 'Fixture would like to send notifications');
assert.equal(iosAlertText({ result: { text: 'Fixture permission' } }), 'Fixture permission');
for (const reply of [{ unknown: 'permission alert' }, { result: false }, { result: {} }])
  assert.throws(() => iosAlertText(reply), /alert text is unverified/);
// Captured BDC format: result encodes an array of typed alert objects.
const nativeAlert = { type: 'XCUIElementTypeAlert', label: 'Fixture would like to send notifications', message: 'Alerts, sounds and badges',
  buttons: ['不允许', '允许'].map(label => ({ type: 'XCUIElementTypeButton', label, frame: '{{10, 20}, {30, 40}}' })) };
const nativeReply = { text: nativeAlert.label + '\n' + nativeAlert.message, buttons: ['不允许', '允许'], controls: { 不允许: ['25', '40'], 允许: ['25', '40'] } };
assert.deepEqual(iosAlertReply({ result: JSON.stringify([nativeAlert]) }), nativeReply);
assert.equal(iosAlertReply({ result: JSON.stringify([{ ...nativeAlert,
  children: [{ type: 'XCUIElementTypeSecureTextField' }] }]) }).editable, true);
for (const alerts of [[nativeAlert, nativeAlert], [{ ...nativeAlert, type: 'XCUIElementTypeApplication' }],
  [{ ...nativeAlert, buttons: [] }], [{ ...nativeAlert, buttons: [nativeAlert.buttons[0], nativeAlert.buttons[0]] }],
  [{ ...nativeAlert, buttons: [{ type: 'XCUIElementTypeText', label: 'Allow' }] }]])
  assert.throws(() => iosAlertReply({ result: JSON.stringify(alerts) }), /alert.*(?:ambiguous|unverified)/);

assert.equal(inventoryContains([], trial.bundle), false);
assert.equal(inventoryContains({ apps: [app] }, trial.bundle), true);
assert.equal(inventoryContains({ [trial.bundle]: app }, trial.bundle), true);
for (const malformed of [{}, null, { code: 1 }, ['not a bundle'], [app, app],
  [{ ...app, bundleId: 'another.app' }], { [trial.bundle]: { bundleId: 'another.app' } }]) {
  assert.throws(() => inventoryContains(malformed, trial.bundle), /unverified|conflicting/);
}
assert.equal(foregroundIs({ bundleId: trial.bundle }, trial.bundle), true);
assert.equal(foregroundIs('another.app', trial.bundle), false);
assert.equal(foregroundIs(`connected\nBundleID: ${trial.bundle}\ncompleted`, trial.bundle), true);
assert.equal(foregroundIs(`connected\n{"code":0,"data":"${trial.bundle}"}\ncompleted`, trial.bundle), true);
assert.throws(() => foregroundIs(`${trial.bundle}\nanother.app`, trial.bundle), /unverified/);
assert.throws(() => foregroundIs(`{"code":201}\n${trial.bundle}`, trial.bundle), /unverified/);
assert.throws(() => foregroundIs({ message: trial.bundle }, trial.bundle), /unverified/);
assert.deepEqual(verifyApp({ ...app, TeamIdentifier: 'F1F2F3F4F5', SigningType: 'Development' }, trial),
  { bundle: trial.bundle, name: trial.name, version: trial.version, build: trial.build, signer: { team: 'F1F2F3F4F5', type: 'Development' } });
assert.throws(() => verifyApp({ ...app, CFBundleVersion: ['1'] }, trial), /build/);
assert.throws(() => verifyApp({ ...app, CFBundleShortVersionString: '2.0' }, trial), /version/);

// Docs specify JSON/XML and a queried key; the live receipt establishes a
// validation failure but omits the raw reply. Cover representative formats,
// rather than claiming any synthetic example is the captured live response.
const formats = [
  ['scalar', (field, value) => `\n${value}\r\n`, 'scalar'],
  ['JSON scalar', (field, value) => JSON.stringify(value), 'json'],
  ['JSON keyed', (field, value) => JSON.stringify({ [field]: value, ExtraDetail: 'fixture detail omitted' }), 'json'],
  ['JSON envelope', (field, value) => JSON.stringify({ code: 0, data: { [field]: value } }), 'json'],
  ['JSON result', (field, value) => JSON.stringify({ result: { [field]: value } }), 'json'],
  ['JSON nested wrappers', (field, value) => JSON.stringify({ data: { result: { [field]: value } } }), 'json'],
  ['JSON key/value array', (field, value) => JSON.stringify([{ key: field, value }]), 'json'],
  ['JSON nested key/value array', (field, value) => JSON.stringify({ result: [{ key: field, value }, { key: 'ExtraDetail', value: 'fixture detail omitted' }] }), 'json'],
  ['JSON serialized result', (field, value) => JSON.stringify({ result: JSON.stringify({ [field]: value }) }), 'json'],
  ['JSON arbitrary object wrapper', (field, value) => JSON.stringify({ Details: { [field]: value }, ExtraDetail: 'iPhone17,2' }), 'json'],
  ['JSON envelope scalar', (field, value) => JSON.stringify({ code: 0, data: value }), 'json'],
  ['JSON serialized data', (field, value) => JSON.stringify({ code: 0, data: JSON.stringify({ [field]: value }) }), 'json'],
  ['JSON text data', (field, value) => JSON.stringify({ code: 0, data: `completed\n${field}: ${value}` }), 'key-value'],
  ['key: value', (field, value) => `${field}: ${value}`, 'key-value'],
  ['quoted key/value', (field, value) => `"${field}" = '${value}'`, 'key-value'],
  ['extra text lines', (field, value) => `fixture detail omitted\n${field}: ${value}\ncompleted`, 'key-value'],
  ['pretty JSON with extra lines', (field, value) => `connected\n${JSON.stringify({ code: 0, data: { [field]: value, ExtraDetail: 'fixture detail omitted' } }, null, 2)}\ndone`, 'json'],
  ['XML plist', (field, value) => `<?xml version="1.0"?><plist><dict><key>${field}</key><string>${value}</string></dict></plist>`, 'xml'],
];
for (const [label, format, shape] of formats) {
  for (const [field, value] of [['ProductType', 'iPhone18,3'], ['ProductVersion', '26.2']]) {
    const parsed = parseBdcMetadata(Buffer.from(format(field, value)), field);
    assert.equal(parsed.value, value, label); assert.equal(parsed.evidence.category, 'matched', label);
    assert(parsed.evidence.shapes.includes(shape), label);
    const saved = JSON.stringify(parsed.evidence);
    assert(!saved.includes('fixture detail omitted'));
    if (field === 'ProductType') assert.deepEqual(parsed.evidence.productTypes, [value]);
    else assert(!saved.includes(value)); // Only ProductType values may enter shape evidence.
  }
}
for (const value of ['iPhone18,3', 'iPhone1,1', 'iPhone99,99', 'iPad13,1', 'iPad99,99']) {
  assert(isAppleProductType(value));
  assert.equal(parseBdcMetadata(`ProductType: ${value}`, 'ProductType').value, value);
}
for (const value of ['iPhone100,3', 'iPhone18,100', 'iPad100,1', 'iphone18,3', 'iPod9,1', 'iPhone18,3 trailing']) {
  assert(!isAppleProductType(value));
  assert.equal(parseBdcMetadata(`ProductType: ${value}`, 'ProductType').evidence.category, 'invalid');
}
assert(!isAppleProductType('iPad13,1', 'iPhone'));
assert(!isAppleProductType('iPhone18,3', 'i'));
for (const [reply, category] of [
  ['', 'missing'], ['fixture detail omitted', 'missing'],
  ['{"ExtraDetail":"fixture detail omitted"}', 'missing'],
  ['{"ProductType":18}', 'invalid'], ['{"ProductType":{"value":"iPhone18,3"}}', 'invalid'],
  ['ProductType: iPhone18,3\nProductType: iPhone17,2', 'ambiguous'],
  ['ProductType: iPhone18,3\nProductType: fixture detail omitted', 'invalid'],
  ['connected\n{"code":201,"data":{"ProductType":"iPhone18,3"}}\ndone', 'command-error'],
  ['{"code":"0","data":"iPhone18,3"}', 'command-error'],
  ['x'.repeat(65537), 'bounded'],
]) {
  const parsed = parseBdcMetadata(reply, 'ProductType');
  assert.equal(parsed.evidence.category, category); assert.equal(parsed.value, undefined);
  assert(!JSON.stringify(parsed.evidence).includes('fixture detail omitted'));
}
assert.equal(parseBdcMetadata('ProductType: iPhone18,3\niPhone18,3', 'ProductType').value, 'iPhone18,3');
assert.equal(parseBdcMetadata('connected\nProductType: iPhone18,3\ndone', 'ProductType').evidence.matches[0].line, 2);
assert.equal(parseBdcMetadata('\n\nProductType: iPhone18,3\n', 'ProductType').evidence.matches[0].line, 3);
assert.equal(parseBdcMetadata(JSON.stringify({ data: 'connected\nProductType: iPhone18,3' }), 'ProductType').evidence.matches[0].line, 1);
const boundedEvidence = parseBdcMetadata(Array(40).fill('ProductType: iPhone18,3').join('\n'), 'ProductType').evidence;
assert.equal(boundedEvidence.matchCount, 40); assert.equal(boundedEvidence.matches.length, 16);
const unknownShape = parseBdcMetadata('connected\n' + JSON.stringify({ ResultInfo: { Details: [{ Item: 'fixture detail omitted' }] } }), 'ProductType');
assert.equal(unknownShape.evidence.category, 'missing');
assert.equal(unknownShape.evidence.lineCount, 2);
assert.deepEqual(unknownShape.evidence.jsonStructure[0], { line: 2, path: [], type: 'object', keys: ['ResultInfo'], keyCount: 1 });
assert(unknownShape.evidence.jsonStructure.some(entry => entry.type === 'array'));
assert(unknownShape.evidence.jsonStructure.some(entry => entry.keys?.includes('Item')));
assert(!JSON.stringify(unknownShape.evidence).includes('fixture detail omitted'));
const omittedKeys = parseBdcMetadata(JSON.stringify({ 'fixture.example.test:9999': { Item: 'fixture detail omitted' },
  SessionId: 'fixture detail omitted', access_token: 'fixture detail omitted' }), 'ProductType').evidence;
assert(!JSON.stringify(omittedKeys).includes('fixture.example.test') && !JSON.stringify(omittedKeys).includes('SessionId'));
assert(!JSON.stringify(omittedKeys).includes('access_token') && !JSON.stringify(omittedKeys).includes('fixture detail omitted'));
const manyObjects = parseBdcMetadata(JSON.stringify(Array(600).fill({ Details: {} })), 'ProductType').evidence;
assert.equal(manyObjects.category, 'bounded'); assert(manyObjects.jsonStructure.length <= 32);
const wideObject = parseBdcMetadata(JSON.stringify(Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`Item${i}`, {}]))), 'ProductType').evidence;
assert.equal(wideObject.jsonStructure[0].keys.length, 16); assert.equal(wideObject.jsonStructure[0].keyCount, 50);
assert.throws(() => parseBdcMetadata('fixture', 'unsupported'), /unsupported/);

async function scenario(options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-dora-ios-'));
  const lease = options.lease ?? { profile: options.noScreenPath ? { ...profile, screenshot: null } : profile,
    serial, model, osVersion, seconds: 600, screenshot: path.join(root, 'screen.png'),
    recovery: options.reconcile ? trial : undefined, reconcile: options.reconcile };
  const { serial: selected, model: selectedModel, osVersion: selectedOs, screenshot } = lease;
  const controls = options.controls ?? {};
  let time = 1_800_000_000_000, occupied = false, generation = 'fake-generation', owner = 'fixture-owner', infoReads = 0;
  let present = !!options.existingApp, guardCalls = 0;
  const expires = time + 600_000, calls = [];
  const device = () => ({ device_info: { device: { serial: selected, model: selectedModel, version: selectedOs, os: 2, device_type: 1, country: 'CN' },
    device_state: { state: 2 }, device_usage_session: { usage: occupied ? 2 : 1,
      session_id: occupied && options.missingGeneration ? undefined : occupied ? generation : '', occupier: occupied ? owner : '',
      to_release_at: Math.floor((options.nearExpiry ? time + 10_000 : expires) / 1000) } } });
  const call = async (verb, ...args) => {
    assert(['get', 'list', 'occupy', 'bdc', 'release'].includes(verb));
    if (args.includes('--serial')) assert.equal(args[args.indexOf('--serial') + 1], selected);
    if (verb === 'get') {
      if (occupied && options.readbackFails) throw Error('private provider response');
      if (calls.includes('release') && options.releaseReadbackFails) throw Error('private provider response');
      if (calls.includes('release') && options.releaseMissingGeneration) return { device_info: {
        device: { serial: selected, model: selectedModel, version: selectedOs, os: 2, device_type: 1, country: 'CN' },
        device_state: { state: 2 }, device_usage_session: { usage: 2, occupier: owner, to_release_at: expires / 1000 } } };
      return device();
    }
    if (verb === 'list') {
      if (args.includes('occupied')) {
        const devices = occupied ? [{ serial: selected, sessionUsage: 2, sessionOccupier: owner }] : [];
        if (options.incompleteList) return { devices, total: 25, page: 1, page_size: 24 };
        return { devices, total: devices.length, page: 1, page_size: 24 };
      }
      calls.push('idle');
      assert(args.includes('ios') && args.includes('physical') && args.includes('public') && args.includes('idle') && args.includes('17'));
      return { devices: [{ serial: selected, model: selectedModel, version: selectedOs, type: 1, os: options.wrongPlatform ? 1 : 2,
        country: 'CN', sessionUsage: options.busy ? 2 : 1 }] };
    }
    calls.push(verb);
    if (verb === 'occupy') {
      assert.equal(args[args.indexOf('--time-sec') + 1], '600');
      occupied = true;
      if (options.occupyLostReply) throw Error('private occupy response');
      return options.ambiguous ? {} : { session_id: generation };
    }
    if (verb === 'bdc') {
      if (options.endpointExpiry) time += 601_000;
      return { address: options.invalidAddress ? '127.0.0.1:9999' : 'fixture.example.test:9999' };
    }
    if (verb === 'release') {
      const attempts = calls.filter(step => step === 'release').length;
      if (options.releaseReassigned) { generation = 'replacement-generation'; owner = 'replacement-owner'; }
      else if (!(options.releaseFails || options.releaseReadbackFails || options.releaseMissingGeneration)
        && (!options.releaseRetry || attempts === 2)) occupied = false;
      if (options.releaseLostReply) throw Error('private release response');
      return {};
    }
    throw Error('unexpected verb');
  };
  const bdc = {
    async connect(target, udid) {
      assert.equal(target, 'fixture.example.test:9999'); assert.equal(udid, selected);
      calls.push('connect'); if (options.connectFails) throw Error('private transport detail');
    },
    async devices(timeout) {
      assert(timeout > 0 && timeout <= (lease.trial ? 20_000 : 8000)); calls.push('devices');
      if (options.mismatch || options.mismatchAfterRead && infoReads) throw Error('private serial mismatch');
    },
    async info(name, timeout, recordEvidence) {
      assert(timeout > 0 && timeout <= 8000); calls.push(name); infoReads++;
      if (infoReads === 1) {
        if (options.stolen) owner = 'other-fixture-owner';
        if (options.replaced) generation = 'next-fixture-generation';
        if (options.expired) time += 601_000;
        if (options.interrupted) options.cancelled = true;
        if (options.cleanupMissingGeneration) options.missingGeneration = true;
      }
      if (options.metadataFails || options.failProductType && name === 'ProductType'
        || options.failProductVersion && name === 'ProductVersion') throw Error('private metadata detail');
      const value = name === 'ProductType' ? (options.notIphone ? 'iPad13,1' : 'iPhone18,3') : (options.osMismatch ? '18.5' : selectedOs);
      const reply = options.metadataReply?.(name, value) ?? JSON.stringify({ [name]: value });
      const parsed = parseBdcMetadata(reply, name); recordEvidence(parsed.evidence);
      if (parsed.evidence.category !== 'matched') throw Error('private metadata validation detail');
      return parsed.value;
    },
    async screenshot() {
      calls.push('screenshot');
      if (options.screenFails) throw Error('private screenshot detail');
      return options.badPng ? Buffer.from('invalid PNG') : png;
    },
    async contains(bundle) { assert.equal(bundle, trial.bundle); calls.push('contains'); return present; },
    async app(fixture) {
      calls.push('app');
      needPresent();
      return verifyApp(options.wrongApp ? { ...app, CFBundleVersion: '3' } : app, fixture);
    },
    async uninstall(bundle) {
      assert.equal(bundle, trial.bundle); calls.push('uninstall'); needPresent();
      if (!options.uninstallFails) present = false;
      if (options.uninstallFails || options.uninstallLostReply) throw Error('private uninstall response');
    },
    async disconnect() { calls.push('disconnect'); return !options.disconnectFails; },
    async close() { calls.push('close'); return !options.closeFails; },
  };
  function needPresent() { assert(present); }
  try {
    const result = await runDoraIosLease(lease, { call, startBdc: () => bdc,
      guard: async () => {
        calls.push('guard');
        if (++guardCalls === options.guardFailsAt) throw Error('private guard detail');
        if (guardCalls === options.leaseLostAtGuard) generation = 'new-fixture-generation';
        await controls.guard?.();
      },
      now: () => time, pause: async () => {},
      assertRunning: () => { if (options.cancelled) throw Error('private interruption detail'); controls.assertRunning?.(); } });
    const saved = JSON.stringify(result);
    assert(!saved.includes('fixture.example.test') && !saved.includes('fake-generation') && !saved.includes('fixture-owner') && !saved.includes('private '));
    if (calls.includes('release') && calls.includes('connect')) assert(calls.indexOf('release') > calls.indexOf('close'));
    if (calls.includes('close')) assert(calls.indexOf('close') > calls.indexOf('disconnect'));
    return { result, calls, image: fs.existsSync(screenshot) };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

for (const [options, expected, result] of [
  [{}, 'PASS', 'absence verified'],
  [{ existingApp: true }, 'PASS', 'uninstalled; absence verified'],
  [{ existingApp: true, wrongApp: true }, 'UNVERIFIED', 'UNVERIFIED'],
  [{ existingApp: true, leaseLostAtGuard: 1 }, 'UNVERIFIED', 'UNVERIFIED'],
]) {
  const reconciled = await scenario({ trial: true, reconcile: '/fixture/prior.json', ...options });
  assert.equal(reconciled.result.status, expected);
  assert.equal(reconciled.result.cleanup.fixture, result);
  assert(!reconciled.image);
  assert(['install', 'launch', 'screenshot'].every(stage => !reconciled.calls.includes(stage)));
  assert.equal(reconciled.calls.filter(stage => stage === 'uninstall').length, result.startsWith('uninstalled') ? 1 : 0);
}

const appGuardRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-dora-ios-guard-'));
try {
  await guardDoraIosApp(appGuardRoot, serial, trial);
  fs.writeFileSync(path.join(appGuardRoot, 'device-apps.json'), JSON.stringify({ schema: 1, devices: { [serial]: {
    [trial.bundle]: { project: 'other-project', name: trial.name, version: '1.0/1', task: 'other-task', at: 1 },
  } } }));
  await assert.rejects(guardDoraIosApp(appGuardRoot, serial, trial), /guard refused/);
} finally { fs.rmSync(appGuardRoot, { recursive: true, force: true }); }

const ok = await scenario();
assert.equal(ok.result.status, 'PASS'); assert(ok.image);
assert.deepEqual(ok.result.observed, { hardwareModel: 'iPhone18,3', os: osVersion });
assert.deepEqual(ok.result.cleanup, { disconnect: 'disconnected', client: 'removed', release: 'generation absent', registration: 'deregistered' });
assert.equal(ok.result.outcomes.screenshot, 'VERIFIED');
for (const [label, format] of formats) {
  const { result, image } = await scenario({ metadataReply: format });
  assert.equal(result.status, 'PASS', label); assert(image, label);
  assert.equal(result.metadataEvidence.ProductType.category, 'matched', label);
  assert.deepEqual(result.metadataEvidence.ProductType.productTypes, ['iPhone18,3']);
}
const invalidMetadata = await scenario({ metadataReply: () => 'ProductType: fixture detail omitted' });
assert.equal(invalidMetadata.result.status, 'PASS'); assert(invalidMetadata.image);
assert.equal(invalidMetadata.result.metadataEvidence.ProductType.category, 'invalid');
assert(invalidMetadata.calls.includes('ProductVersion'));
assert.equal(invalidMetadata.result.metadataEvidence.ProductType.status, 'UNVERIFIED');
assert.equal(invalidMetadata.result.metadataEvidence.ProductVersion.status, 'UNVERIFIED');
assert.equal(invalidMetadata.result.outcomes.metadata, 'UNVERIFIED');
assert.equal(invalidMetadata.result.cleanup.release, 'generation absent');
for (const option of ['metadataFails', 'failProductType', 'failProductVersion', 'notIphone', 'osMismatch']) {
  const { result, calls, image } = await scenario({ [option]: true });
  assert.equal(result.status, 'PASS', option); assert(image, option);
  assert(calls.includes('ProductType') && calls.includes('ProductVersion') && calls.includes('screenshot'), option);
  assert.equal(result.outcomes.metadata, 'UNVERIFIED', option);
  assert.equal(result.outcomes.screenshot, 'VERIFIED', option);
  if (option === 'metadataFails' || option === 'failProductType' || option === 'notIphone') {
    assert.equal(result.metadataEvidence.ProductType.status, 'UNVERIFIED', option);
    assert(!Object.hasOwn(result.observed, 'hardwareModel'), option);
  }
  if (option === 'metadataFails' || option === 'failProductVersion' || option === 'osMismatch') {
    assert.equal(result.metadataEvidence.ProductVersion.status, 'UNVERIFIED', option);
    assert(!Object.hasOwn(result.observed, 'os'), option);
  }
}
const missingMetadata = await scenario({ metadataReply: () => 'connected\n{"ResultInfo":{"Details":[]}}' });
assert.equal(missingMetadata.result.status, 'PASS'); assert(missingMetadata.image);
assert.equal(missingMetadata.result.metadataEvidence.ProductType.category, 'missing');
assert.equal(missingMetadata.result.metadataEvidence.ProductVersion.category, 'missing');
for (const option of ['stolen', 'replaced', 'expired', 'interrupted', 'cleanupMissingGeneration', 'mismatchAfterRead']) {
  const { result, calls, image } = await scenario({ [option]: true, metadataFails: true });
  assert.notEqual(result.status, 'PASS', option); assert(!image, option);
  assert(!calls.includes('ProductVersion') && !calls.includes('screenshot'), option);
}
for (const [option, status, skipped] of [
  ['busy', 'FAILED', ['occupy', 'release']], ['wrongPlatform', 'FAILED', ['occupy', 'release']],
  ['incompleteList', 'FAILED', ['occupy', 'connect', 'release']],
  ['ambiguous', 'FAILED', ['bdc', 'connect']], ['occupyLostReply', 'FAILED', ['bdc', 'connect']],
  ['readbackFails', 'UNVERIFIED', ['bdc', 'connect', 'release']], ['nearExpiry', 'UNVERIFIED', ['bdc', 'connect', 'release']],
  ['invalidAddress', 'FAILED', ['connect']], ['connectFails', 'FAILED', ['ProductType', 'screenshot']],
  ['endpointExpiry', 'UNVERIFIED', ['connect', 'ProductType', 'screenshot', 'release']],
  ['mismatch', 'FAILED', ['ProductType', 'screenshot']], ['mismatchAfterRead', 'FAILED', ['ProductVersion', 'screenshot']],
  ['stolen', 'UNVERIFIED', ['ProductVersion', 'screenshot', 'release']], ['replaced', 'FAILED', ['ProductVersion', 'screenshot', 'release']],
  ['cleanupMissingGeneration', 'UNVERIFIED', ['ProductVersion', 'screenshot', 'release']],
  ['expired', 'UNVERIFIED', ['ProductVersion', 'screenshot', 'release']], ['interrupted', 'FAILED', ['ProductVersion', 'screenshot']],
  ['screenFails', 'FAILED', []], ['badPng', 'FAILED', []], ['noScreenPath', 'UNVERIFIED', ['screenshot']],
  ['disconnectFails', 'UNVERIFIED', []], ['closeFails', 'UNVERIFIED', []], ['releaseFails', 'UNVERIFIED', []],
  ['releaseLostReply', 'PASS', []], ['releaseRetry', 'PASS', []],
  ['releaseReassigned', 'PASS', []], ['releaseReadbackFails', 'UNVERIFIED', []],
  ['releaseMissingGeneration', 'UNVERIFIED', []],
]) {
  const { result, calls, image } = await scenario({ [option]: true });
  assert.equal(result.status, status, option);
  assert(skipped.every(step => !calls.includes(step)), `${option}: unexpected ${calls}`);
  if (skipped.includes('screenshot') || ['screenFails', 'badPng', 'noScreenPath'].includes(option)) assert(!image, option);
  assert.equal(calls.filter(step => step === 'release').length,
    ['releaseFails', 'releaseRetry'].includes(option) ? 2 : calls.includes('release') ? 1 : 0, option);
}

// Exercise the real client wrapper with a fake executable; no companion is contacted.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-private-bdc-')));
try {
  const executable = path.join(tmp, 'bdc'), trace = path.join(tmp, 'trace.json'), fail = path.join(tmp, 'fail');
  const metadataReply = path.join(tmp, 'metadata-reply'), metadataExit = path.join(tmp, 'metadata-exit');
  const processReply = path.join(tmp, 'process-reply');
  const syslogMode = path.join(tmp, 'syslog-mode');
  const alertReply = path.join(tmp, 'alert-reply'), alertExit = path.join(tmp, 'alert-exit');
  const treeReply = path.join(tmp, 'tree-reply'), treeExit = path.join(tmp, 'tree-exit');
  const slowViewport = path.join(tmp, 'slow-viewport');
  const signalInstall = path.join(tmp, 'signal-install');
  const timeoutInstall = path.join(tmp, 'timeout-install');
  const download = path.join(tmp, 'download.ipa');
  const pin = createHash('sha256').update(trial.bytes).digest('hex');
  let fetchCount = 0;
  const fetchFixture = async (url, options) => {
    fetchCount++;
    assert.equal(url, ipaUrl);
    assert.equal(options.redirect, 'error');
    return new Response(trial.bytes, { headers: { 'content-length': String(trial.bytes.length) } });
  };
  assert.equal(pinnedIpaUrl(ipaUrl), ipaUrl);
  for (const bad of [ipaUrl + '?x=y', ipaUrl + '#fragment', ipaUrl.replace('https:', 'http:'),
    ipaUrl.replace('.org/', '.org.example/'), ipaUrl.replace('https://', 'https://fixture@')])
    assert.throws(() => pinnedIpaUrl(bad), /credential-free HTTPS/);
  await assert.rejects(downloadPinnedIpa(ipaUrl, download, 'b'.repeat(64), fetchFixture), /SHA-256 pin/);
  assert(!fs.existsSync(download));
  const verification = await downloadPinnedIpa(ipaUrl, download, pin, fetchFixture);
  assert.equal(verification.sha256, pin);
  assert.equal(verification.bytes, trial.bytes.length);
  assert.equal(fs.statSync(download).mode & 0o777, 0o600);
  assert(fs.readFileSync(download).equals(trial.bytes));
  assert.equal(fetchCount, 2);
  const script = `#!${process.execPath}
import fs from 'node:fs'; import path from 'node:path';
const args=process.argv.slice(2), verb=args[0], home=process.env.HOME;
if(verb==='list-devices'&&fs.existsSync(${JSON.stringify(fail)})){process.stdout.write(JSON.stringify({code:201,message:'private failure detail'}));process.exit(0);}
const t=fs.existsSync(${JSON.stringify(trace)})?JSON.parse(fs.readFileSync(${JSON.stringify(trace)},'utf8')):[];
t.push({verb,args,home,overrides:Object.keys(process.env).filter(k=>k.startsWith('BDC_'))});fs.writeFileSync(${JSON.stringify(trace)},JSON.stringify(t));
if(verb==='get-deviceinfo'&&fs.existsSync(${JSON.stringify(metadataExit)}))process.exit(2);
if(verb==='get-deviceinfo'&&fs.existsSync(${JSON.stringify(metadataReply)})){process.stdout.write(fs.readFileSync(${JSON.stringify(metadataReply)}));process.exit(0);}
if(verb==='check-process'&&fs.existsSync(${JSON.stringify(processReply)})){process.stdout.write(fs.readFileSync(${JSON.stringify(processReply)}));process.exit(0);}
if(verb==='get-sysalert-text'){process.stdout.write(fs.readFileSync(${JSON.stringify(alertReply)}));process.exit(fs.existsSync(${JSON.stringify(alertExit)})?1:0);}
if(verb==='get-element-tree'){if(fs.existsSync(${JSON.stringify(slowViewport)}))await new Promise(resolve=>setTimeout(resolve,2000));process.stdout.write(fs.readFileSync(${JSON.stringify(treeReply)}));process.exit(fs.existsSync(${JSON.stringify(treeExit)})?1:0);}
const route=path.join(home,'bdc_config',${JSON.stringify(serial + '-server-remote')});
if(verb==='connect'){fs.mkdirSync(path.dirname(route),{recursive:true});fs.writeFileSync(route,'fixture route');}
if(verb==='disconnect')fs.rmSync(route,{force:true});
if(verb==='screenshot')fs.writeFileSync(args[1],Buffer.from(${JSON.stringify(png.toString('base64'))},'base64'));
if(verb==='get-sys-log'){
  const file=args[args.indexOf('--logfile')+1];
  if(!fs.existsSync(${JSON.stringify(syslogMode)}))fs.writeFileSync(file, 'Fixture [Debug] app os_log marker\\n');
  else {
    const mode=fs.readFileSync(${JSON.stringify(syslogMode)},'utf8');
    fs.writeFileSync(file,'');
    const first='Dec 12 00:42:29 fixture Fixture[7] <Notice>: first relay record';
    if(mode==='exit'){fs.writeSync(2,'rpc error: code = Unimplemented desc = invalid service\\n');process.exit(1);}
    if(mode==='partial')fs.appendFileSync(file,'fixture BDC banner\\n'+first);
    if(mode==='markers')fs.appendFileSync(file,
      'Dec 12 00:42:29 fixture Fixture[7] <Notice>: TTK_REGION {"loggedIn":true,"accountRegion":"SG","phone":"discard-bdc-fixture"}\\n'+
      'Dec 12 00:42:30 fixture Fixture[7] <Notice>: TTK_AUTOLOGIN skipped_already_signed_in\\n'+
      'Dec 12 00:42:30 fixture Fixture[8] <Notice>: TTK_REGION {"accountRegion":"GB"}\\n'+
      'Dec 12 00:42:31 fixture Other[7] <Notice>: TTK_AUTOLOGIN success\\n'+
      'Dec 12 00:42:31 fixture Fixture[7] <Notice>: https://user:fixture-value@example.test/path\\n');
    if(mode==='live'||mode==='drop'){
      setTimeout(()=>fs.appendFileSync(file,first+'\\n'),150);
      if(mode==='live')setTimeout(()=>fs.appendFileSync(file,'Dec 12 00:42:30 fixture Fixture(Core)[71] <Notice>: wrong PID\\n'+
        'Dec 12 00:42:30 fixture Other[7] <Notice>: wrong executable\\n'+
        'Dec 12 00:42:30 fixture Fixture[7] <Notice>: startup record\\n'),400);
      if(mode==='drop')setTimeout(()=>{
        fs.appendFileSync(file,'Dec 12 00:42:30 fixture Fixture[7] <Notice>: https://user:fixture-value@example.test/path\\n'+
          'Dec 12 00:42:31 fixture Fixture[7] <Notice>: incomplete tail');
        process.exit(1);
      },550);
    }
    setInterval(()=>{},1000);
  }
}
const value=verb==='list-devices'?${JSON.stringify(serial)}:verb==='get-deviceinfo'?{[args[args.indexOf('--argument')+1]]:'iPhone18,3'}:null;
const trialApp=${JSON.stringify(app)};
if(verb==='install'){
   if(!args.includes('--resign'))process.exit(3);
   if(args.includes('--url') ? args[1]!==${JSON.stringify(ipaUrl)}
      : path.dirname(args[1])!==home||fs.readFileSync(args[1],'utf8')!=='fixture test bytes')process.exit(3);
  if(fs.existsSync(${JSON.stringify(signalInstall)})){fs.writeSync(2,'install failed\\n');process.kill(process.pid,'SIGKILL');}
   if(fs.existsSync(${JSON.stringify(timeoutInstall)})){
     fs.writeSync(1,'{"code":0,"message":"uploading package: opaque fixture detail"}\\n');
     fs.writeSync(2,'provisioning profile: opaque fixture detail\\n');
     setInterval(()=>{}, 1000);
   }
}
const data=verb==='get-boot-time'&&args.includes('time')?1800000000:verb==='check-lock-status'?true:verb==='check-process'?false:verb==='list-apps'?[trialApp]:verb==='get-appinfo'?trialApp:verb==='get-current-app'?trialApp.CFBundleIdentifier:value;
 if(!fs.existsSync(${JSON.stringify(timeoutInstall)})||verb!=='install')process.stdout.write(JSON.stringify({code:0,data}));
`;
  fs.writeFileSync(executable, script, { mode: 0o700 });
  const fixtureSha = createHash('sha256').update(trial.bytes).digest('hex');
  const pinned = { ...profile, bdc: { ...profile.bdc, path: executable, sha256: createHash('sha256').update(script).digest('hex') } };
  checkBdc(pinned);
  const client = privateBdc(pinned);
  await client.connect('fixture.example.test:9999', serial, 4000);
  await client.grantPrivacy(trial.bundle, 'microphone', 4000);
  const privacyArgs = JSON.parse(fs.readFileSync(trace)).at(-1).args;
  assert.equal(privacyArgs[0], 'grant-privacy');
  assert(privacyArgs.includes('--service') && privacyArgs.includes('microphone'));
  assert(privacyArgs.includes('--bundleId') && privacyArgs.includes(trial.bundle));
  await assert.rejects(client.grantPrivacy(trial.bundle, 'all', 4000), /unsupported/);
  fs.writeFileSync(treeReply, JSON.stringify({ result: { type: 'XCUIElementTypeApplication' } }));
  fs.writeFileSync(alertReply, JSON.stringify({ result: '' }));
  assert.deepEqual(await client.alert(trial.bundle, 4000), { text: '', buttons: [] });
  fs.writeFileSync(treeReply, JSON.stringify({ result: { type: 'XCUIElementTypeApplication', children: [{ type: 'Alert', children: [
    { type: 'StaticText', label: 'Privacy options' }, { type: 'Button', label: 'Agree', frame: '{{10, 20}, {30, 40}}' },
  ] }] } }));
  assert.deepEqual(await client.alert(trial.bundle, 4000), { text: 'Privacy options', buttons: ['Agree'],
    controls: { Agree: ['25', '40'] }, editable: false, appModal: true });
  const modalTreeReads = JSON.parse(fs.readFileSync(trace)).filter(row => row.verb === 'get-element-tree').length;
  assert.deepEqual(await client.alert(trial.bundle, 4000, { name: 'Fixture', systemOnly: true }), { text: '', buttons: [] });
  assert.equal(JSON.parse(fs.readFileSync(trace)).filter(row => row.verb === 'get-element-tree').length, modalTreeReads);
  assert.equal(client.alertEvidence.at(-1).resolution, 'system-alert-absent');
  fs.writeFileSync(treeReply, JSON.stringify({ result: JSON.stringify({ type: 'Alert', children: [{ type: 'Button', label: 'Allow', frame: '{{10, 20}, {30, 40}}' }] }) }));
  fs.writeFileSync(alertExit, 'fixture');
  assert.equal((await client.alert(trial.bundle, 4000)).alertReadback, 'NO_PROMPT_SEEN');
  fs.unlinkSync(alertExit); fs.writeFileSync(alertReply, JSON.stringify({ code: 201 }));
  assert.equal((await client.alert(trial.bundle, 4000)).alertReadback, 'NO_PROMPT_SEEN');
  fs.writeFileSync(alertReply, JSON.stringify({ result: JSON.stringify(['Fixture would like to send notifications']) }));
  assert.deepEqual(await client.alert(trial.bundle, 4000), { text: 'Fixture would like to send notifications', buttons: ['Allow'] });
  assert.deepEqual(await client.point(trial.bundle, { 'element-text': 'Allow' }, 4000), ['25', '40']);
  fs.writeFileSync(treeReply, JSON.stringify({ result: { type: 'XCUIElementTypeApplication', frame: '{{0, 0}, {402, 874}}' } }));
  assert.deepEqual(await client.point(trial.bundle, { 'x-fraction': '0.5', 'y-fraction': '0.933' }, 4000), ['201', '815']);
  const tapStarted = performance.now();
  await client.tap(trial.bundle, ['201', '815'], 4000);
  const bareTapMs = Math.round(performance.now() - tapStarted);
  fs.writeFileSync(slowViewport, 'fixture');
  let fallbackEvidence;
  const coordinates = { 'x-fraction': '0.5', 'y-fraction': '0.933' };
  assert.deepEqual(await client.point(trial.bundle, coordinates, 500, { width: 402, height: 874 },
    value => { fallbackEvidence = value; }), ['201', '815']);
  assert.equal(fallbackEvidence.viewportSource, 'verified-screenshot');
  await assert.rejects(client.point(trial.bundle, coordinates, 500), /timed out/);
  fs.unlinkSync(slowViewport);
  console.log(`Synthetic BDC timing (not a device): bare tap ${bareTapMs} ms; slow viewport ${fallbackEvidence.viewportMs} ms before cached fallback`);
  await assert.rejects(client.point(trial.bundle, { 'x-fraction': '0.5', 'y-fraction': '1.0' }, 4000), /strictly inside/);
  fs.writeFileSync(treeReply, JSON.stringify({ result: { type: 'XCUIElementTypeWindow', frame: '{{0, 0}, {402, 874}}' } }));
  await assert.rejects(client.point(trial.bundle, { 'x-fraction': '0.5', 'y-fraction': '0.933' }, 4000), /application viewport/);
  fs.writeFileSync(alertReply, JSON.stringify({ result: JSON.stringify([nativeAlert]) }));
  fs.writeFileSync(treeReply, JSON.stringify({ result: JSON.stringify(nativeAlert) }));
  assert.deepEqual(await client.alert(trial.bundle, 4000), nativeReply);
  assert(client.alertEvidence.some(row => row.buttonCount === 2));
  fs.writeFileSync(treeReply, JSON.stringify({ result: JSON.stringify({ type: 'XCUIElementTypeApplication', children: [] }) }));
  assert.deepEqual(await client.alert(trial.bundle, 4000), nativeReply);
  assert.equal(client.alertEvidence.at(-1).buttonCount, 0);
  fs.writeFileSync(treeExit, 'fixture');
  assert.deepEqual(await client.alert(trial.bundle, 4000), nativeReply);
  fs.unlinkSync(treeExit);
  fs.writeFileSync(treeReply, JSON.stringify({ type: 'Alert', children: [{ type: 'Button', label: 'Different' }] }));
  assert.equal((await client.alert(trial.bundle, 4000)).alertReadback, 'NO_PROMPT_SEEN');
  const treeReads = JSON.parse(fs.readFileSync(trace)).filter(row => row.verb === 'get-element-tree').length;
  assert.deepEqual(await client.alert(trial.bundle, 4000, { name: 'Fixture' }), nativeReply);
  assert.equal(JSON.parse(fs.readFileSync(trace)).filter(row => row.verb === 'get-element-tree').length, treeReads);
  assert.equal(client.alertEvidence.at(-1).resolution, 'typed-own-permission');
  assert(!JSON.stringify(client.alertEvidence).includes('Fixture would like'));
  assert(client.alertEvidence.some(row => row.structure?.fields?.result?.type === 'string'));
  assert(client.alertEvidence.some(row => row.structure?.fields?.result?.encoded?.type === 'array'));
  await client.devices(4000); assert.equal(await client.info('ProductType', 4000), 'iPhone18,3');
  for (const [label, format, shape] of formats) {
    for (const [field, value] of [['ProductType','iPhone18,3'],['ProductVersion','26.2']]) {
      fs.writeFileSync(metadataReply,format(field,value));
      let evidence;
      assert.equal(await client.info(field,4000,result=>{evidence=result;}),value,label);
      assert.equal(evidence.category,'matched');assert(evidence.shapes.includes(shape));
    }
  }
  for (const [reply,category] of [
    ['connected\n{"code":201,"data":"iPhone18,3"}\ndone','command-error'],
    ['ProductType: iPhone18,3\nProductType: iPad13,1','ambiguous'],
    ['ProductType: fixture detail omitted','invalid'],
  ]) {
    fs.writeFileSync(metadataReply,reply);let evidence;
    await assert.rejects(client.info('ProductType',4000,result=>{evidence=result;}),new RegExp(category));
    assert.equal(evidence.category,category);assert(!JSON.stringify(evidence).includes('fixture detail omitted'));
  }
  fs.writeFileSync(metadataExit,'fixture');let failedCommandEvidence;
  await assert.rejects(client.info('ProductType',4000,result=>{failedCommandEvidence=result;}),/command failed/);
  assert.equal(failedCommandEvidence.category,'command-failed');
  fs.unlinkSync(metadataExit);fs.unlinkSync(metadataReply);
  fs.writeFileSync(fail,'fixture'); await assert.rejects(client.devices(4000),/confirm success/); fs.unlinkSync(fail);
  assert.equal(await client.info('ProductType', 4000, undefined, true), 'iPhone18,3');
  assert.equal(await client.bootTime(4000), 1800000000000); await client.reboot(4000);
  assert.equal(await client.locked(4000), true);
  assert(await client.contains(trial.bundle, 4000));
  assert.deepEqual(await client.app(trial, 4000), verifyApp(app, trial));
  const staged = () => {
    const home = JSON.parse(fs.readFileSync(trace)).at(-1).home;
    const file = path.join(home, 'staged.ipa');
    fs.writeFileSync(file, trial.bytes, { flag: 'wx' });
    return file;
  };
  assert.equal((await client.installStaged(staged(), 4000)).outcome, 'ACKNOWLEDGED');
  const urlReply = await client.installStaged('/never-send-local-path.ipa', 4000, undefined, ipaUrl);
  assert.equal(urlReply.outcome, 'ACKNOWLEDGED');
  await client.launch(trial.bundle, 4000);
  await client.launch(trial.bundle, 4000, ['WEBVIEW_STDOUT_LOG=1', 'OS_ACTIVITY_DT_MODE=1']);
  assert.equal(await client.logs({ ...trial, executable: 'Fixture' }, 1, 4000), 'Fixture [Debug] app os_log marker\n');
  const logApp = { ...trial, executable: 'Fixture' };
  fs.writeFileSync(syslogMode, 'markers');
  const markers = await client.logs(logApp, 1, 4000, { pid: 7 });
  assert.match(markers, /^TTK_REGION {"loggedIn":true,"accountRegion":"SG"}$/m);
  assert.match(markers, /^TTK_AUTOLOGIN {"result":"skipped_already_signed_in"}$/m);
  assert.match(markers, /example\.test\/path\n/);
  assert.doesNotMatch(markers, /discard-bdc-fixture|"GB"|"success"|fixture-value/);
  const unbound = await client.logs(logApp, 1, 4000);
  assert.doesNotMatch(unbound, /TTK_REGION|TTK_AUTOLOGIN|discard-bdc-fixture/);

  for (const mode of ['empty', 'partial', 'exit']) {
    fs.writeFileSync(syslogMode, mode);
    const capture = client.startLogs(logApp, 1, 4000, { readyMs: 500 });
    assert.equal(await capture.ready, null, mode);
    assert.equal(capture.startWindow(), false, mode);
    if (mode === 'exit') {
      assert.equal(capture.diagnostics.rpc, 'Unimplemented');
      assert.equal(capture.diagnostics.category, 'service-open-failed');
    }
    await capture.close();
  }
  fs.writeFileSync(syslogMode, 'empty');
  const quietArmed = client.startLogs(logApp, 1, 4000, { readyMs: 500, armQuiet: true });
  try {
    assert.equal(quietArmed.startWindow(), false);
    assert(Number.isFinite(Date.parse((await quietArmed.ready).armedAt)));
    assert.equal(quietArmed.diagnostics.readiness, 'quiet-armed');
    assert.equal(quietArmed.startWindow(), true);
    assert.equal(await quietArmed.finish(7), '');
  } finally { await quietArmed.close(); }
  fs.writeFileSync(syslogMode, 'live');
  const scoped = client.startLogs(logApp, 1, 4000);
  try {
    assert(Number.isFinite(Date.parse(await scoped.ready)));
    assert(scoped.startWindow());
    assert.equal(await scoped.finish(7), 'Dec 12 00:42:30 fixture Fixture[7] <Notice>: startup record\n');
  } finally { await scoped.close(); }
  for (const mode of ['live', 'drop']) {
    fs.writeFileSync(syslogMode, mode);
    const capture = client.startLogs(logApp, 1, 4500);
    try {
      assert.equal(capture.startWindow(), false); // Process spawn is not readiness.
      assert(Number.isFinite(Date.parse(await capture.ready)), mode);
      assert.equal(capture.startWindow(), true, mode);
      if (mode === 'live') assert.match(await capture.finish(), /first relay record\n(?:[^\n]+\n){2}[^\n]+startup record\n/);
      else {
        await assert.rejects(capture.finish(), /did not complete the capture window/);
        const partial = await capture.readPartial();
        assert.match(partial, /first relay record\n/);
        assert.match(partial, /example\.test\/path\n/);
        assert(!partial.includes('fixture-value') && !partial.includes('incomplete tail'));
      }
      assert.equal(capture.startWindow(), false);
    } finally { await capture.close(); }
  }
  fs.writeFileSync(syslogMode, 'drop');
  let partial;
  await assert.rejects(client.logs(logApp, 2, 4500, { onPartial: text => { partial = text; } }), /did not complete the capture window/);
  assert.match(partial, /first relay record\n/);
  assert(!partial.includes('fixture-value') && !partial.includes('incomplete tail'));
  fs.unlinkSync(syslogMode);
  for (const {args} of JSON.parse(fs.readFileSync(trace)).filter(row => row.verb === 'get-sys-log')) {
    assert(!fs.existsSync(args[args.indexOf('--logfile') + 1]), 'private relay file must be removed after close');
  }
  const fixtureUrl = 'fixture://openShoot?sticker_id=123';
  await client.openUrl(trial.bundle, fixtureUrl, 4000);
  assert(await client.foreground(trial.bundle, 4000));
  await client.terminate(trial.bundle, 4000);
  assert.equal(await client.processExists(trial.bundle, 4000), false);
  // The pinned BDC prints a bare PID or a bundle-specific sentinel even with
  // --option json. Captured via its CheckProcess RPC on loopback after T506.
  for (const [reply, running] of [['381\n', true], [`${trial.bundle} not exist!\n`, false],
    ['{"code":0,"data":{"result":"381"}}', true], ['{"result":false}', false]]) {
    fs.writeFileSync(processReply, reply);
    assert.equal(await client.processExists(trial.bundle, 4000), running);
  }
  for (const reply of ['0\n', '-2\n', '381.5\n', '2147483648\n', 'org.example.other not exist!\n',
    `${trial.bundle} not exist!\nunexpected extra output\n`, 'null', '{"code":499,"data":false}']) {
    fs.writeFileSync(processReply, reply);
    await assert.rejects(client.processExists(trial.bundle, 4000), /process state is unverified|command did not confirm success/);
  }
  fs.unlinkSync(processReply);
  await client.uninstall(trial.bundle, 4000);
  assert((await client.screenshot(4000)).equals(png));
  await assert.rejects(client.info('LoginFixture', 4000), /unsupported/);
  assert(await client.disconnect()); assert(await client.close());

  const killed = privateBdc(pinned);
  fs.writeFileSync(signalInstall, 'fixture');
  await killed.connect('fixture.example.test:9999', serial, 4000);
  const killedReply = await killed.installStaged(staged(), 4000);
  assert.equal(killedReply.outcome, 'INSTALL_FAILED');
  assert.equal(killedReply.evidence.exitCode, null);
  assert(await killed.disconnect()); assert(await killed.close());

  fs.unlinkSync(signalInstall);
  fs.writeFileSync(timeoutInstall, 'fixture');
  const timed = privateBdc(pinned);
  await timed.connect('fixture.example.test:9999', serial, 4000);
  const debugLog = path.join(tmp, 'diagnostic.log');
  await assert.rejects(timed.installStaged(staged(), 1500, debugLog), error => {
    assert.equal(error.code, 'TIMEOUT');
    assert.equal(error.message, 'BDC app install: timed out');
    const evidence = error.evidence;
    assert.equal(evidence.deadlineSource, 'local-watchdog');
    assert.equal(evidence.watchdogMs, 1500);
    assert.equal(evidence.bdcTimeoutSeconds, 1);
    assert.equal(evidence.exitCode, null);
    assert.equal(evidence.bdcCode, 0);
    assert.equal(evidence.stdoutLines, 1);
    assert.equal(evidence.stderrLines, 1);
    assert(evidence.commandElapsedMs > 0);
    assert.deepEqual(evidence.categories, ['artifact', 'signing-material', 'timeout']);
    assert(!JSON.stringify(error).includes('opaque fixture detail'));
    return true;
  });
  assert.equal(fs.statSync(debugLog).mode & 0o777, 0o600);
  const debugLines = fs.readFileSync(debugLog, 'utf8').trimEnd().split('\n');
  assert.match(debugLines[0], /^\d{4}-\d\d-\d\dT\S+ controller BDC install dispatch$/);
  assert(debugLines.some(line => line.includes('stdout {"code":0,"message":"uploading package:')));
  assert(debugLines.some(line => line.includes('stderr provisioning profile:')));
  assert.match(debugLines.at(-1), /controller BDC install watchdog expired$/);
  assert(await timed.disconnect()); assert(await timed.close());

  const calls = JSON.parse(fs.readFileSync(trace));
  const launches = calls.filter(row => row.verb === 'launch');
  assert.equal(launches[0].args.includes('--environment'), false);
  assert.deepEqual(launches[1].args.slice(-2), ['--environment', 'WEBVIEW_STDOUT_LOG=1,OS_ACTIVITY_DT_MODE=1']);
  const syslog = calls.find(row => row.verb === 'get-sys-log');
  assert.deepEqual(syslog.args.slice(0, 3), ['get-sys-log', '--process', 'Fixture']);
  assert.equal(syslog.args[syslog.args.indexOf('--bundleId') + 1], trial.bundle);
  assert.equal(syslog.args.includes('--log'), false);
  assert.deepEqual(calls.find(row => row.verb === 'open-scheme').args.slice(0, 7),
    ['open-scheme', '--bundleId', trial.bundle, '--url', fixtureUrl, '--option', 'json']);
  const installCalls = calls.filter(row => row.verb === 'install');
  assert.deepEqual(installCalls.map(row => row.args[row.args.indexOf('--timeout') + 1]), ['2', '2', '2', '1']);
  assert(installCalls.slice(0, 3).every(row => !row.args.includes('--log')));
  assert.deepEqual(installCalls[1].args.slice(0, 4), ['install', ipaUrl, '--url', '--resign']);
  assert.deepEqual(installCalls.at(-1).args.slice(-2), ['--log', 'DEBUG']);
  assert(calls.every(row => !row.overrides.length && row.home !== os.homedir() && !fs.existsSync(row.home)));
  assert(calls.filter(row => !['connect', 'disconnect'].includes(row.verb))
    .every(row => row.args[row.args.indexOf('--udid') + 1] === serial
      && row.args[row.args.indexOf('--companion') + 1] === 'fixture.example.test:9999'));
  fs.appendFileSync(executable, '// changed'); assert.throws(() => checkBdc(pinned), /pinned hash/);

  const root = path.join(tmp, 'res'), output = path.join(tmp, 'output');
  fs.mkdirSync(path.join(root, 'locks'), { recursive: true }); fs.mkdirSync(output);
  fs.writeFileSync(path.join(root, 'resources.tsv'), 'iphone11\tdevice\topen\tFAKE-LOCAL-0001\tfixture\n');
  const args = ['--by','fixture','--project','fixture','--task','fixture','--serial',serial,'--model',model,'--os',osVersion,
    '--seconds','600','--screenshot',path.join(output,'screen.png'),'--receipt',path.join(output,'receipt.json')];
  let leases = 0, lastLease;
  const invoke = (input = args, opts = {}) => doraIosCli(input, { profile: { ...profile, ...opts.profile, host: os.hostname() }, root,
    checkClient: () => {}, lock: async (kind, check, action) => { assert.match(kind, /^dora-ios-[a-f0-9]{24}$/); check(); return action(); },
    runLease: async (lease, controls) => {
      leases++;
      if (opts.run) return opts.run();
      if (!opts.leaseOptions) return opts.result ?? { status: 'PASS', cleanup: { release: 'generation absent' } };
      lastLease = await scenario({ ...opts.leaseOptions, lease, controls });
      return lastLease.result;
    } });
  const replace = (fields, input = args) => input.map((v, i) => fields[input[i - 1]] ?? v);
  for (const input of [replace({ '--serial': 'FAKE-LOCAL-0001' }), replace({ '--model': 'iPhone 15 Pro Max' }), replace({ '--model': 'iPad Air' }),
    replace({ '--os': '16.7.10' }), replace({ '--seconds': '1801' }), replace({ '--seconds': '89' }), replace({ '--serial': 'bad;serial' }),
    [...args,'--artifact','/fixture.ipa'],[...args,'--seconds','600']]) await assert.rejects(invoke(input));
  assert.equal(leases,0);
  const pinnedSha = profile.historicalReconciliation.inputSha256;
  const trialFile = path.join(fs.realpathSync(output), 'fixture.ipa');
  fs.writeFileSync(trialFile, trial.bytes);
  const trialArgs = replace({ '--project': trial.project, '--task': trial.task, '--receipt': path.join(output, 'trial.json') });
  for (const input of [[...trialArgs, '--ipa', trialFile], [...trialArgs, '--sha256', pinnedSha],
    [...trialArgs, '--ipa', trialFile, '--sha256', 'f'.repeat(64)],
    [...replace({ '--seconds': '901' }, trialArgs), '--ipa', trialFile, '--sha256', pinnedSha],
    [...replace({ '--project': 'another-project' }, trialArgs), '--ipa', trialFile, '--sha256', pinnedSha]]) {
    await assert.rejects(invoke(input));
  }
  const installArgs = [...trialArgs, '--ipa', trialFile, '--sha256', pinnedSha];
  await assert.rejects(invoke(installArgs), /res device dora-run/);
  assert.equal(leases, 0);
  assert.equal((await invoke()).status,'PASS');
  assert.equal(JSON.parse(fs.readFileSync(path.join(output,'receipt.json'))).client.version,profile.bdc.version);
  await assert.rejects(invoke()); // Existing receipts are not overwritten.
  const next = replace({ '--receipt': path.join(output,'uncertain.json') });
  assert.equal((await invoke(next,{ result: { status: 'UNVERIFIED', cleanup: { release: 'UNVERIFIED' } } })).status,'UNVERIFIED');
  const quarantineFile = path.join(root,'locks','.device-kit-dora-ios-quarantine.json');
  assert(!fs.readFileSync(quarantineFile,'utf8').includes(serial));
  await assert.rejects(invoke(replace({ '--receipt': path.join(output,'blocked.json') })),/owner verification/);
  assert.equal(leases,2);
  fs.unlinkSync(quarantineFile);

  const reconcileSerial = '00008140-00023C3A1487801C';
  const priorPath = path.join(root, 'tasks', trial.task, 'attempt-1', 'receipt.json');
  const reconcileOutput = path.join(output, 'reconciled.json');
  const reconcileArgs = [...replace({ '--serial': reconcileSerial, '--model': 'iPhone 16 Pro', '--os': '18.5',
    '--receipt': reconcileOutput }, trialArgs), '--reconcile', priorPath];
  const prior = { kind: profile.kind, serial: reconcileSerial, model: 'iPhone 16 Pro', os: '18.5', project: trial.project,
    task: trial.task, status: 'UNVERIFIED', leaseVerified: true, trial: profile.historicalReconciliation,
    outcomes: { absence: 'VERIFIED', install: 'NOT_CONFIRMED' }, cleanup: { fixture: 'UNVERIFIED', release: 'generation absent' } };
  fs.mkdirSync(path.dirname(priorPath), { recursive: true });
  const writePrior = (contents = prior) => fs.writeFileSync(priorPath, JSON.stringify(contents));
  const writeMarker = (fields = {}) => fs.writeFileSync(quarantineFile, JSON.stringify({ status: 'UNVERIFIED', receipt: priorPath, ...fields }));
  const cardLog = path.join(root, 'board', 'cards.ndjson');
  fs.mkdirSync(path.dirname(cardLog));
  const ask = { id: profile.historicalReconciliation.card, event: 'asked', at: '2025-01-01T00:00:00Z', project: trial.project,
    devices: [profile.kind], deviceTestPackage: trial.bundle, deviceTestTransport: 'dora-resign', testArtifactSha256: pinnedSha };
  const answer = { id: ask.id, event: 'answered', at: '2025-01-01T00:01:00Z', approved: true };
  fs.writeFileSync(cardLog, `${JSON.stringify(ask)}\n${JSON.stringify(answer)}\n`);
  writePrior();
  const beforeReconcile = leases;
  await assert.rejects(invoke(reconcileArgs), /requires an existing quarantine/);
  writeMarker();
  await assert.rejects(invoke(replace({ '--serial': serial }, reconcileArgs)), /owner-approved attempt-1 phone and receipt/);
  await assert.rejects(invoke(replace({ '--reconcile': path.join(output, 'uncertain.json') }, reconcileArgs)), /owner-approved attempt-1 phone and receipt/);
  for (const fields of [{ receipt: path.join(output, 'uncertain.json') }, { scope: 'serial', serial }, { previous: path.join(output, 'uncertain.json') }]) {
    writeMarker(fields);
    await assert.rejects(invoke(reconcileArgs), /requires the exact quarantined receipt/);
    assert(fs.existsSync(quarantineFile));
  }
  writeMarker();
  for (const fields of [{ serial }, { trial: { ...prior.trial, inputSha256: fixtureSha } }, { outcomes: { absence: 'VERIFIED' } }]) {
    writePrior({ ...prior, ...fields });
    await assert.rejects(invoke(reconcileArgs), /does not prove trial ownership/);
  }
  assert.equal(leases, beforeReconcile);
  writePrior();
  const unsafe = replace({ '--receipt': path.join(output, 'reconcile-unverified.json') }, reconcileArgs);
  const unverified = await invoke(unsafe, { leaseOptions: { existingApp: true, leaseLostAtGuard: 1 } });
  assert.equal(unverified.status, 'UNVERIFIED', unverified.failure);
  assert(!lastLease.calls.includes('uninstall') && !lastLease.calls.includes('release'));
  assert(fs.existsSync(quarantineFile));

  const changed = replace({ '--receipt': path.join(output, 'reconcile-marker-changed.json') }, reconcileArgs);
  const markerText = fs.readFileSync(quarantineFile, 'utf8');
  await assert.rejects(invoke(changed, { run: () => {
    const replacement = quarantineFile + '.replacement';
    fs.writeFileSync(replacement, markerText); fs.renameSync(replacement, quarantineFile);
    return { status: 'PASS', cleanup: { fixture: 'absence verified', release: 'generation absent' } };
  } }), /quarantine changed during reconciliation/);
  assert.equal(fs.readFileSync(quarantineFile, 'utf8'), markerText);

  assert.equal((await invoke(reconcileArgs, { leaseOptions: { existingApp: true } })).status, 'PASS');
  assert.equal(JSON.parse(fs.readFileSync(reconcileOutput)).cleanup.fixture, 'uninstalled; absence verified');
  assert(!lastLease.image && !lastLease.calls.some(step => ['install', 'launch', 'screenshot'].includes(step)));
  assert(!fs.existsSync(quarantineFile));
  assert.equal(JSON.parse(fs.readFileSync(priorPath)).status, 'UNVERIFIED');
} finally { fs.rmSync(tmp,{recursive:true,force:true}); }

assert(!Object.hasOwn(profiles,'dora-ios'));
const deviceCli = fileURLToPath(new URL('../device.mjs',import.meta.url));
const help = spawnSync(process.execPath,[deviceCli,'--help'],{encoding:'utf8'});
assert.equal(help.status,0); assert.match(help.stdout,/res device dora-run dora-ios/);
for (const action of ['info','install','uninstall','launch']) {
  const result = spawnSync(process.execPath,[deviceCli,action,'dora-ios','--by','fixture','--project','fixture','--task','fixture'],{encoding:'utf8'});
  assert.notEqual(result.status,0);
}
console.log('Dora iOS read-only, BDC transport, exact selection, expiry, isolation and historical recovery scenarios passed');
