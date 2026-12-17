import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { TikTokPipeline } from '../tiktok-unattended.mjs';
import { fileDigest } from '../lib/tiktok-unattended-proof.mjs';
import { androidInstallGuard, doraAndroidAppGuard, stageApk } from '../res/dora-project.mjs';
import { profiles } from '../res/device-host.mjs';
import { projectActions } from '../res/dora-project-actions.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unattended-verification-')));
const script = fileURLToPath(new URL('../lib/tiktok-package-verify.py', import.meta.url));
const descriptor = 'Lcom/ss/android/ugc/aweme/offline/feedbacker/BuildConfig;';
const python = (args, input) => {
  const result = spawnSync('python3', args, { input, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); return result.stdout;
};
// A minimal DEX fixture with a class-data field and encoded static initializer.
// The decoy variant keeps the flag text without defining that field.
function dex({ enabled = true, field = true, coverage = false, type = 'Z', cleanup = false } = {}) {
  const strings = [descriptor, type, field ? 'TTK_UNATTENDED_TEST' : 'UNRELATED', 'TTK_UNATTENDED_TEST'];
  const stringsOff = 112, typesOff = stringsOff + strings.length * 4, fieldsOff = typesOff + 8, classesOff = fieldsOff + 8, dataOff = classesOff + 32;
  const chunks = [], offsets = []; let length = dataOff;
  const uleb = value => { const bytes = []; do { let b = value & 127; value >>>= 7; if (value) b |= 128; bytes.push(b); } while (value); return Buffer.from(bytes); };
  for (const value of strings) { offsets.push(length); const data = Buffer.concat([uleb(value.length), Buffer.from(value), Buffer.from([0])]); chunks.push(data); length += data.length; }
  const classData = length; chunks.push(Buffer.from([1, 0, 0, 0, 0, 0x19])); length += 6;
  const staticValues = length; const value = type === 'Z' ? Buffer.from([1, enabled ? 0x3f : 0x1f]) : Buffer.from([1, 4, 1]);
  chunks.push(value); length += value.length;
  if (coverage) { chunks.push(Buffer.from('$jacocoInit\0')); length += chunks.at(-1).length; }
  if (cleanup) { chunks.push(Buffer.from('TTK_UNATTENDED_CLEANUP\0')); length += chunks.at(-1).length; }
  const buf = Buffer.alloc(dataOff); buf.write('dex\n035\0');
  for (const [at, value] of [[32, length], [36, 112], [40, 0x12345678], [56, strings.length], [60, stringsOff], [64, 2], [68, typesOff],
    [80, 1], [84, fieldsOff], [96, 1], [100, classesOff], [104, length - dataOff], [108, dataOff]]) buf.writeUInt32LE(value, at);
  offsets.forEach((value, i) => buf.writeUInt32LE(value, stringsOff + i * 4));
  buf.writeUInt32LE(0, typesOff); buf.writeUInt32LE(1, typesOff + 4);
  buf.writeUInt16LE(0, fieldsOff); buf.writeUInt16LE(1, fieldsOff + 2); buf.writeUInt32LE(2, fieldsOff + 4);
  buf.writeUInt32LE(0, classesOff); buf.writeUInt32LE(1, classesOff + 4); buf.writeUInt32LE(0xffffffff, classesOff + 8);
  buf.writeUInt32LE(classData, classesOff + 24); buf.writeUInt32LE(staticValues, classesOff + 28);
  const result = Buffer.concat([buf, ...chunks]); createHash('sha1').update(result.subarray(32)).digest().copy(result, 12);
  let a = 1, b = 0; for (const byte of result.subarray(12)) { a = (a + byte) % 65521; b = (b + a) % 65521; }
  result.writeUInt32LE(((b << 16) | a) >>> 0, 8); return result;
}
function artifact(name, platform, code, { frameworkCoverage = false, resourceMarker = false, bundle = 'org.example.fixture', native = {} } = {}) {
  const file = path.join(root, name + (platform === 'ios' ? '.ipa' : '.apk'));
  const input = JSON.stringify({ code: code.toString('base64'), frameworkCoverage, resourceMarker, bundle, native });
  python(['-c', `import sys,json,zipfile,base64,plistlib,struct

def elf(symbols=(), local_symbols=(), counters=(), data='', bits=64, endian='<'):
 pack = lambda fmt, *values: struct.pack(endian + fmt, *values)
 wide = bits == 64
 header = '16sHHIQQQIHHHHHH' if wide else '16sHHIIIIIHHHHHH'
 shdr = 'IIQQQQIIQQ' if wide else 'IIIIIIIIII'
 sym = 'IBBHQQ' if wide else 'IIIBBH'
 sym_width = struct.calcsize(sym)
 section_width = struct.calcsize(shdr)
 header_width = struct.calcsize(header)
 body = bytearray(header_width)
 names = bytearray(b'\\0')
 rows = [bytes(section_width)]
 def append(payload):
  body.extend(bytes(-len(body) % (8 if wide else 4)))
  offset = len(body)
  body.extend(payload)
  return offset
 def section(name, kind, payload, link=0, width=0):
  name_at = len(names)
  names.extend(name.encode() + b'\\0')
  rows.append(pack(shdr, name_at, kind, 0, 0, append(payload), len(payload), link, 0, 1, width))
  return len(rows) - 1
 def table(entries, sym_name, str_name, kind):
  if not entries: return
  strings, symbols = bytearray(b'\\0'), bytearray(sym_width)
  for name, binding, index in entries:
   offset = len(strings)
   strings.extend(name.encode() + b'\\0')
   symbols.extend(pack(sym, offset, binding << 4, 0, index, 0, 0) if wide
    else pack(sym, offset, 0, 0, binding << 4, 0, index))
  section(sym_name, kind, symbols, section(str_name, 3, strings), sym_width)
 section('.data', 1, data.encode() + b'\\0')
 for name in counters: section(name, 1, bytes(8))
 table(symbols, '.dynsym', '.dynstr', 11)
 table(local_symbols, '.symtab', '.strtab', 2)
 section('.shstrtab', 3, names + b'.shstrtab\\0')
 offset = append(b''.join(rows))
 ident = b'\\x7fELF' + bytes([2 if wide else 1, 1 if endian == '<' else 2, 1])
 body[:header_width] = pack(header, ident, 3, 183 if wide else 40, 1, 0, 0, offset, 0,
  header_width, 0, 0, section_width, len(rows), len(rows) - 1)
 return body

d=json.load(sys.stdin)
with zipfile.ZipFile(sys.argv[1],'w') as z:
 if sys.argv[2]=='ios':
  z.writestr('Payload/Test.app/Info.plist',plistlib.dumps({'CFBundleIdentifier':d['bundle'],'CFBundleShortVersionString':'1.2.3'}))
  z.writestr('Payload/Test.app/Test',base64.b64decode(d['code']))
  z.writestr('Payload/Test.app/embedded.mobileprovision',b'not read by verifier')
  if d['frameworkCoverage']: z.writestr('Payload/Test.app/Frameworks/Other.framework/Other.debug',bytes.fromhex('cffaedfe')+bytes(28)+b'__llvm_prf_cnts')
  if d['resourceMarker']: z.writestr('Payload/Test.app/marker.txt',b'TTK_UNATTENDED_TEST')
 else:
  z.writestr('AndroidManifest.xml','<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="'+d['bundle']+'" android:versionName="1.2.3"/>')
  z.writestr('classes.dex',base64.b64decode(d['code']))
  for name, options in d['native'].items(): z.writestr('lib/' + name, elf(**options))`, file, platform], input);
  return file;
}
function verify(file, platform) {
  const report = path.join(root, path.basename(file) + '.verification.json');
  return JSON.parse(python([script, '--artifact', file, '--platform', platform, '--report', report,
    ...(platform === 'ios' ? ['--marker', 'TTK_UNATTENDED_TEST'] : []), '--expected-bundle', 'org.example.fixture']));
}
try {
  const macho = suffix => Buffer.concat([Buffer.from('cffaedfe', 'hex'), Buffer.alloc(28), Buffer.from(suffix)]);
  const checkCleanup = (file, platform) => JSON.parse(python([script, '--cleanup-capability', '--artifact', file,
    '--platform', platform, '--expected-bundle', 'org.example.fixture']));
  const ready = artifact('ios-cleanup', 'ios', macho('TTK_UNATTENDED_TEST\0TTK_UNATTENDED_CLEANUP=1'));
  assert.deepEqual(checkCleanup(ready, 'ios'), { passed: true, sha256: fileDigest(ready) });
  assert.equal(checkCleanup(artifact('ios-only-v41', 'ios', macho('TTK_UNATTENDED_TEST')), 'ios').passed, false);
  assert.equal(checkCleanup(artifact('android-cleanup', 'android', dex({ cleanup: true, coverage: true })), 'android').passed, true);
  assert.equal(checkCleanup(artifact('android-disabled-cleanup', 'android', dex({ cleanup: true, enabled: false })), 'android').passed, false);
  assert.equal(checkCleanup(artifact('android-only-v41', 'android', dex()), 'android').passed, false);
  const pass = verify(artifact('ios-good', 'ios', macho('TTK_UNATTENDED_TEST')), 'ios');
  assert.equal(pass.passed, true); assert.equal(pass.version, '1.2.3'); assert.equal(pass.coverage.checked, true);
  const missing = verify(artifact('ios-marker-missing', 'ios', macho('ordinary code'), { resourceMarker: true }), 'ios');
  assert.equal(missing.marker.passed, false, 'a resource string cannot satisfy a compiled-code marker');
  assert.equal(missing.coverage.passed, true);
  const instrumented = verify(artifact('ios-coverage', 'ios', macho('TTK_UNATTENDED_TEST'), { frameworkCoverage: true }), 'ios');
  assert.equal(instrumented.marker.passed, true); assert.equal(instrumented.coverage.passed, false);
  assert.equal(instrumented.coverage.instrumented.length, 1);
  const both = verify(artifact('ios-t498', 'ios', macho('__llvm_prf_data')), 'ios');
  assert.equal(both.marker.passed, false); assert.equal(both.coverage.passed, false);
  const androidGood = verify(artifact('android-good', 'android', dex()), 'android');
  assert.equal(androidGood.passed, true); assert.equal(androidGood.androidBuildConfig.fields[0].class, descriptor);
  for (const [name, options] of [['false', { enabled: false }], ['decoy', { field: false }], ['wrong-type', { type: 'I' }]]) {
    const report = verify(artifact('android-' + name, 'android', dex(options)), 'android');
    assert.equal(report.androidBuildConfig.passed, false); assert.equal(report.coverage.passed, true); assert.equal(report.passed, false);
  }
  const androidCoverage = verify(artifact('android-coverage', 'android', dex({ coverage: true })), 'android');
  assert.equal(androidCoverage.androidBuildConfig.passed, true); assert.equal(androidCoverage.coverage.passed, false);

  const protectedBundle = 'com.zhiliaoapp.musically';
  const accountBundle = 'org.example.account';
  const patternedBundle = 'org.example.lynx';
  const approveInstall = androidInstallGuard({ ...profiles, local: { platform: 'android',
    accountBundleNames: [accountBundle], protectedBundlePatterns: ['[.]lynx$'] } });
  const serial = 'DORA-FIXTURE-1', project = 'webview';
  const registry = path.join(root, 'device-apps.json');
  const localClaim = { project: 'lynx-view', task: 'T267', name: 'TikTok', version: '1.0/1', at: 1 };
  const claims = { schema: 1, devices: Object.fromEntries(['s21', 'iphone11', 'DORA-FIXTURE-2']
    .map(device => [device, { [protectedBundle]: localClaim }])) };
  const writeClaims = () => fs.writeFileSync(registry, JSON.stringify(claims));
  writeClaims();
  fs.writeFileSync(path.join(root, 'resources.tsv'), 's21\tdevice\topen\tLOCAL-S21\tfixture\niphone11\tdevice\topen\tLOCAL-IOS\tfixture\n');
  const guard = doraAndroidAppGuard(root, serial, project);
  const installed = [];
  const installFixture = async (apk, bundle, pin = fileDigest(apk), stage = stageApk, extra = {}, approve = approveInstall) => {
    const install = projectActions({ profile: { fixture: {} }, context: {}, dir: root, approveInstall: approve,
      stage: (file, sha) => stage(file, sha, async () => ({ bundle, name: 'Fixture' })),
      ops: { async checkpoint() {}, async install(candidate) {
        assert.notEqual(candidate.artifact, apk, 'install must use the private staged file');
        assert.equal(fileDigest(candidate.artifact), pin);
        await guard(candidate.bundle);
        installed.push(candidate.bundle);
      } } });
    return install('install', { bundle, artifact: apk, sha256: pin, ...extra });
  };
  const markerApk = artifact('dora-marker', 'android', dex(), { bundle: protectedBundle });
  const noMarkerApk = artifact('dora-no-marker', 'android', dex({ field: false }), { bundle: protectedBundle });
  await installFixture(markerApk, protectedBundle);
  const localGuard = fileURLToPath(new URL('../device-app-guard.sh', import.meta.url));
  const res = fileURLToPath(new URL('../res/res', import.meta.url));
  for (const device of ['s21', 'iphone11']) {
    const result = spawnSync('/bin/bash', [localGuard, '--device', device, '--bundle', protectedBundle, '--project', project,
      '--expect-name', 'TikTok', '--actual-name', 'TikTok', '--actual-version', '1.0/1', '--operation', 'install'], {
      env: { ...process.env, RULES_SHARED: root, RES_DIR: root, DEVICE_APP_RES: res }, encoding: 'utf8',
    });
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, /OWNED-BY-OTHER lynx-view/);
  }
  claims.devices[serial] = { [protectedBundle]: localClaim };
  writeClaims();
  await assert.rejects(installFixture(markerApk, protectedBundle), /Dora device-app guard refused/);
  claims.devices[serial][protectedBundle] = { ...localClaim, project, replacement: { phase: 'pending' } };
  writeClaims();
  await assert.rejects(guard(protectedBundle), /Dora device-app guard refused/);
  delete claims.devices[serial];
  writeClaims();
  await assert.rejects(installFixture(noMarkerApk, protectedBundle), /without a verified unattended BuildConfig marker/);
  for (const bundle of [accountBundle, patternedBundle]) {
    const apk = artifact(bundle, 'android', dex({ enabled: false }), { bundle });
    await assert.rejects(installFixture(apk, bundle), /without a verified unattended BuildConfig marker/);
  }
  for (const bundle of ['com.android.settings', 'com.google.android.gms', 'com.samsung.android.settings', 'com.miui.securitycenter']) {
    const apk = artifact(bundle, 'android', dex(), { bundle });
    await assert.rejects(installFixture(apk, bundle), /refuses Android system packages/);
  }
  await assert.rejects(installFixture(noMarkerApk, protectedBundle, fileDigest(markerApk)), /expected SHA-256/);
  await assert.rejects(installFixture(markerApk, protectedBundle, fileDigest(noMarkerApk), async (file, sha, inspect) => ({
    ...await stageApk(file, undefined, inspect), sha256: sha,
  })), /without a verified unattended BuildConfig marker for this APK SHA-256/);
  assert.deepEqual(installed, [protectedBundle]);

  // Use the real verifier with a scratch policy so tests cannot bless arbitrary production APKs.
  const fixtureVerifier = path.join(root, 'tiktok-package-verify.py');
  fs.copyFileSync(script, fixtureVerifier);
  const instrumentedSdk = { 'arm64-v8a/libSdk.so': { counters: ['__llvm_prf_cnts'] },
    'arm64-v8a/libSdk2.so': { counters: ['__llvm_prf_cnts'] } };
  const hostSo = { 'arm64-v8a/libHost.so': { counters: ['__llvm_prf_cnts'] } };
  const reference = artifact('approved-reference', 'android', dex({ field: false, coverage: true }), {
    bundle: protectedBundle, native: { ...instrumentedSdk, ...hostSo },
  });
  const refSha = fileDigest(reference);
  fs.writeFileSync(path.join(root, 'dora-android-coverage-references.json'), JSON.stringify({
    [refSha]: { bundle: protectedBundle, bitsJobId: 'fixture-job', sdkNativeFiles: Object.keys(instrumentedSdk).map(name => `lib/${name}`) },
  }));
  const approveReference = androidInstallGuard(profiles, { verifier: fixtureVerifier });
  const referenceOpts = { 'coverage-reference': reference, 'coverage-reference-sha': refSha };
  const makeCandidate = (label, native, code = dex()) => artifact(label, 'android', code, { bundle: protectedBundle, native });
  const matched = makeCandidate('sdk-matched', instrumentedSdk);
  const attempt = (apk, opts = referenceOpts) => installFixture(apk, protectedBundle, fileDigest(apk), stageApk, opts, approveReference);
  // First prove this actually needs the exception, then verify the action receipt.
  await assert.rejects(attempt(matched, {}), /refuses APK coverage instrumentation/);
  const receiptPath = path.join(root, 'matched-install-receipt.json');
  const receipt = await attempt(matched, { ...referenceOpts, receipt: receiptPath });
  assert.equal(receipt.coverage, 'sdk-instrumented-matching-approved');
  assert.deepEqual(receipt.coverageEvidence.reference, { sha256: refSha, bitsJobId: 'fixture-job' });
  assert.deepEqual(receipt.coverageEvidence.instrumented.map(row => row.file), Object.keys(instrumentedSdk).map(name => `lib/${name}`));
  assert(receipt.coverageEvidence.instrumented.every(row => /^[a-f0-9]{64}$/.test(row.sha256) && row.sha256 === row.referenceSha256));
  assert.deepEqual(JSON.parse(fs.readFileSync(receiptPath)).coverageEvidence, receipt.coverageEvidence);
  assert.equal(installed.length, 2);
  const changed = makeCandidate('sdk-mismatch', { ...instrumentedSdk,
    'arm64-v8a/libSdk2.so': { counters: ['__llvm_prf_cnts'], data: 'one changed byte sequence' } });
  await assert.rejects(attempt(changed), /SDK_FILE_MISMATCH/);
  await assert.rejects(attempt(makeCandidate('host', { ...instrumentedSdk, ...hostSo })), /NON_SDK_INSTRUMENTATION/);
  await assert.rejects(attempt(makeCandidate('jacoco', instrumentedSdk, dex({ coverage: true }))), /NON_SDK_INSTRUMENTATION/);
  await assert.rejects(attempt(makeCandidate('marker-off', instrumentedSdk, dex({ enabled: false }))), /BuildConfig marker/);
  await assert.rejects(attempt(matched, { ...referenceOpts, 'coverage-reference': matched }), /REFERENCE_SHA256_MISMATCH/);
  await assert.rejects(attempt(matched, { 'coverage-reference': matched, 'coverage-reference-sha': fileDigest(matched) }), /UNAPPROVED_REFERENCE/);
  await assert.rejects(attempt(matched, { 'coverage-reference': reference }), /coverage requires/);
  assert.equal(installed.length, 2);

  const weakHooks = [ ['__gcov_dump', 2, 0], ['__gcov_flush', 2, 0] ];
  const weak = artifact('android-weak-undefined', 'android', dex(), { native: {
    'arm64-v8a/libWeak.so': { symbols: weakHooks },
    'armeabi-v7a/libWeak.so': { bits: 32, endian: '>', symbols: [['__llvm_profile_dump', 2, 0]] },
  } });
  const weakReport = verify(weak, 'android');
  assert.equal(weakReport.passed, true);
  assert.deepEqual(weakReport.coverage.instrumented, []);
  assert.deepEqual(weakReport.coverage.weakUndefinedHooks, [
    { file: 'lib/arm64-v8a/libWeak.so', symbols: ['__gcov_dump', '__gcov_flush'] },
    { file: 'lib/armeabi-v7a/libWeak.so', symbols: ['__llvm_profile_dump'] },
  ]);
  for (const [name, options, signature] of [
    ['defined-gcov', { symbols: [['__gcov_dump', 2, 1]] }, '__gcov_'],
    ['defined-llvm-profile', { symbols: [['__llvm_profile_write_file', 1, 1]] }, '__llvm_profile'],
    ['defined-in-symtab', { symbols: weakHooks, local_symbols: [['__gcov_dump', 0, 1]] }, '__gcov_'],
    ['strong-undefined', { symbols: [['__gcov_dump', 1, 0]] }, '__gcov_'],
    ['unexplained-duplicate', { symbols: weakHooks, data: '__gcov_dump' }, '__gcov_'],
    ['gcov-counter', { symbols: weakHooks, counters: ['.gcov_info'] }, '.gcov_info'],
    ['llvm-counter', { counters: ['__llvm_prf_cnts'] }, '__llvm_prf'],
    ['gcda-writer', { data: 'source.gcda' }, '.gcda'],
    ['profraw-writer', { data: 'default_%m.profraw' }, '.profraw'],
  ]) {
    const report = verify(artifact('android-' + name, 'android', dex(), { native: { 'arm64-v8a/libCoverage.so': options } }), 'android');
    assert.equal(report.coverage.checked, true, name);
    assert.equal(report.coverage.passed, false, name);
    assert.equal(report.passed, false, name);
    assert.deepEqual(report.coverage.weakUndefinedHooks, [], name);
    assert.deepEqual(report.coverage.instrumented, [{ file: 'lib/arm64-v8a/libCoverage.so', signatures: [signature] }], name);
  }

  const patches = path.join(root, 'android-patches'); fs.mkdirSync(patches);
  fs.writeFileSync(path.join(patches, 'README.md'), 'BuildConfig.TTK_UNATTENDED_TEST\n');
  const state = path.join(root, 'android-state.json');
  fs.writeFileSync(state, JSON.stringify({ schema: 2, config: { platform: 'android', task: 'Weak-Fixture', patches, bundle: 'org.example.fixture' },
    steps: { fetch: { artifact: weak, sha256: fileDigest(weak) }, wait: {} } }));
  const messages = [], pipeline = new TikTokPipeline({ state }, { print: message => messages.push(message) });
  await pipeline.run('verify');
  assert.equal(pipeline.state.steps.verify.passed, true);
  assert.ok(messages.some(message => message.includes('ignored weak undefined coverage hooks') && message.includes('lib/arm64-v8a/libWeak.so')));

  // Both producers reach the same verification gate; a carrier M package with
  // a real compiled marker still fails coverage before taking a device lease.
  for (const patchRepo of ['host', 'vesdk']) {
    const out = path.join(root, 'pipeline-' + patchRepo); fs.mkdirSync(out);
    const patches = path.join(out, 'patches'); fs.mkdirSync(patches); fs.writeFileSync(path.join(patches, 'README.md'), 'Required binary marker: TTK_UNATTENDED_TEST\n');
    const file = artifact('pipeline-bad-' + patchRepo, 'ios', macho((patchRepo === 'vesdk' ? 'TTK_UNATTENDED_TEST\0' : '') + '__llvm_prf_data'), { bundle: 'com.zhiliaoapp.musically.ep' });
    const localArtifact = path.join(out, 'bad.ipa'); fs.copyFileSync(file, localArtifact);
    const state = path.join(out, 'unattended-state.json');
    fs.writeFileSync(state, JSON.stringify({ schema: 2, config: { platform: 'ios', task: 'T498-Fixture', patches, 'patch-repo': patchRepo, bundle: 'com.zhiliaoapp.musically.ep', device: 'iphone11', project: 'fixture' },
      steps: { fetch: { artifact: localArtifact, sha256: fileDigest(localArtifact), jobId: '700' } } }));
    const commands = [], pipeline = new TikTokPipeline({ state }, { print: c => commands.push(c) });
    assert.equal(pipeline.c['host-build'], patchRepo === 'host' ? 'package' : 'ttbuild');
    await assert.rejects(pipeline.run('verify'), /package verification failed/);
    assert.equal(pipeline.state.steps.verify, undefined); assert.equal(pipeline.state.verificationFailure.coverage.passed, false);
    assert.equal(pipeline.state.verificationFailure.marker.passed, patchRepo === 'vesdk');
    await assert.rejects(pipeline.run('install'), /run verify first/);
    assert.ok(!commands.some(c => c.includes("'take'")));
    assert.ok(commands.some(c => c.includes('marker=' + (patchRepo === 'vesdk' ? 'PASS' : 'FAIL')) && c.includes('coverage=FAIL')));
  }
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log('TikTok package verification scenarios passed');
