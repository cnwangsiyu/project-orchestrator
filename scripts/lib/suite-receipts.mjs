import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { git, gitRun } from './landing-git.mjs';
import { readRegularFile, replaceRegularFile } from './shared-file.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const receiptName = /^[a-f0-9]{64}\.json$/;
const code = /\.(?:[cm]?js|py|sh|json)$/;

// Use Git objects, never mtimes or the candidate's mutable working directory.
// Literal imports, URLs, subprocess paths and fixture files join the closure.
// Opaque module expressions conservatively include production script inputs.
export function suiteInputSnapshots(root, revision, suites) {
  const entries = new Map(git(root, 'ls-tree', '-rz', '--full-tree', revision).split('\0').filter(Boolean).map(row => {
    const [metadata, name] = row.split('\t');
    return [name, metadata];
  }));
  const text = new Map(), closures = new Map();
  const read = name => {
    if (!text.has(name)) text.set(name, /\.(?:[cm]?js|py|sh)$/.test(name) && entries.get(name)?.startsWith('100')
      ? git(root, 'show', `${revision}:${name}`) : '');
    return text.get(name);
  };
  function closure(start) {
    if (closures.has(start)) return closures.get(start);
    const seen = new Set(), queue = [start];
    while (queue.length) {
      const name = queue.pop();
      if (seen.has(name)) continue;
      seen.add(name);
      if (!entries.has(name)) {
        for (const candidate of entries.keys()) if (candidate.startsWith(name + '/')) queue.push(candidate);
        continue;
      }
      const source = read(name);
      for (const match of source.matchAll(/['"`]([^'"`\n]+)['"`]/g)) {
        const value = match[1];
        if (value.startsWith('node:')) continue;
        if (value.includes('${')) {
          if (/^(?:\.{1,2}\/|scripts\/|templates\/)/.test(value))
            for (const entry of entries.keys()) if (entry.startsWith('scripts/') && !entry.startsWith('scripts/test/') && code.test(entry)) queue.push(entry);
          continue;
        }
        if (/\.(?:[cm]?js|py|sh|json)$/.test(value) && !value.includes('/'))
          for (const entry of entries.keys()) if (path.posix.basename(entry) === value) queue.push(entry);
        for (const candidate of [value, path.posix.join(path.posix.dirname(name), value), path.posix.join('scripts', value)].map(v => path.posix.normalize(v))) {
          if (candidate.startsWith('../') || path.posix.isAbsolute(candidate)) continue;
          if (entries.has(candidate)) queue.push(candidate);
          else if (/^(?:\.{1,2}\/|scripts\/|templates\/|references\/)/.test(value) && /\.[a-z0-9]+$/i.test(value)) queue.push(candidate);
          else if (!value.includes('/') && /\.(?:json|mjs|js|py|sh)$/.test(value)) queue.push(candidate);
          else if (value.includes('/') && !value.endsWith('/') && !candidate.startsWith('scripts/test') && !value.includes(' ') && !value.includes(':')) {
            for (const entry of entries.keys()) if (entry.startsWith(candidate + '/') && candidate !== 'scripts' && candidate !== 'scripts/lib') queue.push(entry);
          }
        }
      }
      if (/\b(?:import|require)\s*\(\s*[^'"`\s]/.test(source)) {
        for (const entry of entries.keys()) if (entry.startsWith('scripts/') && !entry.startsWith('scripts/test/') && code.test(entry)) queue.push(entry);
      }
      if (name.endsWith('.py')) {
        // Python discovery/imports can resolve siblings without relative paths.
        for (const entry of entries.keys()) if (entry.startsWith(path.posix.dirname(name) + '/') && entry.endsWith('.py')) queue.push(entry);
        if (name.startsWith('scripts/res/')) for (const entry of entries.keys()) if (/^scripts\/res\/[^/]+\.py$/.test(entry)) queue.push(entry);
      }
    }
    const rows = [...seen].sort().map(name => [name, entries.get(name) ?? 'missing']);
    closures.set(start, rows);
    return rows;
  }
  const runner = closure('scripts/test/run-all.mjs');
  return new Map(suites.map(suite => {
    const inputs = [...new Map([...runner, ...closure(suite.source)].map(row => [row[0], row])).values()].sort((a, b) => a[0].localeCompare(b[0]));
    const contract = { version: 1, suite: suite.name, source: suite.source, args: suite.args,
      overrides: suite.overrides ?? {}, timeout: suite.timeout ?? null, platform: suite.place ?? 'devbox',
      node: process.version, inputs };
    return [suite.name, { fingerprint: hash(JSON.stringify(contract)), place: contract.platform, inputs }];
  }));
}

export function passingRemoteRow(row) {
  return row?.pass === true && row.exit === 0 && !row.error && !row.signal &&
    ['devbox', 'mini2'].includes(row.place) && !['NOT RUN', 'FLAKY-SHARD', 'FLAKE'].includes(row.status);
}

export function findSuiteReceipts(directory, root, revision, snapshots) {
  const reused = new Map(), ancestry = new Map();
  if (!fs.existsSync(directory)) return reused;
  for (const name of fs.readdirSync(directory).sort()) {
    if (!receiptName.test(name)) continue;
    const file = path.join(directory, name);
    let raw, receipt;
    try {
      if (fs.lstatSync(file).mode & 0o222) continue;
      raw = readRegularFile(file);
      if (hash(raw) + '.json' !== name) continue;
      receipt = JSON.parse(raw);
    } catch { continue; }
    const snapshot = snapshots.get(receipt.suite);
    if (receipt.version !== 1 || !snapshot || reused.has(receipt.suite) || snapshot.fingerprint !== receipt.fingerprint || snapshot.place !== receipt.result?.place ||
        !/^[a-f0-9]{40,64}$/.test(receipt.revision ?? '') || !passingRemoteRow(receipt.result) || receipt.result.file !== receipt.suite) continue;
    if (!ancestry.has(receipt.revision)) ancestry.set(receipt.revision,
      gitRun(root, ['merge-base', '--is-ancestor', receipt.revision, revision]).status === 0 ||
      gitRun(root, ['rev-parse', `${receipt.revision}^{tree}`]).stdout.trim() === git(root, 'rev-parse', `${revision}^{tree}`));
    if (!ancestry.get(receipt.revision)) continue;
    reused.set(receipt.suite, { ...receipt.result, status: 'REUSED', durationSec: 0, log: null,
      reusedFrom: file, reusedRevision: receipt.revision, fingerprint: receipt.fingerprint });
  }
  return reused;
}

export function saveSuiteReceipts(directory, revision, snapshots, rows) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const row of rows) {
    const snapshot = snapshots.get(row.file);
    if (!snapshot || snapshot.place !== row.place || row.status === 'REUSED' || !passingRemoteRow(row)) continue;
    const result = { file: row.file, pass: true, exit: 0, error: null, place: row.place, durationSec: row.durationSec,
      ...(Number.isFinite(row.peakRssBytes) && row.peakRssBytes > 0 ? { peakRssBytes: row.peakRssBytes } : {}),
      ...(Number.isFinite(row.cpuCores) && row.cpuCores > 0 ? { cpuCores: row.cpuCores } : {}) };
    const raw = JSON.stringify({ version: 1, suite: row.file, revision, fingerprint: snapshot.fingerprint, result }) + '\n';
    const file = path.join(directory, hash(raw) + '.json');
    try { replaceRegularFile(file, raw, { exclusive: true }); fs.chmodSync(file, 0o400); }
    catch (error) { if (error.code !== 'EEXIST' && !fs.existsSync(file)) throw error; }
  }
}
