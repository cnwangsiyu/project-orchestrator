import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { maskLogText } from '../lib/nightly-audit.mjs';
import { worktreeFor } from '../lib/masking-scope.mjs';
import { epochLogcatRow, logcatLines, epochLogcatOptions } from './dora-android-logcat.mjs';
import { need } from './dora-common.mjs';
import { writeNew } from './dora-lease-common.mjs';

const maxBytes = 8 * 1024 * 1024;
const maxPids = 4096;
const tag = 'ResDoraLogcat';
const clockPattern = /^\d{10}\.\d{3,9}$/;
const chatty = /^(?:uid=\S+.*\b(?:expire|identical)\s+\d+\s+lines?\b|.*\b(?:dropped|skipped)\s+\d+\s+lines?\b)/i;
const overrun = /unexpected eof|buffer overrun|(?:logd|logcat|liblog):.*\b(?:dropped|overflow|skipped|overrun|disconnect|reconnect)\b/i;
const privateLine = /\b(?:authorization|bearer|set-cookie|cookie|password|passwd|secret|credential|(?:access|refresh|session|auth)[_-]?token|api[_-]?key)\b/i;

// One private transport reader for the generation, never a reconnect or a replay
// at stop. Synthetic markers verify that this reader reached both device fences.
export function createLogStream({ device, mark, dir, bundle, uid, since, byteLimit = maxBytes, markerWait = 6000 }) {
  const taskDir = fs.realpathSync(dir);
  need(clockPattern.test(since) && taskDir === path.resolve(dir) && !worktreeFor(taskDir),
    'Dora stream needs a device epoch and a canonical task directory outside a git worktree');
  const id = randomUUID(), log = path.join(taskDir, `dora-logcat-${id}.log`), receipt = path.join(taskDir, `dora-logcat-${id}.json`);
  const abort = new AbortController(), dispatched = Promise.withResolvers(), first = Promise.withResolvers(), last = Promise.withResolvers();
  const rows = [], pids = new Set(), gaps = Object.create(null);
  let bytes = 0, lineCount = 0, capped = false, oversizedLines = 0, pidListTruncated = false;
  let firstRecordEpoch, lastRecordEpoch, readyEpoch, endEpoch, readerClosed = false, ending = false, finished, expiry;
  const gap = why => { gaps[why] = (gaps[why] ?? 0) + 1; };
  const ownName = value => value === bundle || value.startsWith(`${bundle}:`);
  const rememberPid = pid => {
    if (pids.size < maxPids) pids.add(Number(pid));
    else if (!pids.has(Number(pid))) pidListTruncated = true;
  };
  const stdout = logcatLines(line => {
    if (endEpoch) return;
    const row = epochLogcatRow(line);
    if (row) {
      if (!firstRecordEpoch && Number(row.time) < Number(since)) return;
      firstRecordEpoch ??= row.time;
      lastRecordEpoch = row.time;
      if (uid && row.uid === uid) rememberPid(row.pid);
      if (row.tag === 'ActivityManager') {
        const proc = /^Start proc ([1-9]\d{0,9}):([^/]+)\//.exec(row.payload);
        if (proc && ownName(proc[2])) rememberPid(proc[1]);
      } else if (row.tag === 'am_proc_start') {
        const proc = /^\[0,\s*([1-9]\d{0,9}),\s*\d+,\s*([\w.:]+),/.exec(row.payload);
        if (proc && ownName(proc[2])) rememberPid(proc[1]);
      }
      if (row.tag === 'chatty') gap('chatty');
      else if (chatty.test(row.payload)) gap('dropped-lines');
      if (row.tag === tag && row.payload === `${id}:start`) readyEpoch = row.time;
      if (row.tag === tag && row.payload === `${id}:stop`) endEpoch = row.time;
    }
    if (overrun.test(line)) gap('overrun-or-transport-marker');
    lineCount++;
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > byteLimit) capped = true;
    if (!capped) rows.push(line);
    if (readyEpoch) first.resolve(true);
    if (endEpoch) last.resolve(true);
  }, () => { if (!endEpoch) { oversizedLines++; lineCount++; gap('oversized-line'); } });
  const stderr = logcatLines(line => {
    if (overrun.test(line)) gap('overrun-or-transport-marker');
    // stderr from ADB can contain transport details. Never persist it.
  });
  const pending = device(['logcat', '-b', 'all', '-T', since, ...epochLogcatOptions, '*:V'], 0, {
    operation: true, packageReply: true, onDispatch: () => dispatched.resolve(true),
    stream: { leaseLong: true, signal: abort.signal, onOutput: (channel, chunk) => (channel === 'stdout' ? stdout : stderr).push(chunk) },
  }).then(() => {
    readerClosed = true;
    gap('reader-exited');
  }, error => {
    readerClosed = true;
    if (!ending || error?.code !== 'ABORTED') gap(error?.code === 'TIMEOUT' ? 'reader-timeout' : 'reader-interrupted');
  }).finally(() => {
    clearTimeout(expiry);
    dispatched.resolve(false);
    first.resolve(false);
    last.resolve(false);
  });
  const fence = async (name, observed) => {
    if (!await dispatched.promise || readerClosed || abort.signal.aborted) return false;
    try { await mark(tag, `${id}:${name}`, name === 'stop'); } catch { return false; }
    const timer = new AbortController();
    try { return await Promise.race([observed.promise, delay(markerWait, false, { signal: timer.signal })]); }
    finally { timer.abort(); }
  };
  return {
    setDeadline(ms) {
      clearTimeout(expiry);
      if (!readerClosed) expiry = setTimeout(() => {
        gap('lease-expired');
        abort.abort();
      }, Math.max(0, ms)).unref();
    },
    async ready() {
      need(await fence('start', first) && !readerClosed, 'Dora logcat stream did not read its start marker');
      return { bundle, log, receipt, startEpoch: since, firstRecordEpoch, readyEpoch };
    },
    finish: reason => finished ??= (async () => {
      if (readyEpoch && !readerClosed && !await fence('stop', last)) gap('stop-marker-missing');
      if (!readyEpoch) gap('start-marker-missing');
      ending = true;
      abort.abort();
      await pending;
      if (!endEpoch && stdout.hasTail()) gap('incomplete-last-line');
      const captureStatus = !readyEpoch ? 'UNVERIFIED' : capped || !endEpoch || Object.keys(gaps).length ? 'PARTIAL' : 'COMPLETE';
      // Keep raw data only in bounded memory. Mask the whole retained stream
      // (including multiline secrets) immediately after drain, before any write.
      const masked = maskLogText(rows.join('\n') + (rows.length ? '\n' : '')).text
        .split('\n').map(line => privateLine.test(line) ? '[MASKED LINE]' : line).join('\n');
      rows.length = 0;
      const result = { bundle, log, receipt, reason, captureStatus, buffers: 'all', startEpoch: since, readyEpoch: readyEpoch ?? null,
        endEpoch: endEpoch ?? null, firstRecordEpoch: firstRecordEpoch ?? null, lastRecordEpoch: lastRecordEpoch ?? null,
        lineCount, pidsSeen: [...pids].sort((a, b) => a - b), pidListTruncated, gapDetected: Object.keys(gaps).length !== 0,
        gaps, truncated: capped || oversizedLines > 0, rawByteLimit: byteLimit };
      const notices = [capped && `TRUNCATED: first ${byteLimit} bytes at most; subsequent rows counted but not retained`,
        oversizedLines > 0 && `TRUNCATED: ${oversizedLines} oversized lines omitted`].filter(Boolean)
        .map(notice => `[res dora logcat ${notice}]\n`).join('');
      need(fs.realpathSync(taskDir) === taskDir && !worktreeFor(taskDir), 'Dora logcat task directory changed during capture');
      writeNew(log, masked + notices);
      writeNew(receipt, JSON.stringify(result, null, 2) + '\n');
      return result;
    })(),
  };
}
