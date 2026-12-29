// The shared route log: the current file, plus dated compressed segments of older rows in `<log>-segments/`.
// Running workers can be weeks old and append with plain O_APPEND writes and no lock, so rotation never truncates the
// current file. It publishes a segment, swaps in a file with the recent rows, and carries over any row that a writer
// still sent to the replaced file.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { acquireLock, withLock, writeJson } from './shared-file.mjs';

const DAY = 86_400_000;
const PIECE = 64 * 2 ** 20;
const SEGMENT = /^\d{4}-\d\d-\d\dT\d{6}Z--\d{4}-\d\d-\d\dT\d{6}Z\.jsonl\.gz$/;
const EMPTY = Buffer.alloc(0);

export const segmentDir = file => `${file.replace(/\.jsonl$/, '')}-segments`;
const pendingFile = file => path.join(segmentDir(file), 'pending.json');
const segmentFiles = file => {
  try { return fs.readdirSync(segmentDir(file)).filter(name => SEGMENT.test(name)).sort().map(name => path.join(segmentDir(file), name)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
};

// A Node string holds at most 512 MiB, so decode in pieces that end at a newline.
function* lines(buffer) {
  for (let at = 0, end; at < buffer.length; at = end) {
    end = Math.min(buffer.length, at + PIECE);
    if (end < buffer.length) {
      const before = buffer.lastIndexOf(10, end - 1), after = before >= at ? before : buffer.indexOf(10, end);
      end = after < 0 ? buffer.length : after + 1;
    }
    for (const line of buffer.toString('utf8', at, end).split('\n')) if (line) yield line;
  }
}
const parse = line => { try { const row = JSON.parse(line); return row && typeof row === 'object' ? row : null; } catch { return null; } };
// Older router rows carry the full scheduler trace, which no reader uses.
const slimLine = line => {
  if (!line.includes('"candidates":')) return line;
  const row = parse(line);
  if (!row || !Object.hasOwn(row, 'candidates')) return line;
  delete row.candidates;
  return JSON.stringify(row);
};
// [start, end) of each row, newline included, so untouched rows are copied byte for byte.
function* spans(buffer) {
  for (let at = 0, end; at < buffer.length; at = end) {
    end = buffer.indexOf(10, at) + 1 || buffer.length;
    yield [at, end];
  }
}
const slimRows = buffer => {
  const out = [];
  for (const [at, end] of spans(buffer)) {
    const raw = buffer.subarray(at, end);
    out.push(raw.includes('"candidates":') ? Buffer.from(`${slimLine(raw.toString('utf8').trimEnd())}\n`) : raw);
  }
  return Buffer.concat(out);
};
const firstLine = buffer => { const end = buffer.indexOf(10); return slimLine(buffer.toString('utf8', 0, end < 0 ? buffer.length : end)); };

/** Every row, oldest segment first. An unreadable file is reported in `errors`, never passed off as an empty history. */
export function readRouteLog(file) {
  const rows = [], errors = [], parts = [];
  // Read the current file before listing segments: a rotation publishes the segment first, so no row can be missed.
  let current = EMPTY;
  try { current = fs.readFileSync(file); }
  catch (error) { if (error.code !== 'ENOENT') errors.push(`${path.basename(file)}: ${error.code ?? 'unreadable'}`); }
  let segments = [];
  try { segments = segmentFiles(file); } catch (error) { errors.push(`route log segments: ${error.code ?? 'unreadable'}`); }
  const first = current.length ? firstLine(current) : null;
  for (const segment of segments) {
    try {
      const data = zlib.gunzipSync(fs.readFileSync(segment));
      // Same first row: the swap had not happened yet and the current file still holds these rows.
      if (first === null || firstLine(data) !== first) parts.push(data);
    } catch (error) { errors.push(`${path.basename(segment)}: ${error.code ?? 'unreadable'}`); }
  }
  for (const part of [...parts, current]) for (const line of lines(part)) { const row = parse(line); if (row) rows.push(row); }
  return { rows, errors };
}

/** The rows alone, for callers that work with whatever history is readable. */
export const readRecords = file => {
  const { rows, errors } = readRouteLog(file);
  for (const error of errors) process.stderr.write(`route log history incomplete: ${error}\n`);
  return rows;
};

const wholeRows = buffer => buffer.subarray(0, buffer.lastIndexOf(10) + 1);
function readFrom(file, start) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.max(0, fs.fstatSync(fd).size - start));
    let read = 0, n;
    while (read < buffer.length && (n = fs.readSync(fd, buffer, read, buffer.length - read, start + read))) read += n;
    return buffer.subarray(0, read);
  } finally { fs.closeSync(fd); }
}
function writeSynced(file, data, mode) {
  const fd = fs.openSync(file, 'wx', mode);
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
const stamp = t => new Date(t).toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '');
const compress = data => {
  const packed = zlib.gzipSync(data);
  if (!zlib.gunzipSync(packed).equals(data)) throw Error('compressed copy differs from its source; nothing was replaced');
  return packed;
};

// Split at the first row inside the window: rows are in append order, so both sides stay byte-exact.
function split(source, cutoff) {
  let at = 0, from = null, to = null, rows = 0;
  for (const [start, end] of spans(source)) {
    const t = parse(source.toString('utf8', start, end))?.t;
    if (Number.isFinite(t)) {
      if (t >= cutoff) break;
      from = Math.min(from ?? t, t); to = Math.max(to ?? t, t);
    }
    at = end; rows++;
  }
  return { at, from, to, rows };
}

const append = (file, rows) => fs.appendFileSync(file, rows.at(-1) === 10 ? rows : Buffer.concat([rows, Buffer.from('\n')]));

