import { StringDecoder } from 'node:string_decoder';
import { watchdogCode, watchdogDetails, watchdogSignature, watchdogTargetPid } from '../lib/ios-watchdog.mjs';

export const nativeOutputLimit = 24 * 1024 * 1024;
export const maxLogGreps = 16;
export const maxLogGrepBytes = 256;

// Android is explicitly requested in threadtime format. Match only after the
// priority and tag, never the timestamp, PID or tag itself.
// Threadtime separates the tag and message with colon-space. A colon within
// the tag is part of the tag; defer until the separator's space is available.
const epochTime = /\d{10}\.\d{3,9}/;
const localTime = /(?:\d{4}-)?\d{2}-\d{2}[ \t]+\d{2}:\d{2}:\d{2}\.\d+/;
const threadtimeFields = /[ \t]+\d+[ \t]+\d+[ \t]+[VDIWEFA][ \t]+[^\r\n]+?:(?: |\r?\n)/;
const androidHeader = new RegExp(`^[ \\t]*(?:${epochTime.source}|${localTime.source})${threadtimeFields.source}`);
const iosHeader = /^.*?\s[^\s\[\]]+\[\d+\](?:\s+<[^>]+>)?:\s?/;

// Compare the returned line timestamps to the device epoch clock without
// floating-point rounding or interpreting the host's date or time zone.
export function androidLogCoversSince(stdout, since) {
  const boundary = since.padEnd(20, '0');
  const entries = new RegExp(`^[ \\t]*(${epochTime.source})${threadtimeFields.source}`, 'gm');
  for (const [, time] of stdout.toString().matchAll(entries)) {
    if (time.padEnd(20, '0') <= boundary) return true;
  }
  return false;
}

// Keep at most one output-limit-sized pending line, even if an unmatched line
// has no newline. Continue looking for a match after overflow so the caller
// can fail or mark missing evidence if an oversized line would have matched.
export function logLineFilter(needles, format, append, overflow) {
  const overlap = Math.max(...needles.map(value => value.length)) - 1;
  let decoder, chunks, bytes, prefix, tail, matched, message, ignored;
  const reset = () => {
    decoder = new StringDecoder('utf8'); chunks = []; bytes = 0;
    prefix = ''; tail = ''; matched = false; message = false; ignored = false;
  };
  const search = text => {
    const candidate = tail + text;
    matched ||= needles.some(value => candidate.includes(value));
    tail = overlap ? candidate.slice(-overlap) : '';
  };
  const scan = (text, final = false) => {
    if (ignored) return;
    if (message) { search(text); return; }
    prefix += text;
    const plain = format === 'ios' ? prefix.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') : prefix;
    const header = plain.match(format === 'android' ? androidHeader : iosHeader);
    if (header) {
      message = true; search(plain.slice(header[0].length)); prefix = '';
    } else if (format === 'ios' && (prefix.length > 1024 || final) && !/^\d/.test(plain)) {
      // Some syslog backends provide unadorned messages.
      message = true; search(prefix); prefix = '';
    } else if (prefix.length > 1024 || final) {
      ignored = true; prefix = '';
    }
  };
  const piece = chunk => {
    bytes += chunk.length;
    if (bytes <= nativeOutputLimit) chunks.push(chunk);
    else chunks = [];
    scan(decoder.write(chunk));
    if (matched && bytes > nativeOutputLimit) overflow();
  };
  const endLine = () => {
    scan(decoder.end(), true);
    if (matched) {
      if (bytes > nativeOutputLimit) overflow();
      else append(Buffer.concat(chunks, bytes));
    }
    reset();
  };
  reset();
  return {
    write(chunk) {
      let start = 0, end;
      while ((end = chunk.indexOf(10, start)) !== -1) {
        piece(chunk.subarray(start, end + 1)); endLine(); start = end + 1;
      }
      if (start < chunk.length) piece(chunk.subarray(start));
    },
    end() { if (bytes) endLine(); },
  };
}

export const iosLifecycleProcesses = Object.freeze(['runningboardd', 'SpringBoard', 'FrontBoard', 'frontboardd', 'watchdogd', 'ReportCrash', 'launchd']);
export const iosSystemLogLimit = 32 * 1024 * 1024;

export function iosSystemLogFilter(processes, bundle, needles, mask, append, overflow) {
  const selected = new Set(processes);
  // Match the exact bundle, not a sibling with the same prefix. Backend
  // records are parsed before filtering; free-form text cannot forge a sender.
  const escaped = bundle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const scoped = new RegExp(`(^|[^\\w.-])${escaped}(?=$|[^\\w.-])`);
  const limit = 128 * 1024;
  let bytes = 0, pieces = [];
  function finish() {
    if (bytes > limit) overflow();
    else if (bytes) {
      let row;
      try { row = JSON.parse(Buffer.concat(pieces, bytes).toString('utf8')); } catch { /* Discard non-records. */ }
      const process = typeof row?.filename === 'string' && row.filename.split('/').at(-1);
      if (selected.has(process) && typeof row.message === 'string' && scoped.test(row.message)
        && (!needles || needles.some(text => row.message.includes(text)))) {
        const at = typeof row.timestamp === 'string' && /^\d{4}-\d\d-\d\dT[\d:.+-]+Z?$/.test(row.timestamp) ? row.timestamp : null;
        const targetPid = watchdogSignature.test(row.message) && watchdogTargetPid(row.message, bundle);
        const watchdog = targetPid ? { code: watchdogCode, pid: targetPid, ...watchdogDetails(row.message) } : undefined;
        append(Buffer.from(JSON.stringify({ at, process, pid: Number.isSafeInteger(row.pid) ? row.pid : null,
          message: mask(row.message), watchdog }) + '\n'), watchdog?.thermal && { at, pid: targetPid, ...watchdog.thermal });
      }
    }
    bytes = 0; pieces = [];
  }
  return {
    write(chunk) {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        bytes += end - start;
        if (bytes <= limit) pieces.push(chunk.subarray(start, end));
        else pieces = [];
        if (newline === -1) break;
        finish(); start = newline + 1;
      }
    },
    // A final unterminated record may have been cut by cancellation; never retain it.
    end() { if (bytes) overflow(); },
  };
}
