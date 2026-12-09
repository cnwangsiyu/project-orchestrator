import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

await withDeviceFixture(async ({ dir, env, context, res, setupAndroidAccount, addCard, androidScopes,
  digest, update, read, calls, command, pass, blocked, lease, short, project, register, readOnlyUrl, appendCards, card: cardRow }) => {
  const { accountCard, androidAccount, androidScopes: scopes } = setupAndroidAccount();
  const pinned = { ...scopes, testApkSha256: digest(), deviceTestScreenRecord: true };
  const card = 'C-screenrecord';
  addCard(card, pinned);
  addCard('C-record-denied', pinned, { approved: false });
  appendCards(cardRow('C-record-wrong-project', 'asked', 'other-project', pinned), cardRow('C-record-wrong-project', 'answered', 'other-project'));
  let count = 0;
  const next = () => path.join(dir, `record-${++count}.mp4`);
  const args = (out = next(), approval = card, sec = '1') => [...androidAccount, '--approved-card', approval, '--seconds', sec, '--out', out];
  const recordCalls = () => calls().filter(row => row.args.some(arg => arg.includes("'res-screenrecord'")));
  const refuse = (kind, approval = card, sec = '1') => {
    const before = recordCalls().length;
    const out = next();
    const got = blocked(kind, 'screenrecord', 's21', ...args(out, approval, sec));
    assert.equal(recordCalls().length, before);
    assert.ok(!fs.existsSync(out));
    return got;
  };
  refuse('PROTECTED_APP', accountCard); // Existing screenshot approval grants no recording scope.
  refuse('PROTECTED_APP', 'C-record-denied');
  refuse('PROTECTED_APP', 'C-record-wrong-project');
  addCard('C-no-pin', { ...scopes, deviceTestScreenRecord: true });
  refuse('PROTECTED_APP', 'C-no-pin');
  addCard('C-wrong-device', { ...pinned, devices: ['iphone11'] });
  refuse('PROTECTED_APP', 'C-wrong-device');
  addCard('C-wrong-package', { ...pinned, deviceTestPackage: 'com.example.other' });
  refuse('PROTECTED_APP', 'C-wrong-package');
  refuse('PROTECTED_APP', 'C-fixture-other');
  addCard('C-wrong-sha', { ...pinned, testApkSha256: 'a'.repeat(64) });
  refuse('PROTECTED_APP', 'C-wrong-sha');
  addCard('C-cap', { ...pinned, deviceTestScreenRecordMaxSeconds: 1 });
  refuse('PROTECTED_APP', 'C-cap', '2');
  addCard('C-invalid-cap', { ...pinned, deviceTestScreenRecordMaxSeconds: 181 });
  refuse('PROTECTED_APP', 'C-invalid-cap');
  for (const sec of ['0', '181', '1.5', '-1']) refuse('USAGE', card, sec);
  blocked('PROTECTED_APP', 'screenrecord', 's21', ...androidAccount, '--seconds', '1', '--out', next());
  lease('iphone8');
  blocked('DEVICE_UNSUPPORTED', 'screenrecord', 'iphone8', ...args());
  blocked('DEVICE_UNSUPPORTED', 'screenrecord', 'dora-android', ...args());
  const outside = path.join(os.tmpdir(), `outside-${path.basename(dir)}.mp4`);
  blocked('EVIDENCE_PATH', 'screenrecord', 's21', ...args(outside));
  const existing = next(); fs.writeFileSync(existing, 'keep me');
  blocked('EVIDENCE_PATH', 'screenrecord', 's21', ...args(existing));
  assert.equal(fs.readFileSync(existing, 'utf8'), 'keep me');
  const symlink = next(); fs.symlinkSync(existing, symlink);
  blocked('EVIDENCE_PATH', 'screenrecord', 's21', ...args(symlink));
  register('s21', 'other-project', '2.0/2');
  refuse('WRONG_OWNER'); register('s21', project, '2.0/2');
  update({ splitApk: true }); refuse('PROTECTED_APP'); update({ splitApk: false });
  const beforeScreen = calls().length;
  update({ awake: false }); refuse('SCREEN_OFF');
  update({ awake: true, locked: true, androidSecure: true }); refuse('SCREEN_LOCKED_SECURE');
  update({ androidSecure: false }); refuse('SCREEN_LOCKED');
  update({ locked: false, background: true }); refuse('FOREGROUND_MISMATCH');
  update({ background: false, androidPID: 0 }); refuse('APP_NOT_RUNNING'); update({ androidPID: 330 });
  assert.ok(!calls().slice(beforeScreen).some(row => row.args.some(arg => /'input'|'wm'/.test(arg))));
  const out = next();
  const orphan = '/sdcard/res-screenrecord-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.mp4';
  fs.writeFileSync(path.join(dir, path.basename(orphan)), 'old capture');
  const unrelated = path.join(dir, 'res-screenrecord-not-a-uuid.mp4'); fs.writeFileSync(unrelated, 'keep');
  const happy = pass('screenrecord', 's21', '--bundle', env.FIXTURE_BUNDLE, '--approved-card', card, '--seconds', '1', '--out', out);
  assert.equal(happy.status, 'PASS');
  assert.equal(happy.deviceFileRemoved, true);
  assert.ok(happy.recovery.removed.some(row => row.deviceFile === orphan && row.removed === true));
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
  assert.equal(happy.foregroundLost, false);
  assert.equal(happy.retained, true);
  assert.equal(happy.size, fs.statSync(out).size);
  assert.equal(happy.sha256, createHash('sha256').update(fs.readFileSync(out)).digest('hex'));
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  assert.equal(fs.statSync(happy.receipt).mode & 0o777, 0o600);
  assert.deepEqual(happy.foregroundChecks.map(row => row.phase).filter(phase => phase !== 'periodic'), ['start', 'end']);
  assert.ok(!fs.existsSync(path.join(dir, path.basename(happy.deviceFile))));
  assert.match(recordCalls().at(-1).args[3], /screenrecord --time-limit/);
  assert.ok(!recordCalls().at(-1).args[3].includes('--audio'));
  fs.writeFileSync(path.join(dir, path.basename(orphan)), 'old capture');
  update({ recordRecoveryFailure: true });
  const failedRecovery = JSON.parse(refuse('RECORDING_RECOVERY_UNVERIFIED').stdout).details;
  assert.equal(failedRecovery.recovery.removed[0].removed, false);
  update({ recordRecoveryFailure: false });
  for (const [fields, status] of [
    [{ recordExitCode: 1 }, 'RECORDING_FAILED'], [{ recordPullFailure: true }, 'RECORDING_PULL_FAILED'],
    [{ recordNoFile: true }, 'RECORDING_PULL_FAILED'],
    [{ recordCleanupFailure: true }, 'RECORDING_CLEANUP_UNVERIFIED'],
    [{ recordOversize: true }, 'OUTPUT_LIMIT'],
    [{ recordBackgroundAtEnd: true }, 'FOREGROUND_MISMATCH'],
  ]) {
    update({ ...fields });
    const file = next();
    const failure = JSON.parse(blocked(status, 'screenrecord', 's21', ...args(file)).stdout).details;
    assert.equal(fs.existsSync(file), false);
    assert.equal(failure.deviceFileRemoved, !(fields.recordCleanupFailure || fields.recordPullFailure || fields.recordOversize));
    if (failure.needsPull) assert.ok(fs.existsSync(path.join(dir, path.basename(failure.deviceFile))));
    if (fields.recordBackgroundAtEnd) assert.equal(failure.foregroundLost, true);
    update(Object.fromEntries(Object.keys(fields).map(key => [key, false]))); update({ recordExitCode: 0, background: false });
  }
  for (const classification of ['empty', 'no-ftyp', 'not-finalized', 'truncated']) {
    update({ recordEmpty: classification === 'empty', recordFormat: classification });
    const file = next();
    const result = JSON.parse(blocked('RECORDING_FORMAT', 'screenrecord', 's21', ...args(file)).stdout).details;
    assert.ok(!fs.existsSync(file));
    assert.equal(result.pullAttempts.length, 2);
    assert.equal(result.recordingExitCode, 0);
    assert.deepEqual(result.raw, { path: file + '.raw', size: fs.statSync(file + '.raw').size, classification });
    assert.equal(fs.statSync(file + '.raw').mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(file + '.receipt.json')).raw, result.raw);
    assert.equal(result.deviceFileRemoved, true);
    if (classification === 'not-finalized') assert.match(result.message, /ftyp but no moov.*not finalized/);
  }
  update({ recordFormat: null, recordEmpty: false, recordFirstPullShort: true, recordHoldMs: 100, recordSizeSequence: [8, 16, 32, 32] });
  const retryRun = command('screenrecord', 's21', ...args(next(), card, '120'));
  const retried = JSON.parse(retryRun.stdout);
  assert.equal(retryRun.status, 0, JSON.stringify({ status: retried.status, attempts: retried.details?.pullAttempts,
    exit: retried.details?.recordingExitCode, cleanup: retried.details?.deviceFileRemoved }));
  assert.equal(retried.recordingExitCode, 0);
  assert.equal(retried.pullAttempts[0].deviceSize, 32, 'wait for the first pair of equal sizes before pulling');
  assert.deepEqual(retried.pullAttempts.map(p => p.classification), ['truncated', 'mp4']);
  assert.ok(retried.recovery.preservedDeviceFiles?.length >= 1);
  update({ recordHoldMs: undefined });
  addCard('C-keep', { ...pinned, deviceTestScreenRecordKeepOnForegroundLost: true });
  update({ recordBackgroundAtEnd: true });
  const keptFile = next();
  const kept = JSON.parse(blocked('FOREGROUND_MISMATCH', 'screenrecord', 's21', ...args(keptFile, 'C-keep')).stdout).details;
  assert.equal(kept.foregroundLost, true); assert.equal(kept.retained, true); assert.ok(fs.existsSync(keptFile));
  update({ background: false, recordCleanupFailure: true });
  const unsafeKeepFile = next();
  const unsafeKeep = JSON.parse(blocked('RECORDING_CLEANUP_UNVERIFIED', 'screenrecord', 's21', ...args(unsafeKeepFile, 'C-keep')).stdout).details;
  assert.equal(unsafeKeep.foregroundLost, true); assert.equal(unsafeKeep.retained, false); assert.ok(!fs.existsSync(unsafeKeepFile));
  update({ recordCleanupFailure: false });
  update({ recordBackgroundAtEnd: false, background: false });

  const live = new Set();
  const run = (...argv) => {
    const child = spawn(res, ['device', ...argv.slice(0, 2), ...context, ...argv.slice(2)], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    live.add(child);
    child.finished = new Promise((resolve, reject) => {
      let stdout = '', stderr = '';
      child.stdout.on('data', bytes => { stdout += bytes; }); child.stderr.on('data', bytes => { stderr += bytes; });
      child.on('error', reject); child.on('close', status => { live.delete(child); resolve({ status, stdout, stderr }); });
    });
    return child;
  };
  const waitStart = async (file, child) => {
    // This bounds fixture startup only; cancellation and readback keep their own gates.
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(file)) {
      if (child.exitCode !== null || child.signalCode !== null) assert.fail('recorder exited before start: ' + JSON.stringify(await child.finished));
      assert.ok(Date.now() < deadline, `recorder did not start: ${path.basename(file)}`);
      await delay(50);
    }
  };
  try {
    const startFile = path.join(dir, 'record-start');
    update({ recordStartFile: startFile, recordHold: true });
    const concurrentFile = next();
    const active = run('screenrecord', 's21', ...args(concurrentFile, card, '30'));
    await waitStart(startFile, active);
    const pending = JSON.parse(fs.readFileSync(concurrentFile + '.receipt.json'));
    assert.equal(pending.status, 'PENDING');
    assert.equal(pending.device, 's21');
    assert.equal(pending.deviceFile, fs.readFileSync(startFile, 'utf8'));
    assert.equal(fs.statSync(concurrentFile + '.receipt.json').mode & 0o777, 0o600);
    const metadataFile = path.join(dir, 'locks', '.device-kit-endpoint-s21.lock');
    let metadata;
    for (let i = 0; i < 100 && !metadata; i++) {
      try { metadata = JSON.parse(fs.readFileSync(metadataFile)); } catch { await delay(25); }
    }
    assert.ok(metadata.holders.some(row => row.action === 'screenrecord' && row.mode === 'passive'));
    assert.equal(pass('screenshot', 's21', ...androidAccount, '--approved-card', card, '--out', path.join(dir, 'during.png')).foreground, undefined);
    assert.equal(pass('open-url', 's21', ...androidAccount, '--approved-card', card, '--url', readOnlyUrl).foreground, true);
    assert.equal(pass('launch', 's21', ...androidAccount, '--approved-card', card).foreground, true);
    pass('logs', 's21', ...androidAccount, '--approved-card', card, '--seconds', '1', '--out', path.join(dir, 'during.log'));
    pass('keyevent', 's21', ...androidAccount, '--approved-card', card, '--key', 'HOME');
    const lost = await active.finished;
    assert.notEqual(lost.status, 0); const evidence = JSON.parse(lost.stdout).details;
    assert.equal(evidence.foregroundLost, true); assert.equal(evidence.deviceFileRemoved, true);
    // HOME can land between window and activity dumps. Unknown foreground is
    // also a required refusal; never require a coherent false during mutation.
    assert.ok(evidence.foregroundChecks.some(row => row.phase === 'periodic' && row.foreground !== true),
      JSON.stringify({ status: JSON.parse(lost.stdout).status, checks: evidence.foregroundChecks.map(({ phase, foreground, status }) => ({ phase, foreground, status })) }));
    assert.ok(!fs.existsSync(concurrentFile));

    // A stable foreground departure before the first periodic probe proves
    // the known-false path separately from HOME's inconsistent snapshots.
    const stableStart = path.join(dir, 'stable-loss-start');
    update({ recordStartFile: stableStart, background: false });
    const stableFile = next(), stable = run('screenrecord', 's21', ...args(stableFile, card, '10'));
    await waitStart(stableStart, stable);
    const transition = env.FIXTURE_STATE + '.transition';
    fs.writeFileSync(transition, JSON.stringify({ ...read(), background: true }));
    fs.renameSync(transition, env.FIXTURE_STATE);
    const stableLost = await stable.finished;
    assert.equal(JSON.parse(stableLost.stdout).status, 'FOREGROUND_MISMATCH');
    const stableEvidence = JSON.parse(stableLost.stdout).details;
    assert.equal(stableEvidence.foregroundLost, true);
    assert.equal(stableEvidence.deviceFileRemoved, true);
    assert.ok(stableEvidence.foregroundChecks.some(row => row.phase === 'periodic' && row.foreground === false));
    assert.ok(!fs.existsSync(stableFile));

    const cancelStart = path.join(dir, 'cancel-start');
    update({ recordStartFile: cancelStart, background: false });
    const cancelFile = next(), cancelled = run('screenrecord', 's21', ...args(cancelFile, card, '10'));
    await waitStart(cancelStart, cancelled);
    cancelled.kill('SIGINT'); await delay(50); cancelled.kill('SIGINT');
    const interrupted = await cancelled.finished;
    assert.notEqual(interrupted.status, 0); assert.equal(JSON.parse(interrupted.stdout).status, 'CANCELLED');
    assert.equal(JSON.parse(interrupted.stdout).details.deviceFileRemoved, true);
    assert.ok(!fs.existsSync(cancelFile));

    const fatalStart = path.join(dir, 'fatal-start');
    update({ recordStartFile: fatalStart, background: false });
    const fatalFile = next(), fatal = run('screenrecord', 's21', ...args(fatalFile, card, '10'));
    await waitStart(fatalStart, fatal);
    const fatalPending = JSON.parse(fs.readFileSync(fatalFile + '.receipt.json'));
    fatal.kill('SIGKILL'); await fatal.finished;
    assert.equal(JSON.parse(fs.readFileSync(fatalFile + '.receipt.json')).status, 'PENDING');
    update({ recordHold: false });
    const recovered = pass('screenrecord', 's21', ...args());
    assert.ok(recovered.recovery.removed.some(row => row.deviceFile === fatalPending.deviceFile && row.removed));
    assert.ok(recovered.recovery.resolvedReceipts.some(file => file.endsWith(path.basename(fatalFile) + '.receipt.json')));
    assert.equal(JSON.parse(fs.readFileSync(fatalFile + '.receipt.json')).status, 'RECOVERED');

    const receiptFailedFile = next(), missingReceipt = receiptFailedFile + '.receipt.json';
    update({ recordReceiptFailure: true, recordReceiptPath: missingReceipt });
    const receiptFailure = JSON.parse(blocked('RECORDING_RECEIPT_FAILED', 'screenrecord', 's21', ...args(receiptFailedFile)).stdout).details;
    assert.ok(!fs.existsSync(receiptFailedFile) && !fs.existsSync(missingReceipt));
    update({ recordReceiptFailure: false });
    const afterMissingReceipt = pass('screenrecord', 's21', ...args());
    assert.deepEqual(afterMissingReceipt.recovery.missingArtifacts, [{
      deviceFile: receiptFailure.deviceFile, receiptPath: receiptFailure.receipt, receiptMissing: true, stageMissing: true,
    }]);
    assert.ok(!fs.existsSync(missingReceipt));
    assert.ok(fs.readdirSync(path.join(dir, 'locks', 'screenrecord-pending')).every(name =>
      JSON.parse(fs.readFileSync(path.join(dir, 'locks', 'screenrecord-pending', name))).needsPull));
    update({ recordHold: true });

    const changedStart = path.join(dir, 'changed-start');
    update({ recordStartFile: changedStart });
    const changeFile = next(), changing = run('screenrecord', 's21', ...args(changeFile, card, '10'));
    await waitStart(changedStart, changing);
    lease('s21', { project: 'foreign-project', start: short() });
    const before = recordCalls().length;
    blocked('LEASE_REQUIRED', 'screenrecord', 's21', ...args());
    assert.equal(recordCalls().length, before);
    const changed = await changing.finished;
    assert.notEqual(changed.status, 0); assert.match(JSON.parse(changed.stdout).status, /^LEASE_/);
    assert.ok(!fs.existsSync(changeFile));
  } finally {
    for (const child of live) child.kill('SIGTERM');
    await Promise.allSettled([...live].map(child => child.finished));
  }
});
console.log('device-kit screenrecord scenarios passed');
