import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { leaseActions } from '../res/dora-ios-lease.mjs';
import { doraRunTest } from '../res/dora-run-test.mjs';
import { edgeTimeoutFor, installTimeoutFor, largeIpaBytes } from '../res/dora-ios.mjs';
import { doraAutoRenew, nativeAndroidInput, nativeAndroidScreen, readEdgeIos, submitEdgeIos } from '../res/dora-official.mjs';

const now = 1_800_000_000_000;
const serial = 'fixture-phone';
const providerGeneration = 'fixture-generation';
const url = 'https://voffline.byted.org/1008871701/Fixture.ipa';
const taskId = 'fixture-task';
assert.equal(doraAutoRenew(now + 1_800_000, 600, now + 110_000, 40_000, now), 600);
assert.equal(doraAutoRenew(now + 1_800_000, 600, now + 40_000, 40_000, now), 0);
assert.equal(doraAutoRenew(now + 140_000, 600, now + 100_000, 40_000, now), 0);
assert.equal(doraAutoRenew(now + 1_800_000, 600, now + 500_000, 40_000, now), 0);
assert.equal(doraAutoRenew(now + 370_000, 600, now + 140_000, 100_000, now), 215);

await nativeAndroidInput(serial, ['swipe', 1, 2, 3, 4, 300], async args => {
  assert.deepEqual(args, ['control', 'swipe', '--serial', serial, '--from-x', '1', '--from-y', '2', '--to-x', '3', '--to-y', '4', '--duration-ms', '300']);
  return { serial, action: 'swipe', delivery_status: 'sent' };
});
await assert.rejects(nativeAndroidInput(serial, ['tap', 2, 3], async () => ({ serial: 'other', delivery_status: 'sent' })), /unverified/);
let capture;
const bytes = Buffer.from('synthetic screen');
assert.deepEqual(await nativeAndroidScreen(serial, async args => {
  capture = args[args.indexOf('--output') + 1];
  assert.deepEqual(args.slice(0, 6), ['screen', 'export', '--serial', serial, '--format', 'png']);
  fs.writeFileSync(capture, bytes);
  return { serial, format: 'png', output_path: capture, bytes: bytes.length };
}), bytes);
assert(!fs.existsSync(capture));
const edge = { providerGeneration, taskId };
assert.equal(edgeTimeoutFor(13), 180);
const largeBytes = 994_823_390;
const edgeSeconds = edgeTimeoutFor(largeBytes);
assert.equal(edgeSeconds, 542);
assert.equal(edgeTimeoutFor(2 ** 32), 1500);
assert.equal(installTimeoutFor(largeBytes, 'bdc-url'), 432_000);
assert.equal(installTimeoutFor(largeBytes), 1_168_000);
assert.equal(installTimeoutFor(largeIpaBytes - 1), 430_000);
assert.equal(installTimeoutFor(2 ** 34, 'bdc-url'), 1_500_000);
assert.equal(await submitEdgeIos(serial, url, edgeSeconds, async (args, timeout, input) => {
  assert.equal(args[args.indexOf('--timeout-seconds') + 1], String(edgeSeconds));
  assert(args.includes('--no-wait'));
  assert.equal(args[args.indexOf('--resign') + 1], 'true');
  assert.equal(args[args.indexOf('--url-file') + 1], '-');
  assert(!args.includes(url));
  assert.equal(input, url);
  assert(timeout > 0);
  return { serial, transport: 'edge', task_id: taskId };
}), taskId);
const task = { id: taskId, device_serial: serial, session_id: providerGeneration, status: 'succeeded', resign: true };
assert.deepEqual(await readEdgeIos(serial, edge, async () => task), { status: 'succeeded', evidence: {} });
await assert.rejects(readEdgeIos(serial, edge, async () => ({ ...task, session_id: 'different' })), /original device generation/);
const failedTask = { ...task, status: 'failed', timeout_seconds: 180, created_at: 1000, finished_at: 1180,
  deadline_at: 1180, failure_stage: 'install', failure_code: 'INSTALL_FAILED', failure_message: '[bdc] resign begin\n/private/path' };
