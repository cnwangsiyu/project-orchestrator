import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { cleanupRecordingStage, durableRecordingJson, pendingRecordingReceipt, recordingCleanupSeconds, recordingDirectory, recordingJournal, recoverRecordings, validateRecordingOutput } from './device-recording-recovery.mjs';

export const recordingByteLimit = 200 * 1024 * 1024;

// The remote supervisor owns these three exact paths. A disconnected host
// cannot leave the recorder running indefinitely; the capture itself needs an ACK.
// PID birth-time readback prevents signalling a reused PID, even another recorder.
export const androidRecordingScript = `
file=$1; seconds=$2; lifetime=$3; pid=; birth=
case "$file" in /sdcard/res-screenrecord-????????-????-????-????-????????????.mp4) ;; *) exit 2 ;; esac
stop="\${file:?}.stop"; finish="\${file:?}.finish"
[ ! -e "$file" ] && [ ! -L "$file" ] && [ ! -e "$stop" ] && [ ! -L "$stop" ] && [ ! -e "$finish" ] && [ ! -L "$finish" ] || exit 2
own() {
  [ -n "$pid" ] && [ -n "$birth" ] && [ "$(awk '{print $22}' "/proc/$pid/stat" 2>/dev/null)" = "$birth" ]
}
signal_own() { own && kill "-$1" "\${pid:?}" 2>/dev/null || :; }
cleanup() {
  trap - EXIT
  trap '' HUP INT TERM PIPE
  signal_own KILL
  [ -z "$pid" ] || wait "$pid" 2>/dev/null || :
  # Only an explicit host acknowledgement permits deleting the capture. A
  # deadline/disconnect must not race a slow pull or erase its only copy.
  if [ -f "$finish" ] && [ ! -L "$finish" ] && [ "$(cat "$finish")" = finish ]; then rm -f -- "\${file:?}"; fi
  rm -f -- "\${stop:?}" "\${finish:?}"
  if [ ! -e "$file" ] && [ ! -e "$stop" ] && [ ! -e "$finish" ]; then
    printf 'REMOVED\\n' || :
  elif [ -f "$file" ]; then printf 'PRESENT\\n' || :; else printf 'REMOVE_FAILED\\n' || :; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
trap '' PIPE
umask 077
# Android ulimit -f counts 512-byte blocks: 195312 blocks is about 95 MiB.
ulimit -f 195312 || exit 1
start=$(date +%s); stop_at=$((start + seconds)); deadline=$((start + lifetime))
screenrecord --time-limit "$seconds" --bit-rate 4000000 "$file" >/dev/null 2>&1 &
pid=$!
birth=$(awk '{print $22}' "/proc/$pid/stat" 2>/dev/null)
printf 'START %s\\n' "$pid" || :
stopping=0
while own; do
  now=$(date +%s)
  if [ -e "$stop" ] || [ "$now" -ge "$stop_at" ]; then
    if [ "$stopping" -eq 0 ]; then signal_own INT; stopping=$now; fi
    if [ $((now - stopping)) -ge 10 ]; then signal_own KILL; fi
  fi
  sleep 1
done
wait "$pid"; result=$?
pid=
printf 'DONE %s\\n' "$result" || :
while [ "$(date +%s)" -lt "$deadline" ]; do
  # Redirection creates the marker before printf fills it. Wait for its value.
  if [ -f "$finish" ] && [ ! -L "$finish" ]; then case "$(cat "$finish")" in finish|keep) break ;; esac; fi
  sleep 1
done
`;

