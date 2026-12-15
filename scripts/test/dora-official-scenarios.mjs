import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { leaseActions } from '../res/dora-ios-lease.mjs';
import { edgeTimeoutFor } from '../res/dora-ios.mjs';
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
assert.equal(edgeTimeoutFor(994_812_075), 692);
assert.equal(edgeTimeoutFor(2 ** 31), 1200);
assert.equal(await submitEdgeIos(serial, url, 692, async (args, timeout, input) => {
  assert.equal(args[args.indexOf('--timeout-seconds') + 1], '692');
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
assert.deepEqual(failedReadback, { status: 'failed', evidence: { providerTimeoutSeconds: 180,
  providerElapsedSeconds: 180, providerDeadlineReached: true, failureStage: 'install', failureCode: 'INSTALL_FAILED', resignStarted: true } });
assert.deepEqual((await readEdgeIos(serial, edge, async () => ({ ...failedTask, failure_stage: 'raw stage',
  failure_code: 'raw code', failure_message: 'raw message' }))).evidence,
{ providerTimeoutSeconds: 180, providerElapsedSeconds: 180, providerDeadlineReached: true });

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
  requestedSeconds = 180, leaseMs = 1_800_000 } = {}) {
  const trace = [];
  let current = preinstalled, clean, clock = now;
  const receipt = { cleanup: {} };
  const bdc = {
    async stage() {
      const ipa = path.join(root, 'staged.ipa');
      fs.copyFileSync(artifact, ipa);
      return { ipa, bundle, name: 'Fixture', version: '1.0', build: '1' };
    },
    async contains() { return current; },
    async app() { return { bundle, name: 'Fixture', version: '1.0', build: '1' }; },
    async uninstall() { trace.push('uninstall'); current = false; },
  };
  const io = { bdc, receipt, providerGeneration, phone: fn => fn(20_000), gate: async () => {},
    budget: () => 20_000, deadline: () => now + leaseMs, setCleanup: fn => { clean = fn; } };
  const { actions } = leaseActions(io, { root, serial, context: { project: 'fixture' }, taskDir: root,
    now: () => clock, assertRunning() {}, authorize() {}, guard() {},
    async pause(ms) { clock += ms + 50_000; },
    stop: { check() {}, mark() {}, recordInstall() { trace.push('journal'); }, recordEdgeTask() { trace.push('task-id'); } },
    async submitEdge(_, __, seconds) {
      assert.equal(seconds, requestedSeconds);
      trace.push('submit'); if (loseSubmit) throw Error('lost submit'); return taskId;
    },
    async readEdge(_, row) {
      assert.equal(row.taskId, taskId);
      trace.push('status');
      if (status === 'succeeded' && clock - now < succeedAfter) return { status: 'install', evidence: {} };
      if (status === 'succeeded') current = !trace.includes('uninstall');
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
  fs.writeFileSync(urlReceipt, JSON.stringify({ ...proof, bytes: 994_812_075 }));
  const shortLease = fixture({ requestedSeconds: 692, leaseMs: 900_000 });
  await assert.rejects(shortLease.actions.install(opts), /not enough verified lease time/);
  assert.deepEqual(shortLease.trace, []);
  const large = fixture({ requestedSeconds: 692, succeedAfter: 236_000 });
  const { install } = await large.actions.install(opts);
  assert(install.verified);
  assert.equal(install.edgeEvidence.pollBudgetMs, 732_000);
  assert(install.edgeEvidence.observedPhaseAtMs.succeeded > 220_000);
  await large.cleanup();
  assert.equal(large.receipt.cleanup.apps, 'verified');
  assert.equal(large.trace.filter(event => event === 'submit').length, 1);
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log('Dora official transport fixtures passed');
