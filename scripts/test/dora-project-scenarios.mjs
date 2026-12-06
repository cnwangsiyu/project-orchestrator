import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { candidateGuard, discover, requestProjectLease, serveProjectLease } from '../res/dora-project.mjs';
import { grant, projectActions } from '../res/dora-project-actions.mjs';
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
  await assert.rejects(check({ testSha256: 'b'.repeat(64) }), /SHA-256/);
  await assert.rejects(grant(root, { ...context, project: 'another-project' }, bundle, cardId, { testSha256: sha256 }), /lease project/);
  await assert.rejects(grant(root, context, bundle + '.other', cardId, { testSha256: sha256 }), /exact device and package/);
  fs.writeFileSync(resourceFile, 's21\tdevice\tnever\tRegistered-1234\tregistered phone\n');
  assert.throws(() => candidateGuard(root, { model: 'Pixel 9', serial: 'registered-1234' }), /excludes registered/);
  for (const model of ['SM-G9910', 'Galaxy S21', 'iPhone 15 Pro Max', 'iPad Air']) {
    assert.throws(() => candidateGuard(root, { model, serial: 'DORA-123' }), /excludes registered/);
  }
  const row = { serial: 'DORA-123', model: 'Pixel 9', manufacturer: 'Google', sdk: 34, type: 1, os: 1, sessionUsage: 1, country: 'CN' };
  const selected = await discover(profile, { model: 'Pixel 9', sdk: '34' }, value => candidateGuard(root, value), async (verb, ...args) => {
    assert.equal(verb, 'list');
    assert(args.includes('public') && args.includes('physical') && args.includes('online') && args.includes('idle'));
    return { page: 1, page_size: 24, total: 3, devices: [{ ...row, serial: 'registered-1234' }, { ...row, sdk: 35 }, row] };
  });
  assert.equal(selected.serial, row.serial);

  const calls = [], capture = path.join(root, 'screenshot.png'), logFile = path.join(root, 'app.log');
  let installed, mode = 'button', occluded = false, removed = false, badHierarchy = false, timedOut = false;
  const xml = () => `<?xml version='1.0' encoding='UTF-8'?><hierarchy rotation="0"><node package="${bundle}" class="android.widget.FrameLayout" bounds="[0,0][300,600]" enabled="true" clickable="false"><node package="${bundle}" resource-id="${bundle}:id/${mode}" class="android.widget.${mode === 'editor' ? 'EditText' : 'Button'}" text="${mode === 'editor' ? 'Private editable content' : 'Tap'}" bounds="[30,30][100,100]" enabled="true" clickable="true" password="false" focused="${mode === 'editor'}"/></node></hierarchy>`;
  const ops = {
    assertBudget() {},
    async verify(app) { assert.equal(app, bundle); assert(installed); return installed; },
    async checkpoint() { if (removed) throw new DoraError('lease generation changed'); },
    async install(apk) { calls.push('install'); installed = apk; return { bundle, sha256 }; },
    async prepareScreen() { calls.push('screen'); },
    async foreground(app, strict) { assert.equal(app, bundle); assert.equal(strict, true); return 'abc'; },
    async shell(...args) {
      if (args[0] === 'date') return '1796400000.000000000';
      assert.deepEqual(args, ['pidof', '-s', bundle]); return '1234';
    },
    async device(args, _, { operation, packageReply } = {}) {
      calls.push(args.join(' '));
      const answer = value => packageReply ? { code: 0, output: Buffer.from(value), stderr: Buffer.alloc(0) } : Buffer.from(value);
      if (args[0] === 'exec-out') { assert(operation); return fakePng; }
      if (args[0] === 'logcat') {
        assert(operation && args.includes('--pid=1234') && args.includes('1796400000.000000000'));
        return answer('12-05 09:12:01.123 1234 1234 I Fixture: test marker\n12-05 09:12:01.124 9999 9999 I Other: must not be returned\n');
      }
      if (args[1] === '-tt') {
        if (timedOut) throw Object.assign(new DoraError('private ADB: timed out'), { code: 'TIMEOUT' });
        return answer(badHierarchy ? 'ERROR: could not get idle state.' : xml());
      }
      if (args[1].startsWith("'cmd' 'package' 'resolve-activity'")) return answer(`${bundle}/.MainActivity`);
      assert(operation, 'native app dispatch must request the provider lease gate');
      if (args[1].startsWith("'am' 'start'")) return answer('Status: ok');
      if (args[1].startsWith("'dumpsys'")) return answer(`Package [${bundle}]`);
      if (args[1].startsWith("'input'")) return answer('');
      assert.fail('unrouted transport');
    },
  };
  let staged = 0;
  const run = projectActions({ profile, context, board: root, dir: root, ops,
    stage: async (_, sha) => {
      staged++;
      return { bundle, name, sha256: sha, signers: ['signer'], artifact: '/private/test.apk', dispose() {} };
    },
    ui: { async uiPoint() { return occluded ? { code: 'UI_TARGET_OCCLUDED', reason: 'covering-window',
      coveringWindow: { package: 'android', type: 'SYSTEM_DIALOG', notTouchable: false } } : null; } } });
  await assert.rejects(run('install', { ...scope, artifact: '/task/input.apk', sha256: 'b'.repeat(64) }), /SHA-256/);
  const install = () => run('install', { ...scope, artifact: '/task/input.apk', sha256 });
  for (const answer of [{}, { approved: false }, { approved: 'true' }]) {
    save(answer);
    await assert.rejects(check({ testSha256: sha256 }), /approved:true/);
    await assert.rejects(install(), /approved:true/);
  }
  save({ approved: true }, { deviceTestTransport: 'dora-resign' });
  await assert.rejects(install(), /exact device test transport/);
  assert.equal(staged, 0);
  assert.deepEqual(calls, []);
  save({ approved: true });
  await install();
  await run('launch', scope);
  await run('open-url', { ...scope, url: 'project://preview' });
  await assert.rejects(run('open-url', { ...scope, url: 'project://different' }), /match/);
  await run('keyevent', { ...scope, key: 'BACK' });
  await run('ui-dump', { ...scope, out: path.join(root, 'ui.xml') });
  timedOut = true;
  await assert.rejects(run('ui-dump', { ...scope, out: path.join(root, 'timed.xml') }), error => {
    assert.deepEqual(error.doraEvidence, { stage: 'uiautomator-dump', outcome: 'TIMEOUT' }); return true;
  });
  timedOut = false;
  badHierarchy = true;
  await assert.rejects(run('ui-dump', { ...scope, out: path.join(root, 'failed.xml') }), error => {
    assert.deepEqual(error.doraEvidence, { stage: 'uiautomator-parse', outcome: 'NO_IDLE_STATE', exit: 42 }); return true;
  });
  badHierarchy = false;
  occluded = true;
  const before = calls.filter(call => call.includes("'input' 'tap'")).length;
  await assert.rejects(run('tap', { ...scope, 'element-id': `${bundle}:id/button` }), error => {
    assert.match(error.message, /OCCLUDED/);
    assert.deepEqual(error.doraEvidence, { stage: 'window-geometry', outcome: 'UI_TARGET_OCCLUDED', reason: 'covering-window',
      coveringWindow: { package: 'android', type: 'SYSTEM_DIALOG', notTouchable: false } }); return true;
  });
  assert.equal(calls.filter(call => call.includes("'input' 'tap'")).length, before);
  occluded = false;
  await run('tap', { ...scope, 'element-id': `${bundle}:id/button` });
  mode = 'editor';
  await assert.rejects(run('text', { ...scope, value: '5550123456' }), /non-credential/);
  await run('text', { ...scope, value: 'Test sample' });
  await run('screenshot', { ...scope, out: capture });
  assert.deepEqual(fs.readFileSync(capture), fakePng);
  await run('logs', { ...scope, out: logFile, tag: 'Fixture' });
  assert.match(fs.readFileSync(logFile, 'utf8'), /test marker/);
  assert.doesNotMatch(fs.readFileSync(logFile, 'utf8'), /must not be returned/);
  await run('dumpsys', { ...scope, service: 'package', out: path.join(root, 'dump.txt') });
  await assert.rejects(run('dumpsys', { ...scope, service: 'audio', out: path.join(root, 'audio.txt') }), /package-scoped/);
  removed = true;
  const blocked = path.join(root, 'lease-lost.png');
  await assert.rejects(run('screenshot', { ...scope, out: blocked }), /lease generation changed/);
  assert(!fs.existsSync(blocked));

  let expiry = Date.now() + 300_000, ready, finish;
  const finalized = new Promise(resolve => { finish = resolve; });
  const published = new Promise(resolve => { ready = resolve; });
  const server = serveProjectLease({ socketFile, context, execute: run, publish: ready, finalized, assertRunning() {},
    authorizeRenew: () => check({ testSha256: sha256 }), ops: { ...row, deadline: () => expiry,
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
  const renewed = await request('dora-renew', { minutes: '1' });
  assert.equal(Date.parse(renewed.expiresAt) - Date.parse(lease.expiresAt), 60_000);
  assert.equal(renewed.generation, lease.generation);
  assert.equal((await request('dora-release')).cleanup.release, 'generation absent');
  await server;
  await assert.rejects(request('dora-status'), /not available|not verified/);
  console.log('Dora project action, scope, lease handle and private transport scenarios passed');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