const failedReadback = await readEdgeIos(serial, edge, async () => failedTask);
const timings = { providerTimeoutSeconds: 180, providerCreatedAt: 1000, providerFinishedAt: 1180, providerDeadlineAt: 1180,
  providerElapsedSeconds: 180, providerDeadlineReached: true };
assert.deepEqual(failedReadback, { status: 'failed', evidence: { ...timings,
  failureStage: 'install', failureCode: 'INSTALL_FAILED', resignStarted: true } });
assert.deepEqual((await readEdgeIos(serial, edge, async () => ({ ...failedTask, failure_stage: 'raw stage',
  failure_code: 'raw code', failure_message: 'raw message' }))).evidence, timings);
assert.deepEqual((await readEdgeIos(serial, edge, async () => ({ ...failedTask, status: 'timeout', updated_at: 1180,
  failure_stage: 'accepted', failure_code: 'INSTALL_TIMEOUT', failure_message: 'raw message' }))).evidence,
{ ...timings, providerUpdatedAt: 1180, failureStage: 'accepted', failureCode: 'INSTALL_TIMEOUT' });

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dora-official-test-'));
const artifact = path.join(root, 'Fixture.ipa');
const urlFile = path.join(root, 'ipa-url');
const urlReceipt = path.join(root, 'ipa-proof.json');
const sha256 = createHash('sha256').update('synthetic IPA').digest('hex');
const bundle = 'org.example.edgefixture';
const opts = { bundle, artifact, sha256, transport: 'edge', 'url-file': urlFile, 'url-receipt': urlReceipt };
const stamp = new Date(now).toISOString();
const proof = { version: 1, artifact, bytes: 13, sha256, startedAt: stamp, finishedAt: stamp, elapsedMs: 0,
  urlSha256: createHash('sha256').update(url).digest('hex') };
fs.writeFileSync(artifact, 'synthetic IPA', { mode: 0o600 });
fs.writeFileSync(urlFile, url, { mode: 0o600 });
fs.writeFileSync(urlReceipt, JSON.stringify(proof), { mode: 0o600 });

