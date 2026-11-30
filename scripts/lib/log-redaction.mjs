import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { maskLogText } from './nightly-audit.mjs';
import { unsafeFile } from './resource-data.mjs';
import { assertMaskTarget } from './masking-scope.mjs';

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

export function redactLogFile(file, { force = false, markdown = false, expected, scope } = {}) {
  assertMaskTarget(file, { scope });
  const stat = checkedLogStat(file, { markdown });
  if (expected && !sameLog(expected, stat)) throw Error('worker log changed after idle check');
  if (!force && Date.now() - stat.mtimeMs < 120000)
    throw Error('worker log was modified in the last 120 s; wait for the turn to end or use --force');
  const result = maskLogText(readLogText(file, stat), { jsonl: file.endsWith('.jsonl') });
  if (result.masked) {
    if (openForWriting(file)) throw Error('worker log is still open for writing; mask a copy or wait for the writer to exit');
    assertMaskTarget(file, { scope });
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    let output, created = false;
    try {
      output = fs.openSync(tmp, 'wx', 0o600); created = true;
      fs.writeFileSync(output, result.text);
      fs.fchmodSync(output, stat.mode & 0o777);
      fs.futimesSync(output, stat.atime, stat.mtime);
      fs.fsyncSync(output); fs.closeSync(output); output = undefined;
      if (!sameLog(stat, checkedLogStat(file, { markdown }))) throw Error('worker log changed before replacement');
      assertMaskTarget(file, { scope });
      fs.renameSync(tmp, file);
    } finally {
      try { if (output !== undefined) fs.closeSync(output); }
      finally { if (created) fs.rmSync(tmp, { force: true }); }
    }
  }
  return { file, masked: result.masked, lines: result.lines };
}
