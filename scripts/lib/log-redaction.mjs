import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { maskLogText } from './nightly-audit.mjs';
import { fixedMarkerStream } from './private-key-blocks.mjs';
import { unsafeFile } from './resource-data.mjs';
import { assertMaskTarget } from './masking-scope.mjs';

const FULL_MASK_BYTES = 64 * 2 ** 20;
const REGEX_LINE_CHARS = 64 * 2 ** 10;
const CHUNK_BYTES = 256 * 2 ** 10;

export const sameLog = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size
  && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

export function checkedLogStat(file, { markdown = false } = {}) {
  const extension = markdown ? /\.(?:log|out|txt|jsonl|md)$/ : /\.(?:log|out|txt|jsonl)$/;
  if (!file || !path.isAbsolute(file) || !extension.test(file) || unsafeFile(file)) throw Error('unsafe worker log path');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 2 ** 20 || unsafeFile(fs.realpathSync(file)))
    throw Error('worker log is unsafe or too large (limit 256 MiB)');
  return stat;
}

export function readLogText(file, stat) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!sameLog(stat, fs.fstatSync(fd))) throw Error('worker log changed before reading');
    const buffer = Buffer.alloc(stat.size + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const n = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (!n) break;
      bytes += n;
    }
    if (bytes !== stat.size || !sameLog(stat, fs.fstatSync(fd))) throw Error('worker log changed while reading');
    return buffer.subarray(0, bytes).toString('utf8');
  } finally { fs.closeSync(fd); }
}

function overlongLines(text) {
  const spans = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline + 1;
    if (end - start - Number(newline >= 0) > REGEX_LINE_CHARS) spans.push([start, end]);
    start = end;
  }
  return spans;
}

function boundedTextMask(text, jsonl) {
  const long = overlongLines(text);
  if (!long.length) return maskLogText(text, { jsonl });
  const fragments = [];
  const fixed = fixedMarkerStream(chunk => { if (chunk) fragments.push(chunk); });
  for (let offset = 0; offset < text.length; offset += CHUNK_BYTES) fixed.push(text.slice(offset, offset + CHUNK_BYTES));
  fixed.end();
  const prepared = fragments.join(''), output = [];
  let start = 0, masked = fixed.masked;
  // Keep multiline context for contiguous ordinary lines. For overlong lines
  // the bounded marker pass above is the only pass; report the reduced coverage.
  for (const [begin, end] of overlongLines(prepared)) {
    const result = maskLogText(prepared.slice(start, begin), { jsonl });
    output.push(result.text, prepared.slice(begin, end));
    masked += result.masked; start = end;
  }
  const tail = maskLogText(prepared.slice(start), { jsonl });
  output.push(tail.text); masked += tail.masked;
  let lines = 0;
  for (let offset = text.indexOf('\n'); offset !== -1; offset = text.indexOf('\n', offset + 1)) lines++;
  return { text: output.join(''), masked, lines: lines + Number(!text.endsWith('\n')), lineCapped: long.length };
}

function streamFixedMask(file, stat, write) {
  const input = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!sameLog(stat, fs.fstatSync(input))) throw Error('worker log changed before reading');
    const fixed = fixedMarkerStream(write), buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    let total = 0, newlineCount = 0, last;
    while (total < stat.size) {
      const count = fs.readSync(input, buffer, 0, Math.min(buffer.length, stat.size - total), null);
      if (!count) break;
      const chunk = buffer.subarray(0, count);
      for (let offset = chunk.indexOf(10); offset !== -1; offset = chunk.indexOf(10, offset + 1)) newlineCount++;
      total += count; last = chunk[count - 1]; fixed.push(chunk);
    }
    if (total !== stat.size || !sameLog(stat, fs.fstatSync(input))) throw Error('worker log changed while reading');
    fixed.end();
    return { masked: fixed.masked, lines: newlineCount + Number(total > 0 && last !== 10), fixedOnly: true };
  } finally { fs.closeSync(input); }
}

export function logTextNeedsMask(text) {
  return boundedTextMask(text, false).masked > 0;
}

export function inspectLogMask(file, stat) {
  const result = stat.size > FULL_MASK_BYTES ? streamFixedMask(file, stat, () => {})
    : boundedTextMask(readLogText(file, stat), file.endsWith('.jsonl'));
  const { text, ...summary } = result;
  return { file, ...summary };
}

// A rename leaves a still-attached writer on the unlinked inode, losing later output (VAK W1152). Refuse while any
// process has the log open for writing; fail closed when that cannot be determined.
export function openForWriting(file) {
  if (process.platform === 'linux') {
    const target = fs.statSync(file);
    for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
      let fds; try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      for (const fd of fds) {
        let info; try { info = fs.statSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
        if (info.dev !== target.dev || info.ino !== target.ino) continue;
        let flags; try { flags = /^flags:\s+([0-7]+)/m.exec(fs.readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8'))?.[1]; } catch { continue; }
        if (flags === undefined || (parseInt(flags, 8) & 3) !== 0) return true;
      }
    }
    return false;
  }
  const result = spawnSync('/usr/sbin/lsof', ['-nP', '-F', 'pa', '--', file], { encoding: 'utf8', timeout: 15000 });
  if (result.error || ![0, 1].includes(result.status)) throw Error('cannot prove the worker log has no writer; retry after the writer exits');
  return result.stdout.split('\n').some(line => /^a[wu]/.test(line));
}

export function redactLogFile(file, { force = false, markdown = false, expected, scope, bounded = false } = {}) {
  assertMaskTarget(file, { scope });
  const stat = checkedLogStat(file, { markdown });
  if (expected && !sameLog(expected, stat)) throw Error('worker log changed after idle check');
  if (!force && Date.now() - stat.mtimeMs < 120000)
    throw Error('worker log was modified in the last 120 s; wait for the turn to end or use --force');
  const streaming = bounded && stat.size > FULL_MASK_BYTES;
  const jsonl = file.endsWith('.jsonl');
  let result;
  if (!streaming) {
    const text = readLogText(file, stat);
    result = bounded ? boundedTextMask(text, jsonl) : maskLogText(text, { jsonl });
  }
  if (streaming || result.masked) {
    assertMaskTarget(file, { scope });
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    let output, created = false;
    try {
      output = fs.openSync(tmp, 'wx', 0o600); created = true;
      if (streaming) result = streamFixedMask(file, stat, chunk => { if (chunk) fs.writeFileSync(output, chunk); });
      else fs.writeFileSync(output, result.text);
      if (result.masked) {
        if (openForWriting(file)) throw Error('worker log is still open for writing; mask a copy or wait for the writer to exit');
        fs.fchmodSync(output, stat.mode & 0o777);
        fs.futimesSync(output, stat.atime, stat.mtime);
        fs.fsyncSync(output); fs.closeSync(output); output = undefined;
        if (!sameLog(stat, checkedLogStat(file, { markdown }))) throw Error('worker log changed before replacement');
        assertMaskTarget(file, { scope });
        fs.renameSync(tmp, file);
      }
    } finally {
      try { if (output !== undefined) fs.closeSync(output); }
      finally { if (created) fs.rmSync(tmp, { force: true }); }
    }
  }
  const { text, ...summary } = result;
  return { file, ...summary };
}
