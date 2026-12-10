import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { git, gitRun } from './landing-git.mjs';
import { readRegularFile, replaceRegularFile } from './shared-file.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const receiptName = /^[a-f0-9]{64}\.json$/;
const js = /\.[cm]?js$/;
const scriptText = /\.(?:[cm]?js|py|sh)$/;
const quoted = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g;
const documentation = /\.md$/i;
const modulePath = /(?:\bfrom\s+|\bimport(?:\s*\(\s*|\s+)|\brequire\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const driver = 'scripts/test/run-all.mjs';
const placementInputs = {
  devbox: ['scripts/res/res', 'scripts/res/dynamic_capacity.py', 'scripts/res/host_records.py', 'scripts/res/host_samples.py'],
  mini2: ['scripts/mini2-run.mjs', 'scripts/res/mini2_control.py', 'scripts/res/mini2_link.py',
    'scripts/res/dynamic_capacity.py', 'scripts/res/host_records.py', 'scripts/res/host_samples.py',
    'scripts/res/simulator-costs.json', 'scripts/res/sim_devices.py', 'scripts/res/sim_boot_cost.py'],
};

// Use Git objects, never mtimes or the candidate's mutable working directory.
// Literal imports, URLs, subprocess paths and fixture files join the closure.
// Opaque JS imports conservatively include production JS inputs.
export function suiteInputSnapshots(root, revision, suites) {
  if (!suites.length) return new Map();
  const entries = new Map(git(root, 'ls-tree', '-rz', '--full-tree', revision).split('\0').filter(Boolean).map(row => {
    const tab = row.indexOf('\t');
    return [row.slice(tab + 1), row.slice(0, tab)];
  }));
  const text = new Map(), closures = new Map();
  const scripts = [...entries].filter(([name, metadata]) => scriptText.test(name) && metadata.startsWith('100'));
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
  function closure(start, harness = false) {
    const id = JSON.stringify([start, harness]);
    if (closures.has(id)) return closures.get(id);
    const seen = new Set(), literals = new Set(), queue = [start];
    while (queue.length) {
      const name = queue.pop();
      if (seen.has(name) || documentation.test(name)) continue;
      seen.add(name);
      if (!entries.has(name)) {
        for (const candidate of entries.keys()) if (candidate.startsWith(name + '/')) queue.push(candidate);
        continue;
      }
      const source = text.get(name) ?? '';
      if (harness) {
        // The coordinator executes the selected suite, not every fixture it
        // names in registry/splitting tables. Follow its code imports rather
        // than treating those tables or the transport's CLI examples as tests.
        for (const [, value] of source.matchAll(modulePath))
          queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(name), value)));
        if (name !== start) continue;
        for (const [, value] of source.matchAll(/['"]([\w./-]+)['"]/g)) {
          for (const file of [value, path.posix.normalize(path.posix.join(path.posix.dirname(name), value))]) {
            if (start === driver && Object.values(placementInputs).some(files => files.includes(file))) continue;
            if (entries.has(file) && !file.endsWith('-scenarios.mjs') && file !== 'scripts/test/pipeline-invariants.mjs') literals.add(file);
          }
        }
        continue;
      }
      if (name === driver && name !== start) continue;
      for (const match of source.matchAll(/['"`]([^'"`\n]+)['"`]/g)) {
        const value = match[1];
        if (value.startsWith('node:')) continue;
        if (value.includes('${')) continue;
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
      if (js.test(name) && /\b(?:import|require)\s*\(\s*[a-zA-Z_(]/.test(source.replace(quoted, ' '))) {
        // A truly computed JS import can target production modules that no
        // literal names. Do not interpret strings of generated code or Python
        // imports as opaque JavaScript imports.
        for (const entry of entries.keys()) if (entry.startsWith('scripts/') && !entry.startsWith('scripts/test/') && js.test(entry)) queue.push(entry);
      }
      if (name.endsWith('.py')) {
        // Discover local Python modules (including res imports via sys.path).
        for (const [, module] of source.matchAll(/(?:^|[;\n])\s*(?:from|import)\s+([\w.]+)/g)) {
          const suffix = module.replace(/^\.+/, '').replaceAll('.', '/') + '.py';
          for (const candidate of [path.posix.join(path.posix.dirname(name), suffix), `scripts/res/${suffix}`])
            if (entries.has(candidate)) queue.push(candidate);
        }
      }
    }
    const rows = [...new Set([...seen, ...literals])].sort().map(name => [name, entries.get(name) ?? 'missing']);
    closures.set(id, rows);
    return rows;
  }
  const runner = closure(driver, true);
  return new Map(suites.map(suite => {
    const place = suite.place ?? 'devbox';
    const placement = (placementInputs[place] ?? []).flatMap(file => closure(file, true));
    const inputs = [...new Map([...runner, ...placement, ...closure(suite.source)].map(row => [row[0], row])).values()]
      .filter(([file]) => !documentation.test(file)).sort((a, b) => a[0].localeCompare(b[0]));
    const contract = { version: 3, suite: suite.name, source: suite.source, args: suite.args,
      overrides: suite.overrides ?? {}, timeout: suite.timeout ?? null, platform: place,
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
  const subjectAncestry = new Map();
  const covered = sha => {
    if (!subjectAncestry.has(sha)) subjectAncestry.set(sha, subjects.some(pin => pin === sha ||
      gitRun(root, ['merge-base', '--is-ancestor', sha, pin]).status === 0));
    return subjectAncestry.get(sha);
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
      receipt.subjects.every(sha => /^[a-f0-9]{40,64}$/.test(sha) && covered(sha) && ancestor(sha));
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