function fixture({ status = 'succeeded', loseSubmit = false, preinstalled = false, succeedAfter = 0,
  requestedSeconds = 180, leaseMs = 2_700_000, lateInstall = false, absenceUnverified = false,
  uninstallUnverified = false, bdcTimeout = false } = {}) {
  const trace = [];
  let current = preinstalled, clean, clock = now;
  const receipt = { cleanup: {} };
  const bdc = {
    async stage() {
      const ipa = path.join(root, 'staged.ipa');
      fs.copyFileSync(artifact, ipa);
      return { ipa, bundle, name: 'Fixture', version: '1.0', build: '1' };
    },
    async contains() {
      if (absenceUnverified && trace.includes('task-id')) throw Error('inventory unavailable');
      return current;
    },
    async app() { return { bundle, name: 'Fixture', version: '1.0', build: '1' }; },
    async uninstall() { trace.push('uninstall'); if (!uninstallUnverified) current = false; },
    async installStaged(_ipa, timeout, _log, source) {
      trace.push('bdc-url');
      assert.equal(source, url);
      assert.equal(timeout, installTimeoutFor(largeBytes, 'bdc-url'));
      if (bdcTimeout) throw Object.assign(Error('BDC watchdog'), { code: 'TIMEOUT' });
      current = true;
      return { outcome: 'CONFIRMED', evidence: {} };
    },
  };
  const io = { bdc, receipt, providerGeneration, phone: fn => fn(20_000), gate: async () => {},
    budget: () => 20_000, deadline: () => now + leaseMs, setCleanup: fn => { clean = fn; } };
  const { actions } = leaseActions(io, { root, serial, context: { project: 'fixture' }, taskDir: root,
    now: () => clock, assertRunning() {}, authorize() {}, guard() {},
    async pause(ms) { clock += ms + 50_000; },
    stop: { check() {}, mark() {}, recordInstall() { trace.push('journal'); }, recordEdgeTask() { trace.push('task-id'); },
      recordFallback(_, prior) {
        assert.equal(prior.edgeStatus, 'timeout');
        assert(!current);
        assert.match(prior.cleanup, /absence verified/);
        trace.push('fallback-journal');
      } },
    async submitEdge(_, __, seconds) {
      assert.equal(seconds, requestedSeconds);
      trace.push('submit'); if (loseSubmit) throw Error('lost submit'); return taskId;
    },
    async readEdge(_, row) {
      assert.equal(row.taskId, taskId);
      trace.push('status');
      if (status === 'succeeded' && clock - now < succeedAfter) return { status: 'install', evidence: {} };
      if (status === 'succeeded' || lateInstall && status === 'timeout') current = !trace.includes('uninstall') || uninstallUnverified;
      return status === 'failed' ? failedReadback : { status, evidence: {} };
    },
    async cancelEdge() { trace.push('cancel'); status = 'canceled'; },
  });
  return { actions, trace, receipt, cleanup: () => clean() };
}
try {
  const good = fixture();
  assert((await good.actions.install(opts)).install.verified);
  await good.cleanup();
  assert.equal(good.receipt.cleanup.apps, 'verified');
  assert.deepEqual(good.trace, ['journal', 'submit', 'task-id', 'status', 'status', 'uninstall']);
  const refusal = fixture({ preinstalled: true });
  await assert.rejects(refusal.actions.install(opts), /already installed/);
  assert.deepEqual(refusal.trace, []);
  const lost = fixture({ loseSubmit: true });
  await assert.rejects(lost.actions.install(opts), /lost submit/);
  await lost.cleanup();
  assert.equal(lost.receipt.cleanup.apps, 'UNVERIFIED');
  assert.deepEqual(lost.trace, ['journal', 'submit']);
  const failed = fixture({ status: 'failed' });
  await assert.rejects(failed.actions.install(opts), /did not reach succeeded/);
  await failed.cleanup();
  assert.equal(failed.receipt.cleanup.apps, 'verified');
  assert(!failed.trace.includes('uninstall'));
  assert.equal(failed.receipt.installs[0].edgeEvidence.failureCode, 'INSTALL_FAILED');
  assert.equal(failed.receipt.installs[0].edgeEvidence.providerDeadlineReached, true);
  assert.equal(failed.receipt.installs[0].evidence, undefined);
  const pending = fixture({ status: 'install' });
  await assert.rejects(pending.actions.install(opts), /did not reach succeeded/);
  await pending.cleanup();
  assert.equal(pending.receipt.cleanup.apps, 'verified');
  assert.equal(pending.trace.filter(event => event === 'cancel').length, 1);
  assert.equal(pending.trace.at(-1), 'status');
  assert(!pending.trace.includes('uninstall'));
  const wrongPin = fixture();
  await assert.rejects(wrongPin.actions.install({ ...opts, sha256: 'a'.repeat(64) }), /does not match/);
  assert.deepEqual(wrongPin.trace, []);
  assert.equal(pending.receipt.installs[0].edgeEvidence.pollDeadlineReached, true);

  // Model a large verified download without putting a GiB fixture on disk.
  fs.writeFileSync(urlReceipt, JSON.stringify({ ...proof, bytes: largeBytes }));
  const defaultOpts = { ...opts, transport: undefined };
  const fallbackOpts = { ...opts, transport: 'edge-fallback' };
  const preferred = fixture();
  assert.equal((await preferred.actions.install(defaultOpts)).install.transport, 'dora-url-resign');
  assert.deepEqual(preferred.trace, ['journal', 'bdc-url']);
  await preferred.cleanup();
  assert.equal(preferred.receipt.cleanup.apps, 'verified');
  const runWith = (active, transport) => doraRunTest('dora-ios', [
    '--by', 'fixture', '--project', 'fixture', '--task', 'fixture', '--artifact', artifact,
    '--url-file', urlFile, '--url-receipt', urlReceipt, ...(transport ? ['--transport', transport] : []),
  ], { root, dir: root, inspect: async () => ({ bundle, sha256 }),
    leaseCli: async (_verb, _args, { operate }) => {
      try {
        await operate(async (action, options) => {
          if (action === 'install') return active.actions.install(options);
          assert.deepEqual(options, { bundle });
          active.trace.push(action);
        });
        return { status: 'PASS' };
      } finally { await active.cleanup(); }
    } });
  for (const transport of [undefined, 'bdc-url', 'edge', 'edge-fallback']) {
    const useEdge = transport === 'edge', fallback = transport === 'edge-fallback';
    const oneShot = fixture(useEdge || fallback ? { requestedSeconds: edgeSeconds, status: fallback ? 'timeout' : 'succeeded' }
      : { leaseMs: 900_000 });
    const result = await runWith(oneShot, transport);
    assert.equal(result.status, 'PASS');
    assert.equal(result.actions[0].install.transport, useEdge ? 'dora-edge-resign' : 'dora-url-resign');
    assert.deepEqual(oneShot.trace, ['journal',
      ...(useEdge ? ['submit', 'task-id', 'status'] : fallback ? ['submit', 'task-id', 'status', 'status', 'fallback-journal', 'bdc-url'] : ['bdc-url']),
      'launch', 'get-current-app', ...(useEdge ? ['status'] : []), 'uninstall']);
    assert.equal(oneShot.receipt.cleanup.apps, 'verified');
  }
  const shortLease = fixture({ requestedSeconds: edgeSeconds, leaseMs: 900_000 });
  await assert.rejects(shortLease.actions.install(fallbackOpts), /not enough verified lease time/);
  assert.deepEqual(shortLease.trace, []);
  const large = fixture({ requestedSeconds: edgeSeconds, succeedAfter: 236_000 });
  const { install } = await large.actions.install(fallbackOpts);
  assert(install.verified);
  assert.equal(install.edgeEvidence.pollBudgetMs, edgeSeconds * 1000 + 40_000);
  assert(install.edgeEvidence.observedPhaseAtMs.succeeded > 220_000);
  await large.cleanup();
  assert.equal(large.receipt.cleanup.apps, 'verified');
  assert.equal(large.trace.filter(event => event === 'submit').length, 1);
  assert(!large.trace.includes('bdc-url'));

  for (const lateInstall of [false, true]) {
    const fallback = fixture({ requestedSeconds: edgeSeconds, status: 'timeout', lateInstall });
    const { install: result } = await fallback.actions.install(fallbackOpts);
    assert(result.verified);
    assert.equal(result.transport, 'dora-url-resign');
    assert.equal(result.previousAttempt.cleanup, lateInstall ? 'uninstalled; absence verified' : 'absence verified');
    assert.deepEqual(fallback.trace, ['journal', 'submit', 'task-id', 'status', 'status',
      ...(lateInstall ? ['uninstall'] : []), 'fallback-journal', 'bdc-url']);
    await fallback.cleanup();
    assert.equal(fallback.receipt.cleanup.apps, 'verified');
  }
  for (const [options, error] of [
    [{ status: 'failed' }, /did not reach succeeded/],
    [{ status: 'timeout', absenceUnverified: true }, /cleanup is unverified/],
    [{ status: 'timeout', lateInstall: true, uninstallUnverified: true }, /cleanup is unverified/],
    [{ status: 'install' }, /did not reach succeeded/],
    [{ loseSubmit: true }, /lost submit/],
  ]) {
    const unsafe = fixture({ requestedSeconds: edgeSeconds, ...options });
    await assert.rejects(unsafe.actions.install(fallbackOpts), error);
    await unsafe.cleanup();
    assert(!unsafe.trace.includes('bdc-url'));
    assert(unsafe.trace.filter(event => event === 'uninstall').length <= 1);
  }
  const explicitEdge = fixture({ requestedSeconds: edgeSeconds, status: 'timeout' });
  await assert.rejects(explicitEdge.actions.install(opts), /did not reach succeeded/);
  assert(!explicitEdge.trace.includes('bdc-url'));
  for (const route of [undefined, 'edge-fallback', 'bdc-url']) {
    const bdc = fixture({ requestedSeconds: edgeSeconds, status: 'timeout', bdcTimeout: true });
    await assert.rejects(bdc.actions.install({ ...opts, transport: route }), /BDC watchdog/);
    await bdc.cleanup();
    assert.equal(bdc.receipt.cleanup.apps, 'UNVERIFIED');
    assert.equal(bdc.trace.filter(event => event === 'bdc-url').length, 1);
    assert.equal(bdc.trace.filter(event => event === 'submit').length, route === 'edge-fallback' ? 1 : 0);
  }
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log('Dora official transport fixtures passed');