// Inspect only top-level ISO BMFF box headers; never load or log a frame.
export function recordingFormat(fd, expectedSize) {
  const size = fs.fstatSync(fd).size, header = Buffer.alloc(16);
  const result = classification => ({ size, classification });
  if (size !== expectedSize) return result('truncated');
  if (!size) return result('empty');
  let ftyp = false, moov = false;
  for (let offset = 0; offset < size;) {
    const n = fs.readSync(fd, header, 0, 16, offset);
    if (n < 8) return result(ftyp ? 'truncated' : 'no-ftyp');
    const type = header.toString('ascii', 4, 8);
    if (type === 'ftyp') ftyp = true;
    let length = header.readUInt32BE(0), minimum = 8;
    if (length === 1) { minimum = 16; length = n < 16 ? NaN : Number(header.readBigUInt64BE(8)); }
    else if (length === 0) length = size - offset;
    if (!Number.isSafeInteger(length) || length < minimum || length > size - offset) return result(ftyp ? 'truncated' : 'no-ftyp');
    if (type === 'moov') moov = true;
    offset += length;
  }
  return result(!ftyp ? 'no-ftyp' : !moov ? 'not-finalized' : 'mp4');
}

async function stableRecordingSize(device, file) {
  let prior = await device.recordingSize(file);
  for (let i = 0; i < 5; i++) {
    await delay(350);
    const size = await device.recordingSize(file);
    if (size !== null && size === prior) return size;
    prior = size;
  }
  return null;
}

// The second pull goes to an unlinked private descriptor: a failed retry can
// never truncate the first sample. Copy back only the selected retry result.
function selectRecording(source, destination) {
  const bytes = Buffer.alloc(256 * 1024);
  fs.ftruncateSync(destination, 0);
  for (let at = 0, n; (n = fs.readSync(source, bytes, 0, bytes.length, at)); at += n) {
    for (let i = 0; i < n;) i += fs.writeSync(destination, bytes, i, n - i, at + i);
  }
}

