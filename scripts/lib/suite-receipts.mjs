import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { git, gitRun } from './landing-git.mjs';
import { readRegularFile, replaceRegularFile } from './shared-file.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const receiptName = /^[a-f0-9]{64}\.json$/;
const code = /\.(?:[cm]?js|py|sh|json)$/;
const documentation = /\.md$/i;

// Use Git objects, never mtimes or the candidate's mutable working directory.
// Literal imports, URLs, subprocess paths and fixture files join the closure.
// Opaque module expressions conservatively include production script inputs.
export function suiteInputSnapshots(root, revision, suites) {
  if (!suites.length) return new Map();
  const entries = new Map(git(root, 'ls-tree', '-rz', '--full-tree', revision).split('\0').filter(Boolean).map(row => {
    const tab = row.indexOf('\t');
    return [row.slice(tab + 1), row.slice(0, tab)];
  }));
  const text = new Map(), closures = new Map();
  const scripts = [...entries].filter(([name, metadata]) => /(?:\.(?:[cm]?js|py|sh)|scripts\/res\/res)$/.test(name) && metadata.startsWith('100'));
  const oids = [...new Set(scripts.map(([, metadata]) => metadata.split(' ')[2]))];
  if (oids.length) {
    const blobs = spawnSync('git', ['cat-file', '--batch'], { cwd: root, input: oids.join('\n') + '\n',
      maxBuffer: 64 * 2 ** 20, timeout: 30_000 });
    if (blobs.status !== 0 || blobs.error) throw Error(`could not read suite inputs: ${blobs.error?.code || blobs.status}`);
    const byOid = new Map();
    let offset = 0;
    for (const oid of oids) {
      const eol = blobs.stdout.indexOf(10, offset);
      const [actual, type, size] = blobs.stdout.subarray(offset, eol).toString('ascii').split(' ');
      const end = eol + 1 + Number(size);
      if (eol < 0 || actual !== oid || type !== 'blob' || !/^\d+$/.test(size) || blobs.stdout[end] !== 10)
        throw Error('invalid Git blob response for suite inputs');
      byOid.set(oid, blobs.stdout.subarray(eol + 1, end).toString('utf8'));
      offset = end + 1;
    }
    for (const [name, metadata] of scripts) text.set(name, byOid.get(metadata.split(' ')[2]));
  }
  function closure(start) {
    if (closures.has(start)) return closures.get(start);
    const seen = new Set(), queue = [start];
    while (queue.length) {
      const name = queue.pop();
      if (seen.has(name) || documentation.test(name)) continue;
      seen.add(name);
      if (!entries.has(name)) {
        for (const candidate of entries.keys()) if (candidate.startsWith(name + '/')) queue.push(candidate);
        continue;
      }
      const source = text.get(name) ?? '';
      for (const match of source.matchAll(/['"`]([^'"`\n]+)['"`]/g)) {
        const value = match[1];
        if (value.startsWith('node:')) continue;
        if (value.includes('${')) {
          // Only path templates with a fixed directory can name inputs.
          const prefix = value.slice(0, value.indexOf('${'));
          if (/^(?:\.{1,2}\/|scripts\/|templates\/)[\w./-]+\/$/.test(prefix)) {
            for (const dir of [prefix, path.posix.join(path.posix.dirname(name), prefix)].map(v => path.posix.normalize(v)))
              if (!['./', 'scripts/', 'scripts/lib/'].includes(dir))
                for (const entry of entries.keys()) if (entry.startsWith(dir) && code.test(entry)) queue.push(entry);
          }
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
      if (/\b(?:import|require)\s*\(\s*[a-zA-Z_(]/.test(source)) {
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
    const contract = { version: 2, suite: suite.name, source: suite.source, args: suite.args,
      overrides: suite.overrides ?? {}, timeout: suite.timeout ?? null, platform: suite.place ?? 'devbox',
      node: process.version, inputs };
    return [suite.name, { fingerprint: hash(JSON.stringify(contract)), place: contract.platform, inputs }];
  }));
}

export function passingRemoteRow(row) {
  return row?.pass === true && row.exit === 0 && !row.error && !row.signal &&
    ['devbox', 'mini2'].includes(row.place) && !['NOT RUN', 'FLAKY-SHARD', 'FLAKE'].includes(row.status);
}

export function findSuiteReceipts(directory, root, revision, snapshots, subjects = []) {
  const reused = new Map(), ancestry = new Map();
  const ancestor = sha => {
    if (!ancestry.has(sha)) ancestry.set(sha, gitRun(root, ['merge-base', '--is-ancestor', sha, revision]).status === 0);
    return ancestry.get(sha);
  };
  let tree;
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
    // A preflight merge may live only in the worker's private clone. Its
    // task commit(s) must be part of this candidate, and the exact input
    // fingerprint must still match. Never accept arbitrary sibling runs.
    const subjectMatch = subjects.length && Array.isArray(receipt.subjects) && receipt.subjects.length &&
      receipt.subjects.every(sha => /^[a-f0-9]{40,64}$/.test(sha) && subjects.includes(sha) && ancestor(sha));
    if (!subjectMatch && !ancestor(receipt.revision) &&
        gitRun(root, ['rev-parse', `${receipt.revision}^{tree}`]).stdout.trim() !== (tree ??= git(root, 'rev-parse', `${revision}^{tree}`))) continue;
    reused.set(receipt.suite, { ...receipt.result, status: 'REUSED', durationSec: 0, log: null,
      reusedFrom: file, reusedRevision: receipt.revision, fingerprint: receipt.fingerprint });
  }
  return reused;
}

export function saveSuiteReceipts(directory, revision, snapshots, rows, subjects = []) {
  const files = [];
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const row of rows) {
    const snapshot = snapshots.get(row.file);
    if (!snapshot || snapshot.place !== row.place || row.status === 'REUSED' || !passingRemoteRow(row)) continue;
    const result = { file: row.file, pass: true, exit: 0, error: null, place: row.place, durationSec: row.durationSec,
      ...(Number.isFinite(row.peakRssBytes) && row.peakRssBytes > 0 ? { peakRssBytes: row.peakRssBytes } : {}) };
    const raw = JSON.stringify({ version: 1, suite: row.file, revision, subjects, fingerprint: snapshot.fingerprint, result }) + '\n';
    const file = path.join(directory, hash(raw) + '.json');
    try { replaceRegularFile(file, raw, { exclusive: true }); fs.chmodSync(file, 0o400); }
    catch (error) { if (error.code !== 'EEXIST' && !fs.existsSync(file)) throw error; }
    files.push(file);
  }
  return files;
}
