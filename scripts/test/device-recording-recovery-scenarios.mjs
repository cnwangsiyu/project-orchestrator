import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { durableRecordingJson, pendingRecordingReceipt, recordingDirectory, recordingJournal, recoverRecordings, validateRecordingOutput } from '../res/device-recording-recovery.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'record-recovery-'));
fs.mkdirSync(path.join(root, 'locks'));
const dir = recordingDirectory(root), journal = recordingJournal(root, 's21');
const lease = { generation: 'fixture-generation' };
const deviceFile = () => '/sdcard/res-screenrecord-' + randomUUID() + '.mp4';
let inventory = [], removal = true, calls = [];
const device = { recordingLeftovers: async () => inventory, removeRecording: async file => { calls.push(file); return removal; } };
const recover = () => recoverRecordings({ device, deviceId: 's21', journal, taskDir: dir.path, card: 'C-record', project: 'fixture' });
const pending = (name, extra = {}) => {
  const file = path.join(dir.path, name + '.mp4.receipt.json');
  const receipt = pendingRecordingReceipt({ device: 's21', deviceFile: deviceFile(), requestedSeconds: 1, card: 'C-record', project: 'fixture', ...extra });
  const receiptIdentity = durableRecordingJson(file, receipt);
  const entry = journal.add(receipt, file, dir, receiptIdentity, lease);
  return { file, receipt, entry };
};
try {
  const active = pending('active'); inventory = [active.receipt.deviceFile];
  assert.deepEqual((await recover()).activeRecordingsSkipped, inventory);
  assert.deepEqual(calls, [], 'recovery removed a current recorder');
  journal.remove(active.entry);
  fs.unlinkSync(active.file);

  const stale = pending('stale');
  journal.update(stale.entry, { ownerPid: 2147483647, deadline: 0 });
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

  // Final receipt committed before SIGKILL, journal removal not yet committed:
  // preserve the completed recording while retiring its stale journal entry.
  const complete = pending('complete'); journal.update(complete.entry, { ownerPid: 2147483647 });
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
  assert.ok((await recover()).resolvedReceipts.includes(localFile));
  assert.equal(JSON.parse(fs.readFileSync(localFile)).deviceFileRemoved, true);

  inventory = ['/sdcard/res-screenrecord-not-a-uuid.mp4']; calls = [];
  await assert.rejects(recover(), /inventory/); assert.deepEqual(calls, []);
  inventory = [deviceFile()]; removal = false;
  await assert.rejects(recover(), /removal could not be verified/);
  removal = true; inventory = [];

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