export async function recordAndroidScreen({ device, bundle, seconds, out, card, installedSha256, lease,
  checkLease, keepOnForegroundLost, fail, writeNew, screenIssue, deviceId, root, project, task,
  withRecoveryLock, checkAppRunning, taskDir = process.cwd() }) {
  const deviceFile = '/sdcard/res-screenrecord-' + randomUUID() + '.mp4';
  const receiptPath = out + '.receipt.json';
  const receipt = { schema: 'res-screenrecord-v1', device: deviceId, project, task, bundle, card, installedSha256, outputPath: out, requestedSeconds: seconds, bitRate: 4000000,
    audio: false, byteLimit: recordingByteLimit, deviceFile, foregroundLost: false,
    foregroundChecks: [], recordingExitCode: 'UNVERIFIED', deviceFileRemoved: 'UNVERIFIED', retained: false };
  let staging, fd, retainedIdentity, recording, result, closed = false, done = false, started = false, recordingError, issue;
  let journal, pending, receiptIdentity, directory, stageIdentity, stageFileIdentity, needsPull = false;
  let protocol = '', protocolBytes = 0;
  const observe = async phase => {
    checkLease();
    const sample = { phase, at: new Date().toISOString(), foreground: 'UNVERIFIED', screen: 'UNVERIFIED' };
    receipt.foregroundChecks.push(sample);
    try {
      sample.foreground = await device.foreground(bundle, { wait: false });
      sample.screen = await device.screen({ keyguardDetails: true });
      const screenFailure = screenIssue(sample.screen);
      if (sample.foreground !== true || screenFailure) {
        if (started && sample.foreground !== true) receipt.foregroundLost = true;
        fail(screenFailure?.kind ?? 'FOREGROUND_MISMATCH', screenFailure?.message ?? 'approved app left the foreground');
      }
    } catch (error) {
      sample.status = error.kind ?? 'FAILED';
      if (started && sample.foreground !== true) receipt.foregroundLost = true;
      throw error;
    }
  };
  const control = async suffix => {
    for (let attempt = 0; ; attempt++) {
      try { return await device.recordingControl(deviceFile, suffix); }
      catch (error) { if (error.kind !== 'CANCELLED' || attempt === 2) throw error; }
    }
  };
  const cancel = signal => { issue ??= Object.assign(Error(`device step interrupted by ${signal}`), { kind: 'CANCELLED' }); };
  const interrupt = () => cancel('SIGINT'), terminate = () => cancel('SIGTERM');
  process.on('SIGINT', interrupt); process.on('SIGTERM', terminate);
  const discard = () => {
    if (!receipt.retained) return;
    // Never follow a replaced parent or remove someone else's replacement file.
    const parent = recordingDirectory(path.dirname(out));
    if (parent.dev !== directory.dev || parent.ino !== directory.ino) throw Error('published recording directory changed');
    const current = fs.lstatSync(out, { throwIfNoEntry: false });
    if (current?.ino === retainedIdentity.ino && current.dev === retainedIdentity.dev) fs.unlinkSync(out);
    receipt.retained = false; delete receipt.out;
  };
  try {
    if (Date.now() + (seconds + recordingCleanupSeconds) * 1000 >= lease.deadline) fail('LEASE_EXPIRED', 'lease must cover recording and finalization, pull and cleanup');
    await withRecoveryLock(async () => {
      journal = recordingJournal(root, deviceId);
      receipt.recovery = await recoverRecordings({ device, deviceId, journal, taskDir, card, project });
      await checkAppRunning();
      await observe('start');
      if (issue) throw issue;
      if (Date.now() + (seconds + recordingCleanupSeconds) * 1000 >= lease.deadline) fail('LEASE_EXPIRED', 'lease must cover recording and cleanup after recovery');
      directory = recordingDirectory(path.dirname(out));
      validateRecordingOutput(out, taskDir, directory);
      receiptIdentity = durableRecordingJson(receiptPath, pendingRecordingReceipt(receipt));
      pending = journal.add(pendingRecordingReceipt(receipt), receiptPath, directory, receiptIdentity, lease);
    });
    if (issue) throw issue;
    staging = fs.mkdtempSync(path.join(path.dirname(out), '.res-screenrecord-'));
    fs.chmodSync(staging, 0o700);
    stageIdentity = recordingDirectory(staging);
    const stagedFile = path.join(staging, 'capture.mp4');
    fd = fs.openSync(stagedFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
    stageFileIdentity = fs.fstatSync(fd);
    journal.update(pending, { stagedDirectory: stageIdentity, stagedFileIdentity: stageFileIdentity });
    if (issue) throw issue;
    receipt.startedAt = new Date().toISOString();
    started = true;
    needsPull = true;
    recording = device.screenrecord(deviceFile, seconds, seconds + recordingCleanupSeconds - 5, {
      timeout: (seconds + recordingCleanupSeconds) * 1000,
      onCancel: signal => {
        issue ??= Object.assign(Error(`device step interrupted by ${signal}`), { kind: 'CANCELLED' });
        return true; // Keep the native connection for PID stop and cleanup readback.
      },
      onStdout: bytes => {
        protocolBytes += bytes.length;
        if (protocolBytes > 4096) return;
        protocol += bytes.toString();
        const pid = /^START ([1-9][0-9]*)$/m.exec(protocol)?.[1];
        if (pid) receipt.pid = Number(pid);
        const exit = /^DONE ([0-9]+)$/m.exec(protocol)?.[1];
        if (exit !== undefined) { done = true; receipt.recordingExitCode = Number(exit); }
        if (/^REMOVED$/m.test(protocol)) receipt.deviceFileRemoved = true;
        if (/^(?:PRESENT|REMOVE_FAILED)$/m.test(protocol)) receipt.deviceFileRemoved = false;
      },
    }).then(value => { result = value; closed = true; }, error => { recordingError = error; closed = true; });
    while (!done && !closed) {
      await delay(1000);
      if (done || closed) break;
      if (issue) { await control('stop'); break; }
      try { await observe('periodic'); }
      catch (error) { issue ??= error; await control('stop'); break; }
    }
    while (!done && !closed) await delay(100);
    receipt.endedAt = new Date().toISOString();
    receipt.durationSeconds = (Date.parse(receipt.endedAt) - Date.parse(receipt.startedAt)) / 1000;
    if (done && !closed) {
      try { await observe('end'); } catch (error) { issue ??= error; }
      // Signals and unapproved foreground loss must not publish incidental UI.
      const canRetain = () => !issue || receipt.foregroundLost && keepOnForegroundLost && issue.kind === 'FOREGROUND_MISMATCH';
      needsPull = canRetain();
      journal.update(pending, { needsPull });
      receipt.pullAttempts = [];
      let format;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const probe = { attempt };
        receipt.pullAttempts.push(probe);
        let expected;
        try { expected = await stableRecordingSize(device, deviceFile); }
        catch (error) {
          if (/^(LEASE|CANCELLED)/.test(error.kind)) throw error;
          probe.status = 'size-unverified'; continue;
        }
        probe.deviceSize = expected;
        if (expected === null) { probe.status = 'size-unverified'; continue; }
        if (expected > recordingByteLimit) fail('OUTPUT_LIMIT', 'device recording exceeds 200 MiB');
        let sample = fd;
        if (attempt === 2) {
          const retry = path.join(staging, 'retry.mp4');
          sample = fs.openSync(retry, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
          fs.unlinkSync(retry);
        }
        try {
          const pulled = await device.pullRecording(deviceFile, { outputFd: sample, outputLimit: recordingByteLimit, timeout: 20000 });
          if (pulled.code !== 0 || pulled.timedOut) { probe.status = 'pull-failed'; continue; }
          const classified = recordingFormat(sample, expected);
          Object.assign(probe, classified);
          if (!format || classified.classification === 'mp4' || classified.size >= format.size) {
            if (sample !== fd) selectRecording(sample, fd);
            format = classified;
          }
          if (format.classification === 'mp4') break;
        } catch (error) {
          if (/^(LEASE|CANCELLED)/.test(error.kind) || error.kind === 'OUTPUT_LIMIT' && !format) throw error;
          probe.status = 'pull-failed';
        } finally { if (sample !== fd) fs.closeSync(sample); }
      }
      if (!format) fail('RECORDING_PULL_FAILED', 'could not pull a size-stable device recording after two attempts');
      receipt.size = format.size;
      receipt.classification = format.classification;
      fs.fsyncSync(fd);
      if (format.classification !== 'mp4') {
        if (canRetain()) {
          const preferred = out + '.raw';
          const raw = fs.lstatSync(preferred, { throwIfNoEntry: false }) ? preferred + '-' + randomUUID() : preferred;
          validateRecordingOutput(raw, taskDir, directory);
          fs.linkSync(stagedFile, raw);
          // Acknowledge only after the no-clobber link is durable.
          const parent = fs.openSync(directory.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
          receipt.raw = { path: raw, ...format };
          receipt.rawRetained = true;
        }
        needsPull = false;
        receipt.message = format.classification === 'not-finalized'
          ? 'MP4 has ftyp but no moov: not finalized; re-pulling did not repair it.'
          : 'Invalid recording after retry: ' + format.classification;
        fail('RECORDING_FORMAT', receipt.message);
      }
      needsPull = false;
      // Hash only our captured test output; never extract or log frames.
      const hash = createHash('sha256');
      for await (const bytes of fs.createReadStream(stagedFile)) hash.update(bytes);
      receipt.sha256 = hash.digest('hex');
      if (!issue || receipt.foregroundLost && keepOnForegroundLost && issue.kind === 'FOREGROUND_MISMATCH') {
        // link is no-clobber, including if another caller creates --out mid-pull.
        if (receipt.recordingExitCode === 0 || receipt.foregroundLost && keepOnForegroundLost) {
          retainedIdentity = fs.statSync(stagedFile);
          journal.update(pending, { publishedIdentity: retainedIdentity });
          validateRecordingOutput(out, taskDir, directory);
          fs.linkSync(stagedFile, out); receipt.retained = true; receipt.out = out;
        }
      }
    }
    if (recordingError) throw recordingError;
    if (issue) throw issue;
    if (!receipt.retained || receipt.recordingExitCode !== 0) fail('RECORDING_FAILED', 'screenrecord did not complete successfully');
  } catch (error) { issue ??= error; if (error.details?.recovery) receipt.recovery = error.details.recovery; }
  finally {
    if (issue?.kind === 'CANCELLED' || receipt.foregroundLost && !keepOnForegroundLost) needsPull = false;
    if (recording && !closed) {
      try { if (!done) await control('stop'); await control(needsPull ? 'keep' : 'finish'); }
      catch (error) { issue ??= error; }
    }
    if (recording) await recording;
    if (pending) receipt.needsPull = needsPull && receipt.deviceFileRemoved !== true;
    if (!started) receipt.deviceFileRemoved = true; // The new device path was never used.
    if (fd !== undefined) fs.closeSync(fd);
    if (recording && (receipt.deviceFileRemoved !== true || result?.timedOut || result?.code !== 0 || recordingError)) {
      if (receipt.deviceFileRemoved !== true) {
        const cleanupIssue = Object.assign(Error('device recording cleanup could not be verified'), { kind: 'RECORDING_CLEANUP_UNVERIFIED' });
        if (!issue || issue.kind === 'FOREGROUND_MISMATCH') issue = cleanupIssue;
      }
      issue ??= recordingError ?? Object.assign(Error('device recording transport did not complete'), { kind: 'RECORDING_FAILED' });
    }
    if (issue && receipt.retained && !(receipt.foregroundLost && keepOnForegroundLost && issue.kind === 'FOREGROUND_MISMATCH')) {
      try { discard(); } catch { receipt.localFileRemoved = 'UNVERIFIED'; }
    }
    if (staging) {
      try { cleanupRecordingStage(stageIdentity, stageFileIdentity, directory); }
      catch (error) {
        receipt.localStageRemoved = 'UNVERIFIED';
        issue ??= Object.assign(Error('local recording cleanup could not be verified'), { kind: 'RECORDING_CLEANUP_UNVERIFIED' });
        try { discard(); } catch { receipt.localFileRemoved = 'UNVERIFIED'; }
      }
    }
    receipt.status = issue?.kind ?? (issue ? 'FAILED' : 'PASS');
    receipt.pendingCleanup = !!pending && (receipt.deviceFileRemoved !== true || receipt.localStageRemoved === 'UNVERIFIED' || receipt.localFileRemoved === 'UNVERIFIED');
    let finalReceiptWritten = false;
    try {
      if (receiptIdentity) {
        const parent = recordingDirectory(path.dirname(receiptPath));
        if (parent.dev !== directory.dev || parent.ino !== directory.ino) throw Error('receipt directory changed');
        receiptIdentity = durableRecordingJson(receiptPath, receipt, receiptIdentity);
      } else writeNew(receiptPath, JSON.stringify(receipt, null, 2) + '\n');
      finalReceiptWritten = true;
    } catch {
      try { discard(); } catch { receipt.localFileRemoved = 'UNVERIFIED'; }
      issue = Object.assign(Error('final recording receipt could not be written'), { kind: 'RECORDING_RECEIPT_FAILED' });
      receipt.status = issue.kind;
      receipt.pendingCleanup = !!pending;
    }
    try {
      if (pending) {
        if (!receipt.pendingCleanup) journal.remove(pending);
        else journal.update(pending, { ...receipt, status: 'PENDING_CLEANUP', receiptIdentity });
      }
    } catch (error) {
      // The durable final receipt governs retention. A failed journal removal
      // must not discard its approved output; the next recovery can retire it.
      if (finalReceiptWritten) receipt.journalWarning = { kind: 'RECORDING_JOURNAL_CLEANUP_UNVERIFIED',
        path: pending.file, message: error.message };
    } finally {
      process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate);
    }
  }
  if (issue) fail(issue.kind ?? 'FAILED', issue.message, { ...receipt, receipt: receiptPath });
  return { ...receipt, receipt: receiptPath };
}
