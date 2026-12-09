import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { processIdentity, processIdentityActive, sameProcessIdentity } from '../lib/process-identity.mjs';
import { durableRecordingJson, pendingRecordingReceipt, recordingDirectory, recordingJournal, recoverRecordings, validateRecordingOutput } from '../res/device-recording-recovery.mjs';
import { recordAndroidScreen } from '../res/device-screenrecord.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'record-recovery-'));
fs.mkdirSync(path.join(root, 'locks'));
const dir = recordingDirectory(root), journal = recordingJournal(root, 's21');
const lease = { generation: 'fixture-generation' };
const deviceFile = () => '/sdcard/res-screenrecord-' + randomUUID() + '.mp4';
let inventory = [], removal = true, calls = [];
const device = { recordingLeftovers: async () => inventory, removeRecording: async file => { calls.push(file); return removal; } };
const recover = () => recoverRecordings({ device, deviceId: 's21', journal, taskDir: dir.path, card: 'C-record', project: 'fixture' });
const pending = (name, directory = dir) => {
  const file = path.join(directory.path, name + '.mp4.receipt.json');
  const receipt = pendingRecordingReceipt({ device: 's21', deviceFile: deviceFile(), requestedSeconds: 1, card: 'C-record', project: 'fixture' });
  const receiptIdentity = durableRecordingJson(file, receipt);
  const entry = journal.add(receipt, file, directory, receiptIdentity, lease);
  return { file, receipt, entry };
};
try {
  const active = pending('active'); inventory = [active.receipt.deviceFile];
  assert.deepEqual((await recover()).activeRecordingsSkipped, inventory);
  assert.deepEqual(calls, [], 'recovery removed a current recorder');

  const owner = active.entry.value.owner;
  const timeoutPs = () => { throw Object.assign(Error('fixture ps timeout'), { code: 'ETIMEDOUT' }); };
  const originalExec = childProcess.execFileSync, psCalls = [];
  childProcess.execFileSync = (...args) => { psCalls.push(args); return timeoutPs(); };
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await recover()).activeRecordingsSkipped, inventory);
    assert.equal(psCalls.length, 1);
    const [[exe, args, options]] = psCalls;
    assert.equal(exe, '/bin/ps'); assert.deepEqual(args.slice(0, 2), ['-p', String(owner.pid)]);
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'ignore']);
    assert.equal(options.timeout, 1000);
    assert.deepEqual(calls, [], 'ps timeout must not tear down an active recording');
  } finally {
    childProcess.execFileSync = originalExec;
    syncBuiltinESMExports();
  }
  const killWith = code => (pid, signal) => {
    assert.equal(pid, owner.pid); assert.equal(signal, 0);
    throw Object.assign(Error('fixture kill probe'), { code });
  };
  assert.equal(processIdentityActive(owner, { exec: timeoutPs, kill: killWith('EPERM') }), true);
  assert.equal(processIdentityActive(owner, { exec: timeoutPs, kill: killWith('ESRCH') }), false);
  assert.equal(sameProcessIdentity(owner, pid => processIdentity(pid, { exec: timeoutPs })), false);
  assert.equal(processIdentityActive(owner, { exec: () => `Z ${owner.started} ${owner.name}` }), false);
  journal.remove(active.entry);
  fs.unlinkSync(active.file);

  const invalid = pending('invalid');
  for (const mode of [0o644, 0o600]) {
    fs.chmodSync(invalid.entry.file, mode);
    if (mode === 0o600) fs.writeFileSync(invalid.entry.file, '{ invalid json');
    await assert.rejects(recover(), failure => failure.kind === 'RECORDING_RECOVERY_UNVERIFIED'
      && failure.message === 'invalid recording journal file: ' + invalid.entry.file);
  }
  journal.remove(invalid.entry);
  fs.unlinkSync(invalid.file);

  const stale = pending('stale');
  // The PID still exists, but it belongs to a different process lifetime.
  assert.equal(stale.entry.value.owner.pid, process.pid);
  journal.update(stale.entry, { owner: { ...stale.entry.value.owner, started: 'different start time' } });
  const stage = fs.mkdtempSync(path.join(dir.path, '.res-screenrecord-'));
  const stageFile = path.join(stage, 'capture.mp4'); fs.writeFileSync(stageFile, 'old test output', { mode: 0o600 });
  const out = path.join(dir.path, 'old-output.mp4'); fs.linkSync(stageFile, out);
  journal.update(stale.entry, { outputPath: out, publishedIdentity: fs.statSync(out), stagedDirectory: recordingDirectory(stage), stagedFileIdentity: fs.statSync(stageFile) });
  inventory = [stale.receipt.deviceFile];
  const recovered = await recover();
  assert.equal(recovered.removed[0].removed, true);
  assert.equal(JSON.parse(fs.readFileSync(stale.file)).status, 'RECOVERED');
  assert.ok(!fs.existsSync(out) && !fs.existsSync(stage));
  assert.equal(journal.entries().length, 0);

  const deleted = pending('deleted');
  const deletedOut = path.join(dir.path, 'deleted.mp4'); fs.writeFileSync(deletedOut, 'unreceipted output');
  journal.update(deleted.entry, { status: 'PENDING_CLEANUP', outputPath: deletedOut, publishedIdentity: fs.statSync(deletedOut) });
  fs.unlinkSync(deleted.file); inventory = [];
  const unlink = fs.unlinkSync;
  fs.unlinkSync = file => {
    if (file === deletedOut) throw Object.assign(Error('fixture unlink denied'), { code: 'EACCES' });
    return unlink(file);
  };
  try {
    await assert.rejects(recover(), failure => failure.kind === 'RECORDING_RECOVERY_UNVERIFIED'
      && failure.message.includes(deleted.entry.file) && failure.message.includes('fixture unlink denied'));
  } finally { fs.unlinkSync = unlink; }
  assert.ok(fs.existsSync(deletedOut) && fs.existsSync(deleted.entry.file));
  assert.deepEqual((await recover()).missingArtifacts, [{ deviceFile: deleted.receipt.deviceFile, receiptPath: deleted.file, receiptMissing: true }]);
  assert.ok(!fs.existsSync(deletedOut) && !fs.existsSync(deleted.entry.file));

  const oldTask = fs.mkdtempSync(path.join(dir.path, 'old-task-'));
  const gone = pending('gone', recordingDirectory(oldTask));
  const oldStage = fs.mkdtempSync(path.join(oldTask, '.res-screenrecord-'));
  const oldOutput = path.join(oldTask, 'gone.mp4'); fs.writeFileSync(oldOutput, 'old output');
  journal.update(gone.entry, { owner: { ...gone.entry.value.owner, started: 'different start time' }, outputPath: oldOutput,
    publishedIdentity: fs.statSync(oldOutput), stagedDirectory: recordingDirectory(oldStage) });
  fs.rmSync(oldTask, { recursive: true });
  const afterGone = await recover();
  assert.deepEqual(afterGone.removed, [{ deviceFile: gone.receipt.deviceFile, removed: true }]);
  assert.deepEqual(afterGone.missingArtifacts, [{ deviceFile: gone.receipt.deviceFile, receiptPath: gone.file, receiptMissing: true, stageMissing: true }]);
  assert.equal(journal.entries().length, 0);
  assert.deepEqual((await recover()).removed, []);

  // Final receipt committed before SIGKILL, journal removal not yet committed:
  // preserve the completed recording while retiring its stale journal entry.
  const complete = pending('complete'); journal.update(complete.entry, { owner: { ...complete.entry.value.owner, started: 'different start time' } });
  const completeOut = path.join(dir.path, 'completed.mp4'); fs.writeFileSync(completeOut, 'approved output');
  journal.update(complete.entry, { outputPath: completeOut, publishedIdentity: fs.statSync(completeOut) });
  durableRecordingJson(complete.file, { ...complete.receipt, status: 'PASS', retained: true, deviceFileRemoved: true }, complete.entry.value.receiptIdentity);
  inventory = []; await recover();
  assert.equal(fs.readFileSync(completeOut, 'utf8'), 'approved output');
  assert.equal(journal.entries().length, 0);

  // Crash before journal creation: the local PENDING receipt still resolves.
  const localFile = path.join(dir.path, 'local.mp4.receipt.json');
  const local = pendingRecordingReceipt({ device: 's21', deviceFile: deviceFile(), requestedSeconds: 1 });
  durableRecordingJson(localFile, local); inventory = [];
  const removeRecording = device.removeRecording;
  device.removeRecording = async () => { throw Error('fixture removal transport failed'); };
  try {
    await assert.rejects(recover(), failure => failure.kind === 'RECORDING_RECOVERY_UNVERIFIED'
      && failure.message.includes(local.deviceFile)
      && failure.details.recovery.removed[0].removed === 'UNVERIFIED');
    assert.equal(JSON.parse(fs.readFileSync(localFile)).status, 'PENDING');
  } finally { device.removeRecording = removeRecording; }
  assert.ok((await recover()).resolvedReceipts.includes(localFile));
  assert.equal(JSON.parse(fs.readFileSync(localFile)).deviceFileRemoved, true);

  inventory = ['/sdcard/res-screenrecord-not-a-uuid.mp4']; calls = [];
  await assert.rejects(recover(), /inventory/); assert.deepEqual(calls, []);
  inventory = [deviceFile()]; removal = false;
  await assert.rejects(recover(), /removal could not be verified/);
  removal = true; inventory = [];

  let starts = 0, finish;
  const captureDevice = { ...device, foreground: async () => true, screen: async () => ({}),
    screenrecord: (_file, _seconds, _lifetime, { onStdout }) => {
      starts++;
      onStdout(Buffer.from('START 42\nDONE 0\n'));
      return new Promise(resolve => { finish = () => { onStdout(Buffer.from('REMOVED\n')); resolve({ code: 0 }); }; });
    },
    recordingSize: async () => 20,
    pullRecording: async (_file, { outputFd }) => { fs.writeSync(outputFd, '\x00\x00\x00\x0cftypisom\x00\x00\x00\x08moov'); return { code: 0 }; },
    recordingControl: async (_file, suffix) => { if (suffix === 'finish') finish(); },
  };
  const capture = (out, withRecoveryLock = action => action()) => recordAndroidScreen({ device: captureDevice,
    bundle: 'test.fixture', seconds: 1, out, deviceId: 's21', root, taskDir: dir.path, lease: { ...lease, deadline: Date.now() + 120000 },
    card: 'C-record', project: 'fixture', withRecoveryLock, checkLease() {}, checkAppRunning() {}, screenIssue() {},
    fail: (kind, message, details) => { throw Object.assign(Error(message), { kind, details }); },
  });
  const cancelled = path.join(dir.path, 'cancelled.mp4');
  await assert.rejects(capture(cancelled, async action => {
    await action(); // The pending receipt exists, but the native recorder has not started.
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('fixture signal was not delivered')), 2000);
      process.once('SIGINT', () => { clearTimeout(timeout); resolve(); });
      process.kill(process.pid, 'SIGINT');
    });
  }), failure => failure.kind === 'CANCELLED');
  assert.equal(starts, 0);
  assert.equal(JSON.parse(fs.readFileSync(cancelled + '.receipt.json')).status, 'CANCELLED');
  assert.equal(journal.entries().length, 0);

  const keptOut = path.join(dir.path, 'journal-warning.mp4');
  let keptResult;
  fs.unlinkSync = file => {
    if (path.dirname(file) === path.join(root, 'locks', 'screenrecord-pending')) {
      throw Object.assign(Error('fixture journal unlink denied'), { code: 'EACCES' });
    }
    return unlink(file);
  };
  try { keptResult = await capture(keptOut); } finally { fs.unlinkSync = unlink; }
  const keptReceipt = JSON.parse(fs.readFileSync(keptResult.receipt));
  assert.equal(keptResult.status, 'PASS');
  assert.equal(keptResult.retained, true);
  assert.equal(keptReceipt.status, keptResult.status);
  assert.equal(keptReceipt.retained, keptResult.retained);
  assert.ok(fs.existsSync(keptOut));
  const [leftoverJournal] = journal.entries();
  assert.equal(keptResult.journalWarning.kind, 'RECORDING_JOURNAL_CLEANUP_UNVERIFIED');
  assert.equal(keptResult.journalWarning.path, leftoverJournal.file);
  journal.update(leftoverJournal, { owner: { ...leftoverJournal.value.owner, started: 'different start time' } });
  assert.ok(leftoverJournal.value.stagedDirectory && !fs.existsSync(leftoverJournal.value.stagedDirectory.path));
  assert.deepEqual((await recover()).missingArtifacts, []);
  assert.ok(fs.existsSync(keptOut));
  assert.equal(journal.entries().length, 0);

  const sub = path.join(dir.path, 'output'); fs.mkdirSync(sub);
  const original = recordingDirectory(sub), dest = path.join(sub, 'new.mp4');
  validateRecordingOutput(dest, dir.path, original);
  fs.renameSync(sub, sub + '-old'); fs.mkdirSync(sub);
  assert.throws(() => validateRecordingOutput(dest, dir.path, original), /changed/);
  fs.rmdirSync(sub); fs.symlinkSync(sub + '-old', sub);
  assert.throws(() => validateRecordingOutput(dest, dir.path, original), /symlink/);
  assert.throws(() => validateRecordingOutput(path.join(path.dirname(dir.path), 'escape.mp4'), dir.path, recordingDirectory(path.dirname(dir.path))), /task directory/);
  console.log('device recording recovery scenarios passed');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
