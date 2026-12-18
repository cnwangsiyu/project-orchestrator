import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { worktreeFor } from '../lib/masking-scope.mjs';
import { epochLogcatRow, logcatLines, epochLogcatOptions } from './dora-android-logcat.mjs';
import { need } from './dora-common.mjs';
import { writeNew } from './dora-lease-common.mjs';
import { defaultLogMiB, logRetention } from './dora-log-retention.mjs';

const overlapBytes = 2 * 1024 * 1024;
const maxPids = 4096;
const tag = 'ResDoraLogcat';
const clockPattern = /^\d{10}\.\d{3,9}$/;
const chatty = /^(?:uid=\S+.*\b(?:expire|identical)\s+\d+\s+lines?\b|.*\b(?:dropped|skipped)\s+\d+\s+lines?\b)/i;
const overrun = /unexpected eof|buffer overrun|(?:logd|logcat|liblog):.*\b(?:dropped|overflow|skipped|overrun|disconnect|reconnect)\b/i;
const actionNames = new Set(['launch', 'open-url', 'screenshot', 'terminate']);

async function within(promise, ms) {
  const timer = new AbortController();
  try { return await Promise.race([promise, delay(ms, null, { signal: timer.signal })]); }
  finally { timer.abort(); }
}

export function createLogStream({ device, mark, clock, dir, bundle, uid, since, filter = {}, byteLimit = defaultLogMiB * 2 ** 20,
  markerWait = 6000, stopWait = 18_000, rolloverMs = 55_000 }) {
  const taskDir = fs.realpathSync(dir);
  need(clockPattern.test(since) && taskDir === path.resolve(dir) && !worktreeFor(taskDir),
    'Dora stream needs a device epoch and a canonical task directory outside a git worktree');
  const id = randomUUID(), log = path.join(taskDir, `dora-logcat-${id}.log`), receipt = path.join(taskDir, `dora-logcat-${id}.json`);
  const retained = logRetention(byteLimit, filter), pids = new Set(), gaps = Object.create(null), readers = new Set();
  const phasesPending = new Map(), handoffs = [];
  let firstRecordEpoch, lastReceivedEpoch, readyEpoch, endEpoch, stopResult, active, rotating, rollingTimer, expiry, ending, expired, finished;
  let lineCount = 0, pidListTruncated = false, phaseSerial = 0, handoffSerial = 0, discardedPartialAtStop = false;
  retained.boundary('start', since);
  const gap = (why, count = 1) => { gaps[why] = (gaps[why] ?? 0) + count; };
  const ownName = value => value === bundle || value.startsWith(`${bundle}:`);
  const rememberPid = pid => {
    if (pids.size < maxPids) pids.add(Number(pid));
    else if (!pids.has(Number(pid))) pidListTruncated = true;
  };
  const accept = (line, row) => {
    if (endEpoch) return;
    const control = row?.tag === tag && row.payload.startsWith(`${id}:`);
    if (row) {
      if (!firstRecordEpoch && Number(row.time) < Number(since)) return;
      firstRecordEpoch ??= row.time;
      lastReceivedEpoch = row.time;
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
      if (control) {
        const phase = phasesPending.get(row.payload);
        if (phase) {
          retained.boundary(phase.action, row.time);
          phasesPending.delete(row.payload);
        }
        if (row.payload === `${id}:start`) readyEpoch = row.time;
        if (row.payload === `${id}:stop`) endEpoch = row.time;
      }
    }
    if (overrun.test(line)) gap('overrun-or-transport-marker');
    lineCount++;
    retained.add(line, row, Boolean(control));
  };
  const tooLong = bytes => {
    if (endEpoch) return;
    lineCount++;
    retained.omitLongLine(bytes, lastReceivedEpoch);
    gap('oversized-line');
  };
  const makeReader = from => {
    const abort = new AbortController(), dispatched = Promise.withResolvers();
    const reader = { abort, dispatched, queued: [], queuedBytes: 0, lost: 0 };
    readers.add(reader);
    const enqueue = (line, row, cost) => {
      if (reader.queuedBytes + cost <= overlapBytes && !reader.lost) {
        reader.queued.push([line, row, cost]);
        reader.queuedBytes += cost;
      } else reader.lost++;
    };
    const stdout = logcatLines(line => {
      const row = epochLogcatRow(line);
      const watched = reader.watch;
      if (watched && row?.tag === tag && row.payload === watched.value) {
        if (reader === active && !reader.held) accept(line, row);
        if (watched.hold) reader.held = true;
        watched.epoch = row.time;
        watched.seen.resolve(row.time);
      } else if (reader.held) enqueue(line, row, Buffer.byteLength(line) + 1);
      else if (reader === active) accept(line, row);
    }, bytes => {
      if (reader === active && !reader.held) tooLong(bytes);
      else if (reader.held) enqueue(null, null, bytes);
    });
    const stderr = logcatLines(line => {
      if (reader === active && overrun.test(line)) gap('overrun-or-transport-marker');
    }); // ADB stderr may include private transport details; never persist it.
    reader.hasTail = stdout.hasTail;
    const closed = code => {
      reader.closed = true;
      readers.delete(reader);
      dispatched.resolve(false);
      reader.watch?.seen.resolve(null);
      if (reader === active && !reader.cancelled) {
        gap(code === 'TIMEOUT' ? 'reader-timeout' : code ? 'reader-interrupted' : 'reader-exited');
        if (stdout.hasTail()) gap('incomplete-last-line');
      }
    };
    reader.pending = device(['logcat', '-b', 'all', '-T', from, ...epochLogcatOptions, '*:V'], 0, {
      operation: true, packageReply: true, onDispatch: () => dispatched.resolve(true),
      stream: { leaseLong: true, signal: abort.signal, onOutput: (channel, chunk) => (channel === 'stdout' ? stdout : stderr).push(chunk) },
    }).then(() => closed(), error => closed(error?.code ?? 'ERROR'));
    return reader;
  };
  const cancel = reader => {
    reader.cancelled = true;
    reader.abort.abort();
    return reader.pending; // child close, after both pipes are closed
  };
  const watch = (reader, value, hold = false) => {
    const seen = Promise.withResolvers();
    if (reader.closed || reader.abort.signal.aborted) seen.resolve(null);
    reader.watch = { value, hold, seen };
    return seen.promise;
  };
  const promote = reader => {
    active = reader;
    reader.watch = undefined;
    reader.held = false;
    for (const [line, row, bytes] of reader.queued) {
      if (line === null) tooLong(bytes);
      else accept(line, row);
    }
    if (reader.lost) gap('handoff-overlap-overflow', reader.lost);
    reader.queued = [];
    reader.queuedBytes = reader.lost = 0;
  };
  const rotate = async () => {
    if (!clock || expired) return false;
    const old = active, previousEpoch = lastReceivedEpoch;
    let next, from, promoted = false;
    try {
      from = await clock();
      need(clockPattern.test(from) && !expired, 'Dora logcat rollover clock is unverified');
      next = makeReader(from);
      if (!await next.dispatched.promise || expired) return false;
      const value = `${id}:handoff:${++handoffSerial}`;
      const oldSeen = watch(old, value, true), nextSeen = watch(next, value, true);
      await mark(tag, value, true);
      await within(Promise.all([oldSeen, nextSeen]), markerWait);
      // Preserve a replacement that saw the fence even if the old reader hung.
      const replacement = next.watch.epoch, cutoff = old.watch.epoch;
      if (!replacement || next.closed || expired) return false;
      const verified = Boolean(cutoff) && cutoff === replacement;
      handoffs.push({ verified, previousEpoch: cutoff ?? lastReceivedEpoch ?? previousEpoch, nextEpoch: replacement });
      if (!verified) gap('reader-handoff-unverified');
      promote(next);
      promoted = true;
      await cancel(old);
      return true;
    } catch { return false; }
    finally {
      if (!promoted) {
        promote(old);
        if (next) await cancel(next);
      }
    }
  };
  const schedule = (ms = rolloverMs) => {
    if (!clock || ending || expired) return;
    rollingTimer = setTimeout(() => {
      rotating = rotate().then(ok => schedule(ok ? rolloverMs : 10_000));
    }, ms).unref();
  };
  active = makeReader(since);
  const fence = async (name, ms, suffix = name) => {
    const reader = active;
    if (!await reader.dispatched.promise || reader.closed || reader.abort.signal.aborted) return 'READER_UNAVAILABLE';
    const value = `${id}:${suffix}`, seen = watch(reader, value);
    try { await mark(tag, value, name === 'stop'); }
    catch { return 'MARK_WRITE_UNVERIFIED'; }
    return await within(seen, ms) ? 'OBSERVED' : 'NOT_DRAINED';
  };
  const stopFence = async suffix => {
    // The stop payload must be identical on a replacement so accept() freezes
    // the stream at the first received fence, regardless of which reader saw it.
    stopResult = await fence('stop', stopWait, suffix);
    if (endEpoch) stopResult = 'OBSERVED';
  };
  return {
    bundle,
    setDeadline(ms) {
      clearTimeout(expiry);
      expiry = setTimeout(() => {
        expired = true;
        clearTimeout(rollingTimer);
        if (!endEpoch) gap('lease-expired');
        for (const reader of readers) void cancel(reader);
      }, Math.max(0, ms)).unref();
    },
    async ready() {
      need(await fence('start', markerWait) === 'OBSERVED' && !active.closed, 'Dora logcat stream did not read its start marker');
      schedule();
      return { bundle, log, receipt, startEpoch: since, firstRecordEpoch, readyEpoch, filter, byteLimit };
    },
    async phase(action) {
      need(actionNames.has(action), 'invalid Dora logcat action phase');
      const index = ++phaseSerial, value = `${id}:phase:${index}:${action}`;
      const phase = { index, action, marker: 'NOT_OBSERVED' };
      phasesPending.set(value, phase);
      try { await mark(tag, value, false); }
      catch { phase.marker = 'MARK_WRITE_UNVERIFIED'; }
    },
    finish: reason => finished ??= (async () => {
      ending = true;
      clearTimeout(rollingTimer);
      await rotating;
      if (readyEpoch && !expired) {
        await stopFence('stop');
        if (!endEpoch && await rotate()) {
          // Record a failed initial drain even if a new reader can see a fence.
          gap('stop-fence-recovery');
          await stopFence('stop');
        }
      }
      if (!readyEpoch) gap('start-marker-missing');
      if (readyEpoch && !endEpoch) {
        gap('stop-marker-missing');
        discardedPartialAtStop = !active.closed && active.hasTail();
      }
      clearTimeout(expiry);
      await Promise.all([...readers].map(cancel));
      const unobservedPhases = [...phasesPending.values()];
      if (unobservedPhases.length) gap('action-marker-missing', unobservedPhases.length);
      need(fs.realpathSync(taskDir) === taskDir && !worktreeFor(taskDir), 'Dora logcat task directory changed during capture');
      // Mask bounded batches from memory. The output never contains raw log data.
      const fd = fs.openSync(log, 'wx', 0o600);
      let saved;
      try {
        saved = retained.flush(fd, (file, data) => {
          for (let sent = 0; sent < data.length;) sent += fs.writeSync(file, data, sent);
        }, epochLogcatRow, endEpoch);
      } finally { fs.closeSync(fd); }
      const captureStatus = !readyEpoch ? 'UNVERIFIED' : saved.truncated || !endEpoch || Object.keys(gaps).length ? 'PARTIAL' : 'COMPLETE';
      const result = { bundle, log, receipt, reason, captureStatus, buffers: 'all', filter, byteLimit,
        startEpoch: since, readyEpoch: readyEpoch ?? null, endEpoch: endEpoch ?? null, firstRecordEpoch: firstRecordEpoch ?? null,
        lastReceivedEpoch: lastReceivedEpoch ?? null, lineCount, pidsSeen: [...pids].sort((a, b) => a - b), pidListTruncated,
        gapDetected: Object.keys(gaps).length !== 0, gaps, stopFence: stopResult ?? 'NOT_ATTEMPTED', discardedPartialAtStop,
        handoffs, unobservedPhases, ...saved,
        keptLines: saved.phases.reduce((total, phase) => total + phase.keptLines, 0),
        filteredLines: saved.phases.reduce((total, phase) => total + phase.filteredLines, 0) };
      writeNew(receipt, JSON.stringify(result, null, 2) + '\n');
      return result;
    })(),
  };
}
