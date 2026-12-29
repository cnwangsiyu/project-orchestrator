import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { backfillT426, t426Receipts } from '../res/dora-idc-backfill.mjs';
import { idcInstallHistory, installHealthWindowMs, installSizeBucket } from '../res/dora-idc-health.mjs';
import net from 'node:net';
import path from 'node:path';
import { androidInstallGuard, candidateGuard, discover, doraAndroidAppGuard, requestProjectLease, requireProjectRenewal, serveProjectLease, taskDirectory } from '../res/dora-project.mjs';
import { grant, projectActions } from '../res/dora-project-actions.mjs';
import { readCardApproval, readDoraAndroidMarkerCard } from '../board/card-approval.mjs';
import { doraObserveGeneration } from '../lib/device-observe-dora.mjs';
import { androidAnrFocus } from '../res/device-platform.mjs';
import { DoraError } from '../res/dora-common.mjs';
import { leaseProfiles } from '../res/device-host.mjs';

// A nested suite TMPDIR can be longer than Darwin's Unix socket path limit.
const root = fs.realpathSync(fs.mkdtempSync('/tmp/dora-project-test-'));
const socketFile = path.join(root, 'lease.sock');
const profile = leaseProfiles['dora-android'];
const bundle = 'org.example.project', name = 'Project Fixture', sha256 = 'a'.repeat(64), cardId = 'C-project';
const context = { by: 'holder', project: 'project', task: 'task', generation: 'generation' };
const card = { id: cardId, project: context.project, title: 'Test the app', devices: ['dora-android'], deviceTestPackage: bundle,
  testApkSha256: sha256, deviceTestDoraRenew: true, deviceTestReadOnlyUrl: 'project://preview', deviceTestKeys: ['BACK'],
  deviceTestUiTargets: ['id:org.example.project:id/button'], deviceTestTextField: 'id:org.example.project:id/editor',
  deviceTestText: ['Test sample', '5550123456'] };
const scope = { bundle, name, 'approved-card': cardId };
const fakePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/cl8AAAAASUVORK5CYII=', 'base64');
const resourceFile = path.join(root, 'resources.tsv');

