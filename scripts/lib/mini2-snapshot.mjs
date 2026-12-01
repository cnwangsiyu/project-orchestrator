// This input kind accepts only a sealed T358-format tree. It never reads Git state.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configContentFindings } from './devbox-transfer-check.mjs';
import { checkSnapshotBinaryText, checkSourceContent, checkSymlinkTarget, checkSymlinkTree, sourcePathNameFinding } from './mini2-source.mjs';

const GIB = 2 ** 30;
const MIB = 2 ** 20;
const MAX_TEXT = 128 * MIB;
const WINDOW = 4 * MIB;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const snapshotPin = /^[a-f0-9]{64}$/;
const refuse = (name, reason) => { throw Error(`mini2 snapshot refused: ${JSON.stringify(name)} (${reason})`); };

function scan(name, bytes) {
  checkSourceContent(name, bytes, { snapshot: true });
  const [finding] = configContentFindings(name, bytes);
  if (finding) refuse(name, finding.key);
}

function manifestFile(file, pin) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > MAX_TEXT) refuse(file, 'invalid manifest file or size');
    const raw = fs.readFileSync(fd);
    if (digest(raw) !== pin) refuse(file, 'manifest SHA-256 mismatch');
    return raw;
  } finally { fs.closeSync(fd); }
}

export function snapshotNameFinding(name) {
  const finding = sourcePathNameFinding(name);
  if (finding) return finding;
  if (/[\p{Cc}]/u.test(name) || Buffer.from(name).toString('utf8') !== name) return 'invalid path encoding';
  if (name.split('/').some(part => /^(?:\.gitconfig|\.git-credentials|\.gitcookies|_netrc|\.?credentials(?:\..+)?|\.npmrc|\.yarnrc(?:\.yml)?)$/i.test(part))) return 'snapshot configuration name';
}

export function validateSnapshotManifest(file, pin, limitGiB) {
  if (path.basename(file) !== 'snapshot.json') refuse(file, 'expected a file named snapshot.json');
  const raw = manifestFile(file, pin);
  let doc;
  try { doc = JSON.parse(raw); } catch { refuse(file, 'invalid manifest JSON'); }
  if (doc?.format !== 1 || doc.status !== 'candidate' || !Array.isArray(doc.gaps) || doc.gaps.length) {
    refuse(file, 'expected a format-1 candidate with zero gaps');
  }
  const entries = doc.entries;
  if (!entries || Array.isArray(entries) || typeof entries !== 'object' || !Object.keys(entries).length) {
    refuse(file, 'missing manifest entries');
  }
  const names = new Set(), links = new Map();
  let bytes = 0;
  for (const [name, row] of Object.entries(entries)) {
    const finding = snapshotNameFinding(name);
    if (finding) refuse(name, 'unsafe input path: ' + finding);
    const folded = name.normalize('NFD').toLowerCase();
    if (names.has(folded)) refuse(name, 'case or Unicode path collision');
    names.add(folded);
    const parent = path.posix.dirname(name);
    if (parent !== '.' && Object.hasOwn(entries, parent) && entries[parent]?.kind !== 'directory') {
      refuse(name, 'parent is not a manifest directory');
    }
    if (parent !== '.' && !Object.hasOwn(entries, parent)) refuse(name, 'missing manifest parent directory');
    if (!row || !['file', 'directory', 'symlink'].includes(row.kind)
        || !Number.isSafeInteger(row.bytes) || row.bytes < 0 || (row.kind !== 'file' && row.bytes !== 0)) {
      refuse(name, 'invalid entry type or size');
    }
    if (row.kind !== 'symlink' && (!Number.isInteger(row.mode) || row.mode < 0 || row.mode > 0o777)) {
      refuse(name, 'invalid entry mode');
    }
    if (row.kind !== 'directory' && (typeof row.sha256 !== 'string' || !snapshotPin.test(row.sha256))) {
      refuse(name, 'invalid entry SHA-256');
    }
    if (row.kind === 'symlink') {
      if (typeof row.target !== 'string') refuse(name, 'invalid symlink target');
      const target = Buffer.from(row.target);
      if (target.toString('utf8') !== row.target || digest(target) !== row.sha256) refuse(name, 'symlink SHA-256 mismatch');
      if (row.target.split('/').some(part => part.toLowerCase() === '.git')) refuse(name, 'symlink enters Git metadata');
      links.set(name, checkSymlinkTarget(name, target));
      scan(name, target);
    }
    bytes += row.bytes;
    if (bytes > limitGiB * GIB) refuse(name, `snapshot exceeds ${limitGiB} GiB size cap`);
  }
  checkSymlinkTree(links);
  scan('snapshot.json', raw);
  return { raw, entries, bytes, entryCount: names.size };
}

// Scan complete runs of text inside large binaries. Carry the last run to
// the next block, so a marker cannot straddle two independently scanned blocks.
function binaryTextScanner(name, encoding) {
  const base64 = encoding === 'utf16le';
  let carry = '';
  return {
    add(bytes) {
      // A control character ends a run. Keep whitespace used by the rules
      // (including newlines) and a non-whitespace separator between runs.
      const text = carry + bytes.toString(encoding).replace(/[\x00-\x08\x0e-\x1f\x7f-\x9f]+/g, '\n\0\n');
      const separator = text.lastIndexOf('\0');
      if (separator >= 0) checkSnapshotBinaryText(name, text.slice(0, separator + 2), base64);
      carry = separator >= 0 ? text.slice(separator + 2) : text;
      if (carry.length > MAX_TEXT) refuse(name, 'unbroken binary text exceeds scanner size limit');
    },
    finish() { checkSnapshotBinaryText(name, carry, base64); },
  };
}