// Move rows that reached the replaced file after the copy. `sending` makes a repeat after a crash safe.
function carry(file, pending, last = false) {
  const save = () => writeJson(pendingFile(file), pending);
  let late = readFrom(pending.retired, pending.copied);
  if (!last) late = wholeRows(late);
  if (!late.length) return 0;
  const sent = pending.sending;
  if (sent) {
    const chunk = late.subarray(0, sent.bytes);
    if (readFrom(file, sent.after).indexOf(chunk) < 0) append(file, chunk);
    pending.copied += sent.bytes; delete pending.sending; save();
    return sent.bytes + carry(file, pending, last);
  }
  pending.sending = { bytes: late.length, after: fs.statSync(file).size }; save();
  append(file, late);
  pending.copied += late.length; delete pending.sending; save();
  return late.length;
}

// Finish an earlier rotation. The replaced file stays for half a day in case a suspended writer still holds it open.
function settle(file, now, graceMs) {
  let pending;
  try { pending = JSON.parse(fs.readFileSync(pendingFile(file), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const done = () => { fs.rmSync(pending.retired, { force: true }); fs.rmSync(pendingFile(file)); };
  if (!fs.existsSync(pending.retired)) { fs.rmSync(pendingFile(file)); return null; }
  if (fs.statSync(pending.retired).ino === fs.statSync(file).ino) {
    // Stopped before the swap: the current file is untouched, so drop the copies.
    fs.rmSync(pending.segment, { force: true }); done();
    return null;
  }
  const final = now - pending.at >= graceMs;
  const carriedBytes = carry(file, pending, final);
  if (!final) return { status: 'settling', carriedBytes };
  if (pending.original) {
    fs.rmSync(`${pending.original}.tmp`, { force: true });
    writeSynced(`${pending.original}.tmp`, compress(fs.readFileSync(pending.retired)), 0o600);
    fs.renameSync(`${pending.original}.tmp`, pending.original);
  }
  done();
  return null;
}

/**
 * Move rows older than `keepDays` into a compressed segment. `migrate` is the first rotation: it also drops the unused
 * candidate traces and keeps the untouched original, compressed, beside the segments. Ordinary rotation waits for it.
 */
export function rotateRouteLog(file, { migrate = false, dryRun = false, keepDays = 30, minBytes = 8 * 2 ** 20,
  now = Date.now(), graceMs = DAY / 2, settleMs = 1500, hook = () => {} } = {}) {
  const dir = segmentDir(file), unmigrated = () => !migrate && !segmentFiles(file).length;
  if (unmigrated()) return { status: 'not-migrated' };
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw Error('the route log is not a regular file');
  const release = dryRun ? () => {} : acquireLock(path.join(dir, 'rotation'), { ownerPid: true, timeoutMs: 0 });
  if (!release) return { status: 'busy' };
  try {
    if (!dryRun) {
      const open = settle(file, now, graceMs);
      if (open) return open;
      for (const name of fs.readdirSync(dir)) if (/^(?:next|segment)\..*\.tmp$/.test(name)) fs.rmSync(path.join(dir, name));
    }
    if (unmigrated()) return { status: 'not-migrated' }; // An interrupted migration was undone; it can be repeated.
    if (migrate && segmentFiles(file).length) return { status: 'already-migrated' };
    const source = wholeRows(fs.readFileSync(file)), { at, from, to, rows } = split(source, now - keepDays * DAY);
    if (!migrate && at < minBytes) return { status: 'not-due', olderBytes: at };
    if (!rows || from === null) return { status: 'nothing-older' };
    const change = migrate ? slimRows : buffer => buffer;
    const old = change(source.subarray(0, at)), recent = change(source.subarray(at)), packed = compress(old);
    const name = `${stamp(from)}--${stamp(to)}.jsonl.gz`;
    const count = buffer => [...spans(buffer)].length;
    const report = { status: dryRun ? 'dry-run' : 'rotated', sourceBytes: source.length, sourceRows: count(source),
      segment: name, segmentRows: count(old), segmentBytes: old.length, segmentCompressedBytes: packed.length,
      currentRows: count(recent), currentBytes: recent.length };
    if (dryRun) return report;

    const tag = `${stamp(now)}.${process.pid}`, next = path.join(dir, `next.${tag}.tmp`), packedFile = path.join(dir, `segment.${tag}.tmp`);
    const pending = { at: now, retired: path.join(dir, `replaced.${tag}.jsonl`), segment: path.join(dir, name), copied: source.length,
      ...(migrate && { original: path.join(dir, `original.${stamp(now)}.jsonl.gz`) }) };
    if (fs.existsSync(pending.segment)) throw Error(`segment already exists: ${name}`);
    writeSynced(packedFile, packed, 0o600);
    writeSynced(next, recent, stat.mode & 0o777);
    withLock(file, () => {
      if (fs.lstatSync(file).ino !== stat.ino) throw Error('the route log was replaced during rotation; nothing was changed');
      const added = wholeRows(readFrom(file, pending.copied));
      fs.appendFileSync(next, change(added), { flush: true });
      pending.copied += added.length;
      hook('copied');
      writeJson(pendingFile(file), pending);
      fs.linkSync(file, pending.retired);
      hook('linked');
      fs.renameSync(packedFile, pending.segment);
      hook('published');
      fs.renameSync(next, file);
      hook('swapped');
      report.carriedBytes = carry(file, pending);
    }, { ownerPid: true });
    // Writers that opened the replaced file just before the swap finish within milliseconds.
    for (let waited = 0; waited < settleMs; waited += 500) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      report.carriedBytes += carry(file, pending);
    }
    return report;
  } finally { release(); }
}
