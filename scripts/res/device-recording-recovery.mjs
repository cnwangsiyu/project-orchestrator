import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { processIdentity, processIdentityActive } from '../lib/process-identity.mjs';

export const recordingUuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
export const recordingDevicePath = new RegExp('^/sdcard/res-screenrecord-' + recordingUuid + '\\.mp4$');
const schema = 'res-screenrecord-v1';
export const recordingCleanupSeconds = 90; // finalize, two stable-size probes/pulls and cleanup
const identity = stat => ({ dev: stat.dev, ino: stat.ino });
const same = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino;
const error = message => Object.assign(Error(message), { kind: 'RECORDING_RECOVERY_UNVERIFIED' });
const ifPresent = operation => {
  try { return operation(); }
  catch (caught) { if (caught.code !== 'ENOENT') throw caught; }
};
const syncDirectory = dir => {
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
};

export function recordingDirectory(dir) {
  const absolute = process.platform === 'darwin'
    ? path.resolve(dir).replace(/^\/(var|tmp)(?=\/|$)/, '/private/$1') : path.resolve(dir);
  // Reject symlinks at every component, including paths that resolve inside cwd.
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw error('recording directory contains a symlink');
  }
  const stat = fs.statSync(absolute);
  if (!stat.isDirectory()) throw error('recording directory is not a directory');
  return { path: absolute, ...identity(stat) };
}

export function validateRecordingOutput(out, taskDir, directory) {
  const root = recordingDirectory(taskDir), parent = recordingDirectory(path.dirname(out));
  const relative = path.relative(root.path, parent.path);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
    || !same(parent, directory)) throw error('recording output directory changed or left the task directory');
  if (fs.lstatSync(out, { throwIfNoEntry: false })) throw error('recording output already exists');
}

export function cleanupRecordingStage(directory, fileIdentity, parent) {
  if (!same(recordingDirectory(path.dirname(directory.path)), parent)) throw error('staging parent directory changed');
  if (!fs.lstatSync(directory.path, { throwIfNoEntry: false })) return false;
  if (!same(recordingDirectory(directory.path), directory)) throw error('staging directory changed');
  const file = path.join(directory.path, 'capture.mp4'), stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || !same(stat, fileIdentity)) throw error('staging file changed');
    ifPresent(() => fs.unlinkSync(file));
  }
  if (fs.readdirSync(directory.path).length) throw error('unexpected files in recording staging directory');
  fs.rmdirSync(directory.path);
  return true;
}

function readReceipt(file, directory) {
  if (!same(recordingDirectory(path.dirname(file)), directory) || !file.endsWith('.mp4.receipt.json')) throw error('pending receipt directory changed');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 128 * 1024) throw error('pending receipt is not a private kit file');
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (value.schema !== schema || !recordingDevicePath.test(value.deviceFile)) throw error('invalid pending recording receipt');
    return { value, identity: identity(stat) };
  } finally { fs.closeSync(fd); }
}

export function durableRecordingJson(file, value, expected) {
  const dir = path.dirname(file);
  if (!expected) {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } else {
    const current = fs.lstatSync(file);
    if (!current.isFile() || !same(current, expected)) throw error('pending receipt was replaced');
    const temp = path.join(dir, '.res-recording-receipt-' + randomUUID());
    try {
      durableRecordingJson(temp, value);
      if (!same(fs.lstatSync(file), expected)) throw error('pending receipt changed during finalization');
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  syncDirectory(dir);
  return identity(fs.lstatSync(file));
}

export function recordingJournal(root, deviceId) {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(deviceId)) throw error('invalid journal device');
  const directory = path.join(root, 'locks', 'screenrecord-pending');
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
  recordingDirectory(directory);
  const stat = fs.statSync(directory);
  if (stat.uid !== process.getuid() || stat.mode & 0o077) throw error('recording journal is not private');
  const pattern = new RegExp('^' + deviceId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-' + recordingUuid + '\\.json$');
  return {
    entries() {
      const names = fs.readdirSync(directory).filter(name => pattern.test(name));
      if (names.length > 64) throw error('too many pending recordings');
      return names.map(name => {
        const file = path.join(directory, name);
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 128 * 1024) throw error('invalid recording journal file: ' + file);
          const text = fs.readFileSync(fd, 'utf8');
          let value;
          try { value = JSON.parse(text); } catch { throw error('invalid recording journal file: ' + file); }
          if (value?.schema !== schema || value.device !== deviceId || !recordingDevicePath.test(value.deviceFile)) throw error('invalid recording journal scope: ' + file);
          return { file, value, identity: identity(stat) };
        } finally { fs.closeSync(fd); }
      });
    },
    add(receipt, receiptPath, receiptDirectory, receiptIdentity, lease) {
      const uuid = receipt.deviceFile.slice('/sdcard/res-screenrecord-'.length, -4);
      const file = path.join(directory, deviceId + '-' + uuid + '.json');
      const owner = processIdentity(process.pid);
      if (!owner) throw error('could not read recording journal owner process identity: ' + file);
      const value = { ...receipt, receiptPath, receiptDirectory, receiptIdentity, owner,
        leaseGeneration: lease.generation, deadline: Date.now() + (receipt.requestedSeconds + recordingCleanupSeconds) * 1000 };
      return { file, value, identity: durableRecordingJson(file, value) };
    },
    update(entry, receipt) {
      entry.value = { ...entry.value, ...receipt };
      entry.identity = durableRecordingJson(entry.file, entry.value, entry.identity);
    },
    remove(entry) {
      if (!same(fs.lstatSync(entry.file), entry.identity)) throw error('recording journal changed');
      fs.unlinkSync(entry.file); syncDirectory(directory);
    },
  };
}

