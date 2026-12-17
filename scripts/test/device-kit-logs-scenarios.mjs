import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { androidLogCoversSince, logLineFilter, nativeOutputLimit } from '../res/device-log-filter.mjs';
import { safeTestMarker } from '../res/device-test-log.mjs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const line = (message, tag = 'SDK') => `12-05 10:20:30.123  330  331 I ${tag}: ${message}\n`;
const project = (tag, fields) => safeTestMarker(tag, JSON.stringify(fields));
assert.deepEqual(safeTestMarker('TTK_LNXTEST_ASSET',
  'stage=resolve sticker=123456 tupleValid=1 modelPresent=false errorPresent=0 errorCode=E12 errorCategory=asset_missing'),
{ sticker: '123456', stage: 'resolve', tupleValid: true, modelPresent: false, errorPresent: false,
  errorCode: 'E12', errorCategory: 'asset_missing' });
assert.deepEqual(project('TTK_LNXTEST_ASSET', {
  sticker: [123456], tupleValid: 'true', modelPresent: 1, errorPresent: null, errorCode: 1000000,
  errorCategory: 'not a code', stage: 'resolve',
}), { stage: 'resolve' });
assert.deepEqual(project('TTK_LNXTEST_PREVIEW', { sticker: 123456, stage: 'resolve', tupleValid: true }), { sticker: '123456' });
assert.deepEqual(project('TTK_EFFECT_CHANNEL', {
  requestChannel: 'local_test', stage: 'request', requestRegion: 'sg', source: {}, loggedIn: 'false',
}), { requestChannel: 'local_test', stage: 'request', requestRegion: 'SG' });
const wideEffectIds = Array.from({ length: 52 }, (_, i) => `123456789012345678${String(i).padStart(2, '0')}`);
assert.deepEqual(project('TTK_EFFECT_RESPONSE', { returnedIds: wideEffectIds, filteredIds: wideEffectIds }),
  { returnedIds: wideEffectIds.slice(0, 50), filteredIds: wideEffectIds.slice(0, 50) });
assert.deepEqual(project('TTK_EFFECT_RESPONSE', {
  logid: 'discard @fixture', returnedIds: [123456, null, 'not-an-id', '1'.repeat(21), 0, -4, 1.5, 2 ** 53, [42], true],
  filteredIds: [], filterReason: 'discard / fixture', extra: 'discard-fixture',
}), { returnedIds: [123456], filteredIds: [] });
assert.equal(project('TTK_EFFECT_RESPONSE', { logid: 'x'.repeat(65), returnedIds: null, filteredIds: {}, filterReason: null }), undefined);
assert.equal(project('TTK_EFFECT_RESPONSE', { logid: 'Fixture123', extra: 'x'.repeat(4096) }), undefined);

const filtered = (chunks, needles, format = 'android') => {
  const kept = [];
  let oversized = false;
  const filter = logLineFilter(needles, format, bytes => kept.push(bytes), () => { oversized = true; });
  for (const chunk of chunks) filter.write(Buffer.from(chunk));
  filter.end();
  return { text: Buffer.concat(kept).toString(), oversized };
};
const utf8 = Buffer.from(line('LYRIC_DIAG 🎵 literal [a.*]'));
assert.equal(filtered([...utf8].map(byte => Buffer.from([byte])), ['🎵', '[a.*]']).text, utf8.toString());
assert.equal(filtered([line('nothing', 'LYRIC_DIAG'), line('LYRIC_DIAG found'), line('OTHER found')],
  ['LYRIC_DIAG', 'OTHER']).text, line('LYRIC_DIAG found') + line('OTHER found'));
assert.equal(filtered([line('aZZZb'), line('[a.*]')], ['[a.*]']).text, line('[a.*]'));
const colonTag = Buffer.from(line('plain', 'SDK:LYRIC_DIAG') + line('LYRIC_DIAG message: detail', 'SDK:OTHER'));
assert.equal(filtered([...colonTag].map(byte => Buffer.from([byte])), ['LYRIC_DIAG']).text,
  line('LYRIC_DIAG message: detail', 'SDK:OTHER'));