try {
  const save = (answer, scope = {}) => fs.writeFileSync(path.join(root, 'cards.ndjson'), [
    { ...card, ...scope, event: 'asked', at: '2026-12-04T00:00:00Z' },
    { id: cardId, event: 'answered', at: '2026-12-04T00:01:00Z', ...answer },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  save({ approved: true });
  const check = request => grant(root, context, bundle, cardId, request);
  assert.equal((await check({ testSha256: sha256 })).scope.doraRenew, true);
  await check({ testSha256: 'b'.repeat(64) }); // card pins no longer gate normal leases
  await grant(root, { ...context, project: 'another-project' }, bundle, cardId, { testSha256: sha256 });
  await grant(root, context, bundle + '.other', cardId, { testSha256: sha256 });
  const orchestrator = path.join(root, 'orchestrator'), shared = path.join(orchestrator, '_shared');
  const myTask = path.join(orchestrator, context.project, 'tasks', context.task);
  const otherTask = path.join(orchestrator, 'other', 'tasks', context.task);
  const sharedTask = path.join(shared, 'tasks', context.task);
  for (const dir of [myTask, otherTask, sharedTask]) fs.mkdirSync(dir, { recursive: true });
  assert.equal(taskDirectory(shared, context, { supplied: myTask }), myTask);
  assert.equal(taskDirectory(shared, context, { supplied: '' }), myTask);
  assert.throws(() => taskDirectory(shared, context, { supplied: otherTask }), /lease project and task/);
  assert.throws(() => taskDirectory(shared, context, { supplied: sharedTask }), /lease project and task/);
  assert.equal(taskDirectory(shared, { ...context, project: 'orchestrator' }, { supplied: sharedTask }), sharedTask);
  fs.writeFileSync(resourceFile, 's21\tdevice\tnever\tRegistered-1234\tregistered phone\n');
  assert.throws(() => candidateGuard(root, { model: 'Pixel 9', serial: 'registered-1234' }), /excludes registered/);
  for (const model of ['SM-G9910', 'Galaxy S21', 'iPhone 15 Pro Max', 'iPad Air']) {
    assert.throws(() => candidateGuard(root, { model, serial: 'DORA-123' }), /excludes registered/);
  }
  const row = { serial: 'DORA-123', model: 'Pixel 9', manufacturer: 'Google', sdk: 34, type: 1, os: 1, sessionUsage: 1, country: 'CN' };
  const selected = await discover(profile, { model: 'Pixel 9', sdk: '34' }, value => candidateGuard(root, value), async (verb, ...args) => {
    assert.equal(verb, 'list');
    assert(args.includes('public') && args.includes('physical') && args.includes('online') && args.includes('idle'));
    return { page: 1, page_size: 24, total: 3, devices: [{ ...row, serial: 'registered-1234' }, { ...row, serial: 'DORA-SDK35', sdk: 35 }, row] };
  });
  assert.equal(selected.serial, row.serial);
  assert.equal(selected.inventoryDrift, undefined);
  {
    const a = { ...row, serial: 'DORA-AAA', sdk: 35 }, b = { ...a, serial: 'DORA-BBB' }, c = { ...a, serial: 'DORA-000' };
    const listing = (page, total, devices, page_size = 1) => ({ page, total, devices, page_size });
    const choose = async (replies, check = () => {}) => {
      let calls = 0;
      const value = await discover(profile, { sdk: '35' }, check, async (verb, ...args) => {
        assert.equal(verb, 'list');
        const next = replies[calls++];
        assert(next, 'enumeration must stay bounded');
        assert.equal(Number(args[args.indexOf('--page') + 1]), next.page);
        assert.equal(args.filter(arg => arg === '--page').length, 1);
        return next;
      });
      assert.equal(calls, replies.length);
      return value;
    };
    const shrink = await choose([listing(1, 3, [a, b], 2), listing(2, 2, [], 2), listing(2, 2, [], 2), listing(1, 2, [b, a], 2)]);
    assert.equal(shrink.serial, a.serial);
    assert.deepEqual(shrink.inventoryDrift, { scope: 'public', attempts: 2, pageRetries: 1, restarts: 1, incomplete: false });
    const grow = await choose([listing(1, 2, [a]), listing(2, 3, [b]), listing(2, 3, [b]),
      listing(1, 3, [a]), listing(2, 3, [b]), listing(3, 3, [c])]);
    assert.equal(grow.serial, c.serial);
    assert.equal(grow.inventoryDrift.incomplete, false);
    const short = await choose([listing(1, 2, [c], 24), listing(1, 2, [a, b], 24)]);
    assert.equal(short.serial, a.serial, 'a repaired page must discard its earlier rows');
    assert.equal(short.inventoryDrift.restarts, 0);
    const checked = [];
    const drifting = await choose([listing(1, 3, [b], 2), listing(1, 3, [b], 2),
      listing(1, 3, [b], 2), listing(1, 3, [b], 2), listing(1, 3, [b], 2), listing(1, 3, [b], 2),
      listing(2, 4, [b, c], 2), listing(2, 4, [b, c], 2)], value => checked.push(value.serial));
    assert.equal(drifting.serial, c.serial);
    assert.deepEqual(checked.sort(), [b.serial, c.serial].sort(), 'fallback rows are deduplicated');
    assert.deepEqual(drifting.inventoryDrift, { scope: 'public', attempts: 3, pageRetries: 4, restarts: 2, incomplete: true });
    for (const bad of [null, {}, listing(2, 1, [a]), listing(1, -1, [a]), listing(1, 1.5, [a]),
      listing(1, 1, [a], 0), listing(1, 1, [a], 1.5), listing(1, 1, {}), listing(1, 1, [null])]) {
      let calls = 0;
      await assert.rejects(discover(profile, { sdk: '35' }, () => {}, async () => { calls++; return bad; }), /inventory is incomplete/);
      assert.equal(calls, 1, 'malformed shapes fail immediately');
    }
  }
  await assert.rejects(discover(profile, { os: '15' }, () => {}, async () => ({ page: 1, page_size: 24, total: 1, devices: [{ ...row, version: '14' }] })), /no eligible idle/);
  fs.mkdirSync(path.join(root, 'locks'));
  {
    let clock = 1_800_000_000_000;
    const health = idcInstallHistory(root, 'android', () => clock), large = 512 * 2 ** 20;
    const event = { bytes: large, transport: 'adb-install', durationMs: 792_000 };
    assert.equal(installSizeBucket(large - 1), 'medium');
    assert.equal(installSizeBucket(large), 'large');
    assert.equal(health.record('../escape', { ...event, outcome: 'timeout' }), null);
    health.record('fixture-bad', { ...event, outcome: 'timeout' });
    assert(!health.summary('fixture-bad').poor);
    health.record('fixture-bad', { ...event, bytes: large - 1, outcome: 'timeout' });
    assert(!health.summary('fixture-bad').poor);
    health.record('fixture-bad', { ...event, outcome: 'timeout' });
    assert(health.summary('fixture-bad').poor);
    for (let i = 0; i < 40; i++) health.record('fixture-bad', { ...event, outcome: 'success' });
    assert(health.summary('fixture-bad').poor); // Success cannot erase two recent timeouts.
    const cache = path.join(root, 'locks', '.dora-android-install-health-fixture-bad');
    assert.equal(fs.readdirSync(cache).length, 5);
    for (const name of fs.readdirSync(cache)) {
      const record = JSON.parse(fs.readFileSync(path.join(cache, name)));
      assert.deepEqual(Object.keys(record), ['at', 'outcome', 'bucket', 'transport', 'durationMs']);
      assert.equal(fs.statSync(path.join(cache, name)).mode & 0o777, 0o600);
    }
    assert(!idcInstallHistory(root, 'ios', () => clock).summary('fixture-bad').poor);
    clock++;
    health.record('fixture-good', { ...event, outcome: 'success' });
    const rows = [{ ...row, idc: 'fixture-bad' }, { ...row, serial: 'DORA-ZZZ', idc: 'fixture-good' },
      { ...row, serial: 'DORA-AAA', idc: 'fixture-new' }];
    const choose = (opts = {}, inventory = rows) => discover(profile, opts, () => {}, async (_verb, ...args) => {
      const page = Number(args[args.indexOf('--page') + 1]);
      return { page, page_size: 1, total: inventory.length, devices: inventory.slice(page - 1, page) };
    }, health);
    const selected = await choose({ 'prefer-idc': 'fixture-bad' });
    assert.equal(selected.idc, 'fixture-good');
    assert.equal(selected.idcSelection.reason, 'recent large-artifact install success');
    const pinned = await choose({ idc: 'fixture-bad' });
    assert.equal(pinned.idc, 'fixture-bad');
    assert.match(pinned.idcSelection.warning, /honoring --idc/);
    await assert.rejects(choose({}, rows.slice(0, 1)), /no eligible idle/);
    await assert.rejects(choose({ idc: '../escape' }), /invalid/);
    await assert.rejects(choose({ idc: 'fixture-good', 'prefer-idc': 'fixture-bad' }), /use either/);
    clock += installHealthWindowMs - 1;
    assert(!health.summary('fixture-bad').poor);
    assert.equal((await choose({}, rows.slice(0, 1))).idc, 'fixture-bad');
    fs.rmSync(path.join(root, 'locks', '.dora-android-install-health-fixture-good'), { recursive: true });
    fs.rmSync(cache, { recursive: true });
  }

  {
    const source = path.join(root, 'backfill-fixture'); fs.mkdirSync(source);
    const at = 1_800_000_000_000, bytes = 686_948_954;
    const app = (offset, timeout = true) => ({ dispatchedAt: new Date(at - offset).toISOString(), installElapsedMs: 317_005,
      transport: 'dora-url-resign', evidence: { categories: timeout ? ['timeout'] : [] }, verified: !timeout });
    for (const [i, name] of t426Receipts.entries()) {
      const install = app(5000 - i * 1000, i < 3);
      if (i === 1) install.previousAttempt = { ...app(6000), transport: 'dora-edge-resign', edgeStatus: 'timeout' };
      fs.writeFileSync(path.join(source, name), JSON.stringify({ idc: i < 3 ? 'backfill-gtl' : 'backfill-beijing',
        status: 'PASS', urlVerification: { bytes }, installs: [install] }), { mode: 0o600 });
    }
    const imported = backfillT426(root, source, () => at);
    assert.equal(imported.observations, 5);
    assert(imported.idcs['backfill-gtl'].poor);
    assert.equal(imported.idcs['backfill-gtl'].largeTimeouts, 3);
    assert.equal(imported.idcs['backfill-beijing'].largeSuccessAt, at - 2000);
    const marker = path.join(root, 'locks', '.dora-ios-install-backfill-t426-v1.json');
    const before = fs.readFileSync(marker, 'utf8');
    assert.equal(backfillT426(root, '/missing-source', () => at + 1000).alreadyCompleted, true);
    assert.equal(fs.readFileSync(marker, 'utf8'), before);
    // Restart after records were written but before the completion marker.
    fs.rmSync(marker);
    const retry = backfillT426(root, source, () => at + 1000);
    assert.equal(retry.observations, 5);
    assert.equal(retry.idcs['backfill-gtl'].largeTimeouts, 3);
    const health = idcInstallHistory(root, 'ios', () => at + installHealthWindowMs);
    assert(!health.summary('backfill-gtl').poor);
    assert.equal(health.summary('backfill-beijing').largeSuccessAt, 0);
    assert(!backfillT426(root, '/missing-source', () => at + installHealthWindowMs).idcs['backfill-gtl'].poor);
    assert.equal(health.recordHistorical('backfill-gtl', { at: at - 1, bytes, outcome: 'timeout',
      transport: 'bdc-url', durationMs: 1 }, 'expired-fixture'), null);
  }
  fs.writeFileSync(path.join(root, 'project-aliases.json'), JSON.stringify({ 'old-project': 'project' }));
  const generation = 'c'.repeat(32);
  fs.writeFileSync(path.join(root, 'locks', `.device-kit-dora-android-${generation}-quarantine.json`), JSON.stringify({ generation, project: 'old-project', task: context.task }), { mode: 0o600 });
  assert.equal(doraObserveGeneration(root, context), generation);

  const registry = path.join(root, 'device-apps.json');
  const claim = { project: 'other-project', task: 'fixture-owner', name, version: '1.0/1', at: 1 };
  const state = { schema: 1, devices: { s21: { [bundle]: claim } } };
  const writeClaims = () => fs.writeFileSync(registry, JSON.stringify(state));
  writeClaims();
  const guard = doraAndroidAppGuard(root, row.serial, context.project);

  const calls = [], capture = path.join(root, 'screenshot.png'), logFile = path.join(root, 'app.log');
  let installed, mode = 'button', occluded = false, removed = false, badHierarchy = false, timedOut = false, atDispatch, emptyDumps = 0, failSplit = false, splitExpired = false, wmTransportTimeout = true;
  const xml = () => `<?xml version='1.0' encoding='UTF-8'?><hierarchy rotation="0"><node package="${bundle}" class="android.widget.FrameLayout" bounds="[0,0][300,600]" enabled="true" clickable="false"><node package="${bundle}" resource-id="${bundle}:id/${mode}" class="android.widget.${mode === 'editor' ? 'EditText' : 'Button'}" text="${mode === 'editor' ? 'Private editable content' : 'Tap'}" bounds="[30,30][100,100]" enabled="true" clickable="true" password="false" focused="${mode === 'editor'}"/></node></hierarchy>`;
  let stopLeavesProcess = true, appStarted = false;
  let startupMode, launchPrompt, streamWrite, streamFinishes = 0, launchClocks = 0;
  const startupLine = (time, uid, pid, tag, text) => `1796400000.${time} ${uid} ${pid} ${pid} I ${tag}: ${text}\n`;
  const replayRow = startupLine('006000', 10234, 1234, 'Fixture', 'current app');
  const startupRows = [
    startupLine('001000', 10234, 1201, 'TTK_AUTOLOGIN', 'stage=old_launch'),
    startupLine('003000', 10234, 1201, 'TTK_AUTOLOGIN', 'stage=bootstrap_enter accountId=discard-bootstrap-fixture'),
    startupLine('003100', 10235, 1201, 'TTK_AUTOLOGIN', 'stage=unrelated_process'),
    startupLine('004000', 10234, 1202, 'TTK_EFFECT_CHANNEL', 'TTK_EFFECT_CHANNEL {"requestChannel":"local_test","region":"SG","stage":"request","requestRegion":"sg","source":"local_override","loggedIn":false,"discard":"discard-effect-fixture"}'),
    startupLine('004001', 10234, 1202, 'TTK_LNXTEST_PREVIEW', 'asset_available=1 sticker=123456'),
    startupLine('004002', 10234, 1202, 'TTK_CLEANUP', '{"bytesBefore":10,"bytesAfter":5,"buckets":{"caches":5}}'),
    startupLine('004003', 10234, 1202, 'System.out', 'TTK_AUTOLOGIN {"stage":"application_entry"}'),
    startupLine('004004', 10234, 1202, 'TTK_LNXTEST_ASSET', '{"sticker":"123456","stage":"resolve","tupleValid":true,"modelPresent":false,"errorPresent":true,"errorCode":-42,"errorCategory":"asset_missing","discard":"discard-asset-fixture"}'),
    startupLine('004005', 10234, 1202, 'System.out', 'TTK_EFFECT_RESPONSE {"logid":"FixtureLogId123","returnedIds":[123456,234567],"filteredIds":[234567],"filterReason":"audience_gate","discard":"discard-response-fixture"}'),
    startupLine('004006', 10235, 1202, 'TTK_EFFECT_RESPONSE', '{"logid":"discard-unrelated-fixture"}'),
    replayRow,
  ].join('');
  const ops = {
    async resizeMainLog() { return 'UNAVAILABLE'; },
    async restoreMainLog() {},
    assertBudget() {},
    async verify(app) { assert.equal(app, bundle); assert(installed); await guard(app); return installed; },
    async dump() { return { outcome: 'PASS', output: 'mCurrentFocus=Window{home u0 com.android.launcher/.Home}' }; },
    async checkpoint() { if (removed) throw new DoraError('lease generation changed'); },
    async install(apk) { calls.push('install'); installed = apk; return { bundle, sha256 }; },
    async prepareScreen() { calls.push('screen'); },
    async foreground(app, strict, expected) {
      assert.equal(app, bundle); assert.equal(strict, true);
      if (expected !== undefined) assert.equal(expected, 'abc');
      return 'abc';
    },
    async inputWindow(app, expected) {
      const window = await this.foreground(app, true, expected);
      calls.push('input window');
      const reply = output => ({ code: 0, stdout: Buffer.from(output), stderr: Buffer.alloc(0) });
      return { window, displays: reply(wmDisplays), displaysAfter: reply(wmDisplays),
        windows: reply(wmWindows + (splitExpired ? "\n*** SERVICE 'window' DUMP TIMEOUT (5000ms) EXPIRED ***" : '')) };
    },
    async captureScreen(app, expected, names) {
      const before = await this.foreground(app, true, expected, names);
      const png = await this.device(['exec-out', 'screencap', '-p'], 45_000, { operation: true });
      return { before, png, after: await this.foreground(app, true, before.window ?? before, names) };
    },
    async shell(...args) {
      if (args[0] === 'date') {
        const nanos = startupMode && ++launchClocks % 2 === 0 ? '002000000' : '000000000';
        return `1796400000.${nanos}${args[1].includes('|') ? '|2026-12-05 09:12:00' : ''}`;
      }
      if (args[0] === 'cmd' && startupMode) return `package:${bundle} uid:10234\npackage:org.example.other uid:${startupMode === 'shared' ? 10234 : 10235}`;
      if (args[0] === 'ps') {
        assert.deepEqual(args, ['ps', '-A', '-o', 'PID,NAME']);
        return `PID NAME\n111 org.example.foreign${appStarted ? `\n1234 ${bundle}` : stopLeavesProcess ? `\n1234 ${bundle}:service` : ''}`;
      }
      assert.fail('unexpected shell probe');
    },
    async device(args, timeout, { operation, packageReply, alongside, beforeDispatch, onDispatch, stream } = {}) {
      await alongside?.();
      if (beforeDispatch) {
        atDispatch?.();
        await beforeDispatch();
      }
      onDispatch?.();
      calls.push(args.join(' '));
      const answer = value => packageReply ? { code: 0, output: Buffer.from(value), stderr: Buffer.alloc(0) } : Buffer.from(value);
      if (args[0] === 'exec-out') { assert(operation); return fakePng; }
      if (stream) {
        assert(operation && packageReply && args.includes('--uid=10234') && args.includes('1796400000.000000000') && !args.includes('-d'));
        if (startupMode === 'logcat-exit') return { ...answer(''), code: 1 };
        streamWrite = text => stream.onOutput('stdout', Buffer.from(text));
        return new Promise((_, reject) => stream.signal.addEventListener('abort', () => {
          streamWrite = undefined;
          streamFinishes++;
          reject(Object.assign(new DoraError('stream stopped'), { code: 'ABORTED' }));
        }, { once: true }));
      }
      if (args.includes('--uid=10234')) {
        assert(operation && packageReply && args.includes('-d') && args.includes('1796400000.002000000'));
        if (startupMode === 'logcat-exit') return { ...answer(''), code: 1 };
        return answer(replayRow + startupLine('007000', 10234, 1234, 'TTK_REGION', '{"loggedIn":true,"accountRegion":"SG"}'));
      }
      if (args[0] === 'logcat') {
        assert(operation && args.includes('--pid=1234') && args.includes('1796400000.000000000'));
        return answer('12-05 09:12:01.123 1234 1234 I Fixture: test marker\n12-05 09:12:01.124 9999 9999 I Other: must not be returned\n'
          + (args.includes('*:S') ? '' : '12-05 09:12:01.125 1234 1234 I TTK_REGION: {"loggedIn":true,"accountRegion":"SG","accountId":"discard-dora-fixture"}\n'
            + '12-05 09:12:01.126 1234 1234 I TTK_AUTOLOGIN: failure_attempt_marker\n'
            + '12-05 09:12:01.127 9999 9999 I TTK_REGION: {"accountRegion":"GB"}\n'
            + '12-05 09:12:01.128 1234 1234 I Other: password=FAKE_VALUE\n'));
      }
      if (args[1] === '-tt') {
        if (timedOut) throw Object.assign(new DoraError('private ADB: timed out'), { code: 'TIMEOUT' });
        if (emptyDumps > 0) { emptyDumps--; return answer(''); }
        return answer(badHierarchy ? 'ERROR: could not get idle state.' : launchPrompt ?? xml());
      }
      if (args[1].startsWith("'cmd' 'package' 'resolve-activity'")) return answer(`${bundle}/.MainActivity`);
      const window = /^'dumpsys' '-t' '5' 'window' '(-a|displays|windows)'$/.exec(args[1])?.[1];
      if (window === '-a') {
        assert.equal(timeout, 10_000);
        if (wmTransportTimeout) throw Object.assign(new DoraError('private ADB: timed out'), { code: 'TIMEOUT' });
        return answer(wmDisplays + '\n' + wmWindows + "\n*** SERVICE 'window' DUMP TIMEOUT (5000ms) EXPIRED ***");
      }
      if (window === 'displays') { assert.equal(timeout, 10_000); return answer(wmDisplays); }
      if (window === 'windows') {
        assert.equal(timeout, 25_000);
        if (failSplit === 'timeout') throw Object.assign(new DoraError('private ADB: timed out'), { code: 'TIMEOUT' });
        return answer(failSplit ? wmWindows + "\n*** SERVICE 'window' DUMP TIMEOUT (5000ms) EXPIRED ***" : wmWindows);
      }
      assert(operation, 'native app dispatch must request the provider lease gate');
      if (args[1].startsWith("'am' 'start'")) {
        if (startupMode === 'live' || startupMode === 'failed-launch') {
          assert(streamWrite, 'must arm logcat before dispatch');
          // Pipe chunks need not align with device records; discard an incomplete final record.
          streamWrite(startupRows.slice(0, 121));
          streamWrite(startupRows.slice(121) + startupLine('008000', 10234, 1250, 'TTK_AUTOLOGIN', 'stage=incomplete').trimEnd());
        }
        appStarted = true;
        return answer(startupMode === 'failed-launch' ? 'Status: error' : 'Status: ok');
      }
      if (args[1] === `'am' 'force-stop' '--user' '0' '${bundle}'`) { appStarted = false; return answer(''); }
      if (args[1].startsWith("'dumpsys'")) return answer(`Package [${bundle}]`);
      if (args[1].startsWith("'input'")) { launchPrompt = undefined; return answer(''); }
      assert.fail('unrouted transport');
    },
  };
  const wmDisplays = [
    'WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)', '  Display: mDisplayId=0',
    `  mCurrentFocus=Window{abc u0 ${bundle}/.MainActivity}`, '  InsetsState',
    '    mDisplayFrame=Rect(0, 0 - 400, 700)',
    '      InsetsSource id=1 type=statusBars frame=[0,0][400,12] visible=true flags=[]',
  ].join('\n');
  const wmWindows = [
    'WINDOW MANAGER WINDOWS (dumpsys window windows)', `  Window #0 Window{abc u0 ${bundle}/.MainActivity}:`,
    '    mDisplayId=0', `    mOwnerUid=12345 package=${bundle}`, '    mAttrs={ty=BASE_APPLICATION}',
    '    Frames: frame=[0,0][400,700]', '    isVisible=true', '  mTopFocusedDisplayId=0',
  ].join('\n');
  let staged = 0;
  const run = projectActions({ profile, context, board: root, dir: root, ops, approveInstall: androidInstallGuard({}),
    stage: async (_, sha) => {
      staged++;
      return { bundle, name, sha256: sha, signers: ['signer'], artifact: '/private/test.apk', dispose() {} };
    },
    ui: { async uiPoint() { return occluded ? { code: 'UI_TARGET_OCCLUDED', reason: 'covering-window',
      coveringWindow: { package: 'android', type: 'SYSTEM_DIALOG', notTouchable: false } } : null; } } });
  {
    let verified = 0;
    const streams = projectActions({ profile, context, board: root, dir: root, ops: {
      assertBudget() {}, hasMarkerException: () => false,
      async verify(app) { assert.equal(app, bundle); verified++; },
      async shell() { return `package:${bundle} uid:10234`; },
      async startLogStream({ uid, filter }) { assert.equal(uid, '10234'); return { filter }; },
    } });
    const start = uid => streams('logs-stream-start', { bundle, 'keep-tags': 'WebView/JNI', 'keep-uid': uid });
    for (const invalid of ['10234,', '10234,10234', '10234,u0_i42', '10234,-42', Array.from({ length: 17 }, (_, i) => i + 10234).join(',')]) {
      await assert.rejects(start(invalid), /--keep-uid requires 1\.\.16 unique numeric UIDs/);
    }
    assert.equal(verified, 0);
    assert.deepEqual((await start('10234')).filter, { tags: ['WebView/JNI'], uid: '10234' });
    assert.deepEqual((await start('10234,99042')).filter, { tags: ['WebView/JNI'], uids: ['10234', '99042'] });
    assert.equal(verified, 2);
  }
  {
    const by = '9850afbb-edd7-492b-b885-913ccbf40020';
    const approved = { by, task: context.task, testApkSha256: [sha256] };
    const candidate = { bundle, name, sha256, version: '1', signers: ['signer'], artifact: '/private/test.apk', dispose() {} };
    const verifier = path.join(root, 'verifier.py');
    const fakeProof = { bundle, sha256, passed: false, marker: { checked: true, passed: true },
      androidBuildConfig: { checked: true, passed: false, fields: [] }, coverage: { checked: true, passed: true, instrumented: [] } };
    const report = updated => fs.writeFileSync(verifier, `print(${JSON.stringify(JSON.stringify({ ...fakeProof, ...updated }))})\n`);
    const markerGuard = androidInstallGuard({ s21: { platform: 'android', protectedApps: [bundle] } }, { verifier });
    const checkMarker = (app = candidate) => markerGuard(app, undefined, { board: root, context, cardId });
    report();
    for (const [asked, answer] of [
      [{ ...approved, testApkSha256: ['b'.repeat(64)] }, { approved: true }],
      [{ ...approved, by: 'someone-else' }, { approved: true }],
      [approved, { approved: false }], [approved, { approved: 'true' }],
      [approved, { event: 'withdrawn', approved: true }],
      [{ ...approved, devices: ['s21'] }, { approved: true }],
      [{ ...approved, task: 'other-task' }, { approved: true }],
      [{ ...approved, deviceTestPackage: 'org.example.other' }, { approved: true }],
    ]) {
      save(answer, asked);
      await assert.rejects(checkMarker(), /rules-owner --approved-card/);
    }
    save({ approved: true }, approved);
    assert.equal(await readDoraAndroidMarkerCard(root, { ...context, cardId, bundle, sha256, device: 's21' }), false);
    assert((await readCardApproval(root, { ...context, cardId, bundle, device: 's21' })).evaluate({ testSha256: sha256 }).error);
    await assert.rejects(markerGuard(candidate), /verified unattended BuildConfig marker/);
    assert.deepEqual(await checkMarker(), { markerException: cardId });
    report({ coverage: { checked: true, passed: false, instrumented: ['fixture.so'] } });
    await assert.rejects(checkMarker(), /coverage instrumentation/);
    report({ sha256: 'b'.repeat(64) });
    await assert.rejects(checkMarker(), /verified unattended BuildConfig marker/);
    report();

    const trace = [], anr = path.join(root, 'exception.anr.txt'), log = path.join(root, 'exception.log');
    let launchTimeout = false, installedException, traceBody, processReads = 0, restart = false, stopped = false, anrDialog = false;
    let staleLink = false, revokeAtStop = false, forceStopLeavesProcess = false, appProcessMissing = false;
    traceBody = `----- pid 1234 at 2026-12-04 00:03:00 -----\nCmd line: ${bundle}\n"main" tid=1\n----- end 1234 -----\n`;
    const markerActions = projectActions({ profile, context, board: root, dir: root, stage: async () => candidate, approveInstall: markerGuard,
      ops: { ...ops, async verify() { return installedException; },
        async install(app, recheck) { await recheck(); installedException = app; return { bundle, sha256 }; },
        async prepareScreen(options) { assert.deepEqual(options, { wake: false }); },
        async foreground(app, strict, expected, names) {
          if (!anrDialog) return ops.foreground(app, strict, expected);
          if (!names?.includes(`${bundle}:splash`)) throw new DoraError('Dora app foreground unverified');
          return { window: 'def', anrProcess: `${bundle}:splash` };
        },
        async shell(...args) {
          if (args[0] === 'date') return '1796400000.000000000|2026-12-04 00:02:00';
          assert.deepEqual(args, ['ps', '-A', '-o', 'PID,NAME']);
          const app = stopped || appProcessMissing ? '' : restart && ++processReads > 1 ? `\n4321 ${bundle}:splash` : `\n1234 ${bundle}`;
          return `PID NAME\n9999 ${bundle}.foreign${app}`;
        },
        async device(args, _timeout, options) {
          const reply = output => ({ code: 0, output: Buffer.from(output), stderr: Buffer.alloc(0) });
          if (args[1]?.startsWith("'cmd' 'package' 'resolve-activity'")) {
            return reply(staleLink && args[1].includes('android.intent.action.VIEW') ? 'org.example.other/.Browser' : `${bundle}/.MainActivity`);
          }
          if (args[1]?.startsWith("'am' 'force-stop'")) {
            if (revokeAtStop) save({ approved: false }, approved);
            await options.beforeDispatch?.();
            assert.equal(args[1], `'am' 'force-stop' '--user' '0' '${bundle}'`);
            trace.push('stop');
            stopped = !forceStopLeavesProcess;
            return reply('');
          }
          await options.beforeDispatch?.();
          options.onDispatch?.();
          if (args[1]?.startsWith("'am' 'start'")) {
            const link = args[1].includes('android.intent.action.VIEW');
            assert(args[1].endsWith(`'-n' '${bundle}/.MainActivity'`));
            trace.push(link ? 'deeplink' : 'launch');
            if (!link) { stopped = false; processReads = 0; }
            if (launchTimeout) throw Object.assign(new DoraError('fixture ANR launch timeout'), { code: 'TIMEOUT' });
            return reply('Status: ok');
          }
          if (args[0] === 'exec-out') { assert(options.operation); trace.push('screenshot'); return fakePng; }
          if (args[0] === 'logcat') {
            const pid = restart ? '4321' : '1234';
            assert(args.includes(`--pid=${pid}`));
            trace.push('logcat');
            return Buffer.from(`12-04 00:03:00.000 ${pid} ${pid} I Fixture: scoped output\n12-04 00:03:00.001 9999 9999 I Foreign: unrelated`);
          }
          if (args[1]?.includes("'dora-anr-events'")) {
            assert(options.operation); trace.push('events'); return reply(args[1].includes("'4321'") ? '1' : '0');
          }
          if (args[1]?.startsWith("'sh' '-c'")) {
            assert(options.operation);
            if (args[1].includes("'4321'")) {
              return reply(`----- pid 4321 at 2026-12-04 00:03:00 -----\nCmd line: ${bundle}:splash\n"main" tid=1\n----- end 4321 -----\n`);
            }
            return reply(traceBody);
          }
          assert.fail('marker exception sent unexpected input');
        },
      } });
    const installResult = await markerActions('install', { ...scope, artifact: '/task/input.apk', sha256 });
    assert.equal(installResult.markerException, cardId);
    await assert.rejects(markerActions('launch', { bundle }), /same --approved-card/);
    await assert.rejects(markerActions('tap', { ...scope, x: '1', y: '2' }), /allows only launch/);
    await assert.rejects(markerActions('alert', scope), /allows only launch/);
    assert.deepEqual(trace, []);
    assert.equal((await markerActions('launch', scope)).markerException, cardId);
    launchTimeout = true;
    await assert.rejects(markerActions('launch', { ...scope, 'log-out': log, 'anr-out': anr, 'observe-seconds': '0' }), error => {
      assert.match(error.message, /fixture ANR launch timeout/);
      assert.equal(error.doraEvidence.markerException, cardId);
      assert.equal(error.doraEvidence.logcat.status, 'PASS');
      assert.equal(error.doraEvidence.anrTrace.pid, '1234');
      assert.equal(error.doraEvidence.anrTrace.status, 'PASS');
      return true;
    });
    assert.equal((await markerActions('logs', { ...scope, out: log + '.second' })).markerException, cardId);
    assert.equal((await markerActions('anr-traces', { bundle, 'approved-card': cardId, out: anr + '.second' })).pid, '1234');
    assert(fs.readFileSync(anr, 'utf8').includes('"main" tid=1'));
    traceBody = traceBody.replace(`Cmd line: ${bundle}`, 'Cmd line: org.example.foreign');
    await assert.rejects(markerActions('anr-traces', { bundle, 'approved-card': cardId, out: anr + '.foreign' }), /not attributed/);
    assert(!fs.existsSync(anr + '.foreign'));
    save({ approved: false }, approved);
    await assert.rejects(markerActions('launch', scope), /rules-owner --approved-card/);
    assert.deepEqual(trace, ['launch', 'launch', 'logcat', 'logcat']);
    save({ approved: true }, approved);
    restart = true;
    launchTimeout = false;
    const restarted = await markerActions('launch', scope);
    assert.deepEqual(restarted.pids, ['1234', '4321']);
    assert.equal(restarted.activePid, '4321');
    const coldOpts = { bundle, 'approved-card': cardId, 'observe-seconds': '0' };
    const cold = (label, urls) => markerActions('cold-start', { ...coldOpts, out: path.join(root, label) }, urls);
    await assert.rejects(markerActions('terminate', scope), /allows only launch/);
    await assert.rejects(markerActions('screenshot', { ...scope, out: path.join(root, 'standalone.png') }), /allows only launch/);
    const dismissBefore = trace.length;
    const firstCold = await cold('first-cold', ['project://one']);
    assert.deepEqual(trace.slice(dismissBefore, dismissBefore + 4), ['stop', 'launch', 'deeplink', 'screenshot']);
    assert.equal(firstCold.deeplinks.dispatched, 1);
    assert.equal(firstCold.evidence.logcat.pid, '4321');
    assert.doesNotMatch(fs.readFileSync(firstCold.evidence.logcat.out, 'utf8'), /unrelated/);
    assert.equal(firstCold.evidence.anr[1].trace.status, 'PASS');
    assert.equal(firstCold.evidence.anr[1].events.count, 1);
    launchTimeout = true;
    anrDialog = true;
    const nextCold = await cold('anr-cold', ['project://one']);
    assert.equal(nextCold.launch, 'TIMED_OUT');
    assert.deepEqual(nextCold.pids, ['1234', '4321']);
    assert.equal(nextCold.deeplinks.dispatched, 0);
    assert.equal(nextCold.evidence.screenshot.anrProcess, `${bundle}:splash`);
    assert.deepEqual(fs.readFileSync(nextCold.evidence.screenshot.out), fakePng);
    appProcessMissing = true;
    const missing = await cold('pid-missing');
    assert.deepEqual(missing.pids, []); // An exact prefix without ':' does not belong to the package.
    assert.equal(missing.pidStatus, 'UNVERIFIED');
    assert.equal(missing.evidence.logcat.status, 'UNVERIFIED');
    assert.equal(missing.evidence.screenshot.status, 'UNVERIFIED');
    appProcessMissing = false;
    const beforeRefusals = trace.length;
    staleLink = true;
    await assert.rejects(cold('foreign-link', ['project://foreign']), /unique approved app activity/);
    revokeAtStop = true;
    await assert.rejects(cold('card-revoked'), /rules-owner --approved-card/);
    assert.equal(trace.length, beforeRefusals);
    save({ approved: true }, approved);
    revokeAtStop = false;
    forceStopLeavesProcess = true;
    await assert.rejects(cold('not-stopped'), /process still present/);
    assert.deepEqual(trace.slice(beforeRefusals), ['stop']);

    const displays = `WINDOW MANAGER DISPLAY CONTENTS\n  Display: mDisplayId=0\n  mCurrentFocus=Window{abe u0 Application Not Responding: ${bundle}:splash}`;
    const windows = `WINDOW MANAGER WINDOWS\n  Window #0 Window{abe u0 Application Not Responding: ${bundle}:splash}:\n    mDisplayId=0\n    mOwnerUid=1000 package=android\n    mAttrs={ty=SYSTEM_ERROR}`;
    assert.deepEqual(androidAnrFocus(displays, windows, [`${bundle}:splash`]), { id: 'abe', name: `${bundle}:splash` });
    assert.equal(androidAnrFocus(displays, windows, [bundle]), undefined);
    assert.equal(androidAnrFocus(displays, windows.replace('mOwnerUid=1000', 'mOwnerUid=10123'), [`${bundle}:splash`]), undefined);
    save({ approved: true });
  }
  await assert.rejects(run('install', { ...scope, artifact: '/task/input.apk', sha256: 'invalid' }), /SHA-256/);
  const install = () => run('install', { ...scope, artifact: '/task/input.apk', sha256 });
  for (const answer of [{}, { approved: false }, { approved: 'true' }]) {
    save(answer);
    await check({ testSha256: sha256 });
  }
  save({ approved: true }, { deviceTestTransport: 'dora-resign' });
  await check({ testSha256: sha256 });
  save({ approved: true }, { devices: ['s21'] });
  await check({ testSha256: sha256 });
  assert.equal(staged, 0);
  assert.deepEqual(calls, []);
  save({ approved: true });
  await install();
  await assert.rejects(run('alert', { ...scope, button: 'Allow' }), /--button is unsupported/);
  await run('launch', scope);
  state.devices[row.serial] = { [bundle]: claim };
  writeClaims();
  const beforeRefusedLaunch = calls.length;
  await assert.rejects(run('launch', scope), /Dora device-app guard refused/);
  assert.equal(calls.length, beforeRefusedLaunch);
  delete state.devices[row.serial];
  writeClaims();
  await run('open-url', { ...scope, url: 'project://preview' });
  const beforeDenied = calls.length;
  await run('open-url', { ...scope, url: 'project://different' });
  await run('keyevent', { ...scope, key: 'HOME' });
  await assert.rejects(run('tap', { ...scope, 'element-id': `${bundle}:id/unlisted` }), /unique safe node/);
  const cardLog = path.join(root, 'cards.ndjson'), alternate = 'C-alternate';
  fs.appendFileSync(cardLog, [
    { ...card, id: alternate, event: 'asked', at: '2026-12-04T00:02:00Z' },
    { id: alternate, event: 'answered', at: '2026-12-04T00:03:00Z', approved: true },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  await run('launch', { ...scope, 'approved-card': alternate });
  save({ approved: true });
  await run('keyevent', { ...scope, key: 'BACK' });
  await run('ui-dump', { ...scope, out: path.join(root, 'ui.xml') });
  timedOut = true;
  await assert.rejects(run('ui-dump', { ...scope, out: path.join(root, 'timed.xml') }), error => {
    assert.deepEqual(error.doraEvidence, { stage: 'uiautomator-dump', outcome: 'TIMEOUT' }); return true;
  });
  timedOut = false;
  badHierarchy = true;
  await assert.rejects(run('ui-dump', { ...scope, out: path.join(root, 'failed.xml') }), error => {
    assert.deepEqual(error.doraEvidence, { stage: 'uiautomator-parse', outcome: 'NO_IDLE_STATE', exit: 42, bytes: 32 }); return true;
  });
  badHierarchy = false;
  const countDumps = () => calls.filter(call => call.includes('uiautomator dump')).length;
  const firstDumpCount = countDumps();
  emptyDumps = 1;
  await run('ui-dump', { ...scope, out: path.join(root, 'recovered-empty.xml') });
  assert.equal(countDumps() - firstDumpCount, 2);
  emptyDumps = 2;
  const secondDumpCount = countDumps();
  const noHierarchy = path.join(root, 'persistent-empty.xml');
  await assert.rejects(run('ui-dump', { ...scope, out: noHierarchy }), error => {
    assert.equal(error.doraEvidence.outcome, 'EMPTY_OUTPUT'); return true;
  });
  assert.equal(countDumps() - secondDumpCount, 2);
  assert(!fs.existsSync(noHierarchy));
  occluded = true;
  const before = calls.filter(call => call.includes("'input' 'tap'")).length;
  await assert.rejects(run('tap', { ...scope, 'element-id': `${bundle}:id/button` }), error => {
    assert.match(error.message, /OCCLUDED/);
    assert.deepEqual(error.doraEvidence, { stage: 'window-geometry', outcome: 'UI_TARGET_OCCLUDED', reason: 'covering-window',
      coveringWindow: { package: 'android', type: 'SYSTEM_DIALOG', notTouchable: false }, inputStatus: 'NOT_SENT' }); return true;
  });
  assert.equal(calls.filter(call => call.includes("'input' 'tap'")).length, before);
  occluded = false;
  const tapOpts = { ...scope, 'element-id': `${bundle}:id/button` };
  atDispatch = () => save({ approved: false });
  await run('tap', tapOpts);
  assert.equal(calls.filter(call => call.includes("'input' 'tap'")).length, before + 1);
  atDispatch = undefined;
  save({ approved: true });
  await run('tap', tapOpts);
  const realUi = projectActions({ profile, context, board: root, dir: root, ops });
  const geometryStart = calls.length;
  const windowDumps = from => calls.slice(from).filter(call => call.includes("'dumpsys' '-t' '5' 'window'"));
  await realUi('tap', tapOpts);
  assert.deepEqual(windowDumps(geometryStart), [], 'the single input-window reply is a complete geometry check');
  // An expired split dump is missing data: read again the long way, `-a` first.
  splitExpired = true;
  await realUi('tap', tapOpts);
  assert.deepEqual(windowDumps(geometryStart)
    .map(call => call.split(' ').at(-1)), ["'-a'", "'displays'", "'windows'", "'displays'"]);
  const beforeSplitRefusal = calls.filter(call => call.includes("'input' 'tap'")).length;
  failSplit = 'timeout';
  await assert.rejects(realUi('tap', tapOpts), error => {
    assert.deepEqual(error.doraEvidence, { stage: 'window-geometry:windows', outcome: 'TIMEOUT', inputStatus: 'NOT_SENT' }); return true;
  });
  failSplit = 'partial';
  wmTransportTimeout = false; // Do not accept either partial dump before its service timeout trailer.
  await assert.rejects(realUi('tap', tapOpts), /UI_WINDOW_UNVERIFIED/);
  assert.equal(calls.filter(call => call.includes("'input' 'tap'")).length, beforeSplitRefusal);
  failSplit = false;
  for (const [marks, inputStatus] of [[[], 'NOT_SENT'], [['UNKNOWN'], 'UNKNOWN'], [['UNKNOWN', 'SENT'], 'SENT']]) {
    let sends = 0;
    const native = projectActions({ profile, context, board: root, dir: root, ui: { uiPoint: async () => null }, ops: { ...ops,
      async nativeInput(_args, _before, mark) { sends++; for (const status of marks) mark(status); throw new DoraError('native transport failed'); } } });
    await assert.rejects(native('tap', { ...tapOpts, transport: 'native' }), error => {
      assert.equal(error.doraEvidence.inputStatus, inputStatus); return true;
    });
    assert.equal(sends, 1);
  }
  mode = 'editor';
  const textCount = calls.filter(call => call.includes("'input' 'text'")).length;
  atDispatch = () => save({ approved: true, deviceTestTextField: `id:${bundle}:id/other` });
  await run('text', { ...scope, 'element-id': `${bundle}:id/editor`, value: 'Test sample' });
  assert.equal(calls.filter(call => call.includes("'input' 'text'")).length, textCount + 1);
  atDispatch = undefined;
  save({ approved: true });
  await assert.rejects(run('text', { ...scope, value: '5550123456' }), /non-credential/);
  assert.equal((await run('text', { ...scope, 'element-id': `${bundle}:id/editor`, value: 'Test sample' })).inputStatus, 'SENT');
  await run('screenshot', { ...scope, out: capture });
  assert.deepEqual(fs.readFileSync(capture), fakePng);
  await run('logs', { ...scope, out: logFile, tag: 'Fixture' });
  assert.match(fs.readFileSync(logFile, 'utf8'), /test marker/);
  assert.doesNotMatch(fs.readFileSync(logFile, 'utf8'), /must not be returned/);
  const markerLog = path.join(root, 'markers.log');
  await run('logs', { ...scope, out: markerLog });
  const markers = fs.readFileSync(markerLog, 'utf8');
  assert.match(markers, /I TTK_REGION: {"loggedIn":true,"accountRegion":"SG"}/);
  assert.match(markers, /I TTK_AUTOLOGIN: {"result":"failure_attempt_marker"}/);
  assert.doesNotMatch(markers, /discard-dora-fixture|"GB"|FAKE_VALUE/);

  startupMode = 'live';
  const startupLog = path.join(root, 'startup.log');
  const launch = await run('launch', { bundle, 'log-out': startupLog, 'observe-seconds': '0' });
  assert.deepEqual(launch.startup, { status: 'CAPTURED', pids: ['1201', '1202', '1234'], logcatBuffer: 'UNAVAILABLE' });
  assert.deepEqual(launch.pids, ['1201', '1202', '1234']);
  assert.equal(launch.activePid, '1234', 'sample sees only the replacement PID');
  assert.deepEqual(launch.evidence.logcat.pids, launch.pids);
  const startupLogText = fs.readFileSync(startupLog, 'utf8');
  assert.match(startupLogText, /1201 1201 I TTK_AUTOLOGIN: {"stage":"bootstrap_enter"}/);
  assert.match(startupLogText, /1202 1202 I TTK_EFFECT_CHANNEL: {"requestChannel":"local_test","region":"SG","stage":"request","requestRegion":"SG","source":"local_override","loggedIn":false}/);
  assert.match(startupLogText, /1202 1202 I TTK_EFFECT_RESPONSE: {"logid":"FixtureLogId123","returnedIds":\[123456,234567\],"filteredIds":\[234567\],"filterReason":"audience_gate"}/);
  assert.match(startupLogText, /TTK_LNXTEST_PREVIEW: {"asset_available":1,"sticker":"123456"}/);
  assert.match(startupLogText, /1202 1202 I TTK_LNXTEST_ASSET: {"sticker":"123456","stage":"resolve","tupleValid":true,"modelPresent":false,"errorPresent":true,"errorCode":-42,"errorCategory":"asset_missing"}/);
  assert.match(startupLogText, /TTK_CLEANUP: {"bytesBefore":10,"bytesAfter":5,"buckets":{"caches":5}}/);
  assert.match(startupLogText, /TTK_AUTOLOGIN: {"stage":"application_entry"}/);
  assert.match(startupLogText, /TTK_REGION: {"loggedIn":true,"accountRegion":"SG"}/);
  assert.equal(startupLogText.match(/current app/g)?.length, 1, 'replay and stream overlap is deduplicated');
  assert.doesNotMatch(startupLogText, /old_launch|unrelated_process|incomplete|discard-/);
  const onlyLogin = path.join(root, 'only-login.log');
  await run('logs', { bundle, out: onlyLogin, tag: 'TTK_AUTOLOGIN' });
  assert.match(fs.readFileSync(onlyLogin, 'utf8'), /bootstrap_enter/);
  assert.doesNotMatch(fs.readFileSync(onlyLogin, 'utf8'), /EFFECT_CHANNEL|EFFECT_RESPONSE|LNXTEST_ASSET|application_entry|TTK_REGION/);

  stopLeavesProcess = false;
  const coldPrefix = path.join(root, 'cold');
  const cold = await run('cold-start', { bundle, out: coldPrefix, 'observe-seconds': '0' });
  assert.deepEqual(cold.startup.pids, launch.pids);
  assert.match(fs.readFileSync(`${coldPrefix}.log`, 'utf8'), /bootstrap_enter/);
  stopLeavesProcess = true;

  startupMode = 'failed-launch';
  const failedStartupLog = path.join(root, 'failed-startup.log');
  const randomUUID = crypto.randomUUID;
  // A raw hex nonce containing 2fa makes the generic masker remove every placeholder.
  crypto.randomUUID = () => '12fa0000-0000-4000-8000-000000000000';
  syncBuiltinESMExports();
  try {
    await assert.rejects(run('launch', { bundle, 'log-out': failedStartupLog, 'observe-seconds': '0' }), /launch was not confirmed/);
    assert.match(fs.readFileSync(failedStartupLog, 'utf8'), /bootstrap_enter/);
  } finally {
    crypto.randomUUID = randomUUID;
    syncBuiltinESMExports();
  }
  assert.equal(streamFinishes, 3);
  assert.equal(streamWrite, undefined);
  startupMode = 'logcat-exit';
  const unsupported = await run('launch', { bundle });
  assert.equal(unsupported.startup.status, 'UNVERIFIED');
  startupMode = 'shared';
  const sharedUid = await run('launch', { bundle });
  assert.deepEqual(sharedUid.startup, { status: 'UNVERIFIED', pids: [] });
  startupMode = undefined;

  launchPrompt = `<hierarchy><node package="${bundle}" class="android.app.Dialog" bounds="[0,0][300,600]">
    <node package="${bundle}" class="android.widget.TextView" text="Fixture readiness"/>
    <node package="${bundle}" class="android.widget.Button" resource-id="android:id/button1" text="Proceed" bounds="[30,30][100,100]" enabled="true" clickable="true"/>
    </node></hierarchy>`;
  await assert.rejects(run('launch', { bundle, 'accept-prompts': 'false' }), /unverified-prompt-control/);
  const accepted = await run('launch', { bundle });
  assert.deepEqual(accepted.alerts, [{ kind: 'test-prompt', button: 'button1', strategy: 'button-id', clearance: 'VERIFIED' }]);
  assert.equal(accepted.alertReadback, 'CLEAR');
  badHierarchy = true;
  const unreadPrompt = await run('launch', { bundle });
  assert.deepEqual([unreadPrompt.alerts, unreadPrompt.alertFailure.outcome], ['UNVERIFIED', 'NO_IDLE_STATE']);
  badHierarchy = false;
  const feedFixture = JSON.parse(fs.readFileSync(new URL('./fixtures/android-alert-t512-14b-feed.json', import.meta.url)));
  launchPrompt = feedFixture.hierarchy.replaceAll(feedFixture.launch.bundle, bundle);
  const feed = await run('launch', { bundle });
  assert.deepEqual(feed.alerts, []);
  assert.equal(feed.alertReadback, 'CLEAR');
  await assert.rejects(run('launch', { bundle, 'accept-prompts': 'maybe' }), /requires true or false/);

  await run('dumpsys', { ...scope, service: 'package', out: path.join(root, 'dump.txt') });
  await assert.rejects(run('dumpsys', { ...scope, service: 'audio', out: path.join(root, 'audio.txt') }), /package-scoped/);
  await assert.rejects(run('terminate', scope), /process still present/);
  stopLeavesProcess = false;
  assert.deepEqual((await run('terminate', scope)).pids, []);
  removed = true;
  const blocked = path.join(root, 'lease-lost.png');
  await assert.rejects(run('screenshot', { ...scope, out: blocked }), /lease generation changed/);
  assert(!fs.existsSync(blocked));

  let expiry = Date.now() + 300_000, ready, finish;
  const finalized = new Promise(resolve => { finish = resolve; });
  const published = new Promise(resolve => { ready = resolve; });
  const server = serveProjectLease({ socketFile, context, execute: run, publish: ready, finalized, assertRunning() {},
    authorizeRenew: () => requireProjectRenewal(() => check({ testSha256: sha256 }), false), ops: { ...row, deadline: () => expiry,
      checkpoint: async () => {}, remaining: () => expiry - Date.now(), reserve: () => 30_000, assertBudget() {},
      renew: async seconds => { expiry += seconds * 1000; } } });
  void server.then(() => finish({ status: 'PASS', cleanup: { release: 'generation absent' } }));
  const lease = await published;
  const request = (verb, options = {}, owner = context) => requestProjectLease(socketFile, { context: owner,
    options: { verb, generation: context.generation, ...options } });
  assert.equal((await request('dora-status')).serial, row.serial);
  for (const field of ['by', 'project', 'task']) {
    assert.equal((await request('dora-status', {}, { ...context, [field]: 'wrong-owner' })).status, 'FAILED');
  }
  assert.equal((await request('dora-status', { generation: 'wrong-generation' })).status, 'FAILED');
  assert.equal((await request('cold-start', { bundle, 'observe-seconds': '0' })).status, 'FAILED');
  const renewed = await request('dora-renew', { minutes: '1' });
  assert.equal(Date.parse(renewed.expiresAt) - Date.parse(lease.expiresAt), 60_000);
  assert.equal(renewed.generation, lease.generation);
  assert.equal((await request('dora-release')).cleanup.release, 'generation absent');
  await server;
  await assert.rejects(request('dora-status'), /not available|not verified/);
  await assert.rejects(request('tap', { bundle }), error => { assert.equal(error.requestSent, false); return true; });
  {
    const silent = net.createServer(socket => socket.on('data', () => socket.destroy()).on('error', () => {}));
    await new Promise(resolve => silent.listen(socketFile, resolve));
    await assert.rejects(request('tap', { bundle }), error => { assert.equal(error.requestSent, true); return true; });
    await new Promise(resolve => silent.close(resolve));
  }

  // T512: launch evidence failed, but the partial stream was masked and the
  // final receipt proved uninstall and release. Those outcomes are independent.
  for (const verified of [true, false]) {
    const opened = Promise.withResolvers(), closed = Promise.withResolvers();
    const problem = Object.assign(new DoraError('Dora prompt needs explicit handling: unverified-prompt-text'), {
      doraEvidence: { stage: 'launch-evidence', logcat: { status: 'PASS' } },
    });
    const final = {
      status: verified ? 'FAILED' : 'UNVERIFIED', failure: problem.message, failureDetails: problem.doraEvidence,
      cleanup: { logStream: 'stopped and masked', packages: 'all absent', release: verified ? 'generation absent' : 'UNVERIFIED' },
    };
    const calls = [];
    const draining = serveProjectLease({ socketFile, context, publish: opened.resolve, finalized: closed.promise,
      assertRunning() {}, ops: { ...row, deadline: () => expiry, remaining: () => expiry - Date.now(), reserve: () => 30_000 },
      async execute(verb) {
        calls.push(verb);
        if (verb === 'launch') throw problem;
        assert.equal(verb, 'logs-stream-stop');
        return { captureStatus: 'PARTIAL', gapDetected: true };
      },
    });
    void draining.then(() => assert.fail('failed launch must be retained in the lifecycle'), error => {
      assert.equal(error, problem);
      closed.resolve(final);
    });
    await opened.promise;
    const failed = await request('launch', { bundle, 'accept-prompts': 'true' });
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.failureDetails.stage, 'launch-evidence');
    assert.match((await request('open-url', { bundle })).failure, /only stream stop and lease release/);
    assert.equal((await request('logs-stream-stop', {}, { ...context, task: 'wrong-owner' })).status, 'FAILED');
    assert.deepEqual(await request('logs-stream-stop'), { status: 'PASS', captureStatus: 'PARTIAL', gapDetected: true });
    const result = await request('dora-release');
    assert.equal(result.status, verified ? 'PASS' : 'UNVERIFIED');
    assert.equal(result.cleanup.release, final.cleanup.release);
    if (verified) assert.equal(result.runStatus, 'FAILED');
    assert.deepEqual(calls, ['launch', 'logs-stream-stop']);
    await assert.rejects(draining, /unverified-prompt-text/);
  }
  await requireProjectRenewal(check, false); // no renewal card scope required
  console.log('Dora project action, scope, lease handle and private transport scenarios passed');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
