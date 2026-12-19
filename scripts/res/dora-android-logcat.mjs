import { StringDecoder } from 'node:string_decoder';

const maxEarlyBytes = 12 * 1024 * 1024;
const epoch = value => value.padEnd(20, '0');

export function exclusiveAppUid(inventory, bundle) {
  const rows = inventory.trim().split(/\r?\n/).map(line => /^package:([\w.]+) uid:(\d+)$/.exec(line));
  if (!rows.every(Boolean)) return;
  const own = rows.filter(row => row[1] === bundle);
  if (own.length !== 1 || !/^1\d{4}$/.test(own[0][2])) return; // Ordinary Android app UID, user 0.
  const uid = own[0][2];
  if (rows.filter(row => row[2] === uid).length === 1) return uid;
}

export const epochLogcatOptions = ['-v', 'threadtime', '-v', 'epoch', '-v', 'usec', '-v', 'uid', '-v', 'printable'];
export const uidLogcatArgs = (uid, since, tag) => ['logcat', `--uid=${uid}`,
  '-b', 'main', '-b', 'system', '-b', 'crash', '-T', since, ...epochLogcatOptions,
  ...(tag ? [`${tag}:V`, '*:S'] : ['*:V'])];

export function epochLogcatRow(line) {
  const row = /^\s*(\d{10}\.\d{3,9})\s+(?:(\w+)\s+)?([1-9]\d{0,9})\s+(\d+)\s+([VDIWEFA])\s+(\S+?)\s*:[ \t](.*)$/.exec(line);
  if (!row) return;
  const [, time, sender, pid, tid, level, tag, payload] = row;
  const app = /^u0_a(\d{1,4})$/.exec(sender ?? '');
  const isolated = /^u0_i(\d{1,3})$/.exec(sender ?? '');
  const uid = app ? String(10000 + Number(app[1])) : isolated ? String(99000 + Number(isolated[1])) : sender;
  return { time, uid, pid, tid, level, tag, payload };
}

export function uidLogRow(line, uid, since, tag) {
  const row = epochLogcatRow(line);
  if (!row || row.uid !== uid || epoch(row.time) < epoch(since) || tag && tag !== row.tag) return;
  const { time, pid, tid, level, tag: label, payload } = row;
  return { time: epoch(time), pid, tag: label, text: `${time} ${pid} ${tid} ${level} ${label}: ${payload}` };
}

export function logcatLines(onLine, onOversized = () => {}) {
  const decoder = new StringDecoder('utf8');
  let tail = '', droppedBytes = 0;
  return {
    push(chunk) {
      const parts = decoder.write(chunk).split('\n');
      for (let i = 0; i < parts.length; i++) {
        const complete = i < parts.length - 1;
        if (droppedBytes) droppedBytes += Buffer.byteLength(parts[i]);
        else {
          tail += parts[i];
          if (tail.length > 65536) { droppedBytes = Buffer.byteLength(tail); tail = ''; }
          else if (complete) onLine(tail.replace(/\r$/, ''));
        }
        if (complete) {
          if (droppedBytes) onOversized(droppedBytes + 1);
          tail = ''; droppedBytes = 0;
        }
      }
    },
    hasTail: () => droppedBytes > 0 || tail.length > 0 || decoder.lastNeed > 0,
  };
}

// logcat receives the exclusive app UID filter on the phone. Check the UID on
// each returned record as well, then bind to its PID (including exited PIDs).
// -T backs the stream with logd replay if transport setup lags behind dispatch.
export async function startEarlyLogcat(device, uid, from, recheck) {
  const abort = new AbortController();
  let bytes = 0, ending = false, limited = false, status = 'UNVERIFIED', finish;
  const rows = [];
  const lines = logcatLines(line => {
    const row = uidLogRow(line, uid, from);
    if (row) rows.push(row);
  });
  let ready;
  const armed = new Promise(resolve => { ready = resolve; });
  const pending = device(uidLogcatArgs(uid, from), 180_000, {
    operation: true, beforeDispatch: recheck, packageReply: true, onDispatch: ready,
    stream: {
      signal: abort.signal,
      onOutput(channel, chunk) {
        if (channel !== 'stdout' || limited) return;
        bytes += chunk.length;
        if (bytes > maxEarlyBytes) { limited = true; abort.abort(); return; }
        lines.push(chunk);
      },
    },
  }).catch(error => {
    if (ending && !limited && error.code === 'ABORTED') status = 'CAPTURED';
  }).finally(ready);
  await armed;
  return { finish: since => finish ??= (async () => {
    ending = true;
    abort.abort();
    await pending;
    const dispatched = rows.filter(row => row.time >= epoch(since));
    return { status: dispatched.length ? status : 'UNVERIFIED', rows: dispatched };
  })() };
}

// Keep repeats within each source while dropping the overlap between the live
// reader and its replay, including several equivalent rows at one timestamp.
export function mergeLogRows(early, replay) {
  const seen = new Map();
  for (const { text } of early) seen.set(text, (seen.get(text) ?? 0) + 1);
  return early.concat(replay.filter(({ text }) => {
    const copies = seen.get(text) ?? 0;
    if (!copies) return true;
    seen.set(text, copies - 1);
    return false;
  })).sort((a, b) => a.time.localeCompare(b.time));
}

// logcat -g rounds the capacity down to a displayed unit. Use the same
// read-only logd query as logcat to obtain exact bytes, or skip the resize.
export const readMainLogSize = String.raw`printf 'getLogSize 0\0' | nc -w 1 -W 1 -U /dev/socket/logd | tr '\000' '\n'`;
export const parseMainLogSize = value => /^\d{5,9}$/.test(value.trim()) && Number(value.trim()) >= 64 * 1024
  && Number(value.trim()) <= 256 * 1024 ** 2 ? Number(value.trim()) : undefined;
export const launchMainLogSize = 4 * 1024 ** 2;