assert.equal(filtered([line('LYRIC_DIAG', 'SDK tag:part')], ['LYRIC_DIAG']).text, line('LYRIC_DIAG', 'SDK tag:part'));
assert.equal(filtered([line('LYRIC_DIAG').trimEnd()], ['LYRIC_DIAG']).text, line('LYRIC_DIAG').trimEnd());
const at = time => `${time}  330  331 I SDK: LYRIC_DIAG\n`;
const since = '1796310000.123456789';
assert.ok(androidLogCoversSince(at(since), since));
assert.ok(!androidLogCoversSince(at('1796310000.123456790'), since));
assert.ok(androidLogCoversSince(at('1796310001.123456') + at('1796310000.123455'), since));
assert.ok(!androidLogCoversSince(`not a threadtime entry: ${since}\n`, since));
assert.equal(filtered(['12-05 10:20:30 phone App[330] <Notice>: plain\n',
  '12-05 10:20:30 phone App[330] <Notice>: LYRIC_DIAG\n'], ['App', 'LYRIC_DIAG'], 'ios').text,
  '12-05 10:20:30 phone App[330] <Notice>: LYRIC_DIAG\n');
const coloredIos = Buffer.from('\x1b[32m12-05 10:20:30 phone LYRIC_DIAG[330] <Notice>:\x1b[0m plain\n');
assert.equal(filtered([...coloredIos].map(byte => Buffer.from([byte])), ['LYRIC_DIAG'], 'ios').text, '');
assert.equal(filtered(['unadorned LYRIC_DIAG\n'], ['LYRIC_DIAG'], 'ios').text, 'unadorned LYRIC_DIAG\n');
const giant = [line('').trimEnd() + ' ', ...Array(385).fill('x'.repeat(65536))];
assert.deepEqual(filtered([...giant, '\n', line('LYRIC_DIAG')], ['LYRIC_DIAG']),
  { text: line('LYRIC_DIAG'), oversized: false });
assert.equal(filtered([...giant, 'LYRIC_DIAG\n'], ['LYRIC_DIAG']).oversized, true);