export async function recoverRecordings({ device, deviceId, journal, taskDir, card, project }) {
  const entries = journal.entries();
  const active = entries.filter(({ value }) => value.status === 'PENDING' && processIdentityActive(value.owner));
  const activeFiles = new Set(active.map(({ value }) => value.deviceFile));
  let stale = entries.filter(entry => !active.includes(entry));
  const removed = [], receipts = [];
  const recovery = { removed, resolvedReceipts: receipts, missingArtifacts: [], activeRecordingsSkipped: [...activeFiles] };
  const verifyRemoval = async (deviceFile, label) => {
    const item = { deviceFile, removed: 'UNVERIFIED' }; removed.push(item);
    const failure = reason => Object.assign(error(`${label} removal ${reason}: ${deviceFile}`), { details: { recovery } });
    try { item.removed = await device.removeRecording(deviceFile); }
    catch { throw failure('failed'); }
    if (item.removed !== true) throw failure('could not be verified');
  };
  const files = await device.recordingLeftovers();
  if (!Array.isArray(files) || files.length > 64 || files.some(file => !recordingDevicePath.test(file))) throw error('unverified device recording inventory');
  const preserve = stale.filter(({ value }) => value.needsPull && files.includes(value.deviceFile));
  if (preserve.length) {
    recovery.preservedDeviceFiles = preserve.map(({ value }) => value.deviceFile);
    for (const file of recovery.preservedDeviceFiles) activeFiles.add(file);
    stale = stale.filter(entry => !preserve.includes(entry));
  }
  for (const deviceFile of new Set([...files, ...stale.map(({ value }) => value.deviceFile)])) {
    if (!activeFiles.has(deviceFile)) await verifyRemoval(deviceFile, 'leftover recording');
  }
  // A crash between caller-receipt creation and journal creation cannot start
  // the device recorder, but its local PENDING receipt still needs resolution.
  const local = fs.readdirSync(taskDir).filter(name => name.endsWith('.mp4.receipt.json'));
  if (local.length > 256) throw error('too many local recording receipts');
  for (const name of local) {
    const file = path.join(taskDir, name);
    const directory = recordingDirectory(taskDir);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 128 * 1024) continue;
    let read;
    try { read = readReceipt(file, directory); } catch { continue; }
    if (read.value.device !== deviceId || !(['PENDING', 'PENDING_CLEANUP'].includes(read.value.status) || read.value.pendingCleanup)
      || activeFiles.has(read.value.deviceFile) || stale.some(entry => entry.value.receiptPath === file)) continue;
    if (!removed.some(item => item.deviceFile === read.value.deviceFile)) {
      await verifyRemoval(read.value.deviceFile, 'local pending recording');
    }
    stale.push({ localOnly: true, value: { ...read.value, receiptPath: file, receiptDirectory: directory } });
  }
  for (const entry of stale) {
    const { receiptPath, receiptDirectory, deviceFile, outputPath, publishedIdentity, stagedDirectory, stagedFileIdentity } = entry.value;
    const missing = { deviceFile, receiptPath };
    try {
      const read = ifPresent(() => readReceipt(receiptPath, receiptDirectory));
      if (!read) missing.receiptMissing = true;
      else if (read.value.device !== deviceId || read.value.deviceFile !== deviceFile) throw error('pending receipt device mismatch');
      // Without a final receipt, the journal is not proof of an approved publication.
      const unfinished = !read || ['PENDING', 'PENDING_CLEANUP'].includes(read.value.status) || read.value.pendingCleanup
        || (entry.value.status === 'PENDING_CLEANUP' && read.value.status !== 'RECOVERED');
      if (unfinished && publishedIdentity && outputPath) {
        ifPresent(() => {
          if (!same(recordingDirectory(path.dirname(outputPath)), receiptDirectory)) throw error('pending recording output directory changed');
          const stat = fs.lstatSync(outputPath);
          if (!stat.isFile() || !same(stat, publishedIdentity)) throw error('pending recording output was replaced');
          fs.unlinkSync(outputPath);
        });
      }
      if (stagedDirectory) {
        const stageRemoved = ifPresent(() => cleanupRecordingStage(stagedDirectory, stagedFileIdentity, receiptDirectory));
        // A normal finish removes staging before writing the final receipt.
        if (unfinished && !stageRemoved) missing.stageMissing = true;
      }
      if (read && unfinished) {
        const finalized = ifPresent(() => durableRecordingJson(receiptPath, { ...read.value, status: 'RECOVERED', retained: false,
          pendingCleanup: false, deviceFileRemoved: true, recoveredAt: new Date().toISOString(), recoveredBy: { project, card } }, read.identity));
        if (finalized) receipts.push(receiptPath);
        else missing.receiptMissing = true;
      }
      if (missing.receiptMissing || missing.stageMissing) recovery.missingArtifacts.push(missing);
      if (!entry.localOnly) journal.remove(entry);
    } catch (caught) {
      throw Object.assign(error(`could not resolve recording recovery at ${entry.file ?? receiptPath}: ${caught.message}`), { details: { recovery } });
    }
  }
  return recovery;
}

export const pendingRecordingReceipt = receipt => ({ schema, ...receipt, status: 'PENDING' });