async function scanArchive(tar, index, entries, state) {
  const fd = fs.openSync(tar, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const tarBytes = fs.fstatSync(fd).size;
    const hash = createHash('sha256');
    let cursor = 0;
    const read = (name, size) => {
      const bytes = Buffer.allocUnsafe(size);
      let filled = 0;
      while (filled < size) {
        const count = fs.readSync(fd, bytes, filled, size - filled, null);
        if (!count) refuse(name, 'short read from staged tar');
        filled += count;
      }
      cursor += size;
      hash.update(bytes);
      return bytes;
    };
    const checkpoint = async () => {
      await new Promise(resolve => setImmediate(resolve));
      if (state.cancel) throw Error('mini2 snapshot preparation cancelled');
    };
    const readThrough = async end => {
      while (cursor < end) {
        read(tar, Math.min(WINDOW, end - cursor));
        if (cursor < end) await checkpoint();
      }
    };
    const files = Object.entries(entries).filter(([, row]) => row.kind === 'file')
      .sort(([a], [b]) => index[a] - index[b]);
    let processed = 0;
    for (const [name, { bytes, sha256 }] of files) {
      if (++processed % 128 === 0) await checkpoint();
      const offset = index[name];
      if (!Number.isSafeInteger(offset) || offset < cursor || bytes > tarBytes - offset) {
        refuse(name, 'invalid file offset in staged tar');
      }
      await readThrough(offset);
      const payloadHash = createHash('sha256');
      const payload = size => {
        const block = read(name, size);
        payloadHash.update(block);
        return block;
      };
      if (bytes <= MAX_TEXT) {
        scan(name, payload(bytes));
      } else {
        const first = payload(WINDOW);
        const sample = first.subarray(0, 8192);
        const nuls = sample.reduce((count, value) => count + (value === 0 ? 1 : 0), 0);
        if (!nuls) refuse(name, 'text exceeds scanner size limit');
        scan(name, sample);
        const latin = binaryTextScanner(name, 'latin1');
        const utf16 = nuls > sample.length / 10 ? binaryTextScanner(name, 'utf16le') : null;
        const shifted = utf16 ? binaryTextScanner(name, 'utf16le') : null;
        let trailing = null;
        const add = block => {
          latin.add(block);
          if (utf16) {
            utf16.add(block);
            shifted.add(trailing ? Buffer.concat([trailing, block]) : block.subarray(1));
            trailing = block.subarray(-1);
          }
        };
        add(first);
        while (cursor < offset + bytes) {
          await checkpoint();
          add(payload(Math.min(WINDOW, offset + bytes - cursor)));
        }
        latin.finish();
        utf16?.finish();
        shifted?.finish();
      }
      if (payloadHash.digest('hex') !== sha256) refuse(name, 'file SHA-256 mismatch in staged tar');
    }
    await readThrough(tarBytes);
    if (state.cancel) throw Error('mini2 snapshot preparation cancelled');
    return { tarBytes, tarSha256: hash.digest('hex') };
  } finally { fs.closeSync(fd); }
}

export async function prepareSnapshot(opts, temp, execute, state) {
  const cap = Number(process.env.HEAVY_BUILD_MINI2_SNAPSHOT_MAX_GIB ?? 12);
  if (!Number.isFinite(cap) || cap <= 0) throw Error('invalid HEAVY_BUILD_MINI2_SNAPSHOT_MAX_GIB');
  const file = path.resolve(opts.snapshot);
  const root = fs.realpathSync(path.dirname(file));
  const { raw, entries, bytes, entryCount } = validateSnapshotManifest(file, opts.snapshotSha256, cap);
  const manifest = path.join(temp, 'snapshot.json');
  const tar = path.join(temp, 'snapshot.tar');
  const index = path.join(temp, 'snapshot-index.json');
  // PAX headers are required for long paths. Reserve space for headers and rounding.
  const overhead = Object.entries(entries).reduce((sum, [name, row]) =>
    sum + 4096 + Buffer.byteLength(name) + Buffer.byteLength(row.target ?? ''), 10240);
  const disk = fs.statfsSync(temp);
  if (disk.bavail * disk.bsize < bytes + overhead + raw.length) refuse(file, 'insufficient local disk to stage the tar');
  fs.writeFileSync(manifest, raw, { mode: 0o600, flag: 'wx' });
  const helper = fs.readFileSync(fileURLToPath(new URL('./mini2_snapshot.py', import.meta.url)), 'utf8');
  const result = await execute('/usr/bin/python3', ['-B', '-c',
    helper + '\nimport sys\npack_snapshot(Path(sys.argv[1]), *sys.argv[2:])',
    path.join(root, 'tree'), manifest, opts.snapshotSha256, tar, index],
  { state, timeout: Math.max(600000, Math.ceil((bytes + overhead) / GIB) * 180000) });
  if (result.code) {
    const message = result.stderr.trim().split('\n').at(-1);
    throw Error(message || 'mini2 snapshot packing failed');
  }
  const { tarBytes, tarSha256 } = await scanArchive(tar, JSON.parse(fs.readFileSync(index)), entries, state);
  const evidence = { manifestSha256: opts.snapshotSha256, manifestBytes: raw.length, tarSha256, tarBytes, bytes, entryCount };
  return {
    evidence,
    stagingDiskGiB: (tarBytes + bytes + overhead + raw.length) / GIB,
    uploads: { 'snapshot.json': manifest, 'snapshot.tar': tar },
    uploadList: {
      'snapshot.json': { bytes: raw.length, sha256: opts.snapshotSha256 },
      'snapshot.tar': { bytes: tarBytes, sha256: tarSha256 },
    },
  };
}