withDeviceFixture(({ dir, env, bundle, label, app, update, calls, pass, blocked, setupAndroid, setupAndroidAccount, lease, task, register }) => {
  setupAndroid();
  const input = path.join(dir, 'input.log');
  const output = name => path.join(dir, name + '.log');
  const log = (name, ...args) => pass('logs', 's21', ...app, '--seconds', '1', '--out', output(name), ...args);
  const noCalls = calls().length;
  for (const [name, values] of [
    ['empty', ['']], ['large', ['x'.repeat(257)]], ['utf8', ['🎵'.repeat(65)]],
    ['many', Array(17).fill('LYRIC_DIAG')], ['newline', ['a\nb']],
  ]) blocked('USAGE', 'logs', 's21', ...app, '--out', output(name), ...values.flatMap(value => ['--grep', value]));
  assert.equal(calls().length, noCalls);
  const nulPlan = path.join(dir, 'nul-plan.json');
  fs.writeFileSync(nulPlan, JSON.stringify([['logs', ...app, '--grep', 'a\0b', '--out', output('nul')]]));
  blocked('USAGE', 'run', 's21', '--plan', nulPlan);
  assert.equal(calls().length, noCalls);
  fs.writeFileSync(input, line('irrelevant', 'LYRIC_DIAG') + line('LYRIC_DIAG first') + line('OTHER second') + line('[a.*] literal'));
  update({ logBytesFile: input, logChunkBytes: 7 });
  const ordinary = log('or', '--grep', 'LYRIC_DIAG', '--grep', 'OTHER');
  assert.deepEqual(ordinary.grep, ['LYRIC_DIAG', 'OTHER']);
  assert.ok(!Object.hasOwn(ordinary, 'coverage'));
  const evidence = fs.readFileSync(output('or'), 'utf8');
  assert.match(evidence, /LYRIC_DIAG first/);
  assert.match(evidence, /OTHER second/);
  assert.doesNotMatch(evidence, /irrelevant|literal/);
  log('literal', '--grep', '[a.*]');
  assert.match(fs.readFileSync(output('literal'), 'utf8'), /\[a\.\*\] literal/);
  const shellLooking = '$(touch /tmp/never-created)';
  log('shell-string', '--grep', shellLooking);
  assert.ok(calls().filter(row => row.tool === 'adb').every(row => !row.args.some(arg => arg.includes(shellLooking))));
  // More than the native output limit of noise must not consume the retained
  // output budget; accepted evidence still passes through the usual masker.
  const fd = fs.openSync(input, 'w');
  const noise = line('x'.repeat(1024));
  for (let bytes = 0; bytes <= nativeOutputLimit; bytes += Buffer.byteLength(noise)) fs.writeSync(fd, noise);
  fs.writeSync(fd, line('LYRIC_DIAG retained'));
  fs.closeSync(fd);
  update({ logChunkBytes: 16384 });
  blocked('OUTPUT_LIMIT', 'logs', 's21', ...app, '--out', output('unfiltered'));
  log('large-filtered', '--grep', 'LYRIC_DIAG');
  assert.match(fs.readFileSync(output('large-filtered'), 'utf8'), /LYRIC_DIAG retained/);
  fs.writeFileSync(input, line('LYRIC_DIAG fixture_password = FAKE_VALUE'));
  log('masked', '--grep', 'LYRIC_DIAG');
  assert.doesNotMatch(fs.readFileSync(output('masked'), 'utf8'), /FAKE_VALUE/);
  const maskedReceipt = log('masked-receipt', '--grep', 'fixture_password = FAKE_VALUE');
  assert.doesNotMatch(JSON.stringify(maskedReceipt), /FAKE_VALUE/);
  fs.writeFileSync(input, line('LYRIC_DIAG ' + 'x'.repeat(nativeOutputLimit)));
  blocked('OUTPUT_LIMIT', 'logs', 's21', ...app, '--grep', 'LYRIC_DIAG', '--out', output('matched-limit'));
  const { androidApproved } = setupAndroidAccount();
  fs.writeFileSync(input, line('LYRIC_DIAG approved', 'SDK'));
  pass('logs', 's21', ...androidApproved, '--tag', 'SDK', '--grep', 'LYRIC_DIAG', '--seconds', '1', '--out', output('tag-and-grep'));
  const native = calls().findLast(row => row.tool === 'adb' && row.args.at(-1).includes("'logcat'"));
  assert.match(native.args.at(-1), /'--pid=330'.*'-v' 'threadtime'.*'\*:S' 'SDK:V'/);
  assert.ok(!native.args.at(-1).includes('LYRIC_DIAG'));
  env.FIXTURE_BUNDLE = bundle; env.FIXTURE_NAME = label;
  setupAndroid();
  const region = { loggedIn: true, accountRegion: 'SG', storeRegion: 'US', priorityRegion: 'SG', sysRegion: 'US',
    carrierRegion: null, locale: 'en_SG', ipRegion: 'SG', appBuild: '48.3.0', accountId: 'discard-device-fixture' };
  const login = { result: 'success', stage: 'verify_sms', errorCode: 0, phone: 'discard-device-fixture' };
  fs.writeFileSync(input, line(JSON.stringify(region), 'TTK_REGION') + line(JSON.stringify(login), 'TTK_AUTOLOGIN')
    + line('"{broken discard-device-fixture', 'TTK_REGION') + line('{"result":"success"}', 'TTK_AUTOLOGIN_OTHER')
    + line('success', 'TTK_AUTOLOGIN') + line('{"errorCode":"16505550199","result":{"opaque":1}}', 'TTK_AUTOLOGIN')
    + line('password=FAKE_VALUE', 'Ordinary') + line('{"result":"truncated"}', 'TTK_AUTOLOGIN').trimEnd());
  log('test-markers');
  const markers = fs.readFileSync(output('test-markers'), 'utf8');
  assert.match(markers, /TTK_REGION: {"loggedIn":true,"accountRegion":"SG","storeRegion":"US","priorityRegion":"SG","sysRegion":"US","carrierRegion":null,"locale":"en-SG","ipRegion":"SG","appBuild":"48.3.0"}/);
  assert.match(markers, /TTK_AUTOLOGIN: {"result":"success","stage":"verify_sms","errorCode":0}/);
  assert.match(markers, /TTK_AUTOLOGIN: {"result":"success"}/);
  assert.match(markers, /TTK_AUTOLOGIN_OTHER: {"result":"success"}/);
  assert.doesNotMatch(markers, /discard-device-fixture|16505550199|opaque|FAKE_VALUE|"truncated"/);
  // iOS filtering retains process scoping and its exclusive transport path.
  lease('iphone8'); register('iphone8');
  update({ legacyPID: 330 });
  fs.writeFileSync(input, '12-05 10:20:30 phone Fixture[330] <Notice>: LYRIC_DIAG ios\n');
  pass('logs', 'iphone8', ...app, '--grep', 'LYRIC_DIAG', '--out', output('ios'));
  assert.match(fs.readFileSync(output('ios'), 'utf8'), /LYRIC_DIAG ios/);
  assert.ok(calls().some(row => row.tool === 'pymobiledevice3' && row.args.includes('--process-name')));
  fs.writeFileSync(input, '2026-12-05 10:20:30.123456 Fixture{Fixture}[330] <NOTICE>: TTK_AUTOLOGIN success\n'
    + '2026-12-05 10:20:31.123456 Fixture{Fixture}[330] <NOTICE>: TTK_REGION ' + JSON.stringify(region) + '\n'
    + '2026-12-05 10:20:31.123456 Fixture{Fixture}[331] <NOTICE>: TTK_REGION {"accountRegion":"GB"}\n');
  pass('logs', 'iphone8', ...app, '--out', output('ios-markers'));
  const iosMarkers = fs.readFileSync(output('ios-markers'), 'utf8');
  assert.match(iosMarkers, /^TTK_AUTOLOGIN {"result":"success"}$/m);
  assert.match(iosMarkers, /^TTK_REGION {"loggedIn":true,"accountRegion":"SG"/m);
  assert.doesNotMatch(iosMarkers, /GB|discard-device-fixture/);
  assert(calls().some(({ tool, args }) => tool === 'pymobiledevice3' && args.includes('--pid') && args[args.indexOf('--pid') + 1] === '330'));

  // T505: a requested 90s syslog failed with OUTPUT_LIMIT after 82.5s.
  lease('iphone11'); register('iphone11'); update({ iosPID: 330 });
  const iosLog = (name, ...args) => pass('logs', 'iphone11', ...app, '--seconds', '90', '--out', output(name), ...args);
  const iosLine = message => `12-12 09:35:00 phone Fixture[330] <Notice>: ${message}\n`;
  const flooded = fs.openSync(input, 'w');
  const iosNoise = iosLine('x'.repeat(8192));
  const retentionLimit = 32 * 1024 * 1024;
  for (let bytes = 0; bytes <= retentionLimit; bytes += Buffer.byteLength(iosNoise)) fs.writeSync(flooded, iosNoise);
  fs.writeSync(flooded, iosLine('LYRIC_DIAG late marker'));
  fs.closeSync(flooded);
  const truncated = iosLog('ios-flood');
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.outputLimitBytes, retentionLimit);
  const prefix = fs.readFileSync(truncated.out, 'utf8');
  assert.match(prefix, /Fixture\[330\] <Notice>:/);
  assert.ok(prefix.includes(iosNoise + '\n[stderr]'), 'retained text ends on a whole log line');
  assert.match(prefix, /\[TRUNCATED: iOS syslog output omitted/);
  assert.doesNotMatch(prefix, /late marker/);
  const selective = iosLog('ios-flood-filtered', '--grep', 'LYRIC_DIAG');
  assert.equal(selective.truncated, undefined);
  assert.match(fs.readFileSync(selective.out, 'utf8'), /LYRIC_DIAG late marker/);

  const taskDir = path.join(dir, '.claude', 'orchestrator', 'tasks', task);
  fs.mkdirSync(taskDir, { recursive: true });
  const systemOut = path.join(taskDir, 'system.log');
  const scope = ['--process', 'runningboardd', '--process', 'SpringBoard', '--process', 'FrontBoard', '--task-dir', taskDir];
  blocked('USAGE', 'logs', 'iphone11', ...app, '--process', 'arbitrary', '--task-dir', taskDir, '--out', systemOut);
  blocked('USAGE', 'logs', 'iphone11', ...app, ...scope, '--process', 'runningboardd', '--out', systemOut);
  blocked('USAGE', 'logs', 's21', ...app, ...scope, '--out', systemOut);
  blocked('EVIDENCE_PATH', 'logs', 'iphone11', ...app, ...scope, '--out', output('outside-task'));
  register('iphone11', 'foreign');
  blocked('WRONG_OWNER', 'logs', 'iphone11', ...app, ...scope, '--out', systemOut);
  register('iphone11');
  update({ iosPID: 0, logStderr: 'unrelated raw relay diagnostic' });
  const record = (process, message) => JSON.stringify({ filename: `/usr/libexec/${process}`, pid: 19,
    timestamp: '2026-12-12T06:16:00-08:00', message, image_name: 'unrelated private metadata' }) + '\n';
  const watchdogMessage = `Terminating with context: <RBSTerminateContext| domain:10 code:0x8BADF00D explanation:scene-update watchdog transgression: app<${bundle}>:3811 exhausted real (wall clock) time allowance of 10.00 seconds\n\nProcessVisibility: Background\nWatchdogEvent: scene-update\nThermalInfo: (\n    "Thermal Level:   4",\n    "Thermal State:   serious"\n) reportType:CrashLog>`;
  fs.writeFileSync(input, record('runningboardd', `launching application<${bundle}>`)
    + record('SpringBoard', `backgrounded ${bundle}`) + record('runningboardd', watchdogMessage)
    + record('runningboardd', watchdogMessage.replace(`app<${bundle}>`, `app<${bundle}.other>`).replace('serious', 'critical') + ` while managing ${bundle}`)
    + record('FrontBoard', `stopped ${bundle}`)
    + record('ReportCrash', `unselected daemon ${bundle}`) + record('Fixture', `forged sender runningboardd[19]: ${bundle}`)
    + record('runningboardd', `wrong bundle ${bundle}.other`) + record('SpringBoard', 'unrelated app')
    + record('FrontBoard', `account private-fixture@example.invalid ${bundle}`)
    + record('runningboardd', `${bundle} ` + 'x'.repeat(132_000))
    + record('SpringBoard', `late record ${bundle}`) + '{"filename":"SpringBoard"');
  const startSystem = calls().length;
  const lifecycle = pass('logs', 'iphone11', ...app, ...scope, '--seconds', '8', '--out', systemOut);
  assert.equal(lifecycle.truncated, true);
  assert.equal(lifecycle.outputLimitBytes, retentionLimit);
  const systemLog = fs.readFileSync(systemOut, 'utf8');
  const rows = systemLog.trimEnd().split('\n');
  assert.match(rows.pop(), /^\[TRUNCATED:/);
  const records = rows.map(line => JSON.parse(line));
  assert.deepEqual(records.map(row => row.process), ['runningboardd', 'SpringBoard', 'runningboardd', 'runningboardd', 'FrontBoard', 'FrontBoard', 'SpringBoard']);
  assert.deepEqual(records[2].watchdog, { code: 0x8badf00d, pid: 3811, event: 'scene-update', thermal: { state: 'serious', level: 4 } });
  assert.equal(records[3].watchdog, undefined);
  assert.deepEqual(lifecycle.lastWatchdogThermal, { at: records[2].at, pid: 3811, state: 'serious', level: 4 });
  assert.match(systemLog, /late record/);
  assert.match(systemLog, /MASKED LINE: account data/);
  assert.doesNotMatch(systemLog, /private-fixture|unrelated|forged sender|unselected daemon|wrong bundle/);
  const systemCalls = calls().slice(startSystem);
  assert.equal(systemCalls.filter(({ args }) => args[0] === 'syslog').length, 1);
  assert.ok(systemCalls.some(({ args }) => args[0] === 'syslog' && args[1] === 'live' && args[3] === 'json'));
  assert.ok(!systemCalls.some(({ args }) => args.includes('processes')), 'system logs do not require a live app PID');

});
console.log('device-kit logs scenarios passed');
